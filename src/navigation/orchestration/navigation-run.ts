/**
 * Resolve a goal against observed footing, plan or reuse a route, execute it,
 * and repeat from the observed result. Search and failed-edge identities
 * let the run distinguish a useful retry from a repeated question.
 * The world subscription invalidates only the committed route's dependencies.
 * Cleanup releases controls, the subscription and plan-ahead work before
 * evidence measures the resources left behind.
 */
import { CHANGE_COUNTER, type Counters } from "./run-counters.js";
import { executeWorldEffect } from "../execution/world-effect.js";
import { pinReleaseTicks } from "../execution/confirmation-deadline.js";
import { OpenedPassages } from "../execution/opened-passages.js";
import { RouteExecutor, type StepDecision } from "../execution/route-executor.js";
import type { PlanningNode } from "../goals/goal.js";
import { priceExcavation } from "../movements/excavation.js";

import {
  airMatcher,
  type PlannedStep,
  type PredictedWorldEffect,
  type RoutePlan,
  stateMatcher,
} from "../movements/movement.js";
import { ESCAPE_RELAXED_RULES, RELAXED_FALL_DAMAGE, RelaxedRulesUsed, isShutInByEscapableRefusals, relaxedForEscape } from "./escape-policy.js";

import type { MovementPolicy, PolicyDecision, ScaffoldSelection } from "../movements/policy.js";
import { EMPTY_OVERLAY_IDENTITY, OverlayInterner, PlanningOverlay } from "../search/planning-overlay.js";
import { monotonicNow } from "../../utils/monotonic-clock.js";
import { IncrementalSearch } from "../search/search.js";
import { startsDiving } from "../search/start-water.js";
import type { DarkStepPrice, StepField } from "../step-field.js";
import { forRun, type RunTelemetry } from "../telemetry/index.js";
import { navigationFeet } from "../world/block-geometry.js";
import { overheadPinningCell } from "../world/overhead-pin.js";
import { isSurfaceBobbing } from "./surface-bobbing.js";
import { ArrivalRepeat } from "./arrival-repeat.js";
import { describeAbort } from "./describe-abort.js";
import { provenEndpoints } from "./endpoint-proof.js";
import { PlanningStall } from "./planning-stall.js";
import { searchFinishedEvent } from "./search-events.js";
import { awaitLanding } from "./landing-wait.js";
import {
  blockKey,
  blockLabel,
  blockPosition,
  samePosition,
  type BlockPosition,
  type NavigationObservation,
  type WorldChange,
} from "../world/world.js";
import type { NavigationRequest } from "./navigator.js";
import type {
  MovementFailure,
  MovementPhase,
  NavigationEvidence,
  NavigationFailure,
  NavigationOutcome,
  NavigationStatus,
  SearchReason,
} from "./outcome.js";
import type { NavigationCalculationFailure, NavigationSearchSettled } from "./process-events.js";
import {
  type ActiveGoal,
  type SearchAnswer,
  type SearchCalculation,
  type SearchInterruption,
  type SearchObservation,
} from "./search-answers.js";
import { censusingPolicy, UnharvestableCensus } from "./unharvestable-census.js";
import { inSection, markPhase } from "../../diagnostics/freeze-watch.js";
import type { NavigationRunDependencies, RunContext } from "./navigation-run-context.js";
import { describeError } from "./describe-error.js";
import { createTurnYield } from "../../utils/turn-yield.js";
export type { NavigationRunDependencies, RunContext } from "./navigation-run-context.js";

type PlanningResult =
  | {
      readonly kind: "plan";
      /** The immutable goal this plan actually answers. */
      readonly plannedGoal: ActiveGoal;
      /** The newest goal observed when the plan was ready, used by plan-ahead. */
      readonly latestGoal: ActiveGoal;
      readonly plan: RoutePlan;
    }
  | { readonly kind: "retry"; readonly reason: SearchReason }
  | { readonly kind: "outcome"; readonly outcome: NavigationOutcome };
/**
 * A search run while the current route is walked. It starts where that route
 * ends, in the world the route leaves behind: the segment's own digs and
 * placements are applied before the search reads a cell, or a segment that
 * ends inside rock it is about to dig would be searched from inside that rock
 * and find nothing, leaving the next segment to be searched standing still.
 */
interface PlanAhead {
  readonly effects: readonly PredictedWorldEffect[];
}
/**
 * How many executed routes may begin, one after another, from a cell no nearer
 * the goal than an earlier one before the run reports no progress.
 *
 * A committed segment always ends nearer the goal than it began, so a run whose
 * routes keep starting no nearer is being moved back between them: water flow,
 * knockback, a slope. Three in a row is the same evidence Baritone's stuck
 * detection reads, and it ends a loop that otherwise swam the same two cells
 * beside an unreachable drop until the caller's deadline.
 */
const STALLED_ROUTES = 3;
/** The plan-ahead search: started from the end of a partial segment while that segment is walked. */
interface PendingContinuation {
  readonly from: PlanningNode;
  /** The block the continuation places; `from.remainingScaffolds` counts this one. */
  readonly scaffold: ScaffoldSelection | null;
  readonly result: Promise<PlanningResult>;
  /** Stop the search now; `result` then settles within one slice. */
  readonly abandon: () => void;
}
/** What walking a plan reports: the same as planning, minus a plan. */
type ExecutionResult = Exclude<PlanningResult, { readonly kind: "plan" }>;
/** Ticks to wait for the world to show the ceiling gone once the break has completed. */
const PIN_RELEASE_TICKS = 40;
/** Releases one run will attempt before a ceiling that keeps coming back is reported instead. */
const PIN_RELEASE_LIMIT = 3;

const FAILED_EDGE_STEP: PolicyDecision = { kind: "prohibited", reason: "this move failed twice at this place a short while ago" };
const ALLOWED_MOVEMENT: PolicyDecision = { kind: "allowed" };

