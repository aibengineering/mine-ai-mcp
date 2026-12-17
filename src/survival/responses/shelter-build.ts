// What a hide in progress shares between its steps (the build), and the steps that act on the bot: hold, centre, place, strike.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { centerOnCell, steeringPortFor, type NavigationRuntime } from "../../navigation/index.js";
import { monotonicNow } from "../../utils/index.js";
import { cellIntersectsBody } from "../../utils/geometry.js";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import type { ResponseContext } from "../control/combat/context.js";
import type { HideReason } from "../policy/combat/response.js";
import { serverPacedWallMs } from "../../world/world-age.js";
import { serverTickPace } from "../../world/server-tick-pace.js";
import { isInLava, isInWater } from "../perception/body.js";
import { isThreat } from "../perception/combat/threats.js";
import { buildProtection, fullProtectionBlock } from "../positioning/combat/build-protection.js";
import { countCapBlocks } from "../positioning/combat/hide-blocks.js";
import { protectionShell } from "../positioning/combat/planner.js";
import { occupiedCell } from "../../world/placement.js";
import { equipCombatLoadout, permittedMeleeLoadout } from "../weapons/equipment.js";
import type { CombatItemUse } from "../weapons/item-use.js";
import { canMeleeTarget, combatItemsForTarget, hasSweepBystander, sweepsOnSwing } from "../weapons/melee.js";
import { shieldFacing } from "../weapons/shield-facing.js";
import { attackAndRestart, swingReadiness, type SwingReadiness } from "../weapons/swing-readiness.js";
import { footingPending, recoverPendingFooting, withFootingClaim } from "./owned-footing.js";
import type { CoveredRecovery } from "./recover.js";
import { type Entity, shelterFeet, shelterIntruder, shelterIntruders } from "./shelter-cells.js";
import { clearShelterCell } from "./shelter-clearance.js";
import { describeShelterRefusal, type ShelterRefusal } from "./shelter-refusal.js";

export interface HideOptions {
  readonly navigation?: NavigationRuntime;
  readonly signal: AbortSignal;
  readonly threatContext: ResponseContext;
  /** Health at which the hole has done its job and the body is handed back. */
  readonly recoverTo: number;
  readonly maximumMs: number;
  /** Restrict both carried materials and existing cover for destructive hazards. */
  readonly blockNames?: readonly string[];
  /** The response owner can invalidate construction and recovery as its hazard changes. */
  readonly unsafe?: () => string | null;
  /** Healing alone must not hand the body back into an ongoing attack. */
  readonly holdWhile?: () => boolean;
  /** No healing source was available when this hostile hide was admitted. */
  readonly protective?: { readonly near: () => boolean };
  /** Why the hostile response hides; `cover` is admitted by the protective permission, any other or absent by healing. */
  readonly reason?: HideReason;
  /** Establish this side first when the caller knows the direction of knockback. */
  readonly firstWallDirection?: Vec3;
  /**
   * The caller's record of what this hide built, rewritten whenever `hideInPlace` ends, whether it returned, threw or was
   * aborted by a death: the result of an aborted hide is never returned, and its counts are what the receipt keeps.
   */
  readonly progress?: HideProgress;
}

/** What a hide had built when it ended: the counts of `HideResult` a fatal hide's outcome keeps (a cancel keeps none). */
export interface HideProgress {
  /** `hideInPlace` ran: false for a response that ended before it (a death in the preparation, a seated hide), whose receipt keeps no hide. */
  started: boolean;
  dug: number;
  walled: number;
  capped: boolean;
  swings: number;
  knocks: number;
}

/** A progress record of a hide that built nothing. */
export const noHideProgress = (): HideProgress => ({ started: false, dug: 0, walled: 0, capped: false, swings: 0, knocks: 0 });

/** One hide in progress: what the steps share, and the counters its result reports. */
export interface ShelterBuild {
  readonly bot: Bot;
  readonly options: HideOptions;
  readonly itemUse: CombatItemUse;
  /** The bot was already in a closed cell when the hide began. */
  readonly enclosed: boolean;
  /** Monotonic time (`monotonicNow()`) after which a hide that is still building gives up. */
  readonly constructionDeadline: number;
  dug: number;
  walled: number;
  capped: boolean;
  ate: string | null;
  swings: number;
  recovery: CoveredRecovery | null;
  /** Why the first placement that could have closed the box did not, for the record. */
  refusal: string | null;
  pass: number;
  /** Occupied cells in each pass; count is consecutive intruder passes, zero for other bodies. */
  readonly blockedCells: Map<string, { pass: number; count: number; reason: string }>;
  /** Footing recoveries inside this build; absent reads as none. */
  knocks?: number;
  /** The shaft this build excavated, kept across passes; absent or null before the first observed landing. */
  shaft?: ShelterShaft | null;
  /** The first placement the server refused or left unplaced: its cell and reason, kept for the receipt; absent until one fails. */
  firstPlacementRefusal?: PlacementRefusal;
}

