/**
 * The per-bot navigation runtime: one construction, one owner, one disposal.
 *
 * The session builds this once for a connected bot and hands the result to
 * whoever needs to move it. There is no registry and no lookup — if you hold a
 * runtime you have navigation, and if you do not, you cannot reach it.
 *
 * This is not the caller-facing boundary — `src/navigation/index.ts` is.
 */
import { EscapeHolds } from "./escape-holds.js";
import { CoverWatch, coveredCellReader, type CoverExit } from "./cover-watch.js";
import { readNavigationPolicy } from "../survival/state/navigation-policy.js";
import type { RouteOutcomes } from "./route-outcomes.js";
import { Diving } from "./diving.js";
import { botEyesInWater } from "../world/eyes-in-water.js";
import { elapsedSince, monotonicNow } from "../utils/monotonic-clock.js";
import type { Bot } from "mineflayer";
import { breakBlockInPlace, type BreakBlockInPlace } from "./execution/in-place-break.js";
import { MineflayerBot, installNetherVinePhysics, mineflayerBotSurface, type MineflayerBotSurface } from "./mineflayer/bot.js";
import { createMineflayerMovementPolicy, type MineflayerMovementPolicyOptions } from "./mineflayer/movement-policy.js";
import { MineflayerWorldView } from "./mineflayer/world.js";
import { isWater } from "./world/block-geometry.js";
import { openWaterSurface } from "./world/swimming.js";
import { blockPosition, type WorldView } from "./world/world.js";
import type { MovementPolicy } from "./movements/policy.js";
import type { Navigate, NavigateOptions, NavigationResult } from "./navigate.js";
import { navigateAroundDragonBreath } from "./navigate-around-dragon-breath.js";
import { createNavigator, type Navigator } from "./orchestration/navigator.js";
import { waterStancesHeld } from "./steering/hold-water-position.js";
import type { RouteAdmissionProvider } from "./route-admission.js";
import type { StepFieldProvider } from "./step-field.js";
import type { NavigationEvent, TelemetrySink } from "./telemetry/index.js";

/**
 * Everything one connected bot's navigation offers.
 *
 * Route execution and in-place excavation share the same world and bot adapter.
 */
export interface NavigationRuntime extends AsyncDisposable {
  /** First planned open-sky destination of a foreground route; reporting never changes execution. */
  coverExit(): CoverExit | null;
  /** Called when a new foreground action is admitted, including actions without routes. */
  clearCoverExit(): void;
  /** Remaining-air floor while navigation owns a verified dive, otherwise null. */
  diveBackstop?(): number | null;
  /** The world as navigation observes it, for callers that judge blocks the way routes do. */
  readonly world: WorldView;
  readonly navigate: Navigate;
  /**
   * While the returned handle is open every route of this bot starts as an escape (`NavigateOptions.escape`): the
   * session holds it around a pinned bot's movement action, so no action passes the flag down by hand.
   */
  routesAsEscape(): Disposable;
  readonly breakBlockInPlace: BreakBlockInPlace;
  /**
   * Register the one provider every search asks for its step field.
   *
   * The session calls this once, from the one place that holds both this
   * runtime and whatever knows which cells are worth avoiding. Every route
   * then gets the field by default, and a route that must not have it passes
   * `stepField: null`.
   */
  setStepFieldProvider(provider: StepFieldProvider): void;
  /**
   * Register the one provider asked, at each route commit and each step boundary, whether the route may be walked.
   *
   * Unlike the step field this is a prohibition: a refused route ends the run (`no_progress`, `route_refused`) with the
   * provider's text, and no other search is made. `null` clears it. The provider is read each time, so the caller
   * returns null when no obligation holds.
   */
  setRouteAdmissionProvider(provider: RouteAdmissionProvider | null): void;
  /** Whether a route currently owns the bot. */
  readonly active: boolean;
  /** Whether navigation steers the body: a route, process or dive owns it, or a water stance is held (mining under water keeps its depth). */
  readonly steering: boolean;
  cancel(reason?: string): void;
  /** An admitted recovery owner will steer the airborne body after this route releases its controls. */
  releaseForTakeover(reason: string): void;
  onEvent(listener: (event: NavigationEvent) => void): () => void;
  close(): Promise<void>;
}