export class NavigationRun {
  readonly context: RunContext;
  readonly request: NavigationRequest;
  readonly status: (status: NavigationStatus | null) => void;
  readonly release: () => void;
  readonly #events: RunTelemetry;
  readonly #startedAt = Date.now();
  readonly #start: NavigationObservation;
  readonly #passages: OpenedPassages;
  readonly #counters: Counters = {
    searches: 0,
    searchSlices: 0,
    plans: 0,
    continuations: 0,
    replans: 0,
    movementAttempts: {},
    breaks: 0,
    placements: 0,
    activations: 0,
    expectedMutations: 0,
    conflictingMutations: 0,
    invalidatingChanges: 0,
    irrelevantChanges: 0,
  };
  /** Whether the world subscription is still installed; the one thing execute itself can leak. */
  #subscribed = false;
  /** The admission's text when the step boundary just refused the rest of the route; read by the `goal_revised` branch. */
  #boundaryRefusal: string | null = null;
  readonly #searchIdentities = new Set<string>();
  readonly #planningStall: PlanningStall;
  readonly #arrivalRepeat: ArrivalRepeat;
  readonly #movementFailures = new Set<string>();
  #pinReleases = 0;
  /** The movement failure being replanned around, until a new route commits. */
  #lastMovementFailure: MovementFailure | null = null;
  /** The nearest the goal has looked from any cell this run planned from, and how many executed routes since began no nearer. */
  #progress: { readonly revision: string; readonly best: number; stalls: number } | null = null;
  /** Whether a route was executed since progress was last judged. */
  #executed = false;
  readonly #visitedFeet = new Set<number>();
  /** What the committed route being walked depends on. */
  #routeDependencies: ReadonlySet<number> = new Set<number>();
  #routeLavaDependencies: ReadonlySet<number> = new Set<number>();
  #routeExecutor: RouteExecutor | undefined;
  readonly #terminated = new AbortController();
  /** The search running alongside the route being walked, held so settlement can stop and drain it. */
  #pending: PendingContinuation | null = null;
  #goalRevision = "unresolved";
  /**
   * The request's policy with its scaffold choice frozen at the last
   * observation. The production policy chooses its scaffold from the live
   * inventory, and one search must plan with one block, so the choice is
   * taken here, where the scaffold count is read, and held for the search.
   */
  #policy: MovementPolicy;
  #hurtingDropArmed = false;
  readonly #hurtingSegments = new Set<string>();
  readonly #hurtingDrops: { readonly blocks: number; readonly damage: number }[] = [];
  /** Whether the bot's own protected regions were opened to this run after a search found no route. */
  #ownRegionsOpened = false;
  /** The style rules set aside for this run only so that the bot can leave a pocket; the request's own policy is never changed. */
  #relaxedRules: readonly string[] = [];
  /** The relaxed rules the committed routes used in fact: the result names what the escape dug, not what it was allowed to. */
  readonly #relaxedRulesUsed = new RelaxedRulesUsed();
  constructor(dependencies: NavigationRunDependencies) {
    this.context = dependencies.context;
    this.request = dependencies.request;
    this.#policy = this.#snapshotPolicy(dependencies.request.policy);
    this.status = dependencies.status;
    this.release = dependencies.release;
    this.#events = forRun(this.context.telemetry, this.context.runId);
    this.#planningStall = new PlanningStall(this.context.now);
    this.#arrivalRepeat = new ArrivalRepeat(this.context.now);
    this.#start = this.context.bot.observe();
    this.#passages = new OpenedPassages(this.context.world, this.#start.dimension);
    this.#visitedFeet.add(blockKey(navigationFeet(this.#start.position, this.#start.stance === "supported")));
  }
  async execute(): Promise<NavigationOutcome> {
    const settled = await this.#navigateWithResources().catch((cause) => this.#internalError(cause));
    this.#events.emit({ kind: "cleanup_completed" });
    // The evidence was gathered when the outcome was decided. Its cleanup
    // record is only honest once cleanup has actually run, so it is measured
    // again here, where a non-zero count is a leak and not a snapshot.
    const pending = this.#passages.pending(this.context.bot.observe());
    const result =
      settled.kind === "completed" && pending.length > 0
        ? this.#failed({ kind: "restoration_incomplete", observation: "Arrived with an unrestored doorway." })
        : settled;
    const outcome: NavigationOutcome = {
      ...result,
      evidence: { ...result.evidence, unrestoredPassages: pending, cleanup: this.#cleanupEvidence() },
    };
    this.#events.emit({ kind: "run_settled", outcome: outcome.kind });
    return outcome;
  }
  /** Classify one live change against the route being walked. */
  #onWorldChange(change: WorldChange): void {
    // A speculative search may read thousands of blocks it never selects.
    // Only a committed route owns an execution dependency worth stopping.
    // Every selected step checks its concrete preconditions again before it
    // moves, so an old search result cannot execute stale world assumptions.
    const classification = this.context.ledger.classify(change, this.#routeDependencies, monotonicNow(), this.#routeLavaDependencies);
    this.#counters[CHANGE_COUNTER[classification]] += 1;
    this.#events.emit({ kind: "world_change", classification, change });
    this.#arrivalRepeat.worldChanged(change);
    // A conflicting change settles its own expectation in the ledger, and the
    // executor waiting on that expectation sees it there. Only an unrelated
    // change to a block the route depends on needs the executor told directly.
    if (classification === "invalidating") this.#routeExecutor?.invalidate();
  }
  #internalError(cause: unknown): NavigationOutcome {
    if (this.context.signal.aborted) return this.#stopped();
    this.#events.error(cause);
    return this.#failed({ kind: "internal_error", message: describeError(cause) });
  }
  /** The world ended or another owner will steer; release the route without waiting for its landing. */
  terminate(): void { this.#terminated.abort(); this.#routeExecutor?.terminate(); }

  /** Own setup through settlement, including partial setup and failed cleanup. */
  async #navigateWithResources(): Promise<NavigationOutcome> {
    await using resources = new AsyncDisposableStack();
    // Disposed in reverse order: stop controls, detach the world, drain the
    // speculative search, then release admission. One failed release must not
    // skip the others, and admission must stay held while a search can still run.
    resources.defer(this.release);
    // The opening of the bot's own regions lasts for this run: its action reuses the policy for other routes and checks.
    resources.defer(() => (this.context.isRevoked?.() ? undefined : this.request.policy.ownRegionEscape?.close()));
    resources.defer(() => this.status(null));
    resources.defer(() => this.#abandonPending());
    this.#events.emit({ kind: "run_started" });
    const unsubscribe = this.context.world.subscribe((change) => this.#onWorldChange(change));
    this.#subscribed = true;
    resources.defer(() => {
      unsubscribe();
      this.#subscribed = false;
    });
    resources.defer(() => this.context.bot.clearOwnedControls());
    resources.defer(() =>
      this.status({
        kind: "stopping",
        runId: this.context.runId,
        reason: this.context.signal.aborted ? describeAbort(this.context.signal.reason) : "settling",
      }),
    );
    // Await inside the scope so disposal cannot race the navigation it owns.
    return await this.#navigate();
  }
  /** What the run still holds. Counted, not asserted: a record that reports zero by construction catches nothing. */
  #cleanupEvidence(): NavigationEvidence["cleanup"] {
    return {
      listeners: this.#subscribed ? 1 : 0,
      controls: this.context.bot.ownedControlCount,
      expectations: this.context.ledger.activeCount,
    };
  }
  /** Where the bot actually stands, with no predicted edits applied. */
  #observedNode(
    observation: NavigationObservation,
    feet = navigationFeet(observation.position, observation.stance === "supported"),
  ): PlanningNode {
    const scaffold = this.#policy.scaffold;
    return {
      feet,
      // The observation counts every stack; which of them are scaffold blocks
      // depends on the item this route's policy places.
      remainingScaffolds: scaffold ? (observation.inventory.get(scaffold.itemType) ?? 0) : 0,
      overlayId: EMPTY_OVERLAY_IDENTITY,
    };
  }
  /**
   * The goal, resolved against one observation.
   *
   * A `Goal` is a question that can move — an entity goal follows its entity —
   * so before anything is judged it is frozen against the observation in hand.
   * The result is either invalid, which ends the run, or the active goal with
   * its revision recorded and the node the bot occupies for judging it.
   */
  #resolveGoal(
    observation: NavigationObservation,
    feet?: BlockPosition,
  ):
    | { readonly kind: "invalid"; readonly failure: NavigationFailure }
    | { readonly kind: "active"; readonly goal: ActiveGoal; readonly node: PlanningNode } {
    const goal = this.request.goal.resolve(observation);
    if (goal.kind === "invalid") {
      return { kind: "invalid", failure: { kind: "invalid_goal", observation: goal.observation } };
    }
    this.#goalRevision = goal.revision;
    return { kind: "active", goal, node: this.#observedNode(observation, feet) };
  }
  /**
   * The plan for where the bot actually is, reusing one already computed if it
   * was started from here.
   *
   * A route that ended anywhere other than where the continuation assumed —
   * because a movement failed, the world moved, or the goal did — leaves that
   * work useless. It is stopped rather than waited for: a speculative search
   * runs under the larger plan-ahead budget, and standing still until it
   * finishes an answer nobody wants could cost seconds. Awaiting the stopped
   * search still matters, so that one search runs at a time.
   */
  async #planFromHere(
    goal: ActiveGoal,
    node: PlanningNode,
    reason: SearchReason,
  ): Promise<PlanningResult> {
    const pending = this.#pending;
    if (pending) {
      const endedWhereAssumed =
        samePosition(pending.from.feet, node.feet) &&
        // At least as many: a stack picked up on the way does not invalidate a plan.
        node.remainingScaffolds >= pending.from.remainingScaffolds &&
        pending.scaffold?.itemType === this.#policy.scaffold?.itemType;
      if (!endedWhereAssumed) {
        this.#events.emit({
          kind: "continuation_abandoned",
          assumed: pending.from.feet,
          actual: node.feet,
          observation:
            `assumed ${pending.from.remainingScaffolds} of scaffold ${pending.scaffold?.itemType ?? "none"}, ` +
            `found ${node.remainingScaffolds} of ${this.#policy.scaffold?.itemType ?? "none"}`,
        });
        pending.abandon();
      }
      const planned = await pending.result;
      this.#pending = null;
      if (endedWhereAssumed) {
        const current = this.context.bot.observe();
        const actual = this.#observedNode(current);
        if (
          planned.kind === "plan" &&
          (current.stance === "airborne" ||
            !samePosition(pending.from.feet, actual.feet) ||
            actual.remainingScaffolds < pending.from.remainingScaffolds ||
            pending.scaffold?.itemType !== this.#policy.scaffold?.itemType)
        )
          return { kind: "retry", reason: "start_changed" };
        return planned;
      }
    }
    return this.#plan(goal, node, reason);
  }
  /** Stop the plan-ahead search, if any, and wait until it has: one search runs at a time, and none outlives its use. */
  async #abandonPending(): Promise<void> {
    const pending = this.#pending;
    if (!pending) return;
    pending.abandon();
    await pending.result.catch(() => undefined);
    if (this.#pending === pending) this.#pending = null;
  }
  /** Start the plan-ahead search from where a partial segment will end, stoppable on its own. */
  #startContinuation(goal: ActiveGoal, plan: RoutePlan): PendingContinuation {
    const control = new AbortController();
    const result = this.#plan(
      goal,
      plan.endNode,
      "segment_continuation",
      AbortSignal.any([this.context.signal, control.signal]),
      { effects: plan.steps.flatMap((step) => step.effects) },
    ).catch((cause: unknown): PlanningResult => {
      // The search can reach the arrival while the segment is still walked, and
      // the process's callback then throws the caller's abort reason (a bare
      // string). That is the run being stopped, as it is for the foreground.
      if (this.context.signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
      throw cause;
    });
    // Nothing awaits this promise while the segment is walked, and a runtime
    // exits on a rejection nobody handles. Whoever awaits it later still sees it.
    result.catch(() => undefined);
    return {
      from: plan.endNode,
      scaffold: this.#policy.scaffold,
      result,
      abandon: () => control.abort(new Error("continuation abandoned")),
    };
  }
  /**
   * The loop, in four phases.
   *
   * Observe and resolve the goal. If it is already satisfied where the bot
   * stands, the process decides whether that ends the run. If the bot is in the
   * air, land before planning. Plan, reusing the continuation searched while
   * the last segment was walked when the bot ended exactly where that search
   * assumed. Execute, and let the executor's report choose why the next search
   * happens, or settle.
   *
   * `#pending` owns the plan-ahead search for both this loop and cleanup.
   * `searchReason` says why the next search is being asked for.
   */
  async #navigate(): Promise<NavigationOutcome> {
    let searchReason: SearchReason = "initial";
    if (this.request.escape) this.#relaxStyleRules();
    const turn = createTurnYield("navigation-run navigate");
    for (let again = false; ; again = true) {
      if (again) await turn(); // not before the first look: the run takes its position hold as it starts
      if (this.context.signal.aborted) return this.#stopped();
      // Observe: one fresh look at the world, and the goal frozen against it.
      const observation = this.context.bot.observe();
      this.context.failedEdges?.noteBotAt(blockPosition(observation.position));
      this.#policy = this.#snapshotPolicy(this.request.policy);
      const resolved = this.#resolveGoal(observation);
      if (resolved.kind === "invalid") return this.#failed(resolved.failure);
      const { goal, node } = resolved;
      if (goal.isSatisfied(node, this.context.world)) {
        const arrival = await this.#resolveArrival(node, observation);
        if (arrival.kind === "outcome") return arrival.outcome;
        searchReason = arrival.reason;
        continue;
      }
      // A route needs a stance to start from; let a fall land before planning.
      const planningStall = this.#planningStall.check(observation);
      if (planningStall) return this.#failed(planningStall);
      if (observation.stance === "airborne") {
        this.status({ kind: "stabilizing", runId: this.context.runId, reason: "airborne" });
        const stable = await awaitLanding(this.context.bot, this.context.signal, { world: this.context.world });
        if (stable.kind === "stopped") return this.#stopped();
        if (stable.kind === "failed")
          return this.#failed({
            kind: "movement_failed",
            movement: { kind: "unstable", stepId: "stabilize", phase: "moving", observation: stable.observation },
          });
        continue;
      }
      const stalled = this.#judgeProgress(goal, node);
      if (stalled) return stalled;
      // Plan: reuse the segment searched while walking, if the bot ended where
      // that search assumed; otherwise search from here.
      const planning = await this.#planFromHere(goal, node, searchReason);
      if (planning.kind === "outcome") return planning.outcome;
      if (planning.kind === "retry") {
        searchReason = planning.reason;
        continue;
      }
      // Baritone plans its next segment while walking the current one, under a
      // budget several times the in-line one, precisely because a search that is
      // not holding up movement can afford to take longer. A partial segment is
      // the case that always has a next search coming and a known state to start
      // it from, so that is the one worth running early.
      this.#pending = planning.plan.complete || planning.plan.steps.some(step => step.hurtingDrop)
        ? null
        : this.#startContinuation(planning.latestGoal, planning.plan);
      // Execute: walk one immutable plan. What the executor reports decides
      // whether the loop goes round again, hands arrival to the process, or
      // settles.
      const execution = await this.#executePlan(planning.plannedGoal, planning.plan);
      if (execution.kind === "outcome") return execution.outcome;
      searchReason = execution.reason;
    }
  }
  /**
   * Whether the run is being moved back between routes; see `STALLED_ROUTES`.
   *
   * Judged where a route is about to be planned, against the goal's own
   * estimate, and only after a route was executed since the last judgement:
   * a search cancelled because the bot drifted, or replanned for a changed
   * world, has not moved the bot and is not counted.
   */
  #judgeProgress(goal: ActiveGoal, node: PlanningNode): NavigationOutcome | null {
    const executed = this.#executed;
    this.#executed = false;
    const estimate = goal.heuristic(node);
    if (this.#progress === null || this.#progress.revision !== goal.revision || estimate < this.#progress.best) {
      this.#progress = { revision: goal.revision, best: estimate, stalls: 0 };
      return null;
    }
    if (!executed) return null;
    this.#progress.stalls += 1;
    if (this.#progress.stalls < STALLED_ROUTES) return null;
    return this.#failed({
      kind: "no_progress",
      reason: "repeated_execution_checkpoint",
      observation:
        `${STALLED_ROUTES} executed routes in a row began no nearer the goal than ${this.#progress.best.toFixed(1)} ` +
        `ticks away; the last from ${node.feet.x},${node.feet.y},${node.feet.z}`,
    });
  }
  /**
   * One search from `node`, guarded against asking the same question twice.
   *
   * A search is identified by everything its answer depends on: the goal
   * revision, the feet, the world and resource revisions, and how many movement
   * failures have been recorded. Meeting an identity again means nothing has
   * changed since the last identical search, so asking again would be the run
   * going in circles.
   *
   * The identity is kept only when the search answered its own question: a
   * plan, or a terminal calculation failure handed to the process. A search
   * overtaken by the world, by a revised goal, or run speculatively as a
   * continuation, releases it, so the next honest attempt from here is not
   * mistaken for a repeat.
   */
  async #plan(
    goal: ActiveGoal,
    node: PlanningNode,
    reason: SearchReason,
    signal: AbortSignal = this.context.signal,
    ahead: PlanAhead | null = null,
  ): Promise<PlanningResult> {
    // Frozen here, before the identity is formed, and held for this search
    // alone. Entities move every tick while the overlay and the world revision
    // model blocks only, so without the fingerprint a hostile that has walked
    // two blocks would be answered as a repeat of the question it changed.
    const field = this.context.stepField?.() ?? null;
    const answer = await this.#searchWithBodyOwnership(goal, node, reason, signal, field, ahead);
    switch (answer.kind) {
      case "stopped":
        return { kind: "outcome", outcome: this.#stopped() };
      case "refused":
        if (this.context.signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
        return this.#refused(answer.goalRevision, null, answer.observation);
      case "goal_invalid":
      case "planning_stalled":
        return { kind: "outcome", outcome: this.#failed(answer.failure) };
      case "arrived":
        return this.#resolveArrival(answer.node, answer.observation);
      case "repeated":
        return {
          kind: "outcome",
          outcome: this.#failed({ kind: "no_progress", reason: "repeated_search", observation: answer.identity }),
        };
      case "start_changed":
        return { kind: "retry", reason: "start_changed" };
      case "stale":
        return { kind: "retry", reason: "world_changed" };
      case "calculation_failed":
        // Baritone's failed plan-ahead calculation is `NEXT_CALC_FAILED`, not
        // the process-facing `CALC_FAILED`. The current route keeps moving and,
        // once it ends, pathing calculates inline from the actual endpoint.
        if (ahead) {
          this.#searchIdentities.delete(answer.identity);
          return { kind: "retry", reason: "calculation_failure" };
        }
        return this.#resolveCalculationFailure(answer.failure, answer.observation);
      case "plan": {
        // Speculative calculation is not physical admission. Its endpoint may
        // no longer be occupied when the foreground comes to use this result.
        const revised = this.#goalRevisesRoute(answer.plannedGoal, answer.latestGoal, answer.plan, node);
        if (ahead || revised) this.#searchIdentities.delete(answer.identity);
        return revised ? { kind: "retry", reason: "goal_revised" } : answer;
      }
    }
  }
  async #searchWithBodyOwnership(
    goal: ActiveGoal,
    node: PlanningNode,
    reason: SearchReason,
    signal: AbortSignal,
    field: StepField | null,
    ahead: PlanAhead | null,
  ): Promise<SearchAnswer> {
    // Guarded search leaves the caller's heading and inputs alone.
    if (ahead) return this.#search(goal, node, reason, signal, field, ahead);
    const release = this.request.supportedWalkGuard ? undefined : this.context.bot.holdPosition(this.context.world);
    try {
      return await this.#search(goal, node, reason, signal, field, null);
    } finally {
      try {
        // Keep the hold through cancellation or replanning, but an admitted successor must
        // be free to establish the landing itself (P4-29 a10, 2026-11-17).
        if (this.context.bot.observe().stance === "airborne") await awaitLanding(this.context.bot, this.#terminated.signal);
      } finally {
        release?.();
      }
    }
  }
  /** Establish the actual search inputs after the position hold and prelude. */
  async #search(
    goal: ActiveGoal,
    node: PlanningNode,
    reason: SearchReason,
    signal: AbortSignal,
    field: StepField | null,
    ahead: PlanAhead | null,
  ): Promise<SearchAnswer> {
    const searchStart = this.context.bot.observe();
    let root = searchStart;
    if (!ahead) {
      if (!samePosition(node.feet, navigationFeet(searchStart.position, searchStart.stance === "supported")))
        return { kind: "start_changed" };
      this.#planningStall.begin(searchStart);
      const prelude = await this.#beforeInlineSearch(node, searchStart, signal);
      if (prelude.kind !== "continue") return prelude;
      goal = prelude.latestGoal;
      root = prelude.observation;
    }
    const dark = this.#darkPrice(node, goal.heuristic(node));
    const identity = this.#searchIdentity(goal, node, root, field, dark, ahead);
    if (this.#searchIdentities.has(identity)) return { kind: "repeated", identity };
    this.#searchIdentities.add(identity);
    const started = this.#beginSearch(goal, node, reason, field, dark, ahead, root);
    const answer = await this.#advanceSearch(started, goal, node, searchStart, signal, ahead);
    if (answer.kind === "plan" || answer.kind === "calculation_failed") return { ...answer, identity };
    if (answer.kind === "stopped" || answer.kind === "start_changed" || answer.kind === "stale")
      this.#searchIdentities.delete(identity);
    return answer;
  }
  /** Key the resolved goal and root the search uses, including support changes within one feet cell. */
  #searchIdentity(goal: ActiveGoal, node: PlanningNode, root: NavigationObservation, field: StepField | null, dark: DarkStepPrice | null, ahead: PlanAhead | null): string {
    return `${goal.revision}|${blockKey(node.feet)}|${root.worldRevision}|${root.resourceRevision}` +
      (ahead ? "" : `|pose:${root.position.x},${root.position.y},${root.position.z}:${root.stance}`) +
      `|movement-failures:${this.#movementFailures.size}|own-regions:${this.#ownRegionsOpened}|escape:${this.#relaxedRules.length}|hurt:${this.#hurtingDropArmed}|dark:${dark?.fingerprint ?? "none"}|field:${field?.fingerprint ?? "none"}`;
  }
  /**
   * This search's dark price, asked once, from the cell it starts in (the hour and the dimension are read then, never per cell). Null for a request
   * that opted out, an escape (speed first: it walks at the old prices), a dive (`startsDiving`, bounded by its air: the old prices) and a policy with
   * no light to read. A route being walked when dusk comes keeps its plan; the next search, a continuation or a replan, reads the new hour.
   */
  #darkPrice(node: PlanningNode, estimateTicks: number): DarkStepPrice | null {
    if (this.request.darkCost === false || this.request.escape || startsDiving(this.context.world, this.#policy, node.feet)) return null;
    return this.#policy.darkStepPrice?.(node.feet, estimateTicks) ?? null;
  }
  /** Advance in slices so physics runs and the live goal and position can be checked between slices. */
  async #advanceSearch(
    started: { readonly search: IncrementalSearch; readonly searchId: string; readonly census: UnharvestableCensus },
    goal: ActiveGoal,
    node: PlanningNode,
    searchStart: NavigationObservation,
    signal: AbortSignal,
    ahead: PlanAhead | null,
  ): Promise<SearchCalculation | SearchInterruption> {
    const { search, searchId, census } = started;
    for (let yieldBeforeSlice = ahead !== null; ; yieldBeforeSlice = true) {
      // The inline prelude already gave physics and cancellation a turn before
      // the first slice. Plan-ahead and later slices still yield here.
      if (yieldBeforeSlice) await new Promise<void>((resolve) => setImmediate(resolve));
      if (signal.aborted) {
        search.cancel();
        return { kind: "stopped" };
      }
      const stall = ahead ? null : this.#planningStall.check(this.context.bot.observe());
      if (stall) {
        search.cancel();
        return { kind: "planning_stalled", failure: stall };
      }
      const update = inSection("navigation search slice", () => search.advance());
      if (update.kind !== "progress") this.#events.emit(searchFinishedEvent(searchId, goal.revision, update));
      this.#counters.searchSlices += 1;
      this.#events.emit({
        kind: "search_slice",
        searchId,
        visited: update.evidence.visited,
        generated: update.evidence.generated,
        computeMs: update.evidence.computeMs,
        ...("checkpoint" in update && update.checkpoint && { checkpoint: update.checkpoint }),
      });
      if (update.kind === "cancelled") return { kind: "stopped" };
      // The goal may have moved, or been reached, while the search was thinking.
      const judged = this.#judgeSliceObservation(node, searchStart, ahead);
      if (judged.kind !== "continue") {
        search.cancel();
        return judged;
      }
      const { observation } = judged;
      if (update.kind === "progress") continue;
      if (update.kind === "stale") return { kind: "stale" };
      // The calculation is terminal now and its classification final: charged once, here, never when a speculative result is consumed.
      this.#noteSearchSettled(searchId, update.kind === "complete" ? "complete" : update.kind === "segment_ready" ? "partial" : "failed", census);
      if (update.kind === "no_path" || update.kind === "limit") {
        const after = this.#lastMovementFailure ? { after: this.#lastMovementFailure } : {};
        return {
          kind: "calculation_failed",
          observation,
          failure:
            update.kind === "no_path"
              ? { kind: "no_path", search: update.evidence, closest: update.closest, ...after }
              : { kind: "search_limit", search: update.evidence, limit: update.limit, ...after },
        };
      }
      return { kind: "plan", plan: update.plan, plannedGoal: goal, latestGoal: judged.latestGoal };
    }
  }
  /** Give cancellation and fresh world observations a turn before asking an admission for an inline proof. */
  async #beforeInlineSearch(node: PlanningNode, start: NavigationObservation, signal: AbortSignal): Promise<
    SearchObservation | Extract<SearchAnswer, { kind: "stopped" | "planning_stalled" | "refused" }>
  > {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (signal.aborted) return { kind: "stopped" };
    const observation = this.context.bot.observe();
    const stall = this.#planningStall.check(observation);
    if (stall) return { kind: "planning_stalled", failure: stall };
    const judged = this.#judgeSliceObservation(node, start, null, observation);
    if (judged.kind !== "continue") return judged;

    // A search may keep its old root through a surface bob, but the proof needs the observed feet.
    if (!samePosition(node.feet, navigationFeet(observation.position, observation.stance === "supported"))) return judged;
    const world = this.context.world;
    const endpoints = provenEndpoints({
      goal: judged.latestGoal, observation, world, policy: this.#policy,
      hasCalculationFallback: this.request.onCalculationFailure !== undefined,
    });
    if (endpoints === null) return judged;
    const refusal = this.context.routeAdmission?.()?.refuteEndpoints?.({ start: node.feet, endpoints }, world) ?? null;
    return refusal === null ? judged : { kind: "refused", observation: refusal, goalRevision: judged.latestGoal.revision };
  }
  /** Allocate and announce a search past its prelude. Its id (telemetry and `onSearchSettled`) counts over the whole run, restarts included. */
  #beginSearch(goal: ActiveGoal, node: PlanningNode, reason: SearchReason, field: StepField | null, dark: DarkStepPrice | null,
    ahead: PlanAhead | null, root: NavigationObservation) {
    const searchId = `${this.context.runId}:search:${++this.#counters.searches}`;
    const census = new UnharvestableCensus();
    if (reason === "segment_continuation" || reason === "arrival_continuation" || reason === "alternate_arrival")
      this.#counters.continuations += 1;
    else if (reason !== "initial") this.#counters.replans += 1;
    this.#events.emit({ kind: "search_started", searchId, reason, goal: goal.revision });
    let overlay = new PlanningOverlay(new OverlayInterner());
    for (const effect of ahead?.effects ?? []) overlay = overlay.apply(effect);
    const search = new IncrementalSearch({
      id: searchId,
      start: { node: { ...node, overlayId: overlay.identity }, overlay },
      goal,
      observedStart: ahead ? undefined : root,
      context: {
        world: this.context.world,
        catalogue: this.context.catalogue,
        policy: censusingPolicy(this.#policy, census),
        player: root.player,
        protectedFeet: this.#visitedFeet,
        stepField: field,
        darkPrice: dark,
      },
      // The larger budget belongs to a search that shares its time with movement.
      limits: ahead ? (this.request.continuationSearchLimits ?? this.request.searchLimits) : this.request.searchLimits,
    });
    this.status({ kind: "planning", runId: this.context.runId, goalRevision: goal.revision, searchId });
    return { search, searchId, census };
  }
  /** Tell the caller a search's terminal calculation, once. Synchronous: no wait, and nothing it returns is read. */
  #noteSearchSettled(searchId: string, kind: NavigationSearchSettled["kind"], census: UnharvestableCensus): void {
    this.request.onSearchSettled?.({ searchId, kind, unharvestable: census.counts() });
  }
  /** Tell the caller a break the server confirmed, once. Every confirmed break goes through here: route steps and the pinned body's ceiling. */
  #noteBreakConfirmed(cell: BlockPosition): void {
    this.request.onBreakConfirmed?.({ x: cell.x, y: cell.y, z: cell.z });
  }
  /**
   * Look at the body and the goal once after a search slice: the start the search assumed may have been knocked away,
   * the goal may have become invalid, or the live body may already satisfy it.
   */
  #judgeSliceObservation(
    node: PlanningNode,
    searchStart: NavigationObservation,
    ahead: PlanAhead | null,
    observation = this.context.bot.observe(),
  ): SearchObservation {
    // Holding controls cannot prevent an external impulse from moving the
    // starting body. Plan-ahead deliberately searches from a future endpoint.
    if (
      !ahead &&
      (observation.stance === "airborne" ||
        !samePosition(node.feet, navigationFeet(observation.position, observation.stance === "supported"))) &&
      !isSurfaceBobbing(searchStart, observation, this.context.world)
    )
      return { kind: "start_changed" };
    const resolved = this.#resolveGoal(observation);
    if (resolved.kind === "invalid") return { kind: "goal_invalid", failure: resolved.failure };
    // A plan-ahead search never judges the live body's arrival: the segment is still being walked, and the step that
    // completes it (or the loop head) judges the goal, in the foreground, where the arrival work may move the body.
    if (!ahead && resolved.goal.isSatisfied(resolved.node, this.context.world))
      return { kind: "arrived", node: resolved.node, observation };
    return { kind: "continue", observation, latestGoal: resolved.goal };
  }
  /** The text the caller's route admission refuses `steps` with, read afresh from the provider; null when admitted. */
  #admissionRefusal(start: BlockPosition, steps: readonly PlannedStep[]): string | null {
    return this.context.routeAdmission?.()?.check({ start, steps }, this.context.world) ?? null;
  }
  /** End the run after one refusal, leaving the body wherever it last settled. */
  #refused(goalRevision: string, planId: string | null, observation: string): ExecutionResult {
    this.#events.emit({ kind: "route_refused", planId, goalRevision, observation });
    return { kind: "outcome", outcome: this.#failed({ kind: "no_progress", reason: "route_refused", observation }) };
  }
  async #executePlan(goal: ActiveGoal, plan: RoutePlan): Promise<ExecutionResult> {
    const refusal = this.#admissionRefusal(plan.start, plan.steps);
    if (refusal !== null) return this.#refused(plan.goalRevision, plan.id, refusal);
    this.#planningStall.committed();
    this.#arrivalRepeat.reset();
    this.#counters.plans += 1;
    if (this.#relaxedRules.length > 0) this.#relaxedRulesUsed.note(plan.steps, this.request.policy, this.context.world);
    this.#lastMovementFailure = null;
    this.#executed = true;
    this.#routeDependencies = plan.dependencies;
    this.#routeLavaDependencies = plan.lavaDependencies;
    this.#events.emit({
      kind: "route_committed",
      planId: plan.id,
      steps: plan.steps.length,
      plan: { start: plan.start, end: plan.end, steps: plan.steps, complete: plan.complete },
    });
    const executor = this.#createRouteExecutor(goal, plan);
    this.#routeExecutor = executor;
    const result = await executor.execute().finally(() => {
      if (this.#routeExecutor === executor) this.#routeExecutor = undefined;
    });
    switch (result.kind) {
      case "cancelled":
        return { kind: "outcome", outcome: this.#stopped() };
      case "refused":
        return this.#refused(plan.goalRevision, plan.id, result.observation);
      case "invalidated":
        return { kind: "retry", reason: "world_changed" };
      case "goal_revised":
        // A step boundary that refused the rest of the route also returns "goal_revised" (the executor's one early stop).
        if (this.#boundaryRefusal !== null) return this.#refused(plan.goalRevision, plan.id, this.#boundaryRefusal);
        return { kind: "retry", reason: "goal_revised" };
      case "goal_satisfied": {
        const observation = this.context.bot.observe();
        return this.#resolveArrival(this.#observedNode(observation, result.arrival), observation);
      }
      case "failed": {
        this.#lastMovementFailure = result.failure;
        this.#events.emit({
          kind: "step_failed",
          stepId: result.step.id,
          movement: result.step.kind,
          observation: result.failure.observation,
        });
        const held = await this.#releaseOverheadPin(plan);
        if (held) return held;
        const repeated = this.#movementFailureRepeated(goal, result.step);
        if (repeated) this.context.failedEdges?.record(result.step.kind, result.step.from, result.step.to, blockPosition(this.context.bot.observe().position));
        return repeated
          ? {
              kind: "outcome",
              outcome: this.#failed({
                kind: "no_progress",
                reason: "repeated_movement_failure",
                observation: result.failure.observation,
                movement: result.failure,
              }),
            }
          : { kind: "retry", reason: "movement_failed" };
      }
      case "exhausted":
        return { kind: "retry", reason: result.reason };
    }
  }
  /** Bind this committed route's callbacks to the run that owns its effects and receipts. */
  #createRouteExecutor(goal: ActiveGoal, plan: RoutePlan): RouteExecutor {
    return new RouteExecutor({
      context: this.context,
      passages: this.#passages,
      allowDoors: this.#policy.allowDoors,
      hurtingDropNow: this.request.policy.hurtingDropNow,
      hurtingDropLanded: receipt => this.#noteHurtingLanding(receipt),
      ...(this.request.supportedWalkGuard && { supportedWalkGuard: this.request.supportedWalkGuard }),
      plan,
      stepStarted: (step) => this.#onStepStarted(plan, step),
      phase: (step, phase) => this.#onStepPhase(goal, plan, step, phase),
      effectConfirmed: (operation) => {
        if (operation.kind === "break") {
          this.#counters.breaks += 1;
          this.#noteBreakConfirmed(operation.position);
        } else if (operation.kind === "place") {
          this.#counters.placements += 1;
          this.request.onPlacement?.({ position: operation.placement.position, stateId: operation.placement.stateId });
        }
        else this.#counters.activations += 1;
      },
      stepCompleted: (step, arrival) => this.#onStepCompleted(goal, plan, step, arrival),
    });
  }
  #onStepStarted(plan: RoutePlan, step: PlannedStep): void {
    this.#counters.movementAttempts[step.kind] = (this.#counters.movementAttempts[step.kind] ?? 0) + 1;
    this.#events.emit({ kind: "step_started", planId: plan.id, stepId: step.id, movement: step.kind });
  }
  #onStepPhase(goal: ActiveGoal, plan: RoutePlan, step: PlannedStep, phase: MovementPhase): void {
    this.status({
      kind: "executing",
      runId: this.context.runId,
      goalRevision: goal.revision,
      routeId: plan.id,
      stepId: step.id,
      movement: step.kind,
      phase,
    });
    this.#events.emit({ kind: "step_phase", stepId: step.id, phase });
  }
  /**
   * After each step, whether the rest of the route is still worth walking.
   *
   * The goal is re-resolved where the bot actually landed. Satisfied there means
   * the route is done early. A goal that no longer accepts the route's end means
   * the remaining steps answer a stale question.
   */
  #onStepCompleted(goal: ActiveGoal, plan: RoutePlan, step: PlannedStep, arrival: BlockPosition): StepDecision {
    this.#events.emit({ kind: "step_completed", stepId: step.id, movement: step.kind });
    this.#visitedFeet.add(blockKey(arrival));
    this.context.failedEdges?.succeeded(step.kind, step.from, step.to);
    const revised = this.#resolveGoal(this.context.bot.observe(), arrival);
    if (revised.kind === "invalid") return "goal_revised";
    if (revised.goal.isSatisfied(revised.node, this.context.world)) return "goal_satisfied";
    if (this.#goalRevisesRoute(goal, revised.goal, plan, revised.node)) return "goal_revised";
    // Last: a goal that finished or revised the route settles it first, and a replanned route is judged at its own commit.
    const remaining = plan.steps.slice(plan.steps.indexOf(step) + 1);
    if (remaining.length > 0) {
      this.#boundaryRefusal = this.#admissionRefusal(arrival, remaining);
      if (this.#boundaryRefusal !== null) return "goal_revised";
    }
    return "continue";
  }
  /** A complete route promises arrival; a partial route promises useful progress. */
  #goalRevisesRoute(planned: ActiveGoal, latest: ActiveGoal, plan: RoutePlan, from: PlanningNode): boolean {
    if (planned.isSatisfied(plan.endNode, this.context.world))
      return !latest.isSatisfied(plan.endNode, this.context.world);
    // A changed target can lie behind an exploration route. Keep partial
    // movement only while its endpoint is no farther from the new goal.
    return planned.revision !== latest.revision && latest.heuristic(plan.endNode) > latest.heuristic(from);
  }
  /**
   * Record one movement failure by what was attempted and from where.
   *
   * True when this exact failure has happened before, which is the run going in
   * circles rather than making a fresh attempt.
   */
  #movementFailureRepeated(goal: ActiveGoal, step: PlannedStep): boolean {
    const failureCell = blockKey(blockPosition(this.context.bot.observe().position));
    const identity = `${goal.revision}|${step.kind}|${blockKey(step.from)}>${blockKey(step.to)}|${failureCell}`;
    if (this.#movementFailures.has(identity)) return true;
    this.#movementFailures.add(identity);
    return false;
  }
  /**
   * A step that failed with the body held under a ceiling it does not fit
   * beneath is not a step to replan: no route moves a body the server puts
   * back every tick, and the live run retried one step from one cell until
   * it was closed. Break the ceiling when the policy allows and walk the same
   * goal again; otherwise say what holds the body, so the caller stops asking.
   * See `overhead-pin.ts` for the condition.
   */
  async #releaseOverheadPin(plan: RoutePlan): Promise<ExecutionResult | null> {
    const { bot, world, signal } = this.context;
    const cell = overheadPinningCell(world, bot.observe().position);
    if (cell === null) return null;
    const block = world.blockAt(cell.x, cell.y, cell.z);
    const label = blockLabel(cell);
    const held = (why: string): ExecutionResult => {
      const observation = `The body is held under ${label}, ${why}.`;
      this.#events.emit({ kind: "pinned_body", cell, released: false, observation });
      return { kind: "outcome", outcome: this.#failed({ kind: "no_progress", reason: "pinned_body", observation }) };
    };
    if (block.kind !== "loaded") return held("which is not loaded");
    if (!this.#policy.allowDigging) return held("which this route may not dig");
    if (!block.traits.safeToBreak) return held("which is not safe to break");
    if (this.#pinReleases >= PIN_RELEASE_LIMIT) return held("which has come back each time it was broken");
    const observation = bot.observe();
    const excavation = priceExcavation({
      world, policy: this.#policy, position: cell,
      digContext: {
        submergedAtEyes: observation.stance === "swimming",
        onGround: observation.stance === "supported",
        aquaAffinity: observation.player.aquaAffinity,
        effects: observation.player.effects,
      },
    });
    if (excavation.kind === "unavailable") return held(excavation.reason);
    // A collapsing column needs its own reachable excavation. Do not release
    // a ceiling into falling blocks while the body has nowhere to move.
    if (excavation.digs.length !== 1) return held("which supports a falling column");
    const dig = excavation.digs[0]!;
    this.#pinReleases += 1;
    const token = { runId: this.context.runId, planId: plan.id, stepId: "overhead_pin", attempt: this.#pinReleases };
    bot.clearOwnedControls();
    const { result } = await executeWorldEffect({
      ...this.context,
      token,
      operation: { kind: "break", position: cell, expectedStateId: dig.stateId, toolType: dig.toolType, brings: [] },
      targets: [{ position: cell, before: stateMatcher(dig.stateId), after: airMatcher }],
      deadlineTicks: pinReleaseTicks(dig.expectedTicks),
    });
    if (signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
    if (result.kind !== "confirmed")
      return held(result.kind === "effect_failed" ? result.observation : `whose break was ${result.kind}`);
    this.#counters.breaks += 1;
    this.#noteBreakConfirmed(cell);
    const released = await this.#awaitRelease();
    if (signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
    if (!released) return held("which did not release the body");
    this.#events.emit({ kind: "pinned_body", cell, released: true, observation: `Broke ${label} to stand up.` });
    // The failed step was the hold's, not the route's; it may be tried afresh.
    this.#movementFailures.clear();
    return { kind: "retry", reason: "movement_failed" };
  }
  /** Whether the body is clear within a couple of seconds of the break completing. */
  #awaitRelease(): Promise<boolean> {
    const { bot, world, signal } = this.context;
    const clear = () => overheadPinningCell(world, bot.observe().position) === null;
    if (clear()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const resources = new DisposableStack();
      const finish = () => {
        resources.dispose();
        resolve(!signal.aborted && clear());
      };
      let ticks = 0;
      resources.defer(bot.subscribePhysicsTick(() => {
        markPhase("physicsTick: pin release");
        if (clear() || ++ticks >= PIN_RELEASE_TICKS) finish();
      }));
      signal.addEventListener("abort", finish, { once: true });
      resources.defer(() => signal.removeEventListener("abort", finish));
      const timer = setTimeout(finish, PIN_RELEASE_TICKS * 50);
      resources.defer(() => clearTimeout(timer));
      if (signal.aborted) finish();
    });
  }

  async #resolveArrival(node: PlanningNode, observation: NavigationObservation): Promise<ExecutionResult> {
    // The arrival work may move the body or change the world: no search may still be running from the old stance.
    await this.#abandonPending();
    const result = this.request.onArrival
      ? await this.request.onArrival({
          goalRevision: this.#goalRevision,
          node,
          observation,
          signal: this.context.signal,
        })
      : ({ kind: "completed" } as const);
    this.#events.emit({ kind: "goal_arrived", result: result.kind });
    if (this.context.signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
    if (result.kind !== "continue") return { kind: "outcome", outcome: { kind: "completed", evidence: this.#evidence() } };
    const repeated = this.#arrivalRepeat.note({ goalRevision: this.#goalRevision, feet: node.feet, observation });
    return repeated ? { kind: "outcome", outcome: this.#failed(repeated) } : { kind: "retry", reason: "arrival_continuation" };
  }
  async #resolveCalculationFailure(
    failure: NavigationCalculationFailure,
    observation: NavigationObservation,
  ): Promise<PlanningResult> {
    // Shut in by blocks inside a region of its own (live 2026-10-11, Theo in his house's scaffold): one more search
    // with the bot's own regions open, once per run. Other owners' regions stay forbidden.
    const escape = this.#policy.ownRegionEscape;
    const feet = navigationFeet(observation.position, observation.stance === "supported");
    if (failure.kind === "no_path" && !this.#ownRegionsOpened && escape?.inside(feet.x, feet.y, feet.z)) {
      this.#ownRegionsOpened = true;
      escape.open();
      this.#events.emit({ kind: "own_regions_opened", start: { x: feet.x, y: feet.y, z: feet.z } });
      return { kind: "retry", reason: "calculation_failure" };
    }
    if (failure.kind === "no_path" && this.#relaxedRules.length === 0 && isShutInByEscapableRefusals(failure, this.context.world, this.#policy, feet)) {
      this.#relaxStyleRules();
      return { kind: "retry", reason: "calculation_failure" };
    }
    if (!this.request.onCalculationFailure) return this.#retryHurtingDrop(failure, observation);
    const result = await this.request.onCalculationFailure({
      failure,
      observation,
      signal: this.context.signal,
    });
    this.#events.emit({ kind: "calculation_failed", failure: failure.kind, result: result.kind });
    if (this.context.signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
    return result.kind === "continue"
      ? { kind: "retry", reason: "calculation_failure" }
      : { kind: "outcome", outcome: { kind: "completed", evidence: this.#evidence() } };
  }
  /** Arm once from an unchanged physical segment, after ordinary policy and process alternatives have ended. */
  #retryHurtingDrop(failure: NavigationCalculationFailure, observation: NavigationObservation): PlanningResult {
    if (failure.kind !== "no_path") return { kind: "outcome", outcome: this.#failed(failure) };
    const snapshot = this.request.policy.hurtingDropNow?.();
    if (this.#hurtingDropArmed && snapshot) return { kind: "outcome", outcome: this.#failed({ ...failure,
      ...(failure.search.refusedDrop && { refusedDrop: failure.search.refusedDrop }),
      health: snapshot.health, criticalHealth: snapshot.criticalHealth }) };
    const key = `${blockKey(navigationFeet(observation.position, true))}|${observation.worldRevision}|${observation.resourceRevision}`;
    if (this.request.escape && snapshot?.budget != null && !this.#hurtingSegments.has(key) && (typeof this.request.hurtingDropRetry === "function" ? this.request.hurtingDropRetry() : this.request.hurtingDropRetry !== false)) {
      this.#hurtingSegments.add(key);
      this.#hurtingDropArmed = true;
      return { kind: "retry", reason: "calculation_failure" };
    }
    return { kind: "outcome", outcome: this.#failed(failure) };
  }
  /** A confirmed landing spends this segment's admission; every later search reads the new body. */
  #noteHurtingLanding(receipt: { readonly blocks: number; readonly damage: number }): void {
    this.#hurtingDrops.push(receipt);
    this.#relaxedRulesUsed.noteExecutedHurtingDrop();
    this.#hurtingDropArmed = false;
  }
  /** The request's policy as one search reads it, with the escape's relaxations applied on top. */
  #snapshotPolicy(policy: MovementPolicy): MovementPolicy {
    const failedEdges = this.context.failedEdges;
    const base = this.#relaxedRules.length > 0 ? relaxedForEscape(policy) : policy;
    const guarded = this.request.supportedWalkGuard !== undefined;
    const hurting = this.#hurtingDropArmed ? policy.hurtingDropNow?.() : undefined;
    return Object.freeze({
      ...base,
      hurtingDrop: hurting?.budget != null ? { budget: hurting.budget, rule: hurting.rule } : null,
      ...(guarded && { allowDigging: false, allowPlacing: false, allowDoors: false, allowSprinting: false, allowSwimming: false }),
      ...((guarded || failedEdges) && { decideMovement: (kind, from, to): PolicyDecision => {
        if (guarded && kind !== "walk") return { kind: "prohibited", reason: "The guarded route requires a supported walk." };
        return failedEdges?.isFailed(kind, from, to) ? FAILED_EDGE_STEP : (policy.decideMovement?.(kind, from, to) ?? ALLOWED_MOVEMENT);
      } }),
    });
  }
  /** Set the escape's rules aside for the rest of this run, saying so. */
  #relaxStyleRules(): void {
    this.#relaxedRules = ESCAPE_RELAXED_RULES.filter((rule) => rule !== RELAXED_FALL_DAMAGE);
    this.#events.emit({ kind: "escape_relaxed", relaxed: this.#relaxedRules });
  }
  #stopped(): NavigationOutcome {
    return { kind: "stopped", reason: describeAbort(this.context.signal.reason), evidence: this.#evidence() };
  }
  #failed(failure: NavigationFailure): NavigationOutcome {
    return { kind: "failed", failure, evidence: this.#evidence() };
  }
  #evidence(): NavigationEvidence {
    return {
      runId: this.context.runId,
      startedAtMs: this.#startedAt,
      settledAtMs: Date.now(),
      start: this.#start,
      final: this.context.bot.observe(),
      goalRevision: this.#goalRevision,
      escapeRelaxed: this.#relaxedRulesUsed.rules,
      ...(this.#hurtingDrops.length > 0 && { hurtingDrops: [...this.#hurtingDrops] }),
      ...this.#counters,
      movementAttempts: { ...this.#counters.movementAttempts },
      // Provisional: `execute` measures this again once cleanup has run.
      cleanup: this.#cleanupEvidence(),
      unrestoredPassages: this.#passages.pending(this.context.bot.observe()),
    };
  }
}
