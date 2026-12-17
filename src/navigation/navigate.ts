/**
 * The one navigation transaction: plan, execute, and settle a single route.
 *
 * A caller states a goal and a movement policy; this reports what the world
 * actually yielded. Everything below it — admission, search, route execution —
 * belongs to the engine, and everything above it belongs to the action or the
 * process that chose the objective.
 *
 * `runNavigation` takes the navigator it drives as an explicit argument rather
 * than looking it up. The runtime binds it once and hands callers a
 * {@link Navigate}, so nothing above this file ever passes a bot to navigate.
 */
import type { Goal } from "./goals/goal.js";
import type { SupportedWalkGuard } from "./execution/movement-controller.js";
import type { MovementPolicy } from "./movements/policy.js";
import type { Navigator } from "./orchestration/navigator.js";
import type { MovementFailure, NavigationFailure, NavigationOutcome } from "./orchestration/outcome.js";
import type { BlockPosition } from "./world/world.js";
import {
  describeCalculationFailure,
  type NavigationArrival,
  type NavigationArrivalResult,
  type NavigationCalculationFailureEvent,
  type NavigationCalculationFailureResult,
  type NavigationSearchSettled,
} from "./orchestration/process-events.js";
import type { SearchLimits } from "./search/search-result.js";
import type { RouteAdmissionProvider } from "./route-admission.js";
import { elapsedSince, monotonicNow } from "../utils/monotonic-clock.js";
import { armTimeout } from "../utils/wall-timers.js";

/** Baritone's inline search budgets: enough to find a useful first segment without holding movement up indefinitely. */
export const DEFAULT_SEARCH_LIMITS = Object.freeze({
  primaryTimeoutMs: 500,
  failureTimeoutMs: 2_000,
} satisfies SearchLimits);

/** Baritone's larger plan-ahead budgets, spent while the bot is already walking the current segment. */
export const DEFAULT_CONTINUATION_SEARCH_LIMITS = Object.freeze({
  primaryTimeoutMs: 4_000,
  failureTimeoutMs: 5_000,
} satisfies SearchLimits);

export type NavigationResult =
  | { readonly status: "completed"; readonly elapsedMs: number; readonly escapeRelaxed?: readonly string[];
      readonly hurtingDrops?: NavigationOutcome["evidence"]["hurtingDrops"] }
  | {
      readonly status: "stopped";
      readonly reason: string;
      readonly elapsedMs: number;
      /** The relaxed rules (`dig_straight_down`, `dig_next_to_flowing_water`) this route's digs used in an escape; absent when none. */
      readonly escapeRelaxed?: readonly string[];
      /** Confirmed hurting landings, including those before a later failure. */
      readonly hurtingDrops?: NavigationOutcome["evidence"]["hurtingDrops"];
      /** The armed search's least-damage refused dry landing and terminal body snapshot. */
      readonly refusedDrop?: Extract<NavigationFailure, { kind: "no_path" }>["refusedDrop"];
      readonly health?: number;
      readonly criticalHealth?: number;
      /** Set when the route ended because no path (or no usable partial route) was found, whatever was carried. */
      readonly calculationFailed?: true;
      /** Set when the route or the movement itself failed (no path, no progress, a movement that failed), not a stop, a lost tool or a bad goal. */
      readonly routeFailed?: true;
      /** Set when the caller's route admission refused the route (`route-admission.ts`): the reason is the caller's text, and no recovery (climb, swim, boat) may replace it. */
      readonly routeRefused?: true;
      /** With a calculation failure, the planned node nearest the goal: where the search got to. */
      readonly closest?: BlockPosition;
      /** The block whose planned break failed and ended the route, when one did. */
      readonly failedBreak?: BlockPosition;
    };