/** One cell and why a placement there did not happen; a plain point, as the hide result goes into the survival receipt. */
export type PlacementRefusal = {
  readonly cell: { readonly x: number; readonly y: number; readonly z: number };
  readonly reason: string;
};

/**
 * The shaft of one build, kept so a pass that starts again continues it instead of digging another beneath it. `origin` is
 * the feet cell before the first dig, `bottom` the feet cell after the last observed landing and `descended` the cells
 * landed in, counted from `origin`; a dig that was predicted or only sent earns none of them. `complete` is set when the
 * shaft needs no further cell (its depth reached or the ground would not take another).
 */
export interface ShelterShaft {
  readonly origin: Vec3;
  readonly bottom: Vec3;
  readonly descended: number;
  readonly complete: boolean;
}

/** How a construction step leaves the pass: go round again from the top, or stop with this failure. */
export type StepEnd = "again" | StepFailure;

/** A step that ends the hide: the result's `failed` conclusion. */
export interface StepFailure {
  readonly kind: "failed";
  readonly error: string;
  readonly refusal?: ShelterRefusal;
}

export function shelterBlocks(build: ShelterBuild): number {
  return countCapBlocks(build.bot, build.options.blockNames);
}

export function shelterHazard(build: ShelterBuild): string | null {
  return build.options.unsafe?.() ?? null;
}

/**
 * The shell cells a pass recorded as blocked and that are occupied now, `<x,y,z> (<occupant>)` joined by `; `, or "". The
 * shell is the four sides at feet and head height and the cap, around the bot's current feet. Evaluated when a failure is
 * written, from any pass's record: a cell its occupant has left, or one outside the shell after the bot moved, is not named.
 */
export function blockedCellsText(build: ShelterBuild): string {
  const { bot } = build;
  const feet = shelterFeet(bot);
  const named = new Map<string, string>();
  // The closed box `shelter-cells.ts` tests: the cap comes out twice for a one-cell passage, the map keeps one entry.
  for (const cell of protectionShell(feet, [feet])) {
    const key = `${cell.x},${cell.y},${cell.z}`;
    const occupant = build.blockedCells.has(key) ? occupiedCell(bot, cell) : null;
    if (occupant) named.set(key, `${key} (${occupant})`);
  }
  return [...named.values()].join("; ");
}

/** Why a hide cannot build in water or lava: it needs ground under the bot, and the model reads what to do. */
export const SHELTER_IN_LIQUID =
  "[SHELTER] The bot is in water or lava: a shelter needs ground. Get out of the liquid first.";

/** The failure that ends a hide begun, or continued, with the body in a liquid; null on dry ground. */
export function shelterLiquidFailure(bot: Bot): StepFailure | null {
  return isInWater(bot) || isInLava(bot) ? { kind: "failed", error: SHELTER_IN_LIQUID } : null;
}

/**
 * What ends a wait of the shelter build besides its ticks: `"construction"` is the construction deadline (a construction
 * step must not outlive the hide); `{ wallDeadline }` is a monotonic time of the wait's own (a guard hold, `holdShelterGuard`),
 * so a guard still waits its ticks late in a hide, after the construction deadline.
 */
export type ShelterWaitBound = "construction" | { readonly wallDeadline: number };

/**
 * Wait `ticks` physics ticks, but never past `bound`: the wall clock ends a physics stream that has stopped (a lagging
 * server), so the pass that follows reaches its own check instead of hanging.
 */
export async function waitForShelterTicks(build: ShelterBuild, ticks: number, bound: ShelterWaitBound): Promise<void> {
  const { bot, options } = build;
  using ended = abortAt(bound === "construction" ? build.constructionDeadline : bound.wallDeadline);
  try {
    await waitForPhysicsTicks(bot, ticks, AbortSignal.any([options.signal, ended.signal]));
  } catch (cause) {
    options.signal.throwIfAborted();
    if (!ended.signal.aborted) throw cause;
  }
}

