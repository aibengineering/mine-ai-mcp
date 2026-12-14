// Watch one collect attempt's routes for getting nowhere, and end its mining at a safe boundary once they do.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { botEyesInWater } from "../../../world/eyes-in-water.js";
import { waitForServerTicks } from "../../../world/world-age.js";
import type { BreakBlockInPlace, NavigateOptions } from "../../index.js";
import { createMineRouteProgress, MINE_ROUTE_BACKSTOP_MS, MINE_ROUTE_SEARCH_LIMIT,
  type MineRouteProgress, type MineRoutingRefusal } from "./mine-route-progress.js";
import { unharvestableSeal, type Seal } from "./sealed-group.js";

/** The words a refused route ends with; the mining run replaces them with its own refusal. */
const ROUTE_REFUSAL = "the collection's route searches keep getting nowhere, so it walks no further";

/** How far a body walked, sample by sample (`AnchorTravel` is one); `reset` forgets the last place. */
export interface TravelMeter {
  add(position: { readonly x: number; readonly y: number; readonly z: number }, inWater: boolean): number;
  reset(): void;
}

/** Why a mining run was given up for routing without getting anywhere. */
export interface RoutingRefusal {
  readonly unproductiveSearches: number;
  readonly limit: number;
  /** Blocks walked over the attempt's mining runs. */
  readonly walked: number;
  /** What the counted searches could not harvest, as one boundary of a sealed group. */
  readonly seal: Seal;
}

/** What the guard reads of the targets a mining run works on. */
export interface WatchedTargets {
  /** Whether routes now walk at an admitted target: not while exploring or recovering cast water. */
  readonly routesToTargets: boolean;
  nearestTargetDistance(from: Vec3): number;
}

/** One route of a watched mining run: how it reports to the guard and where the guard ends it. */
export interface GuardedRoute extends Disposable {
  readonly options: Required<Pick<NavigateOptions, "routeAdmission" | "onSearchSettled" | "onBreakConfirmed" | "stopSignal">>;
  /** Whether the guard ended this route, at a boundary or for a stopped server. */
  readonly ended: boolean;
  /** Look at the body, the inventory and the targets for progress. */
  sample(): void;
  arrived(): void;
  /** Whether the refusal holds at this boundary; true ends the route. */
  refuses(): boolean;
}

/** One mining run under the guard; disposal suspends the attempt's deadline. */
export interface MineRunGuard extends Disposable {
  route(): GuardedRoute;
  /** Commit the refusal when it still holds, once no route and no work of the run is in flight. */
  settle(): RoutingRefusal | null;
}

/** What one mining run shows the guard. */
interface WatchedRun {
  readonly targets: WatchedTargets;
  readonly gained: () => number;
}

/**
 * Whether the server stopped while a refusal waits for a boundary: true once the world age stood still for the shared
 * stopped-clock bound. False when progress withdrew the refusal or the route ended; a moving world is left to end its
 * own work, however long.
 */
async function worldStopsWhileRefusalWaits(bot: Bot, progress: MineRouteProgress, routeEnded: AbortSignal): Promise<boolean> {
  try {
    return await waitForServerTicks(bot, Number.POSITIVE_INFINITY,
      { signal: routeEnded, until: () => progress.pending() === null }) === "stalled";
  } catch (error) {
    if (routeEnded.aborted) return false;
    throw error;
  }
}

/**
 * One collect attempt's guard, held across its mining runs: the progress state (search count, best distance, deadline),
 * the gain and the distance walked. Between runs (a reflex has the body) no deadline runs.
 */
export class MineRouteGuard {
  readonly #progress: MineRouteProgress;
  #gained = 0;
  #walked = 0;
  #expireRoute: (() => void) | null = null;

