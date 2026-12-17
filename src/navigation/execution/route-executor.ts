/** Execute one route with confirmed world effects and one physics-tick owner. */
import type { MovementPreparation, NavigationBot } from "../bot.js";

import { admissible, fallDamage } from "../../world/fall-damage.js";
import { DEFAULT_POLL_MS, serverTickDeadline } from "../../world/world-age.js";
import {
  type PlannedOperation,
  type PlannedStep,

  type BlockMatcher,
  airMatcher,
  stateMatcher,
} from "../movements/movement.js";
import { canReleaseOnObservedGround, safeSupportingCell, navigationFeet } from "../world/block-geometry.js";
import { type BlockPosition, type WorldView, activationGroupAt, samePosition } from "../world/world.js";
import { proposedMovementYaw, type MovementController, type MovementExecution, type MovementSnapshot } from "./movement-controller.js";
import type { AttemptToken, MutationResult } from "./mutations.js";
import { markPhase } from "../../diagnostics/freeze-watch.js";
import { executeWorldEffect } from "./world-effect.js";
import { confirmationTicks } from "./confirmation-deadline.js";

import { monotonicNow } from "../../utils/monotonic-clock.js";
import { armNoTickCancel } from "./no-tick-cancel.js";
import { SupportedPositionController } from "./supported-position-controller.js";
import { raceSignal } from "../../utils/race-signal.js";
import { awaitLanding, LANDING_WALL_MS } from "../orchestration/landing-wait.js";

import type { RouteExecutionRequest, RouteExecutionResult, WalkRefusal, MovementResult, StepResult } from "./route-execution-contract.js";
export type { RouteContext, RouteExecutionRequest, RouteExecutionResult, StepDecision } from "./route-execution-contract.js";

/** The longest the body can take to dig a break operation from its state now (0 for any other operation, an unloaded block or a bot that cannot tell). */
function longestDigTime(bot: NavigationBot, operation: PlannedOperation): number {
  return operation.kind === "break" ? (bot.longestBreakDurationMs?.(operation) ?? 0) : 0;
}

/** Track a whole activated passage or the single mutation and its falling column. */
function mutationTargets(world: WorldView, step: PlannedStep, operation: Exclude<PlannedOperation, { kind: "move" }>, position: BlockPosition, before: BlockMatcher, after: BlockMatcher) {
  const activationGroup = operation.kind === "activate"
    ? activationGroupAt(world.blockAt(position.x, position.y, position.z), position)
    : null;
  if (operation.kind === "activate" && activationGroup) return step.effects.flatMap((effect) => {
    if (effect.kind !== "activate") return [];
    return activationGroupAt(world.blockAt(effect.position.x, effect.position.y, effect.position.z), effect.position) === activationGroup
      ? [{ position: effect.position, before: stateMatcher(effect.stateId), after }]
      : [];
  });
  return [{
    position, before, after,
    ...(operation.kind === "break" && operation.brings.length > 0 && { owned: [position, ...operation.brings] }),
  }];
}




type RouteExecutionState =
  | { readonly kind: "starting_step" }
  | {
      readonly kind: "moving";
      readonly stepIndex: number;
      readonly controller: MovementController;
      readonly execution: MovementExecution;
      readonly settle: (result: MovementResult) => void;
      airborneObserved: boolean;
      hurtingDrop?: { readonly blocks: number; readonly damage: number };
    }
  | { readonly kind: "settled" };

function canHandoffToInteraction(step: PlannedStep, next: PlannedStep | undefined): boolean {
  return Boolean(
    next &&
    (step.kind === "walk" || step.kind === "sprint") &&
    step.validArrivals.length === 1 &&
    samePosition(step.validArrivals[0]!, step.to) &&
    samePosition(step.to, next.from) &&
    next.operations.some((operation) => operation.kind !== "move"),
  );
}

