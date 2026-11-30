/**
 * What a navigate route with no path tries before it gives up (spec 2026-11-29-destructive-orders-rest, Design C): once
 * more with a fallback scaffold block, then, for a bot shut in by protected regions not its own, a leg out of them.
 * The leg out first keeps every region refused (a room with an open door is walked out of); only when that finds no
 * path either does it open the regions holding the start, for that one leg, then plan the asked route again with them
 * refused. Once per leg of the call; the result says what was opened.
 */
import type { Bot } from "mineflayer";
import { outsideRegionsGoal, type Goal, type MovementPolicy, type NavigationResult } from "../../navigation/index.js";
import type { MineflayerMovementPolicyOptions } from "../../navigation/mineflayer/movement-policy.js";
import { openRegionKey } from "../../navigation/mineflayer/movement-policy.js";
import { navigationFeet } from "../../navigation/world/block-geometry.js";
import { protectedRegionAt, readProtectedRegions, type ProtectedRegion } from "../../world/protected-regions.js";
import type { NavigationEvidence, NavigateRequest } from "./contract.js";
import { navigateOutcomes } from "./contract.js";
import { keptScaffoldOption, scaffoldFallbackFor } from "./keep-items.js";

/** A region a leg out opened: its holder, its id (null for a peer's: ids belong to one file), its owner, whether another bot stored it. */
export type OpenedRegion = NonNullable<NavigationEvidence["regionsOpened"]>[number];

/** What the retries read and record on the navigate leg. */
export interface NoPathLeg {
  readonly bot: Bot;
  readonly request: NavigateRequest;
  readonly dependencies: { readonly createMovements: (bot: Bot, options?: MineflayerMovementPolicyOptions) => MovementPolicy };
  /** The navigate call's lifetime, shared by its legs: what a leg out opens is recorded for the whole call. */
  readonly lifetime: AbortSignal;
  /** Scaffold stock before the route, by item: the fallback block is added when it is used. */
  readonly scaffoldInventoryBefore: Map<string, number>;
  /** The leg out of foreign regions was tried: never twice in one leg. */
  regionExitTried: boolean;
}

const openedByCall = new WeakMap<AbortSignal, readonly OpenedRegion[]>();

/**
 * The regions the legs out of one navigate call opened (by its lifetime), for every leg's evidence: a call that goes on
 * through a further leg (a climb, a crossing) still says what it opened, as its digs (`digCounterOf`).
 */
export function regionsOpenedBy(lifetime: AbortSignal): readonly OpenedRegion[] {
  return openedByCall.get(lifetime) ?? [];
}

/** One planned and walked route of the leg to `goal`: with the request's movements (plus the fallback scaffold), or with `movements`. */
export type RouteAttempt = (goal: Goal, options: { readonly scaffoldFallback: boolean; readonly movements?: MovementPolicy }) => Promise<NavigationResult>;

/** The movement options a navigate request asks for: its dig and scaffold switches and its kept and reserved items. */
export function requestMovementOptions(request: NavigateRequest): MineflayerMovementPolicyOptions {
  return { scaffolding: request.scaffold, allowDigging: request.dig, ...keptScaffoldOption(request) };
}

/** How a result names an opened region: a peer's by its holder only, since its id is one of another bot's file. */
export function describeOpenedRegion(region: OpenedRegion): string {
  return region.peer
    ? `${region.heldBy}'s protected area (owner ${region.owner})`
    : `${region.heldBy}'s protected area #${region.regionId} (owner ${region.owner})`;
}

type StoppedRoute = Extract<NavigationResult, { status: "stopped" }>;
const noPath = (route: NavigationResult): route is StoppedRoute => route.status === "stopped" && route.calculationFailed === true;
const withElapsed = (route: NavigationResult, earlierMs: number): NavigationResult => ({ ...route, elapsedMs: route.elapsedMs + earlierMs });

/** The regions holding the bot's feet or head cell that are not its own (own: stored by it, for itself, as `movement-policy.ts`). */
function foreignRegionsHolding(bot: Bot): ProtectedRegion[] {
  const feet = navigationFeet(bot.entity.position, bot.entity.onGround);
  const cells = [feet, { x: feet.x, y: feet.y + 1, z: feet.z }];
  return readProtectedRegions(bot).filter((region) =>
    cells.some((cell) => protectedRegionAt([region], bot.game.dimension, cell.x, cell.y, cell.z, bot.username) !== null));
}

/**
 * After the asked route (`route`) found no path: once more with the fallback scaffold when the request's list holds no
 * block carried, then the leg out of foreign regions. Returns the last asked route, its time summed with the legs'.
 */
export async function retryAfterNoPath(leg: NoPathLeg, route: NavigationResult, attempt: RouteAttempt, goal: Goal): Promise<NavigationResult> {
  const { bot, request } = leg;
  // No path and none of the policy's scaffold blocks carried (a bot stranded on a perch with only stone): plan
  // once more with the common block it holds the most of, and report the stock it spends beside the others.
  const fallback = noPath(route) ? scaffoldFallbackFor(bot, request) : null;
  if (fallback !== null) {
    leg.scaffoldInventoryBefore.set(fallback.name, bot.inventory.count(fallback.type, null));
    route = withElapsed(await attempt(goal, { scaffoldFallback: true }), route.elapsedMs);
  }
  if (!noPath(route) || leg.regionExitTried) return route;
  const foreign = foreignRegionsHolding(bot);
  if (foreign.length === 0) return route;
  leg.regionExitTried = true;
  return leaveForeignRegions(leg, { route, goal, scaffoldFallback: fallback !== null }, foreign, attempt);
}

/**
 * Leg A with every region refused, then, when it finds no path, leg B with `foreign` opened; after either reaches
 * outside, the asked route (`asked`: its failed result, its goal and its scaffold fallback) once more. A leg out that
 * ends otherwise leaves the asked failure, with the leg's reason appended.
 */
async function leaveForeignRegions(
  leg: NoPathLeg,
  asked: { readonly route: StoppedRoute; readonly goal: Goal; readonly scaffoldFallback: boolean },
  foreign: readonly ProtectedRegion[],
  attempt: RouteAttempt,
): Promise<NavigationResult> {
  const { bot, request } = leg;
  const out = outsideRegionsGoal(foreign, bot.game.dimension);
  const opened = foreign.map(({ heldBy, regionId, owner, peer }) => ({ heldBy, regionId: peer ? null : regionId, owner, peer }));
  let spentMs = asked.route.elapsedMs;
  let legOut = await attempt(out, { scaffoldFallback: false });
  spentMs += legOut.elapsedMs;
  if (noPath(legOut)) {
    const movements = leg.dependencies.createMovements(bot, { ...requestMovementOptions(request), openRegions: new Set(foreign.map(openRegionKey)) });
    legOut = await attempt(out, { scaffoldFallback: false, movements });
    spentMs += legOut.elapsedMs;
    if (legOut.status === "completed") openedByCall.set(leg.lifetime, [...regionsOpenedBy(leg.lifetime), ...opened]);
  }
  if (legOut.status === "completed") return withElapsed(await attempt(asked.goal, { scaffoldFallback: asked.scaffoldFallback }), spentMs);
  const area = opened.map(describeOpenedRegion).join(", ");
  return { ...asked.route, reason: `${asked.route.reason}${navigateOutcomes.regionNotLeft(area, legOut.reason)}`, elapsedMs: spentMs };
}
