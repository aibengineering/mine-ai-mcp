import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { BlockPosition, WorldView } from "../world/world.js";
import { predictWaterLanding, waterableLanding } from "../world/water-landing.js";
export { predictWaterLanding, waterableLanding } from "../world/water-landing.js";
import { horizontalControlsToward } from "../steering/local-steering.js";
import { liveBlockReader } from "./world.js";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { armTimeout } from "../../utils/wall-timers.js";
import { observedEyeHeight } from "../../world/block-visibility.js";
import { bucketItem, EMPTY_BUCKET } from "../../world/buckets.js";
import { recordLifeSavingPlacement } from "../../world/life-saving-placements.js";
import { acquireWaterLandingAim } from "../../world/water-landing-aim.js";
import { raceSignal } from "../../utils/race-signal.js";
import { recoverFailedWaterLanding, reclaimLaunchedSource, scoopWater, settleWaterLanding, type ScoopAttempt } from "./water-landing-settlement.js";
import { trackIssuedWater, type IssuedWater } from "./water-landing-source.js";
/** Stop waiting for an unavailable server; every continuation rechecks ownership before issuing another effect. */
function whileOwned<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return raceSignal(operation(), signal);
}
export interface WaterLandingEvidence {
  phase: "armed" | "poured" | "reclaiming" | "landed" | "recovered" | "failed";
  cell: BlockPosition | null;
  predictedImpactTick: number | null;
  impactTick: number | null;
  pouredTick: number | null;
  waterRecovered: boolean;
  pours: number;
  relaunchRecoveries: number;
  reason?: string;
}
const active = new WeakSet<Bot>();
export function waterLandingActive(bot: Bot): boolean { return active.has(bot); }
const outcomes = new WeakMap<Bot, {
  count: number;
  waterRecovered: number;
}>();
export function bucketDropTotals(bot: Bot) { return { ...(outcomes.get(bot) ?? { count: 0, waterRecovered: 0 }) }; }
/** The dimensions a poured source survives in; the Nether evaporates it before anything can land in it. */
export const WATER_LANDING_DIMENSIONS: readonly string[] = ["overworld", "the_end"];
/** What a water landing needs, counted once so the movement policy and the status report never disagree about why one is unavailable. */
export function waterLandingSupply(bot: Bot): { readonly waterBuckets: number; readonly dimensionHoldsWater: boolean } {
  return {
    waterBuckets: bot.inventory.items().filter(item => item.name === "water_bucket").reduce((total, item) => total + item.count, 0),
    dimensionHoldsWater: WATER_LANDING_DIMENSIONS.includes(bot.game?.dimension ?? ""),
  };
}
export function bucketAvailable(bot: Bot): boolean {
  const supply = waterLandingSupply(bot);
  return supply.waterBuckets > 0 && supply.dimensionHoldsWater;
}
function view(bot: Bot): Pick<WorldView, "blockAt"> {
  return { blockAt: liveBlockReader(bot) };
}
/** Select a carried bucket with one atomic swap, so an abort cannot queue inventory clicks. */
async function selectBucket(bot: Bot, full: boolean, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const name = bucketItem("water", full);
  if (bot.currentWindow || bot.inventory.selectedItem) throw new Error("Water landing requires a closed, clear inventory cursor.");
  const item = bot.inventory.items().find(item => item.name === name);
  if (!item) throw new Error(`The reserved ${name} is unavailable.`);
  if (item.slot >= 36 && item.slot <= 44) {
    bot.setQuickBarSlot(item.slot - 36);
    return;
  }
  if (item.slot < 9 || item.slot > 35) throw new Error("The bucket is outside carried storage or the hotbar.");
  await whileOwned(() => bot.clickWindow(item.slot, bot.quickBarSlot, 2), signal);
  signal.throwIfAborted();
  bot.updateHeldItem();
}

/** Issue a source pour into an open cell; the caller observes the server's source and inventory receipts. */
export async function placeWaterInto(bot: Bot, cell: BlockPosition, signal: AbortSignal, permitted: () => boolean = () => true, options: { readonly lifeSaving?: true; readonly beforeUse?: () => void } = {}): Promise<boolean> {
  signal.throwIfAborted();
  if (!bucketAvailable(bot) || !permitted() || !waterableLanding(view(bot), cell)) return false;
  await selectBucket(bot, true, signal);
  signal.throwIfAborted();
  if (!permitted()) return false;
  using _aim = waterLandingActive(bot) || options.lifeSaving ? acquireWaterLandingAim(bot, signal) : null;
  await whileOwned(() => bot.lookAt(new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5), true), signal);
  signal.throwIfAborted();
  if (!permitted() || bot.heldItem?.name !== bucketItem("water", true) || !waterableLanding(view(bot), cell)) return false;
  const point = new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5);
  if (bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0).distanceTo(point) > 4.5) return false;
  if (options.lifeSaving) recordLifeSavingPlacement(bot, new Vec3(cell.x, cell.y, cell.z), "water", "water");
  options.beforeUse?.();
  bot.activateItem();
  return true;
}