export function createMovements(bot: Bot, options?: MineflayerMovementPolicyOptions): MovementPolicy {
  return createMineflayerMovementPolicy(bot, options);
}

export interface NavigationRuntimeOptions {
  /** Only the session's foreground owner may report; reflexes and yielding/takeover owners are excluded. */
  readonly foreground?: () => boolean;
  /** How long a new route waits for a cancelled one to settle before abandoning it (default 5 s). */
  readonly releaseWaitMs?: number;
  /** Told how every route of this bot ended, so the session can tell a failed route from another failure (see `RouteOutcomes`). */
  readonly routes?: RouteOutcomes;
}

/**
 * Ends the route and the dive when the bot dies, changes dimension (a portal respawn unloads every chunk and moves
 * the position, so a route in flight has nothing left to stand on) or loses its connection. Returns the unwatch.
 */
function endNavigationWhenBotIsLost(bot: Bot, cancelRequest: (reason: string) => void, navigator: Navigator): () => void {
  const botDied = () => {
    cancelRequest("bot died");
    navigator.terminateActive("bot died");
  };
  // Mineflayer already reports the new dimension by the time "respawn" fires.
  let dimension = bot.game.dimension;
  const botRespawned = () => {
    if (bot.game.dimension === dimension) return;
    cancelRequest("dimension changed");
    dimension = bot.game.dimension;
    navigator.terminateActive(`dimension changed to ${dimension}`);
  };
  const botEnded = () => { cancelRequest("connection ended"); navigator.terminateActive("connection ended"); };
  bot.on("death", botDied);
  bot.on("respawn", botRespawned);
  bot.on("end", botEnded);
  return () => {
    bot.removeListener("death", botDied);
    bot.removeListener("respawn", botRespawned);
    bot.removeListener("end", botEnded);
  };
}

/** Breaks the block in place unless the runtime is closed or the dive cannot spare the air, and tells the dive when the work is done. */
async function breakInPlaceWithinDive(
  { bot, world, navigationBot, diving, requireOpen }: { bot: Bot; world: WorldView; navigationBot: MineflayerBot; diving: Diving; requireOpen: () => void },
  options: Parameters<BreakBlockInPlace>[0],
): ReturnType<BreakBlockInPlace> {
  requireOpen();
  const block = world.blockAt(options.position.x, options.position.y, options.position.z);
  const evaluation = options.movements.evaluateBreak(block, options.position, world);
  const ticks = options.movements.digTimeEstimator.estimate(block, evaluation.tool, {
    submergedAtEyes: botEyesInWater(bot), onGround: bot.entity.onGround,
    ...navigationBot.observe().player,
  });
  const refused = diving.beforeWork(ticks);
  if (refused !== null) {
    options.signal?.throwIfAborted();
    return { status: "failed", reason: refused };
  }
  const result = await breakBlockInPlace({ world, bot: navigationBot }, options);
  if (result.status === "broken") diving.workCompleted();
  return result;
}

/** Feed the dive and passive cover observers before publishing a committed route to external listeners. */
function createNavigationTelemetry(bot: Bot, diving: Diving, cover: CoverWatch, foreground: (() => boolean) | undefined, listeners: Set<(event: NavigationEvent) => void>): TelemetrySink {
  return {
    emit(event) {
      if (event.kind === "route_committed") diving.committed(event.plan);
      // Diving.active spans dry requests too; owned means the committed route actually claimed a verified dive.
      cover.observe(event, readNavigationPolicy(bot).report_open_sky && foreground?.() === true && !diving.owned);
      for (const listener of [...listeners]) listener(event);
    },
    error(runId, cause) {
      process.stderr.write(
        `[mine-ai-mcp] Navigation run ${runId} failed internally: ${cause instanceof Error ? cause.stack || cause.message : String(cause)}\n`,
      );
    },
  };
}