export interface NavigateOptions {
  readonly movements: MovementPolicy;
  readonly goal: Goal;
  /** Additional veto for this navigation, checked after the runtime's obligation at existing route boundaries. */
  readonly routeAdmission?: RouteAdmissionProvider;
  /** Veto any proposed heading or live loss of protection while this route owns a supported walk. */
  readonly supportedWalkGuard?: SupportedWalkGuard;
  /** Decide whether reaching one current goal ends or continues this process. */
  readonly onArrival?: (arrival: NavigationArrival) => NavigationArrivalResult | Promise<NavigationArrivalResult>;
  /** Decide whether a failed inline calculation ends or revises this process. */
  readonly onCalculationFailure?: (
    event: NavigationCalculationFailureEvent,
  ) => NavigationCalculationFailureResult | Promise<NavigationCalculationFailureResult>;
  /** Optional caller-owned patience for a route with a concrete local bound. */
  readonly timeoutMs?: number;
  /** Cancels the whole action and is rethrown to the action runner. */
  readonly signal?: AbortSignal;
  /**
   * Makes only this navigation unnecessary, such as observing a pickup.
   *
   * Abort it with a string and that string is the stopped result's reason.
   */
  readonly stopSignal?: AbortSignal;
  /** Observe the selected tool only when an owned route break is about to execute. */
  readonly onToolSelected?: (itemType: number | null) => void;
  /** Optional search qualification owned by a caller with a more volatile goal. */
  readonly searchLimits?: SearchLimits;
  /** Starts the route as an escape (see `NavigationRequest.escape`): the caller knows the bot is pinned. */
  readonly escape?: boolean;
  /**
   * Defer the escape's hurting retry when a caller still has a zero-damage alternative to try. A function is read when the
   * retry would arm (its answer then, not at the start of the run); `false` or a function returning `false` refuses it.
   */
  readonly hurtingDropRetry?: boolean | (() => boolean);
  /**
   * Opts this route out of the runtime's registered step field.
   *
   * `null` is the only value: a caller cannot supply a field of its own. Combat
   * walks toward the very thing the field prices, so its approach and cover
   * routes say this and are exempt by construction. Evade routes retain
   * threat avoidance while their goal chooses the required separation.
   */
  readonly stepField?: null;
  /**
   * `false` opts the route out of the dark price: a dark cell costs twice for every ordinary walk (owner 2026-12-12), and what must walk at the old
   * prices (an evade, a fight's own steps, the End, a flight) says so. Absent, the policy's price applies; an `escape` route is never priced.
   */
  readonly darkCost?: false;
  /** Told of each block the route placed as scaffold, once the world confirmed it, and of a placement whose click went out when the route was cut (its block may stand). */
  readonly onPlacement?: (placement: { readonly position: BlockPosition; readonly stateId: number }) => void;
  /** Told once per terminal calculation of the run's searches (complete, partial or failed). Observation only; omitted, nothing changes. */
  readonly onSearchSettled?: (search: NavigationSearchSettled) => void;
  /** Told the cell of each break the server confirmed, once. Observation only; omitted, nothing changes. */
  readonly onBreakConfirmed?: (cell: BlockPosition) => void;
}

/** The operation navigation exists to offer: one goal in, one settled route out. */
export type Navigate = (options: NavigateOptions) => Promise<NavigationResult>;

function outcomeReason(outcome: Exclude<NavigationOutcome, { kind: "completed" }>): string {
  if (outcome.kind === "stopped") return outcome.reason;
  const failure = outcome.failure;
  if (failure.kind === "internal_error") return failure.message;
  if (failure.kind === "invalid_goal" || failure.kind === "world_unavailable") return failure.observation;
  if (failure.kind === "no_path" || failure.kind === "search_limit") return describeCalculationFailure(failure);
  if (failure.kind === "no_progress") return `${failure.reason}: ${failure.observation}`;
  if (failure.kind === "resource_changed" || failure.kind === "restoration_incomplete") return failure.observation;
  return failure.movement.observation;
}

/** The block a route could not break, when a failed break is what ended it. */
export function failedBreakOf(outcome: NavigationOutcome): BlockPosition | undefined {
  if (outcome.kind !== "failed") return undefined;
  const failure = outcome.failure;
  const movement: MovementFailure | undefined =
    failure.kind === "movement_failed" ? failure.movement
      : failure.kind === "no_progress" ? failure.movement
        : undefined;
  return movement?.operation?.kind === "break" ? movement.operation.position : undefined;
}

/** Whether the route itself ended the run: no path, a search or progress that ran out, a movement that failed. */
function isRouteFailure(failure: NavigationFailure): boolean {
  return failure.kind === "no_path" || failure.kind === "search_limit" || failure.kind === "no_progress" || failure.kind === "movement_failed";
}

