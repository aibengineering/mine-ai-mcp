import { randomUUID } from "node:crypto";
import { outranksReflex } from "../survival/control/priority.js";
import type { ResponseContinuation } from "../survival/control/contract.js";
import { BodyAbort, type BodyAbortCause, type Continuation, type ReflexLimitKind } from "./abort.js";
import { requestSnapshot, type RequestEvidence, type RequestSnapshot, type RequestState } from "./request.js";
import { RequestProgress, reflexStateKey, type CombatResourceObservation, type ProgressPosition, type ReflexActivityObservation, type ReflexStateIdentity } from "./progress.js";
import type { ToolSnapshot } from "../world/tool-tiers.js";
import { MONOTONIC_CLOCK, type StallClock } from "../actions/stall-watch.js";
import { monotonicNow } from "../utils/index.js";
import type { RouteOutcomes } from "../navigation/index.js";
import type { PinnedEscape, PinnedWatch } from "./pinned-watch.js";
import { measured, message, outcomes, refusal } from "./runner-outcomes.js";
import { watchBodyOwner, type BodyLimitHit, type BodyWatchOptions } from "./body-watch.js";
import { HeldRequest, awaitHeldRequest, appendHeldReasons, heldInterruptions, type HoldTransition } from "./held-request.js";
import type { ActionRunnerOptions } from "./runner-options.js";
import { createTurnYield } from "../utils/turn-yield.js";
import { awaitFreeBody } from "./await-free-body.js";
/**
 * What is true between actions: one owner of the bot's body at a time, with an
 * explicitly separate control path that can cancel it.
 *
 * The single lock is the complete concurrency model. Control actions are
 * deliberately outside it so they can stop or observe its owner. Action results
 * are not retained by this runner; protocol evidence persistence lives outside
 * it. Minecraft resources live outside this action runner.
 *
 * Two things can own the body, and only one of them is an action. `run` admits
 * a model-requested action into the foreground. `claim` hands the body to
 * reflex code that no model asked for and no model can call - it preempts a
 * running action, or takes an idle body, and while it holds the claim `run`
 * refuses like any other busy session. Combat policy lives outside the runner. A reflex
 * must be able to fire when the bot is doing nothing at all, which is exactly
 * the case an action-shaped takeover cannot express.
 *
 * A claim can hand the body back with a verdict on the action it preempted.
 * When the reflex says the threat is gone and the bot is fit, and the action
 * supplied a resumable request executor, `run` re-enters that executor and
 * answers the original caller with the resumed result and a record of every
 * interruption. A long mining trip then survives its zombies without a round
 * trip to the agent for each one.
 *
 * `run` never throws for a request or executor failure. A refusal is an outcome
 * like any other, nested separately from action-owned physical evidence.
 */
import { runWithHighlighter, type BlockHighlighter } from "@aibengineering/minecraft-block-highlighter";
import type { RequestExecution, ActionExecution, MovementUse } from "../actions/action.js";
import {
  type Action,
  type ActionOutput,
  type ActionResult,
  type RuntimeFailure,
} from "../actions/index.js";

export type { ActionRunnerOptions };

export interface ActionRunnerStatus {
  busy: boolean;
  activeAction: { action: string; startedAt: string } | null;
  owner: "idle" | "foreground" | "yielding" | "takeover";
}

export type ForegroundCancellation =
  | {
      readonly kind: "cancellation_requested";
      readonly action: string;
      readonly startedAt: string;
      readonly reason: string;
    }
  | { readonly kind: "idle"; readonly reason: string };

/**
 * What a reflex claim is held to besides the physics-stall limit, in server ticks (world age; a real-time wall of
 * 3x + one packet backs each, `serverPacedWallMs`): the longest it may hold the body, and how long `progressMarks()`
 * (a count that rises when the reflex makes progress) may stay unchanged.
 */
export interface ClaimLimits {
  readonly ceilingTicks: number;
  readonly noProgressTicks: number;
  readonly progressMarks: () => number;
  /** The server's world age (`bot.time.age`), null before any time packet. */
  readonly worldAge: () => number | null;
}

/** What a reflex reports when it releases the body. */
export interface ClaimSettlement<Value> {
  readonly value: Value;
  readonly continuation: Continuation | ResponseContinuation;
}

interface ClaimVerdict {
  readonly continuation: Continuation | { readonly kind: "hold"; readonly record: HeldRequest };
  readonly by: string;
}

interface Preemption {
  readonly reason: string;
  readonly cause: BodyAbortCause;
  /** Resolves once the physical claim settles: resume or return its observed stop. */
  readonly verdict: Promise<ClaimVerdict>;
}

interface ActiveAction {
  readonly metadata: NonNullable<ActionRunnerStatus["activeAction"]>;
  readonly controller: AbortController;
  readonly settled: Promise<void>;
  settle(): void;
  /** The next owner's verdict, for a foreground action or an interrupted reflex. */
  preemption: Preemption | null;
  predecessor: ActiveAction | null;
  released: boolean;
}

