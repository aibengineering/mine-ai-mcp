/**
 * Mine matching blocks until the caller's inventory quantity is satisfied.
 * The target set is one continuously revalidated composite goal: excavation
 * goals price the work remaining at each stance, and drop goals recover the
 * items that work leaves behind. Search owns approach and dig selection;
 * this process owns quantities, target observation, and lava preparation.
 */
import type { Bot } from "mineflayer";
import { cellKey, waitForTicksOrCancel } from "../../../utils/index.js";
import { STANDING_EYE_HEIGHT } from "../../../world/block-visibility.js";
import type { useItemAt } from "../../../world/item-use.js";
import type { PlaceIntoCell } from "../../../world/placement.js";
import {
  describeCalculationFailure, type BlockPosition, type BreakBlockInPlace,
  type MovementPolicy, type Navigate, type NavigationResult,
} from "../../index.js";
import type { NavigationArrivalResult, NavigationCalculationFailureEvent,
  NavigationCalculationFailureResult } from "../../orchestration/process-events.js";
import { botEyesInWater } from "../../../world/eyes-in-water.js";
import { createTurnYield, type TurnYieldOptions } from "../../../utils/turn-yield.js";
import type { DropLossObserver } from "./mine-drops.js";
import type { MineTargetDecision } from "./target-safety.js";
import { MineTargeting } from "./mine-targeting.js";
import { castInReach, recoverWaterInReach, sealAndBreakInReach } from "./mine-in-reach.js";
import type { GuardedRoute, MineRouteGuard, MineRunGuard } from "./mine-route-guard.js";
import { isDropTarget, targetIdentity, targetInSight, workingCells } from "./mine-target-goal.js";
import { mineStopAfterScan, routingRefusedResult, settledMineResult, type MineResult } from "./mine-result.js";
export type { MineResult } from "./mine-result.js";

import type { MineScan } from "./mine-target-scan.js";
export { MAX_MINE_TARGETS, type MineScan } from "./mine-target-scan.js";

/** A loaded Mineflayer block, which is what `matches` is asked about. */
export type MinecraftBlock = NonNullable<ReturnType<Bot["blockAt"]>>;

/**
 * Stopped routes in a row, with nothing broken or gained between them, before
 * mining settles as stopped. Each stop already gives up one target, but a
 * lava pool casts a fresh obsidian target for every one given up, and a bot
 * pinned in its own poured water stopped forty such routes in a row.
 */
const MAX_FRUITLESS_STOPS = 5;

/** A loaded matching block is owned by its world cell. */
export interface MineBlockTarget {
  readonly position: BlockPosition;
  readonly kind: "block";
  /**
   * Whether a route may break this cell on its way into it. False when liquid
   * touches it: the flood rule refuses such a break in passing, so the process
   * walks into reach, closes the lava faces, and breaks it in place.
   */
  readonly routeMayBreak: boolean;
  readonly drained?: true;
  readonly excludedStances: ReadonlySet<string>;
}

/** A live Mineflayer item remains the same target while its position changes. */
export interface MineDropTarget {
  readonly position: BlockPosition;
  readonly kind: "drop";
  readonly entityId: number;
}

/** A broken source bridges the packet interval before its item entity exists. */
export interface MineAnticipatedDropTarget {
  readonly position: BlockPosition;
  readonly kind: "anticipated_drop";
}

/** An observed item vanished while Mineflayer is still applying its pickup. */
export interface MineSettlingDropTarget {
  readonly position: BlockPosition;
  readonly kind: "settling_drop";
  readonly entityId: number;
}

/**
 * A lava pool the request can cast into, held at its nearest source.
 *
 * Obsidian is the one block a bot manufactures rather than finds, so when a
 * cast request has nothing to mine the lava becomes a target like any other:
 * the route walks to it, the loop pours where it arrives, and the obsidian
 * that forms is an ordinary block target for the next pass.
 */
export interface MinePoolTarget {
  readonly position: BlockPosition;
  readonly kind: "pool";
  readonly sources: readonly BlockPosition[];
  readonly excludedStances: ReadonlySet<string>;
}

/** Water left by a cast must return to its bucket before mining resumes. */
export interface MineWaterTarget {
  readonly kind: "water";
  readonly position: BlockPosition;
  readonly excludedStances: ReadonlySet<string>;
}