  constructor(private readonly bot: Bot, private readonly travel: TravelMeter) {
    this.#progress = createMineRouteProgress({
      limit: MINE_ROUTE_SEARCH_LIMIT,
      backstopMs: MINE_ROUTE_BACKSTOP_MS,
      onBackstop: () => this.#expireRoute?.(),
    });
  }

  /** The caller's in-place dig, with each break the server confirmed counted as progress. */
  reportingBreaks(breakInPlace: BreakBlockInPlace): BreakBlockInPlace {
    return async (options) => {
      const swing = await breakInPlace(options);
      if (swing.status === "broken") this.#progress.progress({ kind: "confirmed_break" });
      return swing;
    };
  }

  watchRun(targets: WatchedTargets, gained: () => number): MineRunGuard {
    const run = { targets, gained };
    // Where a reflex carried the body between two runs is not the attempt's walk.
    this.travel.reset();
    this.#progress.resume();
    return {
      route: () => this.#watchRoute(run),
      settle: () => this.#settle(run),
      [Symbol.dispose]: () => this.#progress.suspend(),
    };
  }

  /** The attempt is over: no deadline is left and every later report is ignored. */
  dispose(): void {
    this.#progress.dispose();
  }

  /** A gain or a new best approach is progress; the walk is added up for the refusal's words. */
  #observe({ targets, gained }: WatchedRun): void {
    const now = gained();
    if (now > this.#gained) this.#progress.progress({ kind: "inventory_gain" });
    this.#gained = now;
    const { position } = this.bot.entity;
    this.#progress.progress({ kind: "target_distance", blocks: targets.nearestTargetDistance(position.floored()) });
    this.#walked += this.travel.add(position, Reflect.get(this.bot.entity, "isInWater") === true);
  }

  #holds(run: WatchedRun): boolean {
    this.#observe(run);
    return run.targets.routesToTargets && this.#progress.pending() !== null;
  }

  #settle(run: WatchedRun): RoutingRefusal | null {
    if (!this.#holds(run)) return null;
    const refusal: MineRoutingRefusal | null = this.#progress.commitRefusal();
    if (refusal === null) return null;
    const { unproductiveSearches, limit, unharvestable } = refusal;
    return { unproductiveSearches, limit, walked: Math.round(this.#walked), seal: unharvestableSeal(this.bot, unharvestable) };
  }

  /** Bind one route's reports to the attempt until its disposal; what it reports later is ignored. */
  #watchRoute(run: WatchedRun): GuardedRoute {
    const closed = new AbortController();
    const cut = new AbortController();
    let ended = false;
    const live = () => !closed.signal.aborted;
    const endIfHeld = () => {
      if (!live() || !this.#holds(run)) return false;
      ended = true;
      return true;
    };
    // With the eyes under water navigation is still owed its routes: a dive swims back to air through this admission.
    const refuses = () => !botEyesInWater(this.bot) && endIfHeld();
    // The only wake-up a stopped server gives: a route waiting there reaches no boundary of its own. Stopping it
    // leaves the dive its swim back, so the water does not hold this one.
    this.#expireRoute = () => {
      void worldStopsWhileRefusalWaits(this.bot, this.#progress, closed.signal).then((stopped) => {
        if (stopped && endIfHeld()) cut.abort(ROUTE_REFUSAL);
        // A look at the world that failed ends nothing: the route's own end settles the refusal.
      }).catch(() => undefined);
    };
    // The first look sets the best distance the route has to beat.
    this.#observe(run);
    return {
      options: {
        stopSignal: cut.signal,
        // Once refused, what navigation still asks of this route (a swim back to air) is admitted.
        routeAdmission: () => ({ check: () => !ended && refuses() ? ROUTE_REFUSAL : null }),
        onSearchSettled: (search) => {
          if (!live()) return;
          this.#observe(run);
          // A search with no target to walk at (exploring, cast water) is not routing short of one.
          if (search.kind === "complete" || run.targets.routesToTargets) this.#progress.searchSettled(search);
        },
        onBreakConfirmed: () => {
          if (live()) this.#progress.progress({ kind: "confirmed_break" });
        },
      },
      get ended() { return ended; },
      sample: () => this.#observe(run),
      arrived: () => this.#progress.progress({ kind: "arrival" }),
      refuses,
      [Symbol.dispose]: () => {
        this.#expireRoute = null;
        closed.abort();
      },
    };
  }
}