/** Refused or throwing pours discard their observers; an issued pour transfers them to the save scope. */
async function pourTrackedWater(bot: Bot, cell: BlockPosition, signal: AbortSignal, permitted: () => boolean): Promise<IssuedWater | null> {
  const own = trackIssuedWater(bot, cell, signal);
  try {
    if (await placeWaterInto(bot, cell, signal, permitted, { beforeUse: () => own.markSent() })) return own;
  } catch (error) { own[Symbol.dispose](); throw error; }
  own[Symbol.dispose]();
  return null;
}
/** The live source check shared by flight and settlement. */
function sourceAt(bot: Bot, cell: BlockPosition): boolean {
  const block = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
  return block?.name === "water" && Number(block.getProperties().level) === 0;
}
/** Grounded wet feet must settle before recovery; a relaunch hands this obsolete aim back to flight. */
async function scoopAfterLanding(bot: Bot, cell: BlockPosition, options: {
  signal: AbortSignal;
  aim: AbortController;
  check: () => void;
  current: () => boolean;
  issuedWater: IssuedWater | null;
}): Promise<"issued" | "replaced" | "missing"> {
  const { signal, check, current } = options;
  await waitForPhysicsTicks(bot, 2, signal);
  check();
  if (!current()) return "replaced";
  if (!bot.inventory.items().some(item => item.name === EMPTY_BUCKET)) return "missing";
  await selectBucket(bot, false, signal);
  check();
  if (!current()) return "replaced";
  try {
    await scoopWater(bot, new Vec3(cell.x + 0.5, cell.y + 0.1, cell.z + 0.5),
      AbortSignal.any([signal, options.aim.signal]), () => {
        check();
        if (!current()) throw new Error("The landing scoop was replaced by a launch.");
        options.issuedWater?.markRecoverySent();
      });
    return "issued";
  } catch (error) {
    signal.throwIfAborted();
    if (!current()) return "replaced";
    throw error;
  }
}
/** Revoke the landing owner when its original dimension no longer matches. */
function resetAfterDimensionChange(bot: Bot, dimension: string, reset: () => void): void {
  if (bot.game.dimension !== dimension) reset();
}