type PhysicalSessionState =
  | { readonly kind: "idle" }
  | { readonly kind: "foreground"; readonly action: ActiveAction }
  | {
      readonly kind: "yielding";
      readonly interrupted: ActiveAction;
      readonly takeover: ActiveAction;
      readonly cause: BodyAbortCause;
    }
  | { readonly kind: "takeover"; readonly action: ActiveAction };

interface AdmittedRequest {
  readonly id: string;
  readonly requestId: number | null;
  readonly action: string;
  readonly admittedAt: number;
  readonly lifetime: AbortController;
  readonly resumable: boolean;
  held: HeldRequest | null;
  body: ActionRunnerStatus["activeAction"];
  objective: unknown;
  state: RequestState;
  evidence: (() => RequestEvidence) | null;
  readonly progress: RequestProgress;
  /** The bot was pinned when this movement action was admitted: it runs as an escape. */
  escaping: boolean;
  /** `RouteOutcomes.mark()` when the action was admitted: its routes are the ones settled after it. */
  routeMark: number;
}

export interface BodyOwnership {
  readonly current: string | null;
  readonly reserved: string | null;
  readonly transfer: { readonly from: string; readonly to: string; readonly cause: BodyAbortCause } | null;
  readonly connected: boolean;
}

/** What a reflex was handed, or why the body was not available to it. */
export type BodyClaim<Value> =
  | { readonly kind: "closed"; readonly cause: BodyAbortCause }
  | { readonly kind: "busy"; readonly activeAction: NonNullable<ActionRunnerStatus["activeAction"]> }
  | {
      readonly kind: "claimed";
      /** The action this claim preempted, or null when the body was already idle. */
      readonly interrupted: ActionRunnerStatus["activeAction"];
      readonly outcome: Promise<Value>;
    };

function activeAction(action: string): ActiveAction {
  const controller = new AbortController();
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return {
    metadata: { action, startedAt: new Date().toISOString() },
    controller,
    settled,
    settle,
    preemption: null,
    predecessor: null,
    released: false,
  };
}

export class ActionRunner {
  readonly #highlighter: BlockHighlighter | undefined;
  readonly #position: () => ProgressPosition | null;
  readonly #inWater: () => boolean;
  readonly #tools: () => ToolSnapshot;
  readonly #physicsStallMs: number | undefined;
  readonly #cancelGraceMs: number;
  readonly #physicsExpected: () => boolean;
  readonly #onPhysicsStall: (action: string) => void;
  readonly #onBodyLimit: (owner: string, limit: ReflexLimitKind) => void;
  readonly #clock: StallClock;
  readonly #worldAge: () => number | null;
  readonly #pinned: PinnedWatch | undefined;
  readonly #pinnedEscape: PinnedEscape | undefined;
  readonly #routes: RouteOutcomes | undefined;
  readonly #turn: () => Promise<void>;
  #lastPhysicsTickAt: number;
  readonly #connection = new AbortController();
  #state: PhysicalSessionState = { kind: "idle" };
  #admittedRequest: AdmittedRequest | null = null;
  /** `completedAtMs` is a `monotonicNow()` reading: it never leaves this process. */
  #precedingRequest: { requestId: number; completedAtMs: number } | null = null;
  readonly #ownershipListeners = new Set<() => void>();
  readonly #holdListeners = new Set<(transition: HoldTransition) => void>();
  #baseline: { readonly name: string; readonly release: () => void } | null = null;

  constructor(options: ActionRunnerOptions = {}) {
    this.#highlighter = options.highlighter;
    this.#position = options.position ?? (() => null);
    this.#inWater = options.inWater ?? (() => false);
    this.#tools = options.tools ?? (() => ({ tools: [], armour: [] }));
    this.#physicsStallMs = options.physicsStallMs;
    this.#cancelGraceMs = options.cancelGraceMs ?? 5_000;
    this.#physicsExpected = options.physicsExpected ?? (() => true);
    this.#onPhysicsStall = options.onPhysicsStall ?? (() => {});
    this.#onBodyLimit = options.onBodyLimit ?? ((owner, limit) => { if (limit === "physics_stalled") this.#onPhysicsStall(owner); });
    this.#clock = options.clock ?? MONOTONIC_CLOCK;
    this.#worldAge = options.worldAge ?? (() => null);
    this.#pinned = options.pinned;
    this.#pinnedEscape = options.pinnedEscape;
    this.#routes = options.routes;
    this.#turn = createTurnYield("action-runner wait for body", options.turnYield);
    this.#lastPhysicsTickAt = this.#clock.now();
  }

  /** A physics tick happened now: the clock the stall watch reads. */
  observePhysicsTick(): void {
    this.#lastPhysicsTickAt = this.#clock.now();
  }