/** One thing worth standing at: a block to break, an item to walk over, or a pool to pour on. */
export type MineTarget =
  | MineBlockTarget
  | MineDropTarget
  | MineAnticipatedDropTarget
  | MineSettlingDropTarget
  | MinePoolTarget
  | MineWaterTarget;

export interface MineRequest extends DropLossObserver {
  /** Deliberate discards are excluded from both scans and anticipated drops. */
  readonly ignoredDropIds?: ReadonlySet<number>;
  /** Milliseconds on a monotonic clock; the drop and refresh timers read it. Tests inject a fake. */
  readonly now?: () => number;
  /** Which blocks count as ore. */
  readonly matches: (block: MinecraftBlock) => boolean;
  /** Identity of a previously selected block, independent of its current mining permission. */
  readonly matchesTracked?: (block: MinecraftBlock, before: MinecraftBlock | null) => boolean;
  /** Target-safety's rule for whether this loaded target can come out, given the caller's policy and world. */
  readonly canMine: (block: MinecraftBlock) => MineTargetDecision;
  /** Raw block-state IDs of the original asked kind, excluding additional targets. */
  readonly matchingStateIds: ReadonlySet<number>;
  /** Once per enabled cost scan with admitted asked blocks; returned cells share ordinary admission. */
  readonly additionalTargets?: (asked: readonly MineBlockTarget[]) => readonly BlockPosition[];
  /** Exact loaded cell, separate because Mineflayer also calls `matches` on palette blocks with null positions. */
  readonly exactTarget?: BlockPosition;
  /** Which dropped item names are worth walking to. */
  readonly collects: (itemName: string) => boolean;
  /**
   * Whether the caller has what it asked for. Baritone's `MineProcess` counts
   * matching items in the inventory itself; ours asks, because what counts as a
   * gain depends on loot tables and silk touch that belong with the caller.
   */
  readonly isSatisfied: () => boolean;
  /** Inventory gain already observed for this collection request. */
  readonly observedInventoryGain: () => number;
  readonly movements: MovementPolicy;
  /** Radius for finding lava pools to cast when no matching block is loaded. */
  readonly castSearchRadius: number;
  /** Search outward from the first empty scan until a loaded column reveals a target. */
  readonly explore: boolean;
  /** A bound on mining for a quantity that never arrives. */
  readonly maximumBreaks: number;
  readonly signal?: AbortSignal;
  /** A policy stop observed between completed digs/routes, preserving safe settlement. */
  readonly stopSignal?: AbortSignal;
  /** Synchronous observer of each changed target set, including refreshes during a route. */
  readonly onTargets?: (targets: readonly MineTarget[]) => void;
  /** Optional per-scan cost budget and additional target distance; absent preserves the legacy scan. */
  /**
   * `admits`: the caller's admission of a target at this straight-line distance from the feet; a block it refuses is no
   * target of this scan, and it is listed in `MineScan.refused` (no exploring or casting in its place).
   */
  readonly targetCost?: {
    beginScan(): void;
    enabled?(): boolean;
    cost(position: BlockPosition): number | null;
    admits?(position: BlockPosition, distance: number): boolean;
  };
  /** Every actual scan, including unchanged target sets and candidates passed over by weighing. */
  readonly onScan?: (scan: MineScan) => void;
  /** Preserve observed matching-block removals even when this attempt is cancelled. */
  readonly onBroken?: (position: BlockPosition) => void;
  /** Ends the run once its routes keep getting nowhere; the caller keeps it across the runs of one attempt. */
  readonly routeGuard?: MineRouteGuard;
  /** Injectable physical effect for process regressions. */
  readonly breakInPlace: BreakBlockInPlace;
  /** Injectable physical placement: how a lava face is closed before a target break. */
  readonly placeInto: PlaceIntoCell;
  /**
   * How the bot uses its water bucket to cast this request's block out of a
   * lava source, or null when the block cannot be made that way — which is
   * every block but obsidian. With it, a run that finds no target and does
   * find lava makes its own targets rather than reporting none.
   */
  readonly cast: typeof useItemAt | null;
  /**
   * Route execution, injectable so the process can be exercised without a
   * server. Every bug this loop has had was in how it reacts to a route's
   * outcome, which is a question a fake can answer in a millisecond.
   */
  readonly route: Navigate;
  /** The clock and turn of the run's event-loop yield; tests drive them. */
  readonly turnYield?: TurnYieldOptions;
}