export class RouteExecutor {
  #state: RouteExecutionState = { kind: "starting_step" };
  #invalidated = false;
  readonly #invalidation = new AbortController();
  readonly #walkRefusal?: AbortController;
  readonly #termination = new AbortController();
  #guardedLandingStartedAt?: number;
  #latestMovementSnapshot: MovementSnapshot | null = null;
  /** The monotonic time of the last physics tick; the executor starts it so a bot that never ticks reads as silent from the start. */
  #lastTickAt = performance.now();
  readonly #invalidatedResult: Promise<{ readonly kind: "invalidated" }>;
  readonly #resolveInvalidated: () => void;

  constructor(readonly request: RouteExecutionRequest) {
    if (request.supportedWalkGuard) this.#walkRefusal = new AbortController();
    let resolveInvalidated!: () => void;
    this.#invalidatedResult = new Promise((resolve) => {
      resolveInvalidated = () => resolve({ kind: "invalidated" });
    });
    this.#resolveInvalidated = resolveInvalidated;
  }

  invalidate(): void {
    if (this.#invalidated) return;
    this.#invalidated = true;
    this.#resolveInvalidated();
    this.#invalidation.abort();
    if (this.#state.kind === "moving" && this.#canReleaseMovement(this.#movementSnapshot()))
      this.#settleMovement({ kind: "invalidated" });
  }

  /** The world ended or another owner must steer immediately, even during a committed jump. */
  terminate(): void {
    this.#termination.abort();
    this.invalidate();
    this.#settleMovement({ kind: "invalidated" });
  }

  async execute(): Promise<RouteExecutionResult> {
    using resources = new DisposableStack();
    resources.defer(this.request.context.bot.subscribePhysicsTick(() => this.#onPhysicsTick()));
    resources.use(
      armNoTickCancel({
        signal: AbortSignal.any([this.request.context.signal, this.#invalidation.signal,
          ...(this.#walkRefusal ? [this.#walkRefusal.signal] : [])]),
        lastTickAt: () => this.#lastTickAt,
        settle: () => this.#settleMovement(this.#refusal() ?? { kind: "cancelled" }),
      }),
    );
    try {
      return await this.#executeSteps();
    } catch (cause) {
      if (this.request.context.signal.aborted) return { kind: "cancelled" };
      throw cause;
    } finally {
      this.#state = { kind: "settled" };
      this.request.context.bot.clearOwnedControls();
    }
  }

  async #executeSteps(): Promise<RouteExecutionResult> {
    let arrival = this.request.plan.start;
    for (let stepIndex = 0; stepIndex < this.request.plan.steps.length; stepIndex += 1) {
      if (this.request.context.signal.aborted) return { kind: "cancelled" };
      if (this.#invalidated) return { kind: "invalidated" };
      const step = this.request.plan.steps[stepIndex]!;
      if (this.request.passages.hasOpened) {
        const restoration = await this.#restorePassages(step, stepIndex);
        if (restoration) return restoration;
      }
      this.request.stepStarted(step);
      const result = await this.#executeStep(stepIndex, step);
      if (result.kind === "failed") return { kind: "failed", step, failure: result.failure };
      if (result.kind !== "completed") return result;
      arrival = result.arrival;
      if (this.request.passages.hasOpened) {
        const restoration = await this.#restorePassages(step, stepIndex + 1);
        if (restoration) return restoration;
      }
      const next = this.request.plan.steps[stepIndex + 1];
      // The movement stays continuous until its checkpoint. An interaction
      // handoff takes ownership there and receives a neutral control state.
      if (canHandoffToInteraction(step, next)) this.request.context.bot.clearOwnedControls();
      const decision = this.request.stepCompleted(step, arrival);
      if (decision === "goal_satisfied") return { kind: "goal_satisfied", arrival };
      if (decision === "goal_revised") return { kind: "goal_revised" };
      if (!samePosition(arrival, step.to)) {
        const skipped = this.request.plan.steps[stepIndex + 1];
        if (
          skipped &&
          samePosition(skipped.from, step.to) &&
          samePosition(skipped.to, arrival) &&
          skipped.operations.every((operation) => operation.kind === "move")
        ) {
          stepIndex += 1;
          continue;
        }
        return { kind: "exhausted", arrival, reason: skipped ? "alternate_arrival" : "segment_continuation" };
      }
    }
    return { kind: "exhausted", arrival, reason: "segment_continuation" };
  }

  async #executeStep(stepIndex: number, step: PlannedStep): Promise<StepResult> {
    if (this.#walkRefusal && (step.kind !== "walk" || step.from.y !== step.to.y || step.effects.length !== 0 ||
      step.operations.length !== 1 || step.operations[0]?.kind !== "move" || step.operations[0].movement !== "walk" ||
      this.request.passages.occupiedClosed(step.from)))
      return { kind: "refused", observation: "The guarded route requires a supported walk with no world interactions." };
    for (const condition of step.preconditions) {
      if (
        !condition.expected.matches(
          this.request.context.world.blockAt(condition.position.x, condition.position.y, condition.position.z),
        )
      ) {
        this.request.context.bot.clearOwnedControls();
        return {
          kind: "failed",
          failure: {
            kind: "precondition_changed",
            stepId: step.id,
            phase: "aligning",
            observation:
              `${condition.expected.description} was not observed at ` +
              `${condition.position.x},${condition.position.y},${condition.position.z}.`,
          },
        };
      }
    }
    const token = { runId: this.request.context.runId, planId: this.request.plan.id, stepId: step.id, attempt: 1 };
    const doorway = this.request.allowDoors && !this.#walkRefusal ? this.request.passages.occupiedClosed(step.from) : null;
    if (doorway) {
      this.request.context.bot.clearOwnedControls();
      const opening = this.request.passages.openingStep(doorway, step);
      const opened = await this.#executeMutation(opening, { ...token, stepId: opening.id }, opening.operations[0]);
      if (opened) return opened;
    }
    let mutationNeedsSettlement = false;
    let mutationControlsReleased = false;
    for (const operation of step.operations) {
      if (this.request.context.signal.aborted) return { kind: "cancelled" };
      if (this.#invalidated) return { kind: "invalidated" };
      if (operation.kind === "move") {
        if (
          mutationNeedsSettlement &&
          step.kind !== "downward" &&
          this.request.context.bot.observe().stance === "airborne"
        ) {
          const stabilization = await this.#stabilize(step);
          if (stabilization) return stabilization;
        }
        const movement = await this.#executeMovement(stepIndex, step, token);
        if (movement.kind !== "failed") return movement;
        return {
          kind: "failed",
          failure: { kind: movement.preconditionChanged ? "precondition_changed" : "no_progress", stepId: step.id, phase: "moving", observation: movement.observation },
        };
      }
      if (!mutationControlsReleased) {
        this.request.context.bot.clearOwnedControls();
        mutationControlsReleased = true;
        if (this.request.context.bot.observe().stance === "airborne") {
          const stabilization = await this.#stabilize(step);
          if (stabilization) return stabilization;
        }
      }
      const mutation = await this.#executeMutation(step, token, operation);
      if (mutation) return mutation;
      mutationNeedsSettlement = true;
    }
    throw new Error(`Step ${step.id} contained no movement operation.`);
  }

  async #restorePassages(
    step: PlannedStep,
    remainingIndex: number,
  ): Promise<RouteExecutionResult | null> {
    const { bot, signal } = this.request.context;
    // A replan can still need a door opened by the previous route. Closing it
    // here would invalidate this committed plan's observed-state preconditions.
    const requiredCells = this.request.plan.steps
      .slice(remainingIndex)
      .flatMap((remaining) => remaining.preconditions.map((condition) => condition.position));
    if (!signal.aborted && !this.#invalidated) {
      const cell = this.request.passages.clearanceCell(bot.observe(), requiredCells);
      if (cell) {
        this.request.phase(step, "aligning");
        await bot.centerOnCell(cell, signal);
      }
    }
    while (!this.request.context.signal.aborted && !this.#invalidated) {
      const passage = this.request.passages.nextToClose(this.request.context.bot.observe(), requiredCells);
      if (!passage) return null;
      this.request.context.bot.clearOwnedControls();
      const closing = this.request.passages.closingStep(passage, step);
      const operation = closing.operations[0];
      const token = { runId: this.request.context.runId, planId: this.request.plan.id, stepId: closing.id, attempt: 1 };
      const result = await this.#executeMutation(closing, token, operation);
      if (result?.kind === "failed") return { kind: "failed", step: closing, failure: result.failure };
      if (result?.kind === "cancelled" || result?.kind === "invalidated") return result;
    }
    return this.request.context.signal.aborted ? { kind: "cancelled" } : { kind: "invalidated" };
  }

  async #stabilize(step: PlannedStep): Promise<StepResult | null> {
    this.request.phase(step, "aligning");
    const result = await this.request.context.bot.stabilize(this.request.context.signal);
    if (this.request.context.signal.aborted) return { kind: "cancelled" };
    if (this.#invalidated) return { kind: "invalidated" };
    return result.kind === "stable"
      ? null
      : {
          kind: "failed",
          failure: { kind: "unstable", stepId: step.id, phase: "aligning", observation: result.observation },
        };
  }

  async #executeMutation(
    step: PlannedStep,
    token: AttemptToken,
    operation: Exclude<PlannedOperation, { readonly kind: "move" }>,
  ): Promise<StepResult | null> {
    const phase = operation.kind === "break" ? "breaking" : operation.kind === "place" ? "placing" : "activating";
    this.request.phase(step, phase);
    // Sprinting into the block being dug makes Mineflayer abort the dig.
    this.request.context.bot.clearOwnedControls();
    const position = operation.kind === "place" ? operation.placement.position : operation.position;
    const before =
      operation.kind === "break"
        ? stateMatcher(operation.expectedStateId)
        : operation.kind === "place"
          ? airMatcher
          : operation.before;
    const after =
      operation.kind === "break"
        ? airMatcher
        : operation.kind === "place"
          ? stateMatcher(operation.placement.stateId)
          : operation.after;
    const world = this.request.context.world;
    const targets = mutationTargets(world, step, operation, position, before, after);
    const { bot } = this.request.context;
    const opened = operation.kind === "activate" ? this.request.passages.closedAt(position) : null;
    this.request.phase(step, "confirming");
    const { result, issued } = await executeWorldEffect({
      ...this.request.context,
      token,
      operation,
      targets,
      deadlineTicks: confirmationTicks({ expectedTicks: step.cost.expectedTicks, digMs: longestDigTime(bot, operation),
        broughtBlocks: operation.kind === "break" ? operation.brings.length : 0 }),
      invalidated: this.#invalidatedResult,
    });
    if (issued) this.request.passages.remember(opened);
    // A click that went out may have placed its block before the cut: the run's owner is told, confirmed or not (it digs what it finds).
    if (result.kind === "cancelled" && issued && operation.kind === "place") this.request.placementCutAfterClick?.(operation);
    if (result.kind === "cancelled" || result.kind === "invalidated") return result;
    const failed = { kind: operation.kind, position };
    if (result.kind === "effect_failed") {
      if (result.cause === "support") return { kind: "invalidated" };
      return {
        kind: "failed",
        failure: { kind: "operation_failed", stepId: step.id, phase, observation: result.observation, operation: failed },
      };
    }
    if (result.kind === "conflicting" || result.kind === "expired") {
      return {
        kind: "failed",
        failure: {
          kind: "operation_failed",
          stepId: step.id,
          phase: "confirming",
          observation: this.#mutationFailure(result, before.description, after.description, position),
          operation: failed,
        },
      };
    }
    this.request.effectConfirmed(operation);
    return null;
  }

  #mutationFailure(
    result: Exclude<MutationResult, { readonly kind: "confirmed" }>,
    before: string,
    after: string,
    position: BlockPosition,
  ): string {
    if (result.kind === "expired") return "Server confirmation deadline elapsed.";
    const observedBefore =
      result.change.before.kind === "loaded" ? `state ${result.change.before.stateId}` : "unloaded";
    const observedAfter = result.change.after.kind === "loaded" ? `state ${result.change.after.stateId}` : "unloaded";
    return (
      `Expected ${before} to become ${after} at ${position.x},${position.y},${position.z}; ` +
      `observed ${observedBefore} to ${observedAfter}.`
    );
  }

  async #executeMovement(stepIndex: number, step: PlannedStep, token: AttemptToken): Promise<MovementResult> {
    this.request.phase(step, "moving");
    const next = this.request.plan.steps[stepIndex + 1];
    // Preserve momentum between steps unless the next direction needs a settled handoff.
    const turnsAfterDrop =
      step.kind === "drop" &&
      next !== undefined &&
      (step.to.x - step.from.x) * (next.to.z - next.from.z) !== (step.to.z - step.from.z) * (next.to.x - next.from.x);
    const turnsInWater = step.kind === "swim" && next !== undefined &&
      (step.to.x - step.from.x !== next.to.x - next.from.x ||
       step.to.y - step.from.y !== next.to.y - next.from.y ||
       step.to.z - step.from.z !== next.to.z - next.from.z);
    const execution: MovementExecution = {
      end: next && !next.hurtingDrop && !turnsAfterDrop && !turnsInWater ? "continuous" : "settled",
      ...(this.#walkRefusal && { supportedWalkGuard: (yaw) => this.#checkWalk(this.#movementSnapshot(), yaw)?.observation ?? null }),
    };
    const { bot } = this.request.context;
    if (step.hurtingDrop) {
      bot.clearOwnedControls();
      if (this.#stoppedMovement()) return this.#stoppedMovement()!;
      const admitted = this.#admitHurtingDrop(step);
      if (this.#stoppedMovement()) return this.#stoppedMovement()!;
      if (!admitted) return this.#staleHurtingDrop();
    }
    const preparation = await this.#prepareMovement(step, token, execution);
    if (this.#stoppedMovement() || preparation?.kind !== "ready") {
      bot.clearOwnedControls();
      if (this.#walkRefusal && !this.#termination.signal.aborted && bot.observe().stance === "airborne")
        await awaitLanding(bot, this.#termination.signal);
      const stopped = this.#stoppedMovement() ?? this.#refusal();
      if (stopped) return stopped;
      return preparation && preparation.kind !== "ready"
        ? { ...preparation, ...(step.hurtingDrop && { preconditionChanged: true as const }) } : { kind: "cancelled" };
    }
    const hurtingDrop = step.hurtingDrop ? this.#admitHurtingDrop(step) : undefined;
    if (this.#stoppedMovement()) return this.#stoppedMovement()!;
    if (step.hurtingDrop && !hurtingDrop) { bot.clearOwnedControls(); return this.#staleHurtingDrop(); }
    const snapshot = this.#walkRefusal || step.hurtingDrop ? this.#refreshPreparedSnapshot() : this.#movementSnapshot();
    if (this.#stoppedMovement()) return this.#stoppedMovement()!;
    return new Promise<MovementResult>((settle) => {
      this.#state = {
        kind: "moving",
        stepIndex,
        controller: preparation.controller,
        execution,
        settle,
        airborneObserved: !snapshot.onGround,
        ...(hurtingDrop && { hurtingDrop }),
      };
      if (!this.#stopGuardedWalk(snapshot, snapshot.yaw)) bot.applyMovementControls(preparation.controller.initialControls);
    });
  }

  #admitHurtingDrop(step: PlannedStep) {
    const live = this.request.hurtingDropNow?.();
    return live && admissible(step.hurtingDrop!.blocks, live.rule, live.budget)
      ? { blocks: step.hurtingDrop!.blocks, damage: fallDamage(step.hurtingDrop!.blocks, live.rule) } : null;
  }

  #staleHurtingDrop(): MovementResult {
    return { kind: "failed", preconditionChanged: true, observation: "The escape drop is no longer admitted; replan from current health and fall attributes." };
  }

  async #prepareMovement(step: PlannedStep, token: AttemptToken, execution: MovementExecution): Promise<MovementPreparation | undefined> {
    using resources = new DisposableStack();
    const stalled = new AbortController();
    const { bot, signal } = this.request.context;
    if (step.hurtingDrop) {
      const deadline = serverTickDeadline(() => bot.worldAge?.(), Infinity, monotonicNow());
      const timer = setInterval(() => { if (deadline.passed(monotonicNow())) stalled.abort(); }, DEFAULT_POLL_MS);
      resources.defer(() => clearInterval(timer));
    }
    const prepSignal = this.#walkRefusal || step.hurtingDrop
      ? AbortSignal.any([signal, this.#invalidation.signal, stalled.signal]) : signal;
    const preparing = bot.prepareMovement(step, token, prepSignal, execution, () => this.#movementSnapshot());
    return await (this.#walkRefusal || step.hurtingDrop ? raceSignal(preparing, prepSignal).catch(cause => {
      if (stalled.signal.aborted) return { kind: "failed" as const, observation: "The server clock stopped during drop preparation; replan after it resumes." };
      if (prepSignal.aborted) return undefined;
      throw cause;
    }) : preparing);
  }

  #onPhysicsTick(): void {
    this.#lastTickAt = performance.now();
    // Effects expire even when an expected world acknowledgement never arrives.
    this.request.context.ledger.expire(monotonicNow());
    const snapshot = this.request.context.bot.movementSnapshot();
    this.#latestMovementSnapshot = snapshot;
    if (this.#state.kind !== "moving") return;
    const running = this.request.plan.steps[this.#state.stepIndex];
    markPhase(`physicsTick: ${running?.kind} ${running?.id}`);
    if (!snapshot.onGround) this.#state.airborneObserved = true;
    try {
      if (snapshot.onGround && this.#state.airborneObserved && this.#state.hurtingDrop &&
        running!.validArrivals.some(arrival => samePosition(arrival, navigationFeet(snapshot.position, true)))) {
        const receipt = this.#state.hurtingDrop;
        this.#state.hurtingDrop = undefined;
        this.request.hurtingDropLanded?.(receipt);
      }
      if (this.#stopGuardedWalk(snapshot, snapshot.yaw, false) || this.#settleStoppedMovement(snapshot)) return;
      const tick = this.#state.controller.advance(snapshot);
      if (tick.kind === "running") {
        if (this.#walkRefusal &&
          this.#stopGuardedWalk(snapshot, proposedMovementYaw(snapshot.position, tick.steeringTarget) ?? snapshot.yaw)) return;
        if (tick.steeringTarget) this.request.context.bot.applyMovementSteering(tick.steeringTarget);
        if (this.#walkRefusal && this.#stoppedMovement()) return;
        this.request.context.bot.applyMovementControls(tick.controls);
        return;
      }
      if (tick.kind === "arrived") {
        this.#settleMovement({ kind: "completed", arrival: tick.arrival });
        return;
      }
      const step = this.request.plan.steps[this.#state.stepIndex]!;
      this.#settleMovement({ kind: "failed", observation: this.request.context.bot.describeMovementFailure(step) });
    } catch (cause) {
      this.#settleMovement({ kind: "failed", observation: cause instanceof Error ? cause.message : String(cause) });
    }
  }

  #stoppedMovement(): { kind: "cancelled" | "invalidated" } | null {
    if (this.request.context.signal.aborted) return { kind: "cancelled" };
    return this.#invalidated ? { kind: "invalidated" } : null;
  }

  #refusal(): WalkRefusal | null {
    const signal = this.#walkRefusal?.signal;
    return signal?.aborted ? { kind: "refused", observation: signal.reason } : null;
  }

  #checkWalk(snapshot: MovementSnapshot, yaw: number, checkHeading = true): WalkRefusal | null {
    if (this.#state.kind === "settled" || this.#stoppedMovement() || !this.#walkRefusal) return null;
    const observation = !snapshot.onGround || snapshot.isInWater || snapshot.climbing
      ? "The guarded walk lost supported footing."
      : checkHeading ? this.request.supportedWalkGuard!(yaw) : null;
    if (observation !== null && !this.#stoppedMovement()) this.#walkRefusal.abort(observation);
    return this.#refusal();
  }

  /** A stopped walk gives up its old intent before any supported landing correction. */
  #stopGuardedWalk(snapshot: MovementSnapshot, yaw: number, checkHeading = true): boolean {
    if (!this.#walkRefusal || this.#state.kind !== "moving") return false;
    const stop = this.#refusal() ?? this.#checkWalk(snapshot, yaw, checkHeading);
    const result = this.#stoppedMovement() ?? stop;
    if (!result) return false;
    if (this.#settleStoppedMovement(snapshot) || this.#state.kind !== "moving") return true;
    const { bot } = this.request.context;
    if (this.#state.controller instanceof SupportedPositionController) {
      const correction = this.#state.controller.advance(snapshot);
      if (correction.kind === "running") {
        bot.applyMovementControls(correction.controls);
        return true;
      }
    }
    bot.clearOwnedControls();
    return true;
  }

  #settleStoppedMovement(snapshot: MovementSnapshot): boolean {
    const stop = this.#stoppedMovement() ?? this.#refusal();
    if (!stop || this.#state.kind !== "moving") return false;
    const landingExpired = this.#walkRefusal && this.#lastTickAt - (this.#guardedLandingStartedAt ??= this.#lastTickAt) >= LANDING_WALL_MS;
    if (landingExpired || this.#canReleaseMovement(snapshot)) {
      this.#settleMovement(stop);
      return true;
    }
    const { world } = this.request.context;
    // The coast check can fail on a ledge even after touchdown. Brake without turning the head.
    if (snapshot.onGround && (this.#state.airborneObserved || this.#walkRefusal) &&
      !(this.#state.controller instanceof SupportedPositionController) && safeSupportingCell(world, snapshot.position))
      this.#state = { ...this.#state, controller: new SupportedPositionController(world, snapshot) };
    return false;
  }

  #movementSnapshot(): MovementSnapshot {
    if (this.#latestMovementSnapshot) return this.#latestMovementSnapshot;
    const snapshot = this.request.context.bot.movementSnapshot();
    this.#latestMovementSnapshot = snapshot;
    return snapshot;
  }

  /** Re-read heading and footing after the look without erasing the previous tick's velocity. */
  #refreshPreparedSnapshot(): MovementSnapshot {
    const before = this.#latestMovementSnapshot;
    const live = this.request.context.bot.movementSnapshot();
    this.#latestMovementSnapshot = before && samePosition(before.position, live.position)
      ? { ...live, velocity: before.velocity } : live;
    return this.#latestMovementSnapshot;
  }

  #canReleaseMovement(snapshot: MovementSnapshot): boolean {
    return this.#state.kind === "moving" &&
      (canReleaseOnObservedGround(this.request.context.world, snapshot) ||
        this.#state.controller.cancel(snapshot) === "stopped");
  }

  #settleMovement(result: MovementResult): void {
    if (this.#state.kind !== "moving") return;
    if (result.kind !== "cancelled" || this.request.context.signal.aborted)
      result = this.#stoppedMovement() ?? this.#refusal() ?? result;
    const { execution, settle } = this.#state;
    this.#state = { kind: "starting_step" };
    if (result.kind !== "completed" || execution.end === "settled") this.request.context.bot.clearOwnedControls();
    settle(result);
  }
}