/** One already-admitted body owner owns equip, aim, controls, placement and recovery through settlement. */
export async function saveWaterLanding(bot: Bot, options: {
  signal: AbortSignal;
  permitted: () => boolean;
  target?: BlockPosition;
  observe?: (evidence: WaterLandingEvidence) => void;
}): Promise<WaterLandingEvidence> {
  const evidence: WaterLandingEvidence = { phase: "armed", cell: options.target ?? null, predictedImpactTick: null, impactTick: null, pouredTick: null, waterRecovered: false, pours: 0, relaunchRecoveries: 0 };
  const publish = () => options.observe?.({ ...evidence });
  const fail = (reason: string) => {
    evidence.phase = "failed";
    evidence.reason = reason;
    publish();
    return { ...evidence };
  };
  if (active.has(bot) || !bucketAvailable(bot) || !options.permitted())
    return fail("Water landing is unavailable or already owned.");
  const world = view(bot);
  if (options.target && !waterableLanding(world, options.target))
    return fail("The planned landing no longer has a safe full-block floor and open air.");
  const dimension = bot.game.dimension;
  const originalSlot = bot.quickBarSlot;
  const waterCount = () => bot.inventory.items().filter(item => item.name === "water_bucket").reduce((total, item) => total + item.count, 0);
  const fullBefore = waterCount();
  const lifetime = new AbortController();
  using deadline = armTimeout(15000);
  const signal = AbortSignal.any([options.signal, lifetime.signal, deadline.signal]);
  const reset = () => lifetime.abort("Water landing lost its body or dimension.");
  const game = () => resetAfterDimensionChange(bot, dimension, reset);
  let tickNumber = 0, issued = false, aiming = false, reclaiming = false, airborne = !bot.entity.onGround;
  let recoveryEpoch = 0;
  let ordinaryScoop: AbortController | null = null;
  let dryScoop: ScoopAttempt | null = null;
  const issuedWater = { current: null as IssuedWater | null };
  let redirected = false;
  let issueError: unknown = null;
  let usePending: Promise<void> = Promise.resolve();
  active.add(bot);
  bot.on("death", reset);
  bot.on("respawn", reset);
  bot.on("forcedMove", reset);
  bot.on("end", reset);
  bot.on("game", game);
  const check = () => {
    signal.throwIfAborted();
    if (!options.permitted()) throw new Error("Water landing permission was revoked.");
    if (!issued && waterCount() < fullBefore) throw new Error("The reserved water bucket was lost before placement.");
  };
  const aimAndPour = async (cell: BlockPosition) => {
    aiming = true;
    try {
      const poured = await pourTrackedWater(bot, cell, signal, () => {
        check();
        const latest = predictWaterLanding(bot.entity.position, bot.entity.velocity, world);
        return !!latest && latest.ticks <= 2 && latest.cell.x === cell.x && latest.cell.y === cell.y && latest.cell.z === cell.z;
      });
      if (!poured) return;
      issuedWater.current?.[Symbol.dispose](); issuedWater.current = poured;
      issued = true;
      evidence.pours++;
      evidence.pouredTick = tickNumber;
      publish();
    }
    catch (error) {
      issueError = error;
    }
    finally {
      aiming = false;
    }
  };
  const recoverDryLanding = async (water: IssuedWater) => {
    ordinaryScoop = new AbortController();
    try {
      return await recoverFailedWaterLanding({ bot, issuedWater: water, signal,
        aimSignal: ordinaryScoop.signal, epoch: recoveryEpoch, current: value => value === recoveryEpoch, check,
        onAttempt: attempt => { dryScoop = attempt; } });
    } finally { ordinaryScoop = null; dryScoop = null; }
  };
  const reclaimAfterLaunch = async (cell: BlockPosition, transferred: ScoopAttempt | null) => {
    redirected = true;
    reclaiming = true;
    evidence.phase = "reclaiming";
    publish();
    try {
      check();
      bot.clearControlStates();
      if (transferred) {
        if (await transferred.receipt !== "recovered") throw new Error("The outstanding scoop did not confirm source removal and bucket recovery.");
        check();
      } else await reclaimLaunchedSource({ bot, cell, signal, check, waterCount, fullBefore,
        issuedWater: issuedWater.current, source: () => sourceAt(bot, cell) });
      issued = false;
      evidence.phase = "armed";
      evidence.cell = null;
      evidence.pouredTick = null;
      evidence.impactTick = null;
      evidence.predictedImpactTick = null;
      evidence.relaunchRecoveries++;
      publish();
    } finally {
      try { transferred?.[Symbol.dispose](); }
      finally { reclaiming = false; }
    }
  };
  const launched = (packet: { entityId?: number; velocity?: { y?: number } }) => {
    if (signal.aborted || packet.entityId !== bot.entity.id ||
      typeof packet.velocity?.y !== "number" || !Number.isFinite(packet.velocity.y)) return;
    // Before the pour, any hit can displace a planned landing, including a
    // downward or horizontal shove. Forecast its actual destination afresh.
    if (!issued) { redirected = true; return; }
    // Reclaiming an already issued source in flight still needs upward motion.
    if (packet.velocity.y <= 4000) return;
    redirected = true;
    recoveryEpoch++;
    ordinaryScoop?.abort("A new launch replaced the landing scoop.");
    if (reclaiming) return;
    if (!evidence.cell) return;
    // Only a confirmed landing can already have completed its ordinary scoop.
    // Before that, missing receipts still belong to the issued pour.
    if (evidence.phase === "landed" && waterCount() === fullBefore && !sourceAt(bot, evidence.cell)) return;
    const transferred = dryScoop?.sent ? dryScoop : null;
    dryScoop = null;
    usePending = reclaimAfterLaunch(evidence.cell!, transferred).catch(error => {
      issueError = error;
      // A missing physics stream must not extend the acknowledgment deadline.
      lifetime.abort(error);
    });
  };
  const tick = () => {
    tickNumber++;
    if (signal.aborted)
      return;
    try { check(); }
    catch (error) { issueError = error; return; }
    if (reclaiming) return;
    airborne ||= !bot.entity.onGround;
    const prediction = !issued ? predictWaterLanding(bot.entity.position, bot.entity.velocity, world) : null;
    if (!issued) {
      evidence.cell = (!redirected ? options.target : null) ?? prediction?.cell ?? null;
      evidence.predictedImpactTick = prediction ? tickNumber + prediction.ticks : null;
    }
    const cell = evidence.cell;
    if (!cell) {
      bot.clearControlStates();
      return;
    }
    const anchor = { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 };
    const brakingPosition = bot.entity.position.offset(bot.entity.velocity.x * (bot.entity.onGround ? 2 : 6), 0, bot.entity.velocity.z * (bot.entity.onGround ? 2 : 6));
    const controls = horizontalControlsToward({ position: brakingPosition, yaw: bot.entity.yaw }, anchor, 0.06);
    for (const control of ["forward", "back", "left", "right"] as const)
      bot.setControlState(control, controls[control]);
    bot.setControlState("jump", false);
    bot.setControlState("sprint", false);
    bot.setControlState("sneak", false);
    if (airborne && bot.entity.onGround && evidence.impactTick === null)
      evidence.impactTick = tickNumber;
    if (!issued && !aiming && prediction && prediction.ticks <= 2 && !bot.entity.onGround && bot.entity.velocity.y < 0 && bot.heldItem?.name === "water_bucket") {
      const eye = bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0);
      if (eye.distanceTo(new Vec3(anchor.x, cell.y, anchor.z)) <= 4.5)
        usePending = whileOwned(() => aimAndPour(cell), signal).catch(error => { issueError = error; });
    }
  };
  try {
    check();
    bot.clearControlStates();
    bot.deactivateItem();
    await selectBucket(bot, true, signal);
    check();
    bot.on("physicsTick", tick);
    bot._client?.on("entity_velocity", launched);
    tick();
    publish();
    for (let waited = 0; waited < 200; waited++) {
      check();
      if (issueError)
        throw issueError;
      if (reclaiming) { await waitForPhysicsTicks(bot, 1, signal); continue; }
      const cell = evidence.cell;
      if (issued && cell) {
        const source = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
        if (source?.name === "water" && Number(source.getProperties().level) === 0 && bot.heldItem?.name === "bucket" && waterCount() === fullBefore - 1)
          evidence.phase = "poured";
        if (evidence.phase === "poured" && bot.entity.onGround && bot.entity.position.y <= cell.y + 0.05 && Reflect.get(bot.entity, "isInWater")) {
          const result = await settleWaterLanding({
            bot, cell, signal, epoch: recoveryEpoch, current: epoch => epoch === recoveryEpoch,
            check, evidence, publish, waterCount, fullBefore, fail,
            scoop: async current => {
              ordinaryScoop = new AbortController();
              try {
                return await scoopAfterLanding(bot, cell, { signal, aim: ordinaryScoop, check, current, issuedWater: issuedWater.current });
              } finally { ordinaryScoop = null; }
            },
          });
          if (result === "replaced") continue;
          return result;
        }
      }
      if (bot.entity.onGround && evidence.impactTick !== null && tickNumber - evidence.impactTick >= 4) {
        const result = issuedWater.current ? await recoverDryLanding(issuedWater.current) : "unavailable";
        check();
        if (result === "replaced") continue;
        evidence.waterRecovered = result === "recovered";
        return fail("The grounded landing did not confirm water protection.");
      }
      if (airborne && bot.entity.onGround && !issued)
        return fail("Landed before water could be placed.");
      await waitForPhysicsTicks(bot, 1, signal);
    }
    return fail("Water landing did not settle within its fixed budget.");
  }
  finally {
    const restoreSelection = !signal.aborted && bot.health > 0 && dimension === bot.game.dimension;
    bot.off("physicsTick", tick);
    bot._client?.off("entity_velocity", launched);
    lifetime.abort("Water landing settled.");
    await usePending.catch(() => { });
    issuedWater.current?.[Symbol.dispose]();
    bot.off("death", reset);
    bot.off("respawn", reset);
    bot.off("forcedMove", reset);
    bot.off("end", reset);
    bot.off("game", game);
    active.delete(bot);
    if (options.target && evidence.pours > 0) {
      const totals = bucketDropTotals(bot);
      totals.count += evidence.pours;
      totals.waterRecovered += evidence.relaunchRecoveries + Number(evidence.waterRecovered);
      outcomes.set(bot, totals);
    }
    try { bot.clearControlStates(); }
    finally {
      try { bot.deactivateItem(); }
      finally { if (restoreSelection) bot.setQuickBarSlot(originalSlot); }
    }
  }
}