async function waitForProcessTick(bot: Bot, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await waitForTicksOrCancel(bot, 1, signal);
  signal?.throwIfAborted();
}

/** What a routed leg set out with, and how many routes in a row have stopped with nothing to show. */
interface RouteLeg {
  readonly targets: string;
  readonly work: string;
  readonly stops: { fruitless: number };
}

const targetsIdentity = (targets: readonly MineTarget[]) => targets.map(targetIdentity).join("|");

/** What the run has to show for itself: blocks broken and items gained. */
const confirmedWork = (request: MineRequest, targeting: MineTargeting) =>
  `${targeting.broken.length}:${request.observedInventoryGain()}`;

/** A route that stopped gives up one target or ends the run; null lets the loop go on. */
function afterStoppedRoute(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  leg: RouteLeg,
  route: Extract<NavigationResult, { status: "stopped" }>,
): MineResult | null {
  const currentTargets = targeting.refresh();
  // A refused match with nothing else admitted ends the run at the loop head (mineStopAfterScan), not as a stopped route.
  if (targeting.refused > 0 && currentTargets.length === 0) return null;
  if (targetsIdentity(currentTargets) !== leg.targets) return null;
  // A live item can vanish after pickup while the route still refers to it.
  // Productive work is not evidence that the remaining block is unreachable.
  if (confirmedWork(request, targeting) !== leg.work) {
    leg.stops.fruitless = 0;
    return null;
  }
  leg.stops.fruitless += 1;
  if (leg.stops.fruitless >= MAX_FRUITLESS_STOPS) {
    targeting.lastReason = `${MAX_FRUITLESS_STOPS} routes in a row stopped without breaking or gaining anything; the last: ${route.reason}`;
    return settledMineResult(targeting, "stopped");
  }
  // A goal the route could not reach is not a reason to abandon mining,
  // only that target. When a planned break is what failed, that block is
  // the one to give up; Baritone's `blacklistClosestOnFailure` guess of
  // the target nearest the bot dropped an untouched column instead.
  const blamed = route.failedBreak !== undefined && targeting.blacklistAt(route.failedBreak, route.reason);
  if (!blamed && !targeting.blacklistClosest(bot.entity.position, route.reason)) return settledMineResult(targeting, "stopped");
  return null;
}

/** A route that arrived: give up on a target when nothing changed, or end the run when none can be blamed. */
function afterArrivedRoute(bot: Bot, request: MineRequest, targeting: MineTargeting, leg: RouteLeg): MineResult | null {
  // A route can settle on the same tick that a new item entity arrives.
  // Re-open the scan at this physical boundary instead of treating the
  // callback's previously empty cache as proof that mining is finished.
  const current = targeting.refresh();
  // A route that arrives and changes nothing will arrive and change
  // nothing again. A target broken from beside it has a goal that is
  // satisfied where the bot already stands, so this is now reachable
  // rather than theoretical: give up on that target and say why, instead
  // of asking the navigator the same question until the caller's deadline.
  const idle = confirmedWork(request, targeting) === leg.work && targetsIdentity(current) === leg.targets && current.length > 0;
  if (!idle) return null;
  // Blame the target this stance serves, not merely the nearest one.
  const reason = "arrived, and nothing there could be broken";
  const feet = cellKey(bot.entity.position.floored());
  const served = current.find((target) =>
    target.kind === "block" && workingCells(bot, target, request.movements).some((cell) => cellKey(cell) === feet));
  const blamed = served !== undefined && targeting.blacklistAt(served.position, reason);
  if (!blamed && !targeting.blacklistClosest(bot.entity.position, reason)) return settledMineResult(targeting, "stopped");
  return null;
}

/** Whether a run about to end short goes on: a body left a refused cell, or the loop head has a stop or quantity to settle. */
async function goesOnPastShortEnd(request: MineRequest, targeting: MineTargeting, reasonSoFar: string | null): Promise<boolean> {
  if (targeting.isSatisfied()) return false;
  // What the end said of its rejections stays with the result already built, not with a run that goes on.
  targeting.lastReason = reasonSoFar;
  const reopened = await targeting.reopenBodyHeld({ signal: request.signal, stopSignal: request.stopSignal });
  return reopened || request.stopSignal?.aborted === true || targeting.isSatisfied();
}

