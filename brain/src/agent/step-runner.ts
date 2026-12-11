// Runs the step the model chose under a no-gain watch, gives the skill what it needs, and keeps what the step did.
import { describeStep, stepKey, targetItems, type Step } from "../actions.ts";
import type { AgentOptions } from "../agent.ts";
import type { ActionTime, ActivityPhase } from "../activities.ts";
import type { Body } from "../body.ts";
import { watchDeath } from "../death-watch.ts";
import { BodyDown } from "../body-down.ts";
import { houseBillItems } from "../building/house-facts.ts";
import type { TillFacts } from "../farming/site.ts";
import { GAIN_SAMPLE_MS, NO_GAIN_MINUTES, watchGain, type GainWatch } from "../gain-watch.ts";
import { withMaterialsKept } from "../gathering/gather-materials.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { FULL_INVENTORY, junkHint, neededItems } from "../inventory-room.ts";
import type { StepRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { consentRefusal, isTrusted, LetGoTally, letGo, NOT_TRUSTED } from "../order-consent.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { heldKinds, owedUsed } from "../relations/items.ts";
import { GIVE_OUTSIDE_TRADE, stepGiveRefusal } from "../relations/order-refusal.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { FailedSteps } from "./failed-steps.ts";
import type { GameFacts } from "./game-facts.ts";
import { ClaimVisits, visitHouses } from "./claim-visit.ts";
import { ENDS, gainedIn, inventoryTotals, type StepDecision, type StepRun, type Work } from "./work.ts";

/** The error the runtime client throws when the body restarted under a call (see McpBotRuntime). */
const BODY_RESTARTED = "[BODY_RESTARTED]";
/** Steps kept per objective for the work tier. */
const STEP_MEMORY = 20;
/** A step shorter than this is not worth a memory note (it still counts until the brain stops). */
const MIN_RECORDED_MS = 5_000;

/** What the step runner reads from the agent it belongs to. `runSignal` is a getter: `Agent.run` replaces the signal at start. */
interface StepRunnerHost {
  readonly options: AgentOptions;
  readonly body: Body;
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly failedSteps: FailedSteps;
  /** The block names a till failed on: `options.soil`, or the agent's own when none was given. */
  readonly soil: TillFacts;
  /** When each player (lower case) last said anything. */
  readonly lastHeard: ReadonlyMap<string, number>;
  /** Its relations and trades; null when `settings.relations.enabled` is false. */
  readonly relations: AgentRelations | null;
  /** The step runs: its controller stops it, and the items it is out to get are its own work, never a partner's payment. */
  startStep(work: Work, controller: AbortController, step: Step): void;
  /** The step's yields wait for the ticks that see the inventory after the step (and one more). */
  endStep(work: Work, controller: AbortController): void;
  progress(work: Work, fact: string, now?: boolean): void;
  journalState(step: string | null): void;
  runSignal(): AbortSignal;
  neededWork(work: Work): Work;
  observe?(snapshot: BotSnapshot): void;
}

export class StepRunner {
  private readonly hostileInterruptions = new HostileInterruptions(monotonicNow);
  private readonly visits = new ClaimVisits();
  /** What untrusted requesters' orders let go lately, per requester and item (an in-memory budget). */
  private readonly letGo = new LetGoTally();

  constructor(private readonly host: StepRunnerHost) {}

  /** Runs the step the model chose under a no-gain watch, timing it and the runtime actions and phases it went through. */
  async runChosenStep(work: Work, decision: StepDecision, snapshot: BotSnapshot): Promise<StepRun> {
    const { options, body } = this.host;
    const label = describeStep(decision.step);
    options.log(`step ${work.taken} for ${JSON.stringify(work.objective.text)}: ${label}${decision.thought === "" ? "" : ` (${decision.thought})`}`);
    const refused = this.refusalOf(work, decision.step, snapshot);
    if (refused !== null) return { label, result: { status: "failed", detail: refused }, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null };
    const controller = new AbortController();
    this.host.startStep(work, controller, decision.step);
    work.running = { step: decision.step, controller };
    this.host.journalState(label);
    const started = monotonicNow();
    // The runtime actions the step runs, timed: what a get_items step mostly did is its activity, and its walking is
    // travelling; a skill's phases (the house's site preparation) change the activity from then on.
    const actions: ActionTime[] = [];
    // The step runs: its earlier refusals are forgotten (rule 2 counts refusals with no run in between).
    work.refused.delete(stepKey(decision.step));
    for (const { item } of targetItems(decision.step)) work.wanted.add(item);
    if (decision.step.skill === "collect_block") await this.wantMinedDrops(work, decision.step.block);
    // A death during the model call is not "during this step": the baseline is read now, not taken from the decision.
    const baseline = await options.runtime.status().then((current) => current.lastDeath, () => snapshot.lastDeath);
    const death = watchDeath({ baseline, controller, status: () => options.runtime.status(), log: options.log });
    const gain = watchGain(decision.step, snapshot, controller, { runtime: options.runtime, log: options.log, ...(options.noGain ?? { minutes: NO_GAIN_MINUTES, sampleMs: GAIN_SAMPLE_MS }), onSnapshot: [death.sample, (s) => this.host.memory.notePosition(s.position, s.dimension, monotonicNow()), (s) => this.host.observe?.(s)] });
    body.onAction = (tool, input, ms, outcome) => {
      gain.alive();
      death.actionEnded(outcome);
      if (tool !== "note_save" && tool !== "note_delete") actions.push({ tool, input, ms, ended: monotonicNow() });
    };
    const phases: ActivityPhase[] = [];
    let result: SkillResult;
    let after: BotSnapshot | null = null;
    const context = this.stepContext(work, controller, gain, started, phases);
    try {
      // A kind a trade owes all of is no scaffold block while the step runs (a route may place it); get_items does the same for what it fetches.
      const held = [...heldKinds(this.host.relations?.trades.owed() ?? [], snapshot.inventory)];
      result = await withMaterialsKept(options.runtime, held, () => runStep(decision.step, context));
      after = await options.runtime.status().catch(() => null);
      // A step that sent no action (a wait) has no cancelled action to betray a death: only its last read can.
      if (after !== null && actions.length === 0) death.sample(after);
      if (!context.signal.aborted && death.died() === null && result.status !== "stopped" && after !== null
        && after.lastDeath?.observedAt === baseline?.observedAt) {
        await this.checkVisit(context, after);
        // The visit's own awaits (a sign read, a model call, a placement) can change the snapshot: read it again once.
        after = await options.runtime.status().catch(() => after);
      }
    } catch (error) {
      // A body the supervisor keeps down is no failed step: nothing is recorded or remembered; the work loop waits.
      if (error instanceof BodyDown) throw error;
      result = { status: "failed", detail: error instanceof Error ? error.message : String(error) };
    } finally {
      gain.stop();
      // Cleared only while they are still this step's: a newer step may have replaced them while this one unwound.
      this.host.endStep(work, controller);
      if (work.running?.controller === controller) work.running = null;
      body.onAction = null;
    }
    await death.settled();
    return { label, result, started, actions, phases, after, stalled: gain.stalled(), died: death.died() };
  }

  /**
   * Why the step must not run at all, else null: a give a trade's hand-off must make, or what its requester may not have
   * it let go (`consentRefusal`). The objective's first step also notes what it carried then: above it is its own gain.
   */
  private refusalOf(work: Work, step: Step, snapshot: BotSnapshot): string | null {
    const { options, memory } = this.host;
    const refused = stepGiveRefusal(this.host.relations, work.objective, step);
    if (refused !== null) return refused;
    work.startInventory ??= inventoryTotals(snapshot.inventory);
    return consentRefusal({
      persona: options.persona, otherAgents: options.otherAgents.names(), derived: options.trustDerived === true, objective: work.objective, step,
      inventory: snapshot.inventory, gained: gainedIn(work, snapshot.inventory), areas: memory.areas, houseOwner: memory.building.unfinished?.owner, houseStructure: memory.building.unfinished?.structure,
      tally: this.letGo, now: monotonicNow(),
    });
  }

  /**
   * What an untrusted requester's give or drop let go counts against their share for the window, whatever the step's
   * end (a toss stopped after it left the bag included). After a death, or with the inventory after unread, the bag
   * no longer tells: only what the recipient was seen to take of a give counts (all that fell at the death was no give).
   */
  private tallyLetGo(work: Work, step: Step, run: StepRun, snapshot: BotSnapshot): void {
    const { options } = this.host;
    const { requester } = work.objective;
    if (requester === null || work.objective.handoff !== undefined || (step.skill !== "give_item" && step.skill !== "drop_item")) return;
    if (isTrusted(options.persona, options.otherAgents.names(), requester, options.trustDerived === true)) return;
    const now = monotonicNow();
    const { after, result } = run;
    if (run.died !== null || after === null || after.lastDeath?.observedAt !== snapshot.lastDeath?.observedAt) {
      if (step.skill === "give_item" && result.status === "done") this.letGo.record(requester, step.item, result.taken ?? 0, now);
      return;
    }
    for (const gone of letGo(step, snapshot.inventory, after.inventory, gainedIn(work, snapshot.inventory))) this.letGo.record(requester, gone.item, gone.count, now);
  }

  /** Claim trouble belongs in the log, never in the result of the chosen step. */
  private async checkVisit(context: SkillContext, after: BotSnapshot): Promise<void> {
    try {
      const clause = await this.visits.check(context, visitHouses(context, this.host.memory.places), after);
      if (clause !== null) this.host.options.log(clause);
    } catch (error) {
      this.host.options.log(`could not check a claim on this visit: ${String(error)}`);
    }
  }

  /** What a skill gets to run `work`'s step: the runtime, the body, what the agent knows and keeps, and the signals it reports back through. */
  private stepContext(work: Work, controller: AbortController, gain: GainWatch, started: number, phases: ActivityPhase[]): SkillContext {
    const { options, body, memory } = this.host;
    const { persona, runtime } = options;
    const { requester } = work.objective;
    return {
      runtime,
      body,
      signal: AbortSignal.any([controller.signal, this.host.runSignal()]),
      requester: requester ?? undefined,
      self: persona.username,
      style: persona.style,
      signLines: async (input, signal) => {
        try { return await options.mind.signLines({ ...input, persona }, signal); }
        catch { return []; }
      },
      remember: (place) => memory.learnPlace(place),
      ownHouse: () => memory.temporaryHouse(),
      farms: memory.farms,
      nearMinutes: (farm) => memory.nearMinutes(farm),
      rememberFarm: (farm) => memory.learnFarm(farm),
      rememberShelter: (hole) => memory.rememberShelter(hole),
      soil: this.host.soil,
      building: memory.building,
      saveBuilding: () => memory.unfinishedSaver.request(),
      places: () => memory.places,
      areas: memory.areas,
      claims: memory.claims,
      levelSites: work.levelSites,
      toolsLost: work.toolsLost,
      ...(this.host.relations !== null && { owed: () => this.host.relations!.trades.owed() }),
      hostileInterruptions: this.hostileInterruptions,
      ...(requester === null && { needed: (current: BotSnapshot) => this.neededFor(current, work) }),
      phase: (activity) => {
        gain.alive();
        phases.push({ activity, at: monotonicNow() });
      },
      heading: gain.heading,
      alive: gain.alive,
      ...(requester !== null && { heardFrom: () => this.host.lastHeard.get(requester.toLowerCase()) ?? started }),
      // Only an order is narrated (owner, 2026-10-02); its own goals show in the monitor.
      ...(requester !== null && { progress: (fact: string, how?: { readonly now?: boolean }) => {
        gain.alive();
        this.host.progress(work, fact, how?.now);
      } }),
    };
  }

  /**
   * Keeps what a finished step did: its time and activity, its record on the objective, its failure for the other
   * objectives, the journal. Null when the body restarted under it (shown as failed, but no refusal, no repeat and no
   * streak: the step was not wrong); else the record, for the loop rules.
   */
  async recordStep(work: Work, decision: StepDecision, run: StepRun, snapshot: BotSnapshot): Promise<StepRecord | null> {
    const { options, memory } = this.host;
    const { label, result, started, stalled, died } = run;
    this.tallyLetGo(work, decision.step, run, snapshot);
    const ended = monotonicNow();
    const endedAt = new Date().toISOString();
    const ms = Math.round(ended - started);
    const { activity, spans, carried, position, room } = await this.host.facts.activityOf(decision.step, run.actions, snapshot, started, ended, run.phases, run.after);
    // A house or a farm is what the objective turned out to be for, whatever its label said (the end decides).
    const endPurpose = ENDS.get(decision.step.skill);
    if (endPurpose !== undefined) work.purpose = endPurpose;
    const { purpose } = work;
    for (const span of spans) memory.spent({ activity: span.activity, ...(purpose !== null && { purpose }), ended: endedAt, minutes: span.ms / 60_000 }, span.ms >= MIN_RECORDED_MS);
    if (memory.activityNotesDue()) await memory.rotateActivityNotes();
    // A death ended the step: interrupted, not failed (it is not the step's fault, the same step may be sent again at once).
    // Else stopped for gaining nothing (not by an order or a "stop"): it failed, and the model is told how far it got.
    let record: StepRecord = died !== null
      ? { step: label, outcome: "interrupted", detail: died }
      : stalled !== null && result.status !== "done"
        ? { step: label, outcome: "failed", detail: stalled }
        : result.status === "stopped"
          ? { step: label, outcome: "interrupted", detail: "set aside for something more urgent, or stopped" }
          : { step: label, outcome: result.status, detail: result.detail, ...(result.status === "done" && result.goesOn !== undefined && { goesOn: result.goesOn }), ...(result.status === "done" && result.sendAgain && { sendAgain: result.sendAgain }), ...(result.site !== undefined && { site: result.site }) };
    // A full inventory names what to drop, with whole counts, and spares what the work needs (live 2026-10-10/11).
    const owed = this.host.relations?.trades.owed() ?? [];
    if (record.outcome === "failed" && room !== null && FULL_INVENTORY.test(record.detail)) record = { ...record, detail: `${record.detail}; ${junkHint(room, new Set([...this.neededFor(room, work), ...heldKinds(owed, room.inventory)]))}` };
    // A step that left less of an owed item than is owed says so (a give to the trade's own partner is no such step).
    const used = room === null ? "" : owedUsed(owed, snapshot.inventory, room.inventory, decision.step.skill === "give_item" ? decision.step.player : undefined);
    if (used !== "") record = { ...record, detail: `${record.detail}; ${used}` };
    work.steps.push(record);
    work.carried.push(carried);
    const restarted = record.outcome === "failed" && record.detail.includes(BODY_RESTARTED);
    // A player in a build's cell leaves on their own, which changes nothing the memory watches (owner 2026-12-11).
    const playerInCell = stalled === null && result.status === "failed" && result.reason === "player_in_cell";
    if (record.outcome === "failed" && !restarted && !playerInCell && !record.detail.startsWith(GIVE_OUTSIDE_TRADE) && !record.detail.startsWith(NOT_TRUSTED)) this.host.failedSteps.remember(work.objective, label, stepKey(decision.step), record.detail, carried, position);
    options.journal?.({ kind: "step", objective: work.objective.text, requester: work.objective.requester, step: label, input: decision.step, thought: decision.thought, outcome: record.outcome, detail: record.detail, ...(record.goesOn !== undefined && { goesOn: record.goesOn }), ms, activity, times: spans, purpose });
    this.host.journalState(null);
    // A give made by any objective but the trade's own hand-off still counts for the trade with that player (B1).
    if (decision.step.skill === "give_item" && record.outcome === "done" && work.objective.handoff === undefined) {
      // Only what the partner took counts; a toss left at their feet is not a give (s1d, F6).
      const taken = result.status === "done" ? result.taken ?? decision.step.count : 0;
      if (taken > 0) this.host.relations?.gaveOutside(decision.step.player, decision.step.item, taken);
    }
    if (work.steps.length > STEP_MEMORY) {
      work.steps.splice(0, work.steps.length - STEP_MEMORY);
      work.carried.splice(0, work.carried.length - STEP_MEMORY);
    }
    options.log(`  -> ${record.outcome}: ${record.detail}`);
    memory.unfinishedSaver.request();
    return restarted ? null : record;
  }

  /** What mining `block` gives is wanted too (game data): the fresh loot is not buried to make room (run 15 N5). */
  private async wantMinedDrops(work: Work, block: string): Promise<void> {
    work.wanted.add(block);
    for (const drop of (await this.host.options.runtime.blockDrops([block]).catch(() => ({})))[block] ?? []) work.wanted.add(drop);
  }

  /** The carried items its work needs: tools, armour, stations, foods, the unfinished house's bill and what the objective is out to get. */
  private neededFor(snapshot: Pick<BotSnapshot, "inventory" | "foods">, work: Work): Set<string> {
    const needed = this.host.neededWork(work);
    return neededItems(snapshot, { houseBill: houseBillItems(this.host.memory.building.unfinished), wanted: needed.wanted, objective: needed.objective.text });
  }
}