/** A signal that aborts at the monotonic time `deadline`; disposing it clears its timer. */
function abortAt(deadline: number): Disposable & { readonly signal: AbortSignal } {
  const ended = new AbortController();
  const timer = setTimeout(() => ended.abort(), Math.max(0, deadline - monotonicNow()));
  return { signal: ended.signal, [Symbol.dispose]: () => clearTimeout(timer) };
}

/** The failure of a hide still building at its deadline, naming the occupied cells that kept the shell open. */
export function shelterDeadlineFailure(build: ShelterBuild): StepFailure {
  const open = blockedCellsText(build);
  return {
    kind: "failed",
    refusal: describeShelterRefusal(build, "deadline"),
    error: `The shelter was not finished within ${Math.ceil(build.options.maximumMs / 1000)} s${open ? `; still open: ${open}` : ""}`,
  };
}

/** How an owned phase that met a knock ends: the body is back and the build goes on, or the hide ends with this failure. */
export type KnockEnd = "recovered" | StepFailure;

/**
 * Run one interruptible construction effect under the footing claim: a pending impulse aborts `knocked`, the effect
 * settles, and the hide recovers its own footing before the claim is left (P4-26 D1). The effect must settle without a
 * throw on `knocked`; it is not started when the impulse is already pending. `knock` is null when no impulse came.
 */
export async function ownShelterFooting<Value>(
  build: ShelterBuild,
  effect: (knocked: AbortSignal) => Promise<Value>,
): Promise<{ readonly value: Value | undefined; readonly knock: KnockEnd | null }> {
  const { threatContext } = build.options;
  const knocked = new AbortController();
  const observe = () => {
    if (footingPending(threatContext)) knocked.abort("external impulse requires footing recovery");
  };
  return await withFootingClaim(threatContext, async () => {
    build.bot.on("physicsTick", observe);
    try {
      observe();
      const value = knocked.signal.aborted ? undefined : await effect(knocked.signal);
      const met = knocked.signal.aborted || footingPending(threatContext);
      return { value, knock: met ? await recoverShelterFooting(build) : null };
    } finally {
      build.bot.off("physicsTick", observe);
    }
  });
}

/** What outranks a recovery's own outcome: the caller's abort (thrown on), a death, then the construction deadline. */
function recoveryOvertaken(build: ShelterBuild, deadline?: AbortSignal): StepFailure | null {
  build.options.signal.throwIfAborted();
  if (build.bot.health <= 0) return { kind: "failed", error: "[SHELTER] The bot died while building the shelter" };
  return deadline?.aborted || monotonicNow() >= build.constructionDeadline ? shelterDeadlineFailure(build) : null;
}

/** A recovery that ran and did not land: the shell is unfinished and the model reads what to do. */
function footingFailure(build: ShelterBuild, why: string): StepFailure {
  const reason = `footing recovery failed: ${why}`;
  return {
    kind: "failed",
    refusal: describeShelterRefusal(build, "hazard", { hazard: reason }),
    error: `[SHELTER] The shelter is unfinished after a knock, ${reason}. Move to solid ground, then hide again or evade`,
  };
}

/** Recover the pending impulse within the construction deadline, then lower whatever the footing guard raised. */
async function recoverShelterFooting(build: ShelterBuild): Promise<KnockEnd> {
  const { bot, options } = build;
  const overtaken = recoveryOvertaken(build);
  if (overtaken) return overtaken;
  // A vehicle change or a respawn drops the impulse between the tick that saw it and the effect's settlement.
  if (!footingPending(options.threatContext)) return "recovered";
  build.knocks = (build.knocks ?? 0) + 1;
  using deadline = abortAt(build.constructionDeadline);
  try {
    const outcome = await recoverPendingFooting(options.threatContext, bot, AbortSignal.any([options.signal, deadline.signal]),
      () => build.itemUse.lowerShield());
    return recoveryOvertaken(build, deadline.signal) ??
      (outcome === "failed" ? footingFailure(build, "no supported landing was observed") : "recovered");
  } catch (cause) {
    return recoveryOvertaken(build, deadline.signal) ?? footingFailure(build, message(cause));
  }
}

/**
 * Hold the guard for a server-metered duration, or until the shared swing recovers. Keep its own wall backstop even
 * after the construction deadline; death or a departed intruder returns control to the shelter's next pass.
 */