/** The run's settlement once the route guard's refusal holds; asked only with no route and no work in flight. */
function settledByRouting(targeting: MineTargeting, guard: MineRunGuard | undefined): MineResult | null {
  const refusal = guard?.settle();
  return refusal ? routingRefusedResult(targeting, refusal) : null;
}

/** The request as one run reads it: under a route guard, each confirmed dig in place is progress too. */
function withReportedBreaks(request: MineRequest): MineRequest {
  const { routeGuard, breakInPlace } = request;
  return routeGuard ? { ...request, breakInPlace: routeGuard.reportingBreaks(breakInPlace) } : request;
}

export async function mine(bot: Bot, asked: MineRequest): Promise<MineResult> {
  const request = withReportedBreaks(asked);
  const targeting = new MineTargeting(bot, request);
  using guard = request.routeGuard?.watchRun(targeting, request.observedInventoryGain);
  const drive = request.route;
  const settle = (status: MineResult["status"]) => settledMineResult(targeting, status);
  const stops = { fruitless: 0 };
  const turn = createTurnYield("mine-process run", request.turnYield);

  for (;;) {
    await turn();
    // Asked after the turn: a pickup handled during it can have met the quantity.
    if (targeting.isSatisfied()) break;
    request.signal?.throwIfAborted();
    if (request.stopSignal?.aborted) {
      targeting.lastReason = String(request.stopSignal.reason);
      return settle("stopped");
    }
    if (targeting.broken.length >= request.maximumBreaks) return settle("exhausted");

    const targets = targeting.targets();
    const reasonSoFar = targeting.lastReason;
    const stopped = mineStopAfterScan(targeting, targets);
    if (stopped) {
      if (await goesOnPastShortEnd(request, targeting, reasonSoFar)) continue;
      return stopped;
    }

    if (await recoverWaterInReach(bot, request, targeting, request.signal)) continue;
    // Submerged work must occur inside navigation's scoped dive, including work already in reach.
    if (!botEyesInWater(bot) &&
      await sealAndBreakInReach(bot, request, targeting, request.signal)) continue;
    if (await castInReach(bot, request, targeting, request.signal)) continue;

    if (targeting.anticipatingDrop && targets.every(isDropTarget)) {
      // Nothing to walk to and nothing to break: let the server deliver the
      // pickup rather than asking again as fast as the loop can turn.
      await waitForProcessTick(bot, request.signal);
      continue;
    }

    // An attempt resumed with its searches already spent walks no further.
    const spent = settledByRouting(targeting, guard);
    if (spent) return spent;

    const leg = { targets: targetsIdentity(targets), work: confirmedWork(request, targeting), stops };
    using guarded = guard?.route();
    const route = await runRoute(bot, request, targeting, drive, guarded);
    if (targeting.isSatisfied()) break;
    // The route is joined: the refusal settles before any target is blamed. A policy stop settles at the loop head.
    const refused = request.stopSignal?.aborted ? null : settledByRouting(targeting, guard);
    if (refused) return refused;
    // A route the guard ended blames no target, also when progress has withdrawn the refusal since.
    if (guarded?.ended) continue;
    const ended = route.status === "stopped"
      ? afterStoppedRoute(bot, request, targeting, leg, route)
      : afterArrivedRoute(bot, request, targeting, leg);
    if (ended) return ended;
  }

  return settle("satisfied");
}

/** The route arrived: do the work in reach, or refuse the occluded stances and wait a tick before looking again. */
async function workAtArrival(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  signal: AbortSignal,
): Promise<NavigationArrivalResult> {
  if (targeting.isSatisfied() || targeting.broken.length >= request.maximumBreaks) return { kind: "completed" };

  const targets = targeting.refresh();
  if (targeting.isSatisfied() || targets.length === 0 || targeting.broken.length >= request.maximumBreaks)
    return { kind: "completed" };

  const acted =
    (await recoverWaterInReach(bot, request, targeting, signal)) ||
    (await sealAndBreakInReach(bot, request, targeting, signal)) ||
    (await castInReach(bot, request, targeting, signal));
  if (!acted) {
    excludeOccludedStances(bot, request, targeting, targets);
    // Baritone reaches this state once per client tick. Our continuation
    // callback can resolve again immediately, so wait for the next real
    // Mineflayer physics tick before evaluating the occupied drop cell.
    await waitForProcessTick(bot, signal);
  }

  return targeting.isSatisfied() || targeting.broken.length >= request.maximumBreaks
    ? { kind: "completed" }
    : { kind: "continue" };
}

