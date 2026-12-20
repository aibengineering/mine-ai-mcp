// Serial situation decisions beside the work loop, with captured work and detached late answers.
import { randomUUID } from "node:crypto";
import { CAUTION_CURVE_VERSION, NIGHT_FACTOR, OVERWORLD_CAVE_DANGER, nightCautionChance } from "../../../src/world/risk-score.ts";
import { describeStep, SKILL_TRAITS } from "../actions.ts";
import type { AgentOptions } from "../agent.ts";
import type { BrainEvent, SituationLogEvent } from "../brain-log.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import { ModelUnavailable } from "../chat-model.ts";
import { same } from "../conversation/state.ts";
import type { LastDeath } from "../last-death.ts";
import type { KnownPlace, WorkDecision, WorkInput } from "../mind.ts";
import { chosenOfferedForm, matchesOfferedForm } from "./offered-form.ts";
import { modelRetryDelay } from "../model-wait.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { personaSkills } from "../persona.ts";
import type { BotSnapshot, HurtBy, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { underCover } from "../shelter/spot.ts";
import { sleepMs } from "../wall-timers.ts";
import { keepOpenSkyReport } from "./open-sky-keeper.ts";
import { checkShelterOffer } from "./shelter-ground.ts";
import { situationView, type SituationCaution, type SituationView } from "./situation-options.ts";
import { bedtimeCause, bedtimeEligible, deathCause, restsOnLand, SituationWatch, type SituationHost, type SituationInfo, type SituationKind } from "./situations.ts";
import { pushSituation, topWork } from "./stack.ts";
import type { Work } from "./work.ts";

type JournalEvidence = Pick<SituationLogEvent, "eventId" | "caution" | "offeredForms" | "home" | "noGround" | "options" | "hidden">;

export interface DecisionsHost {
  readonly options: AgentOptions;
  readonly stack: Work[];
  places(): readonly KnownPlace[];
  /** Others' sign claims at the last read (a situation is raised at once, so it reads none of its own). */
  claims(): readonly SignClaimFact[];
  /** The protected areas the shelter search keeps out of (the same the dig flow reads). */
  areas(): readonly ProtectedArea[];
  /** The attacker's relation line as the relations write it (spec D7); null without relations. */
  relationLine(partner: string): string | null;
  runSignal(): AbortSignal;
  wake(): void;
  /** Aborts the work-tier model call in flight, if any: a night or bedtime question just raised makes its answer stale. */
  stopWorkCall?(reason: Error): void;
  journal(event: BrainEvent): void;
  narrate(order: Work, line: string): void;
  /** The combat stance's view of the snapshot given; absent when the host has no stance. */
  combatStanceView?(snapshot: BotSnapshot): CombatStanceView;
  /** Whether a trip to this pile was tried from here with the same things carried (`FailedSteps.pileTried`): the respawn menu hides the offer then. */
  readonly pileTried?: (pile: LastDeath, snapshot: BotSnapshot) => boolean;
}

interface PendingDecision {
  readonly generation: number;
  readonly observedAtRaise: BotSnapshot | null;
  info: SituationInfo;
  running: Work | undefined;
  runningStep: Work["running"];
  ordinary: Work | undefined;
  order: Work | null;
  input: WorkInput;
  /** The menu as built, before any ground check: every request checks it again, so a retry reads the ground anew. */
  offered: SituationView;
  readonly controller: AbortController;
  told: boolean;
}

interface PendingStop {
  readonly situation: Work;
  readonly work: Work;
  readonly controller: AbortController;
  reading: boolean;
}

/** A `sleep` step in the shelter it dug for its bed (spec 2026-12-07-l4b-shelter-bed D5). */
function inBedShelterPhase(running: Work["running"] | undefined): boolean {
  return running?.step.skill === "sleep" && running.shelterPhase === true;
}

/** In that shelter and not asleep: the step is then treated as a running `dig_shelter`. */
function inSleepShelter(running: Work["running"], snapshot: BotSnapshot): boolean {
  return inBedShelterPhase(running) && snapshot.clock?.sleeping !== true;
}

/** The entry of the menu's hidden steps that a pick matches, by the one rule for "on the menu". */
function withheldMatch(view: SituationView, pick: unknown) {
  return view.withheld?.find(({ form }) => matchesOfferedForm(JSON.parse(form), pick));
}

/** The event objective tells the model what it is deciding, without choosing its response. */
export function objectiveText(info: SituationInfo): string {
  if (info.kind === "bedtime") return "beds work now: decide what to do until day";
  if (info.kind === "night") return "night has fallen: decide what to do until day";
  if (info.kind === "respawn") return "you died and respawned: decide what to do now";
  if (info.kind === "hit") return "someone hit you: decide what to do now";
  return `your health is low (${info.health}/20): decide what to do now`;
}

/** The situation a hurt raises (spec D7): the attacker, how it hit, the hostiles beside it and its relation line. */
function hitSituation(hurt: HurtBy, relation: string | null): SituationInfo {
  return { kind: "hit", cause: `${hurt.attacker} hit you`, raisedAt: monotonicNow(), hit: { attacker: hurt.attacker, direct: hurt.direct, kind: hurt.kind ?? null, near: hurt.near ?? [], relation } };
}

export class SituationDecisions implements SituationHost {
  readonly watch: SituationWatch;
  private readonly queue: PendingDecision[] = [];
  private active: PendingDecision | null = null;
  private generation = 0;
  private readonly waiters = new Set<() => void>();
  private readonly stops = new Set<PendingStop>();
  private readonly endings = new Map<Work, string>();
  private readonly closedWorks = new WeakSet<Work>();
  private readonly evidence = new WeakMap<SituationInfo, { readonly eventId: string; readonly caution?: SituationCaution }>();
  private lifeSeen = false;
  private deathId: string | null = null;
  private observations = 0;
  private stopped = 0;
  private latest: BotSnapshot | null = null;

  constructor(private readonly host: DecisionsHost) { this.watch = new SituationWatch(this); }
  get persona() { return this.host.options.persona; }
  get random() { return this.host.options.random ?? Math.random; }
  places(): readonly KnownPlace[] { return this.host.places(); }
  async status(): Promise<BotSnapshot> {
    const observations = this.observations;
    const snapshot = await this.host.options.runtime.status();
    if (observations === this.observations && !this.host.runSignal().aborted) this.observeLife(snapshot);
    return snapshot;
  }
  underCover(at: Position): Promise<boolean> { return underCover(this.host.options.runtime, at); }

  /** Observations never hold up the caller's work or chat handling. */
  observe(snapshot: BotSnapshot): void {
    if (this.host.runSignal().aborted) return;
    this.observations++;
    this.observeLife(snapshot);
    for (const work of [...this.host.stack]) work.situation?.canStart?.(snapshot);
    void this.watch.observe(snapshot).then(() => {
      this.finishEndings();
      for (const stop of this.stops) void this.checkStop(stop);
    }).catch((error: unknown) => this.host.options.log(`situation observation failed: ${String(error)}`));
  }
  /**
   * Each agent tick re-reads every pending stop whose step a read can stop (plan w2-a3 T2): live 2026-12-08, a hit's
   * answer waited 41 s for a land read, because the observations that drain a stop came only every 10 s (fallback poll)
   * or 30 s (gain sample) during a long step, and 5 of the 6 reads in that wait were off the ground.
   */
  poll(): Promise<void> {
    if (this.host.runSignal().aborted) return Promise.resolve();
    for (const stop of this.stops) if (this.stopCanFire(stop)) void this.checkStop(stop);
    return this.watch.poll();
  }

  /** Whether a read can stop this stop's step: a step that finishes in place or answers the night is never stopped by one (checked with no read), except a sleep another event's answer chose over. */
  private stopCanFire(stop: PendingStop): boolean {
    const step = stop.work.running?.step;
    if (step === undefined) return false;
    const traits = SKILL_TRAITS[step.skill];
    if (traits.endsForChoice === true && stop.situation !== stop.work) return true;
    return traits.finishesInPlace !== true && traits.answersNight !== true;
  }

  /** Every drained observation (fallback polls included) sets the open-sky report; its write never holds a stop back. */
  observed(snapshot: BotSnapshot): void {
    void keepOpenSkyReport(snapshot, this.watch, this.host.options.runtime, this.host.options.log);
  }

  busy(): readonly SituationKind[] {
    return [...new Set([
      ...this.queue.map(({ info }) => info.kind),
      ...(this.active === null ? [] : [this.active.info.kind]),
      ...this.host.stack.flatMap((work) => work.situation === null ? [] : [work.situation.info.kind]),
    ])];
  }

  answeringNight(): "night" | "for now" | null {
    const running = this.host.stack.at(-1)?.running;
    const step = running?.step;
    // A `sleep` answers the night only from its bed shelter: its walk to a far bed may still fail.
    if (inBedShelterPhase(running)) return "night";
    if (step === undefined || SKILL_TRAITS[step.skill].answersNight !== true) return null;
    return step.skill === "dig_shelter" && running?.shelterBegunByDay === true ? "for now" : "night";
  }

  /**
   * Any work counts: a `sleep` asked to climb out runs on under the choice that waits for it. A situation's own chosen
   * `sleep` is no reason against itself: `besides` leaves that work's run out.
   */
  sleepRunning(besides?: Work): boolean {
    return this.host.stack.some((work) => work !== besides && (work.running?.step.skill === "sleep" || work.planned?.step.skill === "sleep"));
  }

  /** A night or bedtime question is queued or being asked: no work call starts meanwhile (spec 2026-12-13-l6fix-nightfall D2). */
  questionOpen(): boolean {
    return [...this.queue, ...(this.active === null ? [] : [this.active])].some(({ info }) => info.kind === "night" || info.kind === "bedtime");
  }

  /** The kinds whose question is queued or being asked, and the kind of the choice that waits to start (spec 2026-12-13-l6fix-nightfall D1). */
  deciding(): readonly SituationKind[] {
    const waiting = this.waitingChoice()?.situation?.info.kind;
    return [...new Set([...this.queue.map(({ info }) => info.kind), ...(this.active === null ? [] : [this.active.info.kind]), ...(waiting === undefined ? [] : [waiting])])];
  }

  /** Waiters belong to decisions, never to the lifetime of a detached model request. */
  settled(): Promise<void> {
    this.finishEndings();
    if (this.active === null && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.waiters.add(resolve));
  }

  raise(info: SituationInfo, snapshot: BotSnapshot): void {
    if (this.host.runSignal().aborted || this.busy().includes(info.kind)) return;
    this.enqueue(info, snapshot);
  }

  /**
   * Hits taken from players raise one situation per attacker (spec D7): a thorns hit raises none, and an attacker whose
   * situation is queued or deciding adds nothing. One status read serves the batch; `recorded` settles the relation
   * scores first, so the attacker's line shows the hit it was given.
   */
  async raiseHits(hurts: readonly HurtBy[], recorded: Promise<unknown>): Promise<void> {
    if (this.hitsToRaise(hurts).length === 0) return;
    await recorded;
    if (this.host.runSignal().aborted) return;
    // Through `status()`, so a death this read shows ends the old life's events before any hit is raised.
    const snapshot = await this.status();
    if (this.host.runSignal().aborted || snapshot.health <= 0) return;
    for (const hurt of this.hitsToRaise(hurts)) this.enqueue(hitSituation(hurt, this.host.relationLine(hurt.attacker)), snapshot);
  }

  /** The player the running step is fighting (`fight_player`), null when it fights nobody: that fight answers their hits itself. */
  private fightTarget(): string | null {
    const step = this.host.stack.at(-1)?.running?.step;
    return step?.skill === "fight_player" ? step.player : null;
  }

  /** The hurts that raise now: a player's, one per attacker, none from an attacker already queued or deciding, nor from the one the running fight targets. */
  private hitsToRaise(hurts: readonly HurtBy[]): HurtBy[] {
    const picked: HurtBy[] = [];
    const fighting = this.fightTarget();
    for (const hurt of hurts) {
      if (hurt.kind === "thorns" || (fighting !== null && same(fighting, hurt.attacker)) || this.hitOpen(hurt.attacker) || picked.some((other) => same(other.attacker, hurt.attacker))) continue;
      picked.push(hurt);
    }
    return picked;
  }

  /** Busy for `hit` is keyed by attacker and reads the queue and the deciding request only, never the work stack (spec D7). */
  private hitOpen(attacker: string): boolean {
    const isFrom = (pending: PendingDecision) => pending.info.hit !== undefined && same(pending.info.hit.attacker, attacker);
    return this.queue.some(isFrom) || (this.active !== null && isFrom(this.active));
  }

  /** Queues one decision for a raised situation: its view and input, and the work it sets aside. */
  private enqueue(info: SituationInfo, snapshot: BotSnapshot): void {
    const running = this.host.stack.at(-1);
    const runningStep = running?.running ?? null;
    const ordinary = topWork(this.host.stack);
    const order = ordinary?.objective.requester != null ? ordinary : null;
    const combatStance = this.host.combatStanceView?.(snapshot);
    const view = this.view(info, snapshot, running, ordinary, false, combatStance);
    if (this.oneOption(info, view)) { this.skipped(info, view); return; }
    const label = runningStep === null ? null : describeStep(runningStep.step);
    const input: WorkInput = {
      persona: this.persona, objective: { text: objectiveText(info), requester: null, purpose: null }, snapshot,
      places: this.host.places(), areas: [], claims: [...this.host.claims()], steps: [], paused: this.host.stack.map((work) => work.objective),
      situation: { info, view, objective: running?.objective ?? null, running: label, deciding: true }, combatStance,
    };
    this.queue.push({ generation: ++this.generation, observedAtRaise: this.latest, info, running, runningStep, ordinary, order, input, offered: view, controller: new AbortController(), told: false });
    this.host.journal({ kind: "situation", event: "raised", situation: info.kind, text: info.cause, ...this.journalEvidence(info, view), options: view.options.map(({ label }) => label), ...(view.hidden.length > 0 ? { hidden: view.hidden } : {}), weigh: view.weigh, running: label, setAside: running === undefined ? null : { text: running.objective.text, requester: running.objective.requester } });
    if (info.kind === "night" || info.kind === "bedtime") this.host.stopWorkCall?.(new Error(`[WORK_CALL_STOPPED] a ${info.kind} question was raised`));
    this.startNext();
  }

  /** One request at a time; a detached request's completion cannot release a newer request's waiters. */
  private startNext(): void {
    if (this.active !== null) return;
    const pending = this.queue.shift();
    if (pending === undefined) {
      for (const resolve of this.waiters) resolve();
      this.waiters.clear();
      return;
    }
    this.active = pending;
    void this.decide(pending).catch((error: unknown) => this.host.options.log(`situation decision failed: ${String(error)}`)).finally(() => {
      if (!this.isCurrent(pending)) return;
      this.active = null;
      this.startNext();
    });
  }

  private isCurrent(pending: PendingDecision): boolean { return this.active?.generation === pending.generation; }

  /**
   * A night menu with carry on alone is no decision to ask the model (owner 2026-11-17, answer 2); also after the ground read withheld the dig.
   * A hit is always told: carry on is its answer, and any step is open to the model.
   */
  private oneOption(info: SituationInfo, view: SituationView): boolean {
    return info.kind !== "low_health" && info.kind !== "hit" && this.watch.nightActive() && view.options.length === 1;
  }

  private skipped(info: SituationInfo, view: SituationView): void {
    this.host.journal({ kind: "situation", event: "skipped", situation: info.kind, text: info.cause, ...this.journalEvidence(info, view), reason: "one option", hidden: view.hidden, weigh: view.weigh });
  }

  /** The menu the model reads: the one built, without the dig when the flow's own search finds no ground now. */
  private async checkGround(pending: PendingDecision, signal: AbortSignal): Promise<void> {
    const view = await checkShelterOffer(pending.offered, { runtime: this.host.options.runtime, areas: this.host.areas(), signal });
    pending.input = { ...pending.input, situation: { ...pending.input.situation!, view } };
  }

  /** A step the asked menu hid on purpose is journalled `refused` and given back to the next request with its reason. */
  private refuseWithheld(pending: PendingDecision, answer: WorkDecision): boolean {
    if (answer.kind !== "step") return false;
    const situation = pending.input.situation!;
    const withheld = withheldMatch(situation.view, answer.step);
    if (withheld === undefined) return false;
    const pick = JSON.stringify(answer.step);
    this.host.journal({ kind: "situation", event: "refused", situation: pending.info.kind, text: pending.info.cause, ...this.journalEvidence(pending.info, situation.view), choiceForm: pick, reason: withheld.text });
    pending.input = { ...pending.input, situation: { ...situation, refused: { pick, reason: withheld.text } } };
    return true;
  }

  /** The correction must be true of the menu now asked: it takes that menu's reason, and goes once the step is no longer hidden. */
  private refreshRefusal(pending: PendingDecision): void {
    const { refused, ...situation } = pending.input.situation!;
    if (refused === undefined) return;
    const withheld = withheldMatch(situation.view, JSON.parse(refused.pick));
    pending.input = { ...pending.input, situation: { ...situation, ...(withheld === undefined ? {} : { refused: { pick: refused.pick, reason: withheld.text } }) } };
  }

  /** Unavailability preserves the event; two unusable answers (a hidden pick counts as one) leave the running work alone. */
  private async decide(pending: PendingDecision): Promise<void> {
    const signal = AbortSignal.any([pending.controller.signal, this.host.runSignal()]);
    if (pending.info.kind === "bedtime" && !await this.refreshBedtime(pending)) return;
    let failures = 0;
    let unusable = 0;
    while (this.isCurrent(pending) && !signal.aborted) {
      try {
        this.refreshNight(pending);
        this.refreshChosen(pending);
        await this.checkGround(pending, signal);
        if (!this.isCurrent(pending) || signal.aborted) return;
        this.refreshRefusal(pending);
        const view = pending.input.situation!.view;
        if (view.noGround !== undefined && this.oneOption(pending.info, view)) { this.skipped(pending.info, view); return; }
        this.host.journal({ kind: "situation", event: "requested", situation: pending.info.kind, text: pending.info.cause, ...this.journalEvidence(pending.info, view), ...(view.hidden.length > 0 ? { hidden: view.hidden } : {}) });
        const answer = await this.host.options.mind.next(pending.input, signal);
        if (!this.isCurrent(pending) || signal.aborted) return;
        if (!this.refuseWithheld(pending, answer)) { await this.apply(pending, answer); return; }
        if (++unusable >= 2) { this.decided(pending, "no usable answer"); return; }
      } catch (error) {
        if (!this.isCurrent(pending) || signal.aborted) return;
        if (error instanceof ModelUnavailable) {
          const delay = modelRetryDelay(++failures, this.host.options.pollMs ?? 500, this.random);
          this.host.options.log(`situation model unavailable (${failures} times): ${error.message}`);
          await sleepMs(delay, signal).catch(() => undefined);
        } else if (++unusable >= 2) {
          this.decided(pending, "no usable answer");
          return;
        }
      }
    }
  }

  /** Rebuild queued/retried night and low-health menus without changing the captured work or draw. */
  private refreshNight(pending: PendingDecision): void {
    if (pending.info.kind !== "night" && pending.info.kind !== "low_health") return;
    const snapshot = this.latest !== pending.observedAtRaise ? this.latest ?? pending.input.snapshot : pending.input.snapshot;
    const combatStance = this.host.combatStanceView?.(snapshot);
    pending.input = { ...pending.input, snapshot, combatStance, places: this.host.places(), situation: { ...pending.input.situation!, view: this.view(pending.info, snapshot, pending.running, pending.ordinary, false, combatStance) } };
    pending.offered = pending.input.situation!.view;
  }

  /** The choice that waits: the top of the stack is a situation's work whose decided step has not started (`step-runner.ts` sets `running` before its first await). */
  private waitingChoice(): Work | undefined {
    const top = this.host.stack.at(-1);
    return top?.situation != null && top.planned !== null && top.running === null ? top : undefined;
  }

  /**
   * Before each request: a choice that waits is told to the newer decision as `chosen`, and the work the input and
   * menu describe is the one that runs, not the waiting one (a7 Design B). Once nothing waits, a `chosen` of an earlier
   * try is dropped and the captured work is described again. With neither, the input is untouched.
   */
  private refreshChosen(pending: PendingDecision): void {
    const input = pending.input.situation!;
    const waiting = this.waitingChoice();
    if (waiting === undefined && input.chosen === undefined) return;
    const real = waiting === undefined ? pending.running : this.host.stack.findLast((work) => work.running !== null);
    const runningStep = waiting === undefined ? pending.runningStep : real?.running ?? null;
    const chosen = waiting === undefined ? undefined : describeStep(waiting.planned!.step);
    const { chosen: _earlier, ...rest } = input;
    pending.input = { ...pending.input, situation: { ...rest, ...(chosen === undefined ? {} : { chosen }), objective: real?.objective ?? null, running: runningStep === null ? null : describeStep(runningStep.step), view: this.view(pending.info, pending.input.snapshot, real, pending.ordinary, false, pending.input.combatStance, chosen) } };
    pending.offered = pending.input.situation!.view;
  }

  /** A queued bedtime uses the work and menu actually present when its model slot opens. */
  private async refreshBedtime(pending: PendingDecision): Promise<boolean> {
    const snapshot = await this.status().catch(() => null);
    if (!this.isCurrent(pending) || pending.controller.signal.aborted) return false;
    if (snapshot === null || !this.bedtimeStillEligible(snapshot)) { this.ended(pending.info, "no longer eligible"); this.tell(pending, "no longer eligible"); return false; }
    const info = { ...pending.info, cause: bedtimeCause(snapshot) };
    this.evidence.set(info, this.evidence.get(pending.info)!);
    pending.info = info;
    pending.running = this.host.stack.at(-1); pending.runningStep = pending.running?.running ?? null;
    pending.ordinary = topWork(this.host.stack); pending.order = pending.ordinary?.objective.requester != null ? pending.ordinary : null;
    const combatStance = this.host.combatStanceView?.(snapshot);
    pending.input = { ...pending.input, snapshot, combatStance, places: this.host.places(), paused: this.host.stack.map((work) => work.objective), situation: { info: pending.info, view: this.view(pending.info, snapshot, pending.running, pending.ordinary, false, combatStance), objective: pending.running?.objective ?? null, running: pending.runningStep === null ? null : describeStep(pending.runningStep.step), deciding: true } };
    pending.offered = pending.input.situation!.view;
    return true;
  }

  /** Eligible by the status just read and by the newest observation. */
  private bedtimeStillEligible(snapshot: BotSnapshot, besides?: Work): boolean {
    const sleeping = this.sleepRunning(besides);
    return bedtimeEligible(snapshot, this.persona, sleeping) && bedtimeEligible(this.latest ?? snapshot, this.persona, sleeping);
  }

  /** Snapshot, life and order fences also serve the final skill-dispatch guard of `chosen`, the pushed bedtime work. */
  private validBedtime(pending: PendingDecision, snapshot: BotSnapshot | null, chosen?: Work): boolean {
    return snapshot !== null && this.bedtimeStillEligible(snapshot, chosen) && !pending.controller.signal.aborted && !this.host.runSignal().aborted && topWork(this.host.stack) === pending.ordinary && snapshot.lastDeath?.observedAt === pending.input.snapshot.lastDeath?.observedAt;
  }

  private async apply(pending: PendingDecision, answer: WorkDecision): Promise<void> {
    if (pending.info.kind === "bedtime") {
      const snapshot = await this.status().catch(() => null);
      if (!this.isCurrent(pending) || pending.controller.signal.aborted) return;
      if (!this.validBedtime(pending, snapshot)) { this.ended(pending.info, "no longer eligible"); this.tell(pending, "no longer eligible"); return; }
    }
    if (answer.kind !== "step") { this.decided(pending, "carried on", '{"done":"carry on"}'); if (pending.info.kind === "bedtime") this.ended(pending.info, "carried on"); return; }
    if (topWork(this.host.stack) !== pending.ordinary) {
      this.ended(pending.info, "the work changed");
      this.tell(pending, "the work changed");
      return;
    }
    const offered = pending.input.situation!.view.options.map(({ form }) => form);
    this.decided(pending, describeStep(answer.step), chosenOfferedForm(offered, answer.step));
    // A pick of go back while its trip runs keeps that step: it is neither stopped nor begun again (its walk would be lost).
    // Not when an older choice waits (the pick replaces it) or the step is already stopping (it must not be kept).
    const running = topWork(this.host.stack)?.running;
    if (running?.step.skill === "recover_items" && answer.step.skill === "recover_items" && !running.controller.signal.aborted && this.waitingChoice() === undefined) return;
    // Before the push: pushing sets every planned step below aside, the older choice's too, and its journal line names that step.
    const older = this.waitingChoice();
    const handedOver = older === undefined ? [] : this.replaceChoice(older, `the ${pending.info.kind} choice`, pending.input.snapshot);
    const situation = pushSituation(this.host.stack, { info: pending.info, order: pending.order, told: pending.told }, pending.input.objective.text, answer);
    const stopped = this.stopped;
    if (pending.info.kind === "bedtime") situation.situation!.canStart = (snapshot, dispatch = false) => {
      const valid = stopped === this.stopped && this.host.stack.includes(situation) && (!dispatch || this.host.stack.at(-1) === situation) && !this.endings.has(situation) && situation.step?.signal.aborted !== true && this.validBedtime(pending, snapshot, situation);
      if (!valid) { situation.planned = null; this.end("bedtime", "no longer eligible", snapshot ?? pending.input.snapshot); }
      return valid;
    };
    const controller = pending.info.kind === "bedtime"
      ? pending.running !== undefined && this.host.stack.includes(pending.running) ? pending.running.running?.controller : undefined
      : pending.runningStep?.controller;
    for (const toStop of new Set(controller === undefined ? handedOver : [...handedOver, controller])) this.stopAtSafePoint(situation, toStop);
    this.host.wake();
  }

  /** The older waiting choice gives way to the newer answer: its stops pass to the newer event, bedtime (a3: a newer situation discards stale work) ends, every other kind stays and asks again. */
  private replaceChoice(older: Work, by: string, snapshot: BotSnapshot): AbortController[] {
    const handedOver = [...this.stops].filter((stop) => stop.situation === older).map((stop) => stop.controller);
    this.dropStops(older);
    this.dropChoice(older, by);
    if (older.situation!.info.kind === "bedtime") this.end("bedtime", `replaced by ${by}`, snapshot);
    return handedOver;
  }

  /** A choice that never started is journalled `dropped` with the step it was, then no longer waits. */
  private dropChoice(work: Work, by: string): void {
    const { info } = work.situation!;
    this.host.journal({ kind: "situation", event: "dropped", situation: info.kind, text: info.cause, eventId: this.evidence.get(info)?.eventId, answer: describeStep(work.planned!.step), detail: `replaced by ${by}` });
    work.planned = null;
    delete work.situation!.canStart;
  }

  /** A player's order replaces a waiting choice of every kind but bedtime; a waiting bedtime ends by its own fence at the next observation (a3). */
  dropWaitingChoice(by: string): void {
    const waiting = this.waitingChoice();
    if (waiting !== undefined && waiting.situation!.info.kind !== "bedtime") this.dropChoice(waiting, by);
  }

  /** A stop belongs to its event and exact step, never to a later replacement. */
  private stopAtSafePoint(situation: Work, controller: AbortController): void {
    const work = this.host.stack.find((entry) => entry.running?.controller === controller);
    if (work === undefined) return;
    const stop = { situation, work, controller, reading: false };
    this.stops.add(stop);
    void this.checkStop(stop);
  }

  private ownsStop(stop: PendingStop): boolean {
    return this.stops.has(stop) && this.host.stack.includes(stop.situation) &&
      this.host.stack.includes(stop.work) && stop.work.running?.controller === stop.controller;
  }

  /** Each attempt reads safety anew; failed transport leaves the stop for the next tick or observation. */
  private async checkStop(stop: PendingStop): Promise<void> {
    if (!this.ownsStop(stop)) { this.stops.delete(stop); return; }
    if (stop.reading) return;
    stop.reading = true;
    try {
      const snapshot = await this.host.options.runtime.status();
      if (!this.ownsStop(stop)) { this.stops.delete(stop); return; }
      const traits = SKILL_TRAITS[stop.work.running!.step.skill];
      // A step another event's answer chose ends a sleep (a7 Design C); the sleep's own event (`day came`) never cuts it.
      const chosenOver = traits.endsForChoice === true && stop.situation !== stop.work;
      // A bed take-back runs to its answer: another situation's choice waits for it (spec 2026-12-07-l4b-bed-take-back, O7); reflexes do not come through here.
      if (chosenOver && snapshot.clock?.takingBackBed === true) return;
      if (stop.situation.situation?.canStart?.(snapshot) === false) return;
      // A cooperative exit needs no safe point: the shelter climbs out itself. Its own event (`day came`) asks nothing.
      if (inSleepShelter(stop.work.running, snapshot)) {
        if (stop.situation !== stop.work) stop.work.running!.requestShelterExit?.(true);
        return;
      }
      if (snapshot.clock?.sleeping === true ? !chosenOver : !restsOnLand(snapshot)) return;
      if (traits.finishesInPlace === true && !chosenOver) return;
      if (stop.situation.situation?.info.kind === "bedtime" && stop.work.running?.step.skill === "dig_shelter") { stop.work.running.requestShelterExit?.(true); return; }
      if (traits.answersNight === true) return;
      this.stops.delete(stop);
      stop.controller.abort();
    } catch { /* The next tick or observation retries the fresh read. */ }
    finally { stop.reading = false; }
  }

  private decided(pending: PendingDecision, answer: string, choiceForm: string | null = null): void {
    const context = pending.input.situation!;
    this.host.journal({ kind: "situation", event: "decided", situation: pending.info.kind, text: pending.info.cause, ...this.journalEvidence(pending.info, context.view), choiceForm, answer, latencyMs: Math.round(monotonicNow() - pending.info.raisedAt), ...(pending.info.kind === "bedtime" ? { options: context.view.options.map(({ label }) => label), hidden: context.view.hidden, weigh: context.view.weigh, running: context.running, setAside: context.objective === null ? null : { text: context.objective.text, requester: context.objective.requester } } : {}) });
    this.tell(pending, answer === "no usable answer" ? "carried on" : answer);
    if (pending.info.kind === "bedtime" && answer === "no usable answer") this.ended(pending.info, answer);
  }
  private ended(info: SituationInfo, detail: string): void {
    this.host.journal({ kind: "situation", event: "ended", situation: info.kind, text: info.cause, eventId: this.evidence.get(info)?.eventId, detail });
  }

  /** A requester hears one answer or detachment detail for each captured decision. */
  private tell(state: { readonly order: Work | null; told: boolean }, line: string): void {
    if (state.told) return;
    state.told = true;
    if (state.order !== null) this.host.narrate(state.order, line);
  }

  /** Watch endings detach decisions immediately; pushed events leave after their exact step returns. */
  end(kind: SituationKind, detail: string, _snapshot: BotSnapshot): void {
    this.dropDecisions((pending) => pending.info.kind === kind, detail);
    // Every pushed event of the kind ends: several hits from different attackers can be on the stack at once.
    for (const work of this.host.stack) if (work.situation?.info.kind === kind) this.endWork(work, detail);
    this.finishEndings();
  }

  /** Marks one pushed event as ending: its stops are dropped, and a running step stops at its safe point unless the detail is a heal. */
  private endWork(work: Work, detail: string): void {
    if (this.endings.has(work)) return;
    this.dropStops(work);
    this.endings.set(work, detail);
    if (work.running !== null && !detail.startsWith("health back")) this.stopAtSafePoint(work, work.running.controller);
  }

  /** No model call or old-life queued decision may survive a death, even before respawn is reported. */
  private observeLife(snapshot: BotSnapshot): void {
    this.latest = snapshot;
    const id = snapshot.lastDeath?.observedAt;
    const died = snapshot.health <= 0 || (this.lifeSeen && id !== undefined && id !== this.deathId);
    this.lifeSeen = true;
    if (id !== undefined) this.deathId = id;
    if (!died) return;
    this.dropDecisions(() => true, "died");
    for (const work of [...this.host.stack]) {
      const kind = work.situation?.info.kind;
      if (kind !== undefined) this.end(kind, kind === "respawn" ? "died again" : "died", snapshot);
    }
  }

  private dropStops(work: Work): void {
    for (const stop of this.stops) if (stop.situation === work) { if (stop.work.running?.controller === stop.controller) stop.work.running.requestShelterExit?.(false); this.stops.delete(stop); }
  }

  /** Completion is checked at observations and before the next work-loop decision. */
  private finishEndings(): void {
    for (const [work, detail] of this.endings) {
      if (work.running !== null) continue;
      const index = this.host.stack.indexOf(work);
      if (index >= 0) this.host.stack.splice(index, 1);
      this.closed(work, detail);
      this.host.wake();
    }
  }

  private dropDecisions(ends: (pending: PendingDecision) => boolean, detail: string): void {
    const dropped = this.queue.filter(ends);
    for (const pending of dropped) this.queue.splice(this.queue.indexOf(pending), 1);
    if (this.active !== null && ends(this.active)) { dropped.push(this.active); this.active = null; }
    for (const pending of dropped) { pending.controller.abort(); this.ended(pending.info, detail); this.tell(pending, detail); }
    this.startNext();
  }

  /** A stop also invalidates held cover and status reads, before they can raise another event. */
  stopFor(speaker: string | null): void {
    this.stopped++;
    for (const stop of this.stops) if (stop.work.running?.controller === stop.controller) stop.work.running.requestShelterExit?.(false);
    this.observations++;
    this.watch.invalidate();
    this.stops.clear();
    this.dropDecisions(() => true, speaker === null ? "stopped" : `stopped by ${speaker}`);
  }

  /** The lifecycle owner calls this when a pushed event leaves the stack. */
  closed(work: Work, detail: string): void {
    if (work.situation === null || this.closedWorks.has(work)) return;
    this.closedWorks.add(work);
    this.endings.delete(work);
    this.dropStops(work);
    this.ended(work.situation.info, detail);
    this.tell(work.situation, detail);
  }

  async laterInput(work: Work, snapshot: BotSnapshot): Promise<WorkInput["situation"]> {
    if (work.situation === null) return undefined;
    const below = this.host.stack.slice(0, this.host.stack.indexOf(work));
    const running = below.at(-1);
    const offered = this.view(work.situation.info, snapshot, running, topWork(this.host.stack), true, this.host.combatStanceView?.(snapshot));
    const view = await checkShelterOffer(offered, { runtime: this.host.options.runtime, areas: this.host.areas(), signal: this.host.runSignal() });
    return { info: this.newestInfo(work.situation.info, snapshot), view, objective: running?.objective ?? null, running: null, deciding: false };
  }

  /** A respawn's cause is read again from the newest snapshot: its pile may have changed since the raise (spec D4); the arrival stays as it was at the raise. */
  private newestInfo(info: SituationInfo, snapshot: BotSnapshot): SituationInfo {
    if (info.kind !== "respawn" || info.death === undefined) return info;
    const fresh = snapshot.lastDeath;
    const death = fresh != null && fresh.observedAt === info.death.observedAt ? fresh : info.death;
    return { ...info, cause: deathCause(death, snapshot, this.watch.nightActive(), this.host.places(), info.arrival) };
  }

  private view(info: SituationInfo, snapshot: BotSnapshot, running: Work | undefined, ordinary: Work | undefined, pushed: boolean, combatStance: CombatStanceView | undefined, chosen?: string) {
    return situationView({ info, snapshot, places: this.host.places(), objective: running?.objective ?? null, ordinary: ordinary?.objective ?? null, boldness: this.persona.boldness, skills: personaSkills(this.persona), pushed, deaths: this.watch.deaths(), night: this.watch.nightActive(), timeOfDay: snapshot.clock?.timeOfDay ?? null, combatStance, sheltering: running?.running?.step.skill === "dig_shelter" || inBedShelterPhase(running?.running), bedShelter: inBedShelterPhase(running?.running), recovering: running?.running?.step.skill === "recover_items",...(chosen === undefined ? {} : { chosen }), ...(this.host.pileTried === undefined ? {} : { pileTried: this.host.pileTried }), ...this.eventEvidence(info, snapshot) });
  }

  /** The event owns one draw, including skipped events; fresh menu facts never reroll it. */
  private eventEvidence(info: SituationInfo, snapshot: BotSnapshot) {
    const stored = this.evidence.get(info);
    if (stored !== undefined) return stored;
    const eventId = `risk-curve/v1/${this.persona.id}/${this.deathId ?? "startup"}/${info.kind}/${info.raisedAt}/${randomUUID()}`;
    const boldness = this.persona.boldness;
    const exposure = snapshot.combat?.exposure ?? null;
    const chance = nightCautionChance(boldness, exposure ?? 1);
    const draw = info.kind === "night" ? this.random() : null;
    const entry = { eventId, ...(draw === null ? {} : { caution: Object.freeze({ curveVersion: CAUTION_CURVE_VERSION, danger: OVERWORLD_CAVE_DANGER, factor: NIGHT_FACTOR, chance, draw, playSafe: draw < chance, boldness, exposure }) }) };
    this.evidence.set(info, entry);
    return entry;
  }

  /** Journal exact menu forms beside evidence without adding another opportunity on later calls. */
  private journalEvidence(info: SituationInfo, view: SituationView): JournalEvidence {
    const asked = view.noGround === undefined ? {} : { noGround: view.noGround, options: view.options.map(({ label }) => label), hidden: view.hidden };
    return { ...this.evidence.get(info), offeredForms: view.options.map(({ form }) => form), home: view.home, ...asked };
  }
}