/** Whether `pending` settled (either way) within `ms`; the timer is always cleared. */
async function settledWithin(pending: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    pending.then(() => true, () => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
  ]);
  clearTimeout(timer);
  return settled;
}

/** The dive owns its preflight and swim-back controls. A guarded request can only own a supported walk. */
async function runGuardedNavigation(bot: Bot, surface: MineflayerBotSurface, world: WorldView, navigate: Navigate, request: NavigateOptions,
  cancelled: AbortSignal): Promise<NavigationResult> {
  const started = monotonicNow();
  request.signal?.throwIfAborted();
  const stopSignal = AbortSignal.any([cancelled, ...(request.stopSignal ? [request.stopSignal] : [])]);
  if (stopSignal.aborted) return { status: "stopped", reason: String(stopSignal.reason), elapsedMs: elapsedSince(started) };
  const { isInWater, position } = surface.entity;
  const feet = blockPosition(position);
  const read = (x: number, y: number, z: number) => world.blockAt(x, y, z);
  if (isInWater || isWater(read(feet.x, feet.y, feet.z)) || botEyesInWater(bot) || openWaterSurface(read, feet)) {
    return { status: "stopped", reason: "route_refused: The guarded walk requires dry footing at admission.",
      elapsedMs: elapsedSince(started), routeRefused: true, routeFailed: true };
  }
  try {
    return await navigate({ ...request, stopSignal });
  } catch (error) {
    request.signal?.throwIfAborted();
    if (cancelled.aborted) return { status: "stopped", reason: String(cancelled.reason), elapsedMs: elapsedSince(started) };
    throw error;
  }
}

/** Owns the request even between engine runs, when cancelling the current navigator handle is insufficient. */
function createNavigationRequests({ bot, surface, world, diving, navigator, navigate, requireOpen, activeRoute, routes, releaseWaitMs }: {
  bot: Bot; surface: MineflayerBotSurface; world: WorldView; diving: Diving; navigator: Navigator; navigate: Navigate;
  requireOpen: () => void;
  activeRoute: { current: Promise<NavigationResult> | null }; routes: RouteOutcomes | undefined; releaseWaitMs: number;
}) {
  let active: {
    readonly pending: Promise<NavigationResult>;
    readonly signal: AbortSignal | undefined;
    readonly onToolSelected: NavigateOptions["onToolSelected"];
    readonly guardedStop: AbortController | undefined;
    cancelled: boolean;
  } | null = null;
  const escapes = new EscapeHolds();
  const cancel = (reason: string): void => {
    active?.guardedStop?.abort(reason);
    diving.cancel(reason);
  };
  /**
   * The slot held by a cancelled request is waited for, then abandoned: "busy" never outlives the owner (run 14b: a
   * stalled navigate waited for a tick for good and every later route was refused busy). A live one is still busy.
   */
  const releaseCancelled = async (): Promise<void> => {
    const held = active;
    if (held === null) return;
    if (!held.cancelled && !held.signal?.aborted) throw new Error("Navigation is busy with another request.");
    const settled = await settledWithin(held.pending, releaseWaitMs);
    if (active !== held) {
      if (active !== null) throw new Error("Navigation is busy with another request.");
      return;
    }
    if (!settled) {
      cancel("abandoned: its owner stopped it and it did not settle");
      navigator.abandonActive("abandoned: its owner stopped it and it did not settle");
      activeRoute.current = null;
      active = null;
    }
  };
  return {
    get pending() { return active?.pending; },
    get guarded() { return active?.guardedStop !== undefined; },
    get onToolSelected() { return active?.onToolSelected; },
    routesAsEscape: () => escapes.hold(),
    cancel,
    markCancelled() { if (active) active.cancelled = true; },
    run: async (options: NavigateOptions) => {
      requireOpen();
      await releaseCancelled();
      requireOpen();
      if (active !== null) throw new Error("Navigation is busy with another request.");
      const request = escapes.active ? { ...options, escape: true } : options;
      const guardedStop = request.supportedWalkGuard ? new AbortController() : undefined;
      // Register the guarded request before it can notify observers during route startup.
      const run = guardedStop
        ? Promise.resolve().then(() => runGuardedNavigation(bot, surface, world, navigate, request, guardedStop.signal))
        : diving.run(request, navigate);
      const pending = run.then((result) => routes?.note(result) ?? result);
      const held = { pending, signal: options.signal, onToolSelected: options.onToolSelected, guardedStop, cancelled: false };
      active = held;
      try { return await pending; }
      finally { if (active === held) active = null; }
    },
  };
}