  /** What every watch of this runner shares; the caller adds its limits and what a limit does. */
  #bodyWatch(owner: string, signal: AbortSignal, controller: AbortController): Pick<BodyWatchOptions, "owner" | "signal" | "controller" | "clock" | "cancelGraceMs" | "lastPhysicsTickAt" | "physicsExpected" | "cancelledWithoutTicks"> {
    return {
      owner, signal, controller,
      clock: this.#clock,
      cancelGraceMs: this.#cancelGraceMs,
      lastPhysicsTickAt: () => this.#lastPhysicsTickAt,
      physicsExpected: this.#physicsExpected,
      cancelledWithoutTicks: outcomes.cancelledWithoutTicks,
    };
  }

  /**
   * An action that owns the body is held to the physics-stall limit (`watchBodyOwner`); unset limit: no watch. A
   * stalled or unstoppable action ends as a failure that names why, whatever its own run does after.
   */
  async #watchPhysics<Value>(action: string, signal: AbortSignal, controller: AbortController, run: Promise<Value | RuntimeFailure>): Promise<Value | RuntimeFailure> {
    const stallMs = this.#physicsStallMs;
    if (stallMs === undefined) return run;
    const end = await watchBodyOwner(run, {
      ...this.#bodyWatch(action, signal, controller),
      stallMs,
      abortFor: (_limit, elapsedMs) => new BodyAbort({ kind: "cancelled", by: "runtime" }, outcomes.physicsStalled(action, elapsedMs)),
      onLimit: () => this.#onPhysicsStall(action),
    });
    if (end.hit) return { kind: "runtime_failure", status: "failed", error: end.hit.abort.message };
    if (end.kind === "threw") throw end.cause;
    if (end.kind === "settled") return end.value;
    return { kind: "runtime_failure", status: "cancelled", error: end.cancelled ?? "cancelled" };
  }

  #currentAction(): ActiveAction | null {
    switch (this.#state.kind) {
      case "idle":
        return null;
      case "foreground":
      case "takeover":
        return this.#state.action;
      case "yielding":
        return this.#state.takeover;
    }
  }

  readonly run = async <Name extends string, Request, Result extends ActionResult>(
    definition: Action<Name, Request, Result>,
    input: unknown,
    signal?: AbortSignal,
    requestId?: number,
    actionId?: string,
  ): Promise<ActionOutput<Name, Result>> => {
    // Two readings: the wall time is a record (shown as an ISO time), the monotonic one times the duration.
    const startedAt = monotonicNow();
    const invocation: AdmittedRequest = {
      id: actionId ?? randomUUID(),
      requestId: requestId ?? null,
      action: definition.name,
      admittedAt: Date.now(),
      lifetime: new AbortController(),
      resumable: definition.execution.kind === "resumable_task",
      held: null,
      body: null,
      objective: null,
      state: { kind: "admitted" },
      evidence: null,
      progress: new RequestProgress(this.#position(), this.#tools),
      escaping: false,
      routeMark: 0,
    };
    try {
      const output = await this.#whileConnected(() => this.#run(definition, input, invocation, signal));
      this.#countMovement(definition, invocation, output.result);
      return invocation.state.kind === "admitted"
        ? output
        : this.#finishedOutput(output, invocation);
    } catch (cause) {
      const output = measured<Name, Result>(definition.name, startedAt, {
        kind: "runtime_failure",
        status: "failed",
        error: message(cause),
      });
      this.#countMovement(definition, invocation, output.result);
      return invocation.state.kind === "admitted"
        ? output
        : this.#finishedOutput(output, invocation);
    } finally {
      invocation.held?.abort("Admitted request settled.");
      invocation.held = null;
      invocation.state = { kind: "returned" };
      invocation.lifetime.abort("Admitted request settled.");
      // A takeover settles an attempt, not the admitted call. Finish its
      // incident context here, including when disconnect outlives executor cleanup.
      if (this.#admittedRequest === invocation) {
        this.#admittedRequest = null;
        if (invocation.requestId !== null) {
          this.#precedingRequest = { requestId: invocation.requestId, completedAtMs: monotonicNow() };
        }
      }
    }
  };

  async #run<Name extends string, Request, Result extends ActionResult>(
    definition: Action<Name, Request, Result>,
    input: unknown,
    invocation: AdmittedRequest,
    signal?: AbortSignal,
  ): Promise<ActionOutput<Name, Result>> {
    if (this.#connection.signal.aborted) return refusal(definition.name, message(this.#connection.signal.reason));
    // Parse before taking the lock: bad arguments are not a busy bot, and a
    // rejected request must not stop the action that is legitimately running.
    let request: Request;
    try {
      request = definition.parse(input);
    } catch (cause) {
      return refusal(definition.name, outcomes.invalidArguments(cause));
    }

    // A control action stops the body's owner, an information action only
    // reads, and a concurrent action (public chat) acts without the body; none
    // needs the body, so none waits for it. The first playthrough was refused
    // eleven status reads while the reflex fought, exactly when the model most
    // needed to see health and threats.
    if (
      definition.execute &&
      (definition.execution.kind === "control" ||
        definition.execution.kind === "information" ||
        definition.execution.kind === "concurrent")
    ) {
      const execute = definition.execute;
      return measured(definition.name, monotonicNow(), await this.#execute(definition.execution, (context) => execute(request, context), signal));
    }

    signal?.throwIfAborted();
    const active = this.#currentAction();
    if (active) return refusal(definition.name, outcomes.actionBusy(active.metadata));
    if (this.#admittedRequest) return refusal(definition.name, outcomes.actionBusy({
      action: this.#admittedRequest.action, startedAt: new Date(this.#admittedRequest.admittedAt).toISOString(),
    }));
    const pinnedRefusal = definition.movement === "travel" ? this.#pinned?.refusal() : null;
    if (pinnedRefusal) return refusal(definition.name, pinnedRefusal);
    invocation.escaping = definition.movement !== undefined && this.#pinned?.isPinned() === true;
    invocation.routeMark = this.#routes?.mark() ?? 0;
    this.#releaseBaseline();
    invocation.objective = request;
    invocation.evidence = () => ({ baseline: null, checkpoint: { phase: "executing" },
      completion: { kind: "event", observed: false, owes: `The ${definition.name} executor must return its observed outcome.` } });
    const observeProgress = (read: () => RequestEvidence) => {
      invocation.evidence = () => {
        const evidence = read();
        return definition.checkpointSchema
          ? { ...evidence, checkpoint: definition.checkpointSchema.parse(evidence.checkpoint) } : evidence;
      };
    };
    return this.#runAdmitted(definition, request, invocation, observeProgress, signal);
  }

  /** Executes an admitted request, preserving its progress when a reflex hands the body back. */
  async #runAdmitted<Name extends string, Request, Result extends ActionResult>(
    definition: Action<Name, Request, Result>,
    request: Request,
    invocation: AdmittedRequest,
    observeProgress: (read: () => RequestEvidence) => void,
    signal?: AbortSignal,
  ): Promise<ActionOutput<Name, Result>> {
    this.#admittedRequest = invocation;
    for (const state of this.#reflexStates.values()) invocation.progress.reflexActivity({ kind: "active", state });
    const startedAtMs = monotonicNow();
    const resumable = definition.execution.kind === "resumable_task";
    let execute: RequestExecution<Result> | null = null;
    const interruptions: string[] = [];
    let running = activeAction(definition.name);
    invocation.body = running.metadata;
    this.#state = { kind: "foreground", action: running };
    invocation.state = { kind: "running" };
    this.#ownershipChanged();
    while (true) {
      const actionSignal = signal ? AbortSignal.any([signal, running.controller.signal]) : running.controller.signal;
      let result = await this.#runAttempt(definition, invocation, running, actionSignal, (context) => {
        if (execute === null) {
          if (definition.begin) execute = definition.begin(request, invocation.lifetime.signal, observeProgress);
          else { const run = definition.execute; execute = (attempt) => run(request, attempt); }
        }
        return execute({ ...context, observeProgress });
      });
      const preemption = running.preemption;
      if (!preemption || this.#connection.signal.aborted) {
        return measured(definition.name, startedAtMs, result, interruptions);
      }
      const decision = await this.#continuationForRequest(await preemption.verdict, invocation, signal);
      const { verdict, reasons, held, suffix } = decision;
      if (signal?.aborted || invocation.lifetime.signal.aborted) {
        interruptions.push(preemption.reason);
        return measured(definition.name, startedAtMs, result, interruptions);
      }
      if (!resumable && verdict.kind !== "hold") return measured(definition.name, startedAtMs, result, interruptions);
      if (verdict.kind !== "resume") {
        if (reasons.length) {
          interruptions.push(...heldInterruptions(reasons, suffix));
          result = appendHeldReasons(result, reasons, suffix);
        }
        return measured(definition.name, startedAtMs, result, interruptions);
      }
      if (invocation.lifetime.signal.aborted) return measured(definition.name, startedAtMs, result, interruptions);
      interruptions.push(...(held ? heldInterruptions(reasons, suffix) : [preemption.reason, ...reasons]));
      invocation.state = { kind: "resuming" };
      invocation.progress.transition("resuming");
      await awaitFreeBody(() => this.#currentAction(), this.#turn);
      if (invocation.lifetime.signal.aborted) return measured(definition.name, startedAtMs, result, interruptions);
      this.#connection.signal.throwIfAborted();
      this.#releaseBaseline(); // The turn above leaves the free body open to one (idle water).
      running = activeAction(definition.name);
      invocation.body = running.metadata;
      this.#state = { kind: "foreground", action: running };
      invocation.state = { kind: "running" };
      invocation.progress.transition("running");
      this.#ownershipChanged();
    }
  }

  /** Run one physical attempt; its release is independent of the request's continuation. */
  async #runAttempt<Name extends string, Request, Result extends ActionResult>(
    definition: Action<Name, Request, Result>, invocation: AdmittedRequest, running: ActiveAction,
    signal: AbortSignal, execute: RequestExecution<Result>,
  ): Promise<Result | RuntimeFailure> {
    try {
      return await this.#watchPhysics(definition.name, signal, running.controller, this.#execute(
        definition.execution,
        (context) => this.#asEscapeWhenPinned(invocation, context.signal ?? this.#connection.signal, () => execute(context)), signal,
      ));
    } finally {
      if (this.#state.kind === "foreground" && this.#state.action === running) this.#state = { kind: "idle" };
      running.settle();
      running.released = true;
      this.#ownershipChanged();
    }
  }

  /** Resolve a request-owned record by reference, even if a release listener already attached its next claim. */
  async #continuationForRequest(decision: ClaimVerdict, request: AdmittedRequest, signal?: AbortSignal) {
    const continuation = decision.continuation;
    if (continuation.kind !== "hold" || !("record" in continuation)) {
      return { verdict: continuation, held: false, suffix: null,
        reasons: continuation.kind !== "cancel" && continuation.reason ? [continuation.reason] : [] };
    }
    const record = continuation.record;
    const end = await awaitHeldRequest(record, signal ? [signal, request.lifetime.signal] : [request.lifetime.signal]);
    if (request.held === record) request.held = null;
    return { verdict: end, held: true, reasons: [...record.reasons], suffix: record.suffix };
  }

  /** A pinned bot's movement action starts by leaving the water or boat, then routes as an escape until it settles. */
  async #asEscapeWhenPinned<Value>(invocation: AdmittedRequest, signal: AbortSignal, run: () => Promise<Value>): Promise<Value> {
    const escape = this.#pinnedEscape;
    if (!invocation.escaping || escape === undefined) return run();
    await escape.leave(signal);
    using _escaping = escape.routesAsEscape();
    // `await`: a `using` hold is released when the function returns, and `return run()` returns the still-pending promise.
    return await run();
  }

  /**
   * What a movement action did to the pinned watch: a success resets it, a failure counts when the route or the movement
   * itself failed (not "none usable near", a lost tool, a full inventory), and a failed escape shuts travel actions out.
   */
  #countMovement(definition: { readonly movement?: MovementUse }, invocation: AdmittedRequest, result: ActionResult | RuntimeFailure): void {
    const watch = this.#pinned;
    // Still "admitted": the request was refused before it ran (busy, bad arguments, [PINNED]), so it says nothing of the bot.
    if (!definition.movement || !watch || invocation.state.kind === "admitted") return;
    if (result.status === "succeeded") watch.recordSuccess();
    else if (result.status === "failed" && this.#routes?.failedSince(invocation.routeMark)) {
      watch.recordFailure("error" in result ? result.error : "failed");
      if (invocation.escaping) watch.escapeFailed();
    }
  }

  readonly cancelActive = (
    reason: string,
    cause: BodyAbortCause = { kind: "cancelled", by: "model" },
  ): ForegroundCancellation => {
    const abort = new BodyAbort(cause, reason);
    const request = this.#admittedRequest;
    request?.lifetime.abort(abort);
    const held = request?.held;
    held?.abort(abort);
    const active = this.#currentAction();
    // A held request, or one resuming with the body free (its wait takes event-loop turns): the abort above cancels it.
    if (request && (held || !active)) {
      return { kind: "cancellation_requested", action: request.action, startedAt: new Date(request.admittedAt).toISOString(), reason };
    }
    if (!active) return { kind: "idle", reason };
    const { action, startedAt } = active.metadata;
    active.controller.abort(abort);
    if (this.#state.kind === "yielding") {
      // A control cancellation is final: the interrupted action is not resumed.
      this.#state.interrupted.preemption = null;
      this.#state.interrupted.controller.abort(abort);
    }
    return { kind: "cancellation_requested", action, startedAt, reason };
  };

  /** Stop the objective while allowing a reflex to finish its physical release. */
  cancelRequest(id: string, reason: string): ForegroundCancellation {
    const request = this.#admittedRequest;
    if (!request || request.id !== id) return { kind: "idle", reason };
    const abort = new BodyAbort({ kind: "cancelled", by: "model" }, reason);
    request.lifetime.abort(abort);
    request.progress.transition("stopping");
    if (this.#state.kind === "foreground") this.#state.action.controller.abort(abort);
    if (this.#state.kind === "yielding") this.#state.interrupted.controller.abort(abort);
    return { kind: "cancellation_requested", action: request.action, startedAt: new Date(request.admittedAt).toISOString(), reason };
  }

  samplePosition(discontinuity?: string): void {
    const owner = this.ownership().current;
    this.#admittedRequest?.progress.sample(this.#position(), owner !== null && owner !== this.#admittedRequest.action, discontinuity, this.#inWater());
  }

  /** Attribute a native combat resource observation only to the request active at that instant. */
  recordCombatResource(observation: CombatResourceObservation): void {
    this.#admittedRequest?.progress.combatResource(observation);
  }

  combatResourceScope(): string | null { return this.#admittedRequest?.id ?? null; }

  /** Survival states occupied right now, so a request admitted mid-state still accrues its time. */
  readonly #reflexStates = new Map<string, ReflexStateIdentity>();

  /** Attribute a survival state boundary to the request active at that instant. */
  recordReflexActivity(observation: ReflexActivityObservation): void {
    const key = reflexStateKey(observation.state);
    if (observation.kind === "left") this.#reflexStates.delete(key);
    else this.#reflexStates.set(key, observation.state);
    this.#admittedRequest?.progress.reflexActivity(observation);
  }

  recordScopedCombatResource(scope: string, observation: CombatResourceObservation): void {
    if (this.#admittedRequest?.id === scope) this.#admittedRequest.progress.combatResource(observation);
  }

  progress() { return this.#admittedRequest?.progress.snapshot() ?? null; }

  #finishedOutput<Name extends string, Result extends ActionResult>(output: ActionOutput<Name, Result>, request: AdmittedRequest): ActionOutput<Name, Result> {
    const cancellation = request.lifetime.signal.reason;
    // A runner cancel text already names the reason and what happened to the body (review V5): kept.
    const runnerCancel = cancellation instanceof Error && output.result.status === "cancelled" && "error" in output.result
      && (output.result.error ?? "").startsWith(`${cancellation.message} (`);
    if (cancellation instanceof BodyAbort && cancellation.detail.kind === "cancelled" && "kind" in output.result && output.result.kind === "runtime_failure" && !runnerCancel) {
      output = { ...output, result: { kind: "runtime_failure", status: "cancelled", error: cancellation.message } };
    }
    request.progress.sample(this.#position(), false, undefined, this.#inWater());
    const progress = request.progress.finish();
    const snapshot = requestSnapshot(request, { kind: "returned" });
    // A successful executor result confirms its event contract. Current-state
    // conditions still come from the final observation and may have regressed.
    const evidence = snapshot.evidence;
    return { ...output, durationMs: progress.elapsedMs, progress, request: {
      ...snapshot,
      evidence: output.result.status === "succeeded" && evidence?.completion.kind === "event"
        ? { ...evidence, completion: { ...evidence.completion, observed: true } } : evidence,
    } };
  }

  /** Terminal for this bot: pending Mineflayer promises may never settle after end. */
  disconnect(reason: string): void {
    this.#connection.abort(new BodyAbort({ kind: "connection_lost" }, `[MINECRAFT_DISCONNECTED] ${reason}`));
    this.cancelActive(reason, { kind: "connection_lost" });
    this.#releaseBaseline();
    this.#state = { kind: "idle" };
    this.#ownershipChanged();
  }

  /** Retire old-world reflex work while an expected portal request reconciles arrival. */
  dimensionChanged(from: string, to: string): void {
    this.#releaseBaseline();
    this.#admittedRequest?.held?.verdict({ kind: "resume" }, this.#admittedRequest.held.owner);
    if (this.#state.kind !== "takeover" && this.#state.kind !== "yielding") return;
    const cause = new BodyAbort({ kind: "dimension_changed", from, to }, `Dimension changed from ${from} to ${to}.`);
    let owner = this.#currentAction();
    while (owner && !owner.released) {
      owner.controller.abort(cause);
      owner = owner.predecessor;
    }
    this.#ownershipChanged();
  }

  /**
   * Reserve the body for a reflex, preempting a foreground action or a lower
   * priority reflex. Each successor awaits its predecessor's physical release.
   *
   * An idle body is claimable, which is the whole reason this exists rather
   * than a takeover expressed as an action: a reflex that only fires when
   * something else is already running is not a reflex. `work` owns the body
   * until its promise settles and is responsible for leaving the bot neutral.
   * The interrupted request stays pending until the physical claim settles.
   * Progress reporting cannot release the caller while defence owns its body.
   */

  readonly claim = <Value>(
    name: string,
    reason: string,
    work: (signal: AbortSignal) => Promise<ClaimSettlement<Value>>,
    releaseAfterAdmission?: () => void,
    limits?: ClaimLimits,
  ): BodyClaim<Value> => {
    if (this.#connection.signal.aborted) return { kind: "closed", cause: { kind: "connection_lost" } };
    const interrupted = this.#currentAction();
    if (
      interrupted &&
      (this.#state.kind === "yielding" || this.#state.kind === "takeover") &&
      !outranksReflex(name, interrupted.metadata.action)
    )
      return { kind: "busy", activeAction: interrupted.metadata };
    const takeover = activeAction(name);
    takeover.predecessor = interrupted;
    const cause: BodyAbortCause = { kind: "preempted", by: name };
    const held = this.#admittedRequest?.held ?? null;
    if (!interrupted) held?.attach(name, reason);
    let settleVerdict!: (verdict: ClaimVerdict) => void;
    const verdict = new Promise<ClaimVerdict>((resolve) => {
      settleVerdict = resolve;
    });
    const settleContinuation = (result: ClaimSettlement<Value>["continuation"]) => {
      // A higher reflex inherits the original request's continuation. Do not
      // await that verdict here: the higher owner first needs our physical
      // release, which the finally block below settles independently.
      if (takeover.preemption) void takeover.preemption.verdict.then(settleVerdict);
      else settleVerdict(this.#settleClaim(takeover, result, held, limits));
    };
    if (interrupted) {
      interrupted.preemption = { reason, cause, verdict };
      this.#state = { kind: "yielding", interrupted, takeover, cause };
      interrupted.controller.abort(new BodyAbort(cause, reason));
    } else {
      this.#releaseBaseline();
      this.#state = { kind: "takeover", action: takeover };
    }
    if (this.#admittedRequest) {
      this.#admittedRequest.state = { kind: "suspended", by: name, cause };
      this.#admittedRequest.progress.transition("suspended");
    }
    this.#ownershipChanged();

    const outcome = this.#runClaim(takeover, interrupted, work, settleContinuation, releaseAfterAdmission, limits);
    return { kind: "claimed", interrupted: interrupted?.metadata ?? (held?.state === "attached" ? this.#admittedRequest?.body ?? null : null), outcome };
  };

  /** Make the hold before releasing the body: ownership listeners may synchronously claim it next. */
  #settleClaim(takeover: ActiveAction, result: ClaimSettlement<unknown>["continuation"], held: HeldRequest | null, limits?: ClaimLimits): ClaimVerdict {
    const by = takeover.metadata.action;
    const continuation: Continuation = result.kind !== "hold" || "owner" in result ? result
      : limits ? { ...result, owner: by, backstopTicks: limits.noProgressTicks }
        : { kind: "return", reason: result.reason };
    if (held) held.verdict(continuation, by);
    else {
      const request = this.#admittedRequest;
      if (continuation.kind === "hold" && request?.resumable && request.state.kind === "suspended" && !request.lifetime.signal.aborted) {
        request.held = new HeldRequest({ request: request.id, ...continuation, worldAge: this.#worldAge,
          onTransition: (transition) => this.#publishHold(transition) });
        this.#publishHold(request.held.snapshot());
        return { continuation: { kind: "hold", record: request.held }, by };
      }
    }
    return { continuation, by };
  }

  /** The hold's owner chose a decision that does not start another response. */
  releaseHold(owner: string, decisionKind: string, ended: string | null = null, note?: string): boolean {
    const held = this.#admittedRequest?.held;
    return held?.owner === owner && held.release(decisionKind, ended, note);
  }

  /** A claim is held to the physics-stall limit and to the limits its reflex asked for; none given: no watch. */
  #claimWatch(takeover: ActiveAction, signal: AbortSignal, limits: ClaimLimits | undefined): BodyWatchOptions {
    const owner = takeover.metadata.action;
    return {
      ...this.#bodyWatch(owner, signal, takeover.controller),
      stallMs: this.#physicsStallMs,
      worldAge: limits?.worldAge,
      ceilingTicks: limits?.ceilingTicks,
      noProgress: limits && { ticks: limits.noProgressTicks, marks: limits.progressMarks },
      abandon: this.#connection.signal,
      abortFor: (limit, elapsedMs, elapsedTicks) => new BodyAbort(
        { kind: "reflex_limit", reflex: owner, limit, elapsedMs, elapsedTicks },
        limit === "physics_stalled" ? outcomes.physicsStalled(owner, elapsedMs) : outcomes.reflexLimit(owner, limit, elapsedMs, elapsedTicks),
      ),
      onLimit: (hit) => this.#onBodyLimit(owner, hit.limit),
    };
  }

  /**
   * The physical side of a claim: wait for the interrupted owner to release, run `work` with the body, settle the
   * interrupted request's continuation, release the body. The claim's own bookkeeping stays in `claim`.
   */
  async #runClaim<Value>(
    takeover: ActiveAction,
    interrupted: ActiveAction | null,
    work: (signal: AbortSignal) => Promise<ClaimSettlement<Value>>,
    settleContinuation: (result: ClaimSettlement<Value>["continuation"]) => void,
    releaseAfterAdmission?: () => void,
    limits?: ClaimLimits,
  ): Promise<Value> {
    // Assigned inside the connection race and read in the catch below: a holder, so the compiler does not narrow it to null.
    const watched: { hit: BodyLimitHit | null } = { hit: null };
    try {
      // Admission must precede release. This may terminate a navigation
      // cleanup that needs the successor to establish a landing, but cannot steer.
      let releaseFailure: { cause: unknown } | null = null;
      try {
        if (interrupted) releaseAfterAdmission?.();
      } catch (cause) {
        releaseFailure = { cause };
      }
      const settlement = await this.#whileConnected(async () => {
        if (interrupted) await interrupted.settled;
        this.#connection.signal.throwIfAborted();
        // A higher owner may already be reserved while this one releases.
        if (this.#currentAction() === takeover) this.#state = { kind: "takeover", action: takeover };
        this.#ownershipChanged();
        if (releaseFailure) throw releaseFailure.cause;
        const signal = AbortSignal.any([takeover.controller.signal, this.#connection.signal]);
        const end = await watchBodyOwner((async () => work(signal))(), this.#claimWatch(takeover, signal, limits));
        watched.hit = end.hit;
        if (end.kind === "settled") return end.value;
        // A work that did not stop is left to finish: its late settle changes no state (the body is released below).
        throw end.kind === "threw" ? end.cause : (end.hit?.abort ?? signal.reason);
      });
      const aborted = takeover.controller.signal.reason;
      settleContinuation(
        aborted instanceof BodyAbort && aborted.detail.kind === "dimension_changed"
          ? { kind: "resume" }
          : settlement.continuation,
      );
      return settlement.value;
    } catch (cause) {
      const aborted = takeover.controller.signal.reason;
      settleContinuation(
        aborted instanceof BodyAbort && aborted.detail.kind === "dimension_changed"
          ? { kind: "resume" }
          : { kind: "return", reason: watched.hit?.abort.message ?? null },
      );
      throw cause;
    } finally {
      if (this.#state.kind === "takeover" && this.#state.action === takeover) this.#state = { kind: "idle" };
      takeover.settle();
      takeover.released = true;
      this.#ownershipChanged();
    }
  }

  requestContext() {
    return {
      requestId: this.#admittedRequest?.requestId ?? null,
      preceding: this.#admittedRequest ? null : this.#precedingRequest,
    };
  }

  request(): RequestSnapshot | null {
    const request = this.#admittedRequest;
    return request ? requestSnapshot(request, request.state) : null;
  }

  ownership(): BodyOwnership {
    const state = this.#state;
    let releasing = state.kind === "yielding" ? state.interrupted : null;
    while (releasing?.predecessor && !releasing.predecessor.released) releasing = releasing.predecessor;
    return {
      current:
        state.kind === "idle"
          ? (this.#baseline?.name ?? null)
          : state.kind === "yielding"
            ? releasing!.metadata.action
            : state.action.metadata.action,
      reserved: state.kind === "yielding" ? state.takeover.metadata.action : null,
      transfer:
        state.kind === "yielding"
          ? {
              from: releasing!.metadata.action,
              to: state.takeover.metadata.action,
              cause: state.cause,
            }
          : null,
      connected: !this.#connection.signal.aborted,
    };
  }

  onOwnershipChange(listener: () => void): () => void {
    this.#ownershipListeners.add(listener);
    return () => {
      this.#ownershipListeners.delete(listener);
    };
  }

  /** Observe actual hold transitions, including a backstop that fires while the reflex never ticks. */
  onHoldChange(listener: (transition: HoldTransition) => void): () => void {
    this.#holdListeners.add(listener);
    return () => { this.#holdListeners.delete(listener); };
  }

  #publishHold(transition: HoldTransition): void {
    for (const listener of this.#holdListeners) listener(transition);
  }

  /** Idle stabilization is an owner too; admission releases it synchronously. */
  holdBaseline(name: string, release: () => void): boolean {
    if (this.#state.kind !== "idle" || this.#connection.signal.aborted) return false;
    if (this.#baseline?.name === name) return true;
    this.#releaseBaseline();
    this.#baseline = { name, release };
    this.#ownershipChanged();
    return true;
  }

  releaseBaseline(name: string): void {
    if (this.#baseline?.name !== name) return;
    this.#releaseBaseline();
    this.#ownershipChanged();
  }

  #releaseBaseline(): void {
    const baseline = this.#baseline;
    this.#baseline = null;
    baseline?.release();
  }

  #ownershipChanged(): void {
    for (const listener of this.#ownershipListeners) listener();
  }

  status(): ActionRunnerStatus {
    return {
      busy: this.#state.kind !== "idle" || this.#admittedRequest !== null,
      activeAction: this.#currentAction()?.metadata ?? null,
      owner: this.#state.kind,
    };
  }

  async #execute<Result extends ActionResult>(
    execution: ActionExecution,
    run: RequestExecution<Result>,
    signal?: AbortSignal,
  ): Promise<Result | RuntimeFailure> {
    const context = { signal: signal ? AbortSignal.any([signal, this.#connection.signal]) : this.#connection.signal };
    try {
      context.signal?.throwIfAborted();
      const execute = async () => {
        if (execution.kind === "task" || execution.kind === "resumable_task") await execution.prepare?.(context.signal);
        context.signal.throwIfAborted();
        return runWithHighlighter(this.#highlighter?.scope(context.signal) ?? { enabled: false, signal: context.signal }, () =>
          run(context),
        );
      };
      // Ordinary cancellation still waits for physical cleanup. Only a lost
      // connection can settle independently: that bot can never act again.
      return await execute();
    } catch (cause) {
      return {
        kind: "runtime_failure",
        status: this.#connection.signal.aborted ? "failed" : context.signal.aborted ? "cancelled" : "failed",
        error: outcomes.executionError(this.#connection.signal.aborted ? this.#connection.signal.reason : cause),
      };
    }
  }

  /** End every kind of pending work with this connection, including a reflex verdict. */
  async #whileConnected<Value>(work: () => Promise<Value>): Promise<Value> {
    this.#connection.signal.throwIfAborted();
    let rejectDisconnected!: (reason: unknown) => void;
    const disconnected = new Promise<never>((_resolve, reject) => {
      rejectDisconnected = reject;
    });
    const onDisconnect = () => rejectDisconnected(this.#connection.signal.reason);
    this.#connection.signal.addEventListener("abort", onDisconnect, { once: true });
    try {
      return await Promise.race([work(), disconnected]);
    } finally {
      this.#connection.signal.removeEventListener("abort", onDisconnect);
    }
  }
}