/** Plan, execute, and settle one route through the package-local navigator. */
export async function runNavigation(navigator: Navigator, options: NavigateOptions): Promise<NavigationResult> {
  options.signal?.throwIfAborted();
  const startedAt = monotonicNow();
  // Every reason this route may stop, composed into the one signal the engine
  // takes. Whichever source aborts first supplies the reason the outcome
  // reports; nothing below this line installs a listener of its own.
  const stops = [options.signal, options.stopSignal];
  using deadline = options.timeoutMs === undefined ? null : armTimeout(options.timeoutMs);
  if (deadline) stops.push(deadline.signal);
  const signal = AbortSignal.any(stops.filter((source) => source !== undefined));
  const admission = navigator.startRun({
    goal: options.goal,
    policy: options.movements,
    ...(options.routeAdmission && { routeAdmission: options.routeAdmission }),
    ...(options.supportedWalkGuard && { supportedWalkGuard: options.supportedWalkGuard }),
    ...(options.onArrival && { onArrival: options.onArrival }),
    ...(options.onCalculationFailure && { onCalculationFailure: options.onCalculationFailure }),
    ...(options.onPlacement && { onPlacement: options.onPlacement }),
    ...(options.onSearchSettled && { onSearchSettled: options.onSearchSettled }),
    ...(options.onBreakConfirmed && { onBreakConfirmed: options.onBreakConfirmed }),
    stepField: options.stepField,
    ...(options.darkCost === false && { darkCost: false as const }),
    ...(options.escape && { escape: true }),
    ...(options.hurtingDropRetry !== undefined && { hurtingDropRetry: options.hurtingDropRetry }),
    signal,
    // Commit a useful partial route instead of retaining an ever-growing A*
    // frontier. Without this qualified boundary cavern-ore-return expanded
    // 100,548 nodes and 652 MB RSS without taking its first physical step.
    searchLimits: {
      ...DEFAULT_SEARCH_LIMITS,
      ...options.searchLimits,
    },
    continuationSearchLimits: {
      ...DEFAULT_CONTINUATION_SEARCH_LIMITS,
      ...options.searchLimits,
    },
  });
  if (admission.kind === "busy") throw new Error(`Navigation is busy with run ${admission.activeRunId}.`);

  const outcome = await admission.handle.outcome;
  const pending = outcome.evidence.unrestoredPassages
    .map(({ position, observation }) => `Doorway at ${position.x},${position.y},${position.z}: ${observation}`)
    .join(" ");
  // The action's own cancellation is not a route result; it is rethrown so
  // the action runner sees it. A stop signal or a timeout is.
  if (options.signal?.aborted && pending) {
    throw new Error(`${outcome.kind === "completed" ? "Navigation cancelled." : outcomeReason(outcome)} ${pending}`);
  }
  options.signal?.throwIfAborted();
  const elapsedMs = elapsedSince(startedAt);
  const escapeEvidence = {
    ...(outcome.evidence.escapeRelaxed?.length && { escapeRelaxed: outcome.evidence.escapeRelaxed }),
    ...(outcome.evidence.hurtingDrops?.length && { hurtingDrops: outcome.evidence.hurtingDrops }),
  };
  if (outcome.kind === "completed") return { status: "completed", elapsedMs, ...escapeEvidence };
  const failedBreak = failedBreakOf(outcome);
  return {
    status: "stopped",
    reason: [outcomeReason(outcome), pending].filter(Boolean).join(" "),
    elapsedMs,
    ...escapeEvidence,
    ...(outcome.kind === "failed" && outcome.failure.kind === "no_path" && {
      ...(outcome.failure.refusedDrop && { refusedDrop: outcome.failure.refusedDrop }),
      ...(outcome.failure.health !== undefined && { health: outcome.failure.health }),
      ...(outcome.failure.criticalHealth !== undefined && { criticalHealth: outcome.failure.criticalHealth }),
    }),
    ...(failedBreak && { failedBreak }),
    ...(outcome.kind === "failed" && isRouteFailure(outcome.failure) && { routeFailed: true as const }),
    ...(outcome.kind === "failed" && outcome.failure.kind === "no_progress" && outcome.failure.reason === "route_refused" && { routeRefused: true as const }),
    ...(outcome.kind === "failed" && (outcome.failure.kind === "no_path" || outcome.failure.kind === "search_limit") && {
      calculationFailed: true as const,
      closest: outcome.failure.kind === "no_path" ? outcome.failure.closest.position : outcome.failure.limit.closest.position,
    }),
  };
}