/** Build the navigation runtime for one connected Mineflayer bot. */
export function createNavigationRuntime(bot: Bot, options: NavigationRuntimeOptions = {}): NavigationRuntime {
  // Built in dependency order: the world view, the bot port over it, and the
  // navigator that looks at and acts on the bot through that port.
  const world = new MineflayerWorldView(bot);
  const cover = new CoverWatch(coveredCellReader(bot, world));
  const diving = new Diving(bot, world, (state) => telemetry.emit({ kind: "dive", runId: "dive", atMs: Date.now(), state }));
  const surface = mineflayerBotSurface(bot);
  const releaseNetherVinePhysics = installNetherVinePhysics(surface);
  const navigationBot = new MineflayerBot(surface, world, () => diving.owned, () => requests.onToolSelected);
  const listeners = new Set<(event: NavigationEvent) => void>();
  const telemetry = createNavigationTelemetry(bot, diving, cover, options.foreground, listeners);
  const navigator = createNavigator({ world, bot: navigationBot, telemetry });
  const activeRoute: { current: Promise<NavigationResult> | null } = { current: null };
  let closed = false;
  const requireOpen = (): void => {
    if (closed) throw new Error("This navigation runtime is closed.");
  };
  const navigate: Navigate = (options) =>
    navigateAroundDragonBreath({ bot, navigator, listeners, isClosed: () => closed, requireOpen, activeRoute }, options);
  const requests = createNavigationRequests({ bot, surface, world, diving, navigator, navigate, requireOpen, activeRoute,
    routes: options.routes, releaseWaitMs: options.releaseWaitMs ?? 5_000 });
  const stopWatchingBot = endNavigationWhenBotIsLost(bot, requests.cancel, navigator);

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    requests.cancel("navigation runtime closed");
    navigator.terminateActive("navigation runtime closed");
    if (requests.pending) await requests.pending.catch(() => undefined);
    if (activeRoute.current) await activeRoute.current.catch(() => undefined);
    navigationBot.clearOwnedControls();
    stopWatchingBot();
    releaseNetherVinePhysics();
    world.close();
    listeners.clear();
  };

  return {
    world,
    coverExit: () => cover.snapshot(),
    clearCoverExit: () => cover.clear(),
    diveBackstop: () => diving.backstop(),
    navigate: requests.run,
    routesAsEscape: requests.routesAsEscape,
    breakBlockInPlace: (options) => breakInPlaceWithinDive({ bot, world, navigationBot, diving, requireOpen }, options),
    setStepFieldProvider: (provider) => navigator.setStepFieldProvider(provider),
    setRouteAdmissionProvider: (provider) => navigator.setRouteAdmissionProvider(provider),
    get active() {
      return requests.guarded || diving.active || navigator.active !== null;
    },
    get steering() { return this.active || waterStancesHeld(bot) > 0; },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cancel(reason = "cancelled") {
      requests.markCancelled();
      requests.cancel(reason);
      navigator.cancelActive(reason);
    },
    releaseForTakeover(reason) {
      requests.markCancelled();
      requests.cancel(reason);
      navigator.terminateActive(reason);
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}