/** A stone lip can occlude a target even from an adjoining cell: re-approach it instead of repeating the same arrival. */
function excludeOccludedStances(bot: Bot, request: MineRequest, targeting: MineTargeting, targets: readonly MineTarget[]): void {
  if (!bot.entity.onGround && Reflect.get(bot.entity, "isInWater") !== true) return;
  const feet = bot.entity.position.floored();
  const eye = bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0);
  for (const target of targets) {
    if (target.kind !== "block" || target.routeMayBreak) continue;
    const standsAtIt = workingCells(bot, target, request.movements).some((cell) => cellKey(cell) === cellKey(feet));
    if (standsAtIt && !targetInSight(bot, eye, target.position)) targeting.excludeBlockStance(target, feet);
  }
}

/** An inline search found no path: wait out a drop still arriving, else give up on the target nearest the failure. */
async function reviseAfterFailedCalculation(
  bot: Bot,
  targeting: MineTargeting,
  { failure, observation, signal }: NavigationCalculationFailureEvent,
  guarded: GuardedRoute | undefined,
): Promise<NavigationCalculationFailureResult> {
  const failedTarget = targeting.closestTarget(observation.position);
  if (failedTarget === null) {
    targeting.failExploration(describeCalculationFailure(failure));
    return { kind: "completed" };
  }
  if (failedTarget.kind === "drop" && targeting.dropInFlight(failedTarget.entityId)) {
    // A top log's item is initially too high for any pickup stance.
    // Let its native flight settle before judging reachability. Contact
    // with a block/fluid, disappearance, or cancellation ends this wait;
    // a stationary unreachable item still takes the blacklist path below.
    do {
      await waitForProcessTick(bot, signal);
    } while (targeting.dropInFlight(failedTarget.entityId) && !targeting.isSatisfied());
    targeting.refresh();
    return targeting.isSatisfied() ? { kind: "completed" } : { kind: "continue" };
  }
  // Only an in-flight packet transition has something left to wait for.
  // A live unreachable item can remain forever; waiting there drowned
  // the miner after a failed route into a water-filled pickup hole.
  if (failedTarget.kind === "anticipated_drop" || failedTarget.kind === "settling_drop") {
    const failedDrop = targetIdentity(failedTarget);
    for (;;) {
      await waitForProcessTick(bot, signal);
      const waitingTargets = targeting.refresh();
      if (targeting.isSatisfied() || waitingTargets.length === 0) return { kind: "completed" };
      const failedDropStillExists = waitingTargets.some((target) => targetIdentity(target) === failedDrop);
      if (!failedDropStillExists) return { kind: "continue" };
    }
  }
  // The guard's refusal covers every target the searches fell short of: none is given up for the search that spent it.
  if (guarded?.refuses()) return { kind: "completed" };
  const blacklisted = targeting.blacklistClosest(observation.position, describeCalculationFailure(failure));
  if (!blacklisted) return { kind: "completed" };

  const targets = targeting.refresh();
  return targets.length === 0 ? { kind: "completed" } : { kind: "continue" };
}

/**
 * One leg: walk under a goal that keeps re-evaluating, and stop as soon as the
 * quantity is met rather than finishing a route nobody needs any more.
 */
async function runRoute(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  drive: Navigate,
  guarded: GuardedRoute | undefined,
): Promise<NavigationResult> {
  const enough = new AbortController();
  const poll = setInterval(() => {
    guarded?.sample();
    if (targeting.isSatisfied()) enough.abort("the requested quantity is in the inventory");
  }, 100);
  const stops = [enough.signal, request.stopSignal, guarded?.options.stopSignal].filter((signal) => signal !== undefined);
  try {
    return await drive({
      movements: request.movements,
      goal: targeting.routeGoal(),
      ...guarded?.options,
      onArrival: ({ signal }) => {
        guarded?.arrived();
        return workAtArrival(bot, request, targeting, signal);
      },
      onCalculationFailure: (event) => reviseAfterFailedCalculation(bot, targeting, event, guarded),
      signal: request.signal,
      stopSignal: AbortSignal.any(stops),
    });
  } finally {
    clearInterval(poll);
  }
}
