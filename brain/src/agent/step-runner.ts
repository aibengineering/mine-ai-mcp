// Runs the step the model chose under a no-gain watch, gives the skill what it needs, and keeps what the step did.
import { describeStep, stepKey, targetItems } from "../actions.ts";
import type { AgentOptions } from "../agent.ts";
import { OWN_PURPOSE, type ActionTime, type ActivityPhase } from "../activities.ts";
import { MEMORY_TOOLS, type Body } from "../body.ts";
import { caringAnswer, caringWeight } from "../caring.ts";
import { prefersRanged } from "../caring-finders.ts";
import { resolveCavePolicy } from "../cave-caution.ts";
import { createCaveEvidence } from "../cave-evidence.ts";
import { watchDeath, type DeathWatch } from "../death-watch.ts";
import type { HouseSize } from "../building/house.ts";
import { planHouse, styleOrDefault } from "../building/plan.ts";
import type { TillFacts } from "../farming/site.ts";
import { GAIN_SAMPLE_MS, NO_GAIN_MINUTES, watchGain, type GainWatch } from "../gain-watch.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { FULL_INVENTORY, junkHint, neededItems, storeHintFor } from "../inventory-room.ts";
import type { StepRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { FailedSteps } from "./failed-steps.ts";
import type { GameFacts } from "./game-facts.ts";
import { bedtimeActive } from "./situations.ts";
import { ClaimVisits, visitHouses } from "./claim-visit.ts";
import { noteDone, observe } from "./made-so-far.ts";
import { carriedOf, ENDS, type StepDecision, type StepRun, type Work } from "./work.ts";

/** The error the runtime client throws when the body restarted under a call (see McpBotRuntime). */
const BODY_RESTARTED = "[BODY_RESTARTED]";
/** Steps kept per objective for the work tier. */
const STEP_MEMORY = 20;
/** A step shorter than this is not worth a memory note (it still counts until the brain stops). */
const MIN_RECORDED_MS = 5_000;

/** What the step runner reads from the agent it belongs to. `runSignal` is a getter: `Agent.run` replaces the signal at start. */
interface StepRunnerHost {
  readonly combatStance?: import("./stance-keeper.ts").StanceKeeper;
  readonly options: AgentOptions;
  readonly body: Body;
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly failedSteps: FailedSteps;
  /** The block names a till failed on: `options.soil`, or the agent's own when none was given. */
  readonly soil: TillFacts;
  /** When each player (lower case) last said anything. */
  readonly lastHeard: ReadonlyMap<string, number>;
  progress(work: Work, fact: string): void;
  journalState(step: string | null): void;
  runSignal(): AbortSignal;
  neededWork(work: Work): Work;
  observe?(snapshot: BotSnapshot): void;
}

/**
 * A `dig_shelter` step, and a `sleep` step that may dig one, can be asked to end cooperatively: the ask goes on the
 * running record, and the skill gets the hooks that answer it and report back to that record.
 */
function wireShelter(running: NonNullable<Work["running"]>): Pick<SkillContext, "shelterExitRequested" | "shelterBegunByDay" | "shelterPhase"> {
  if (running.step.skill !== "dig_shelter" && running.step.skill !== "sleep") return {};
  let exitRequested = false;
  running.requestShelterExit = (requested) => { exitRequested = requested; };
  return {
    shelterExitRequested: () => exitRequested,
    shelterBegunByDay: (byDay) => { running.shelterBegunByDay = byDay; },
    shelterPhase: (on) => { running.shelterPhase = on; },
  };
}

/**
 * Puts the running step on the body: no action but a memory note is sent once the bot has died during the step, and
 * every action is told to both watches and timed. The returned release clears only what is still this step's: a newer
 * step may have replaced it while this one unwound.
 */
function wireBody(body: Body, death: DeathWatch, gain: GainWatch, actions: ActionTime[]): () => void {
  const gate: NonNullable<Body["beforeSubmit"]> = (tool) => MEMORY_TOOLS.has(tool) ? Promise.resolve(false) : death.check();
  const report: NonNullable<Body["onAction"]> = (tool, input, ms, outcome) => {
    gain.alive();
    death.actionEnded(outcome);
    if (!MEMORY_TOOLS.has(tool)) actions.push({ tool, input, ms, ended: monotonicNow() });
  };
  body.beforeSubmit = gate;
  body.onAction = report;
  return () => {
    if (body.beforeSubmit === gate) body.beforeSubmit = null;
    if (body.onAction === report) body.onAction = null;
  };
}

export class StepRunner {
  private readonly lives = new WeakMap<StepRun, number>();
  private readonly hostileInterruptions = new HostileInterruptions(monotonicNow);
  private readonly visits = new ClaimVisits();

  constructor(private readonly host: StepRunnerHost) {}

  /** A status the step reads is recorded under the stance in force (record only: no policy set, no read of its own). */
  private recordReading(snapshot: BotSnapshot): BotSnapshot {
    this.host.memory.notePosition(snapshot.position, snapshot.dimension, monotonicNow(), snapshot.lastDeath?.observedAt, snapshot.health);
    this.host.combatStance?.view(snapshot);
    return snapshot;
  }

  /** Runs the step the model chose under a no-gain watch, timing it and the runtime actions and phases it went through. */
  async runChosenStep(work: Work, decision: StepDecision, snapshot: BotSnapshot): Promise<StepRun> {
    const { options, body } = this.host;
    const label = describeStep(decision.step);
    options.log(`step ${work.taken} for ${JSON.stringify(work.objective.text)}: ${label}${decision.thought === "" ? "" : ` (${decision.thought})`}`);
    const controller = new AbortController();
    work.step = controller;
    const running: NonNullable<Work["running"]> = { step: decision.step, controller };
    const shelter = wireShelter(running);
    work.running = running;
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
    const fresh = await options.runtime.status().then((current) => this.recordReading(current), () => null);
    const baseline = fresh === null ? snapshot.lastDeath : fresh.lastDeath;
    const life = this.host.memory.stay.life;
    const death = watchDeath({ baseline, controller, status: () => options.runtime.status().then((current) => this.recordReading(current)), log: options.log });
    const gain = watchGain(decision.step, snapshot, controller, { runtime: options.runtime, log: options.log, ...(options.noGain ?? { minutes: NO_GAIN_MINUTES, sampleMs: GAIN_SAMPLE_MS }), onSnapshot: [death.sample, (s) => this.host.observe?.(s), (s) => this.recordReading(s)] });
    const releaseBody = wireBody(body, death, gain, actions);
    const phases: ActivityPhase[] = [];
    const choice = "caves" in decision.step ? decision.step.caves : undefined;
    const evidence = createCaveEvidence(choice === "accept");
    let sealed = false;
    let result: SkillResult;
    let after: BotSnapshot | null = null;
    const context = this.stepContext(work, controller, gain, started, phases, choice, (receipt) => {
      if (!sealed) evidence.record(receipt);
    });
    Object.assign(context, shelter);
    try {
      const canStart = work.situation?.canStart;
      if (work.situation !== null) delete work.situation.canStart;
      result = canStart?.(fresh, true) === false ? { status: "stopped" } : await runStep(decision.step, context);
      after = await options.runtime.status().then((current) => this.recordReading(current), () => null);
      if (!context.signal.aborted && death.died() === null && result.status !== "stopped" && after !== null
        && after.lastDeath?.observedAt === baseline?.observedAt) {
        await this.checkVisit(context, after);
        // The visit's own awaits (a sign read, a model call, a placement) can change the snapshot: read it again once.
        after = await options.runtime.status().then((current) => this.recordReading(current), () => after);
      }
    } catch (error) {
      result = { status: "failed", detail: error instanceof Error ? error.message : String(error) };
    } finally {
      delete running.requestShelterExit;
      delete running.shelterBegunByDay;
      gain.stop();
      // Cleared only while they are still this step's: a newer step may have replaced them while this one unwound.
      if (work.step === controller) work.step = null;
      if (work.running?.controller === controller) work.running = null;
      releaseBody();
    }
    await death.settled();
    sealed = true;
    // The end of a pile trip is kept now, where the death is joined: no wait for the step's record (`FailedSteps.endPileTrip`).
    if (decision.step.skill === "recover_items") this.host.failedSteps.endPileTrip(result, death.died() !== null);
    const caves = evidence.snapshot();
    const run = { label, result, started, actions, phases, after, stalled: gain.stalled(), died: death.died(),
      ...(caves !== undefined && { caves: Object.freeze(caves) }) };
    this.lives.set(run, life);
    return run;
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
  private stepContext(work: Work, controller: AbortController, gain: GainWatch, started: number, phases: ActivityPhase[], choice: "avoid" | "accept" | undefined, onCollectEvidence: (result: unknown) => void): SkillContext {
    const { options, body, memory } = this.host;
    const { persona, runtime } = options;
    const { requester } = work.objective;
    return {
      combatStance: this.host.combatStance,
      pileTrips: this.host.failedSteps,
      runtime,
      body,
      cavePolicy: resolveCavePolicy(persona.boldness, choice),
      accepted: choice === "accept",
      onCollectEvidence,
      signal: AbortSignal.any([controller.signal, this.host.runSignal()]),
      requester: requester ?? undefined,
      self: persona.username,
      style: persona.style,
      lightBlock: persona.settings.light.block,
      homeLightStale: () => memory.markHomeLightStale(),
      noFreeCellKept: (chests) => memory.noFreeCellKept(chests),
      signLines: async (input, signal) => {
        try { return await options.mind.signLines({ ...input, persona }, signal); }
        catch { return []; }
      },
      remember: (place) => memory.learnPlace(place),
      ownHouse: () => memory.houseToImprove(),
      ownHouses: () => ownHousesOf(memory.places, memory.home),
      home: () => memory.home,
      setHome: (home) => memory.setHome(home),
      farms: memory.farms,
      nearMinutes: (farm) => memory.nearMinutes(farm),
      rememberFarm: (farm) => memory.learnFarm(farm),
      rememberShelter: (hole) => memory.rememberShelter(hole),
      soil: this.host.soil,
      building: memory.building,
      areas: memory.areas,
      levelSites: work.levelSites,
      toolsLost: work.toolsLost,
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
      ...(requester !== null && { progress: (fact: string) => {
        gain.alive();
        this.host.progress(work, fact);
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
    const ended = monotonicNow();
    const endedAt = new Date().toISOString();
    const ms = Math.round(ended - started);
    const { activity, spans, carried, position, room } = await this.host.facts.activityOf(decision.step, run.actions, snapshot, started, ended, run.phases, run.after);
    // A house or farm decides the purpose, except that a caring build stays caring (P4-10 D1).
    const endPurpose = ENDS.get(decision.step.skill);
    if (endPurpose !== undefined && !(work.purpose === "caring" && decision.step.skill === "build")) work.purpose = endPurpose;
    const { purpose } = work;
    // The chest fact is presence-only here (no craft read at the step's end): the need is named by its home box and the status's item.
    const homeRoom = this.host.memory.homeStoreRoom(snapshot);
    const chest = homeRoom !== null && snapshot.chestItem ? { item: snapshot.chestItem, homeChests: homeRoom.chests, craft: { status: "other" as const } } : null;
    const forCaring = room !== null && (decision.step.skill === "craft_item" || decision.step.skill === "get_items") && caringAnswer(snapshot, room, prefersRanged(snapshot), this.host.memory.hasOwnHome(), new Set(targetItems(decision.step).map(({ item }) => item)), this.host.options.persona.foodReserve, chest);
    const times = spans.map((span) => {
      const spanPurpose = OWN_PURPOSE.has(span.activity) ? span.activity : forCaring ? "caring" : purpose;
      return { ...span, ...(spanPurpose !== null && { purpose: spanPurpose }) };
    });
    for (const span of times) {
      memory.spent({ activity: span.activity, ...(span.purpose !== undefined && { purpose: span.purpose }), ended: endedAt, minutes: span.ms / 60_000 }, span.ms >= MIN_RECORDED_MS);
    }
    if (memory.activityNotesDue()) await memory.rotateActivityNotes();
    // A death ended the step: interrupted, not failed (it is not the step's fault, the same step may be sent again at once).
    // Else stopped for gaining nothing (not by an order or a "stop"): it failed, and the model is told how far it got.
    let record: StepRecord = died !== null
      ? { step: label, outcome: "interrupted", detail: died }
      : stalled !== null && result.status !== "done"
        ? { step: label, outcome: "failed", detail: stalled }
        : result.status === "stopped"
          ? { step: label, outcome: "interrupted", detail: "set aside for something more urgent, or stopped" }
          : { step: label, outcome: result.status, detail: result.detail };
    // A full inventory names what to drop, with whole counts, and spares what the work needs (live 2026-10-10/11).
    if (record.outcome === "failed" && room !== null && FULL_INVENTORY.test(record.detail)) {
      // The home's distance is from where the step ended (the dimension is the step's start: a step ends in another one only through a portal).
      const home = memory.homeStoreRoom(position === null ? undefined : { position, dimension: snapshot.dimension });
      const noFreeCell = home !== null && memory.noFreeCellKept() ? { chests: home.chests } : undefined;
      record = { ...record, detail: `${record.detail}; ${junkHint(room, this.neededFor(room, work), storeHintFor({ inventory: room.inventory, chestItem: snapshot.chestItem }, home === null ? null : { ...home, ...(noFreeCell !== undefined && { noFreeCell }) }))}` };
    }
    // A store_items that found no free cell at the home for the carried chest: kept for this home, read from the result's field (never its text).
    if (result.status === "failed" && result.noFreeCell === true) memory.keepNoFreeCell();
    work.steps.push(record);
    memory.stay.record({ ...record, objective: { text: work.objective.text, startedAt: work.start?.at ?? started },
      skill: decision.step.skill, inventoryUnchanged: carried !== null && carried === carriedOf(snapshot),
      life: this.lives.get(run) ?? memory.stay.life });
    observe(work, run.after, monotonicNow());
    if (record.outcome === "done") noteDone(work, label);
    work.carried.push(carried);
    const restarted = record.outcome === "failed" && record.detail.includes(BODY_RESTARTED);
    if (record.outcome === "failed" && !restarted) this.host.failedSteps.remember(work.objective, label, stepKey(decision.step), record.detail, carried, position, run.after === null ? null : bedtimeActive(run.after));
    options.journal?.({ kind: "step", objective: work.objective.text, requester: work.objective.requester, step: label, input: decision.step, thought: decision.thought, outcome: record.outcome, detail: record.detail, ms, activity, times, purpose, ...(run.caves !== undefined && { caves: run.caves }), ...(result.light !== undefined && { light: result.light }) });
    this.host.journalState(null);
    if (work.steps.length > STEP_MEMORY) {
      work.steps.splice(0, work.steps.length - STEP_MEMORY);
      work.carried.splice(0, work.carried.length - STEP_MEMORY);
    }
    options.log(`  -> ${record.outcome}: ${record.detail}`);
    memory.memorizeUnfinishedHouse();
    return restarted ? null : record;
  }

  /** What mining `block` gives is wanted too (game data): the fresh loot is not buried to make room (run 15 N5). */
  private async wantMinedDrops(work: Work, block: string): Promise<void> {
    work.wanted.add(block);
    for (const drop of (await this.host.options.runtime.blockDrops([block]).catch(() => ({})))[block] ?? []) work.wanted.add(drop);
  }

  /** The carried items its work needs: tools, armour, stations, foods, the unfinished house's bill and what the objective is out to get. */
  private neededFor(snapshot: Pick<BotSnapshot, "inventory" | "foods">, work: Work): Set<string> {
    const house = this.host.memory.building.unfinished;
    const houseBill = house === null ? [] : planHouse(styleOrDefault(this.host.options.persona.style), (house.kind.split(" ")[0] ?? "small") as HouseSize, house.site, house.materials ?? {}, house.shapes ?? {}, house.plainRoles ?? []).bill.map((entry) => entry.item);
    const needed = this.host.neededWork(work);
    return neededItems(snapshot, { houseBill, wanted: needed.wanted, objective: needed.objective.text, lightBlock: this.host.memory.lightBlockKept(caringWeight(this.host.options.persona)) ?? undefined });
  }
}