export async function holdShelterGuard(build: ShelterBuild, ticks: number, readiness?: SwingReadiness, wallEnd = Infinity): Promise<void> {
  const { bot, options } = build;
  const pace = serverTickPace(bot), mark = pace.mark();
  const bound = { wallDeadline: Math.min(wallEnd, monotonicNow() + serverPacedWallMs(ticks)) };
  const initialIntruder = shelterIntruder(bot, options.threatContext);
  let completed = false;
  try {
    for (let held = 0; !(readiness?.ready(ticks) ?? pace.ready(mark, ticks, held)); held++) {
      options.signal.throwIfAborted();
      const intruder = shelterIntruder(bot, options.threatContext);
      if (monotonicNow() >= bound.wallDeadline || bot.health <= 0 ||
        (initialIntruder && intruder?.id !== initialIntruder.id)) return;
      if (intruder) await bot.lookAt(shieldFacing(bot, intruder, options.threatContext.resolvedIds), true);
      await waitForShelterTicks(build, 1, bound);
    }
    completed = true;
  } finally {
    // A successor must finish shield startup after an interrupted hold (a11 T3b review, 2026-11-17).
    if (!readiness && !completed) build.itemUse.invalidateShield();
  }
}

/**
 * Steer the body to the middle of `cell` as an owned phase: false when an intruder in the shell interrupts it, the knock's
 * end when an impulse did.
 */
export async function centerShelterCell(build: ShelterBuild, cell: Vec3): Promise<boolean | KnockEnd> {
  const steered = await ownShelterFooting(build, (knocked) => steerToShelterCell(build, cell, knocked));
  return steered.knock ?? steered.value === true;
}

/** The centring steer; false when an intruder or `knocked` stops it, with its controls released. */
async function steerToShelterCell(build: ShelterBuild, cell: Vec3, knocked: AbortSignal): Promise<boolean> {
  const { bot, options } = build;
  const interrupted = new AbortController();
  const stopped = AbortSignal.any([interrupted.signal, knocked]);
  const knownIntruders = new Set([...shelterIntruders(bot, options.threatContext)].map((entity) => entity.id));
  const observe = () => {
    for (const intruder of shelterIntruders(bot, options.threatContext)) {
      if (!knownIntruders.has(intruder.id)) {
        interrupted.abort();
        return;
      }
    }
  };
  bot.on("physicsTick", observe);
  try {
    return await centerOnCell(
      {
        ...steeringPortFor(bot, (control, state) => bot.setControlState(control, state)),
        waitForTick: () => waitForShelterTicks(build, 1, "construction"),
      },
      cell,
      AbortSignal.any([options.signal, stopped]),
    );
  } catch (cause) {
    options.signal.throwIfAborted();
    if (!stopped.aborted) throw cause;
    return false;
  } finally {
    bot.off("physicsTick", observe);
  }
}

/**
 * Put a carried block into `cell` against any solid neighbour; false when it
 * cannot, never a throw.
 *
 * The first refusal is kept rather than dropped. On 2026-09-04 a hide on
 * ordinary ground placed nothing while carrying forty-seven blocks, and the
 * record said only that nothing could be placed, which names no cause. A
 * cell that is already solid is the box being finished, not a refusal.
 */
export async function sealShelterCell(build: ShelterBuild, cell: Vec3): Promise<boolean> {
  const { bot, options, itemUse } = build;
  const policy = options.threatContext.policy;
  try {
    const existing = bot.blockAt(cell);
    if (fullProtectionBlock(existing) && (!options.blockNames || options.blockNames.includes(existing!.name))) {
      build.blockedCells.delete(`${cell.x},${cell.y},${cell.z}`);
      return false;
    }
    if (!policy.terrain.place) {
      build.refusal ??= "Combat placement prohibited by policy";
      return false;
    }
    const origin = shelterFeet(bot);
    const intruder = shelterIntruder(bot, options.threatContext);
    if (intruder) await repelShelterIntruder(build, intruder);
    if (constructionChanged(build, origin)) return false;
    if (shelterBlocks(build) > 0 && shelterCellOccupied(build, cell)) return false;
    itemUse.lowerShield();
    const built = await buildProtection(bot, [cell], {
      signal: options.signal,
      mayContinue: () => shelterHazard(build),
      terrain: policy.terrain,
      blockNames: options.blockNames,
      clearCell: options.navigation && policy.terrain.dig ? (cell, signal) => clearShelterCell(build, cell, signal) : undefined,
    });
    if (built.kind === "blocked") {
      build.refusal ??= `${cell.x},${cell.y},${cell.z}: ${built.reason}`;
      recordFirstPlacementRefusal(build, cell, built.reason);
    }
    return built.placed.length > 0;
  } catch (cause) {
    options.signal.throwIfAborted();
    build.refusal ??= `${cell.x},${cell.y},${cell.z}: ${message(cause)}`;
    recordFirstPlacementRefusal(build, cell, message(cause));
    return false;
  }
}

/** Keep the first placement that actually failed, with no reading of its reason: the receipt shows what the server answered. */
function recordFirstPlacementRefusal(build: ShelterBuild, cell: Vec3, reason: string): void {
  build.firstPlacementRefusal ??= { cell: { x: cell.x, y: cell.y, z: cell.z }, reason };
}

/**
 * Whether a body or an item stands in the cell, recorded in `blockedCells`. Only intruder occupancy counts toward skipping a
 * cell; other bodies retain the hazard owner's retry path. The refusal's `occupied` list is read from the scene when the
 * refusal is written (`describeShelterRefusal`), not kept here.
 */
function shelterCellOccupied(build: ShelterBuild, cell: Vec3): boolean {
  const key = `${cell.x},${cell.y},${cell.z}`;
  const reason = occupiedCell(build.bot, cell);
  if (!reason) {
    build.blockedCells.delete(key);
    return false;
  }
  const intruder = [...shelterIntruders(build.bot, build.options.threatContext)]
    .some((entity) => cellIntersectsBody(cell, entity));
  const previous = build.blockedCells.get(key);
  const count = !intruder ? 0
    : previous?.pass === build.pass ? Math.max(1, previous.count) : previous?.pass === build.pass - 1 ? previous.count + 1 : 1;
  build.blockedCells.set(key, { pass: build.pass, count, reason });
  return true;
}

/**
 * Swing at a threat inside the shelter shell, behind the shield when the loadout has one. Every path ends
 * after at least one physics tick: a threat that cannot be struck would otherwise spin the caller's loop
 * in microtasks and starve the event loop (CMB-01).
 */
export async function repelShelterIntruder(build: ShelterBuild, intruder: Entity): Promise<void> {
  const { bot, options, itemUse } = build;
  const { signal, threatContext } = options;
  const policy = threatContext.policy;
  signal.throwIfAborted();
  if (!policy.melee) throw new Error("[COMBAT_CONSTRAINED] Shelter contact defence requires prohibited melee.");
  const loadout = permittedMeleeLoadout(bot, combatItemsForTarget(bot, intruder), policy);
  const readiness = swingReadiness(bot);
  const changedWeapon = bot.heldItem?.name !== loadout.weapon?.name;
  await equipCombatLoadout(bot, loadout);
  signal.throwIfAborted();
  if (changedWeapon || !bot.usingHeldItem) itemUse.invalidateShield();
  if (loadout.shield) await itemUse.raiseShield();
  if (bot.health <= 0 || !isThreat(bot, intruder, threatContext)) return;
  // Preserve the deliberate shield-then-full-cooldown staging (a11 D2, 2026-11-17).
  if (changedWeapon) readiness.restart();
  await holdShelterGuard(build, loadout.cooldownTicks, readiness);
  if (bot.health <= 0 || !readiness.ready(loadout.cooldownTicks)) return;
  await bot.lookAt(intruder.position.offset(0, intruder.height / 2, 0), true);
  signal.throwIfAborted();
  if (
    !isThreat(bot, intruder, threatContext) ||
    shelterIntruder(bot, threatContext)?.id !== intruder.id ||
    !canMeleeTarget(bot, intruder) ||
    (sweepsOnSwing(bot, bot.heldItem) && hasSweepBystander(bot, intruder))
  )
    return waitForShelterTicks(build, 1, { wallDeadline: monotonicNow() + serverPacedWallMs(1) });
  attackAndRestart(bot, intruder);
  build.swings += 1;
  if (loadout.shield) itemUse.activateShield();
  await holdShelterGuard(build, Math.max(1, loadout.cooldownTicks), readiness);
}

/** Whether the construction budget or grounded, centred stance changed. Contact is handled between placements. */
export function constructionChanged(build: ShelterBuild, origin: Vec3): boolean {
  const { bot } = build;
  return (
    monotonicNow() >= build.constructionDeadline ||
    !bot.entity.onGround ||
    !shelterFeet(bot).equals(origin) ||
    (shelterBlocks(build) > 0 &&
      (Math.abs(bot.entity.position.x - origin.x - 0.5) + bot.entity.width / 2 > 0.5 ||
        Math.abs(bot.entity.position.z - origin.z - 0.5) + bot.entity.width / 2 > 0.5))
  );
}



function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
