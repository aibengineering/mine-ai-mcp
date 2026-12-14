// Ordinary grounded water-landing scoop and receipt settlement.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import type { BlockPosition } from "../world/world.js";
import type { WaterLandingEvidence } from "./water-landing.js";
import type { IssuedWater } from "./water-landing-source.js";
import { canAccessLiquid } from "../goals/liquid-access.js";
import { liveBlockReader } from "./world.js";
import type { WorldView } from "../world/world.js";
import { observedEyeHeight } from "../../world/block-visibility.js";
import { isLiquidSource } from "../../world/liquid.js";
import { itemVariantKey } from "../../world/item-variant.js";
import { waitForServerAnswer, SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { acquireWaterLandingAim } from "../../world/water-landing-aim.js";
import { armTimeout } from "../../utils/wall-timers.js";
import { raceSignal } from "../../utils/race-signal.js";
import { EMPTY_BUCKET } from "../../world/buckets.js";

/** Scope only the confirmed source's look and use, never its receipt wait or the surrounding flight. */
export async function scoopWater(bot: Bot, point: Vec3, signal: AbortSignal, check: () => void): Promise<void> {
  using _aim = acquireWaterLandingAim(bot, signal);
  await raceSignal(bot.lookAt(point, true), signal);
  signal.throwIfAborted();
  check();
  bot.activateItem();
}
/** Preserve the existing short acknowledgment window for an unsent in-flight scoop. */
function awaitLaunchSource(bot: Bot, signal: AbortSignal, check: () => void, inReach: () => boolean, acknowledged: () => boolean): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false, ticks = 0;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      bot.off("blockUpdate", observe);
      bot.off("heldItemChanged", observe);
      bot.off("move", observe);
      bot.off("physicsTick", physics);
      signal.removeEventListener("abort", observe);
      if (error !== undefined) reject(error); else resolve();
    };
    const observe = () => {
      try {
        check();
        if (!inReach()) throw new Error("The launched body lost reach before its water source was acknowledged.");
        if (acknowledged()) finish();
      } catch (error) { finish(error); }
    };
    const unconfirmed = () => finish(new Error("The issued water source and empty bucket were not acknowledged within the relaunch budget."));
    const physics = () => { observe(); if (++ticks >= 4) unconfirmed(); };
    const timeout = setTimeout(unconfirmed, 250);
    bot.on("blockUpdate", observe);
    bot.on("heldItemChanged", observe);
    bot.on("move", observe);
    bot.on("physicsTick", physics);
    signal.addEventListener("abort", observe, { once: true });
    observe();
  });
}
/** Send a fresh in-flight scoop only when no grounded send already owns the receipt. */
export async function reclaimLaunchedSource(options: {
  bot: Bot; cell: BlockPosition; signal: AbortSignal; check: () => void;
  waterCount: () => number; fullBefore: number; issuedWater: IssuedWater | null; source: () => boolean;
}): Promise<void> {
  const { bot, cell, signal, check, waterCount, fullBefore, issuedWater, source } = options;
  const point = new Vec3(cell.x + 0.5, cell.y + 0.1, cell.z + 0.5);
  const acknowledged = () => source() && bot.heldItem?.name === EMPTY_BUCKET && waterCount() === fullBefore - 1;
  const inReach = () => bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0).distanceTo(point) <= 4.5;
  if (!inReach()) throw new Error("A new launch stranded the placed water outside recoverable reach.");
  // The slot can precede its block packet; retain the measured seven-ms late-source path.
  if (!acknowledged()) await awaitLaunchSource(bot, signal, check, inReach, acknowledged);
  await scoopWater(bot, point, signal, () => {
    check();
    if (!inReach()) throw new Error("The launched body lost reach of its water source.");
    if (!acknowledged()) throw new Error("The owned source or empty bucket changed before reclamation.");
    issuedWater?.markRecoverySent();
  });
  for (let waited = 0; waited < 4; waited++) {
    await waitForPhysicsTicks(bot, 1, signal);
    check();
    const observed = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
    if (waterCount() === fullBefore && observed && !source()) return;
  }
  throw new Error("The relaunched body did not confirm source removal and bucket recovery.");
}

type Recovery = "recovered" | "unavailable" | "replaced";
export interface ScoopAttempt extends Disposable {
  readonly epoch: number;
  readonly sent: boolean;
  readonly sentAtAge: number | undefined;
  readonly receipt: Promise<Exclude<Recovery, "replaced">>;
}
interface RecoveryOptions {
  readonly bot: Bot;
  readonly issuedWater: IssuedWater;
  readonly signal: AbortSignal;
  /** Revokes obsolete aiming, while the parent still owns a sent scoop's receipts. */
  readonly aimSignal?: AbortSignal;
  readonly epoch: number;
  readonly current: (epoch: number) => boolean;
  readonly check: () => void;
  readonly onAttempt?: (attempt: ScoopAttempt) => void;
}
/** Use the pour's pre-armed observers; a slot prediction or world-age advance alone proves no recovery. */
async function pairedScoopReceipt(options: RecoveryOptions, age: number | undefined, signal: AbortSignal): Promise<"recovered" | "unavailable"> {
  const { bot, issuedWater, check } = options;
  const result = await waitForServerAnswer(bot, age, { signal, wallMs: 15000, stallMs: SERVER_CLOCK_STOPPED_MS,
    until: () => {
      check();
      if (!issuedWater.valid()) throw new Error("The issued water's causal record changed.");
      return issuedWater.history.some(entry => entry.kind === "filled") && issuedWater.history.some(entry => entry.kind === "removed");
    } });
  return result === "until" ? "recovered" : "unavailable";
}
/** Own one bounded receipt promise, independently of any obsolete landing aim. */
function prepareScoopAttempt(options: RecoveryOptions) {
  const cancel = new AbortController(), deadline = armTimeout(15000);
  const signal = AbortSignal.any([options.signal, cancel.signal, deadline.signal]);
  let sent = false, disposed = false, age: number | undefined, start!: (sent: boolean) => void;
  const ready = new Promise<boolean>(resolve => { start = resolve; });
  const dispose = () => { if (disposed) return; disposed = true; cancel.abort(); start(false); deadline[Symbol.dispose](); };
  const receipt = raceSignal(ready, signal).then(issued => issued ? pairedScoopReceipt(options, age, signal) : "unavailable" as const)
    .catch(() => "unavailable" as const).finally(() => deadline[Symbol.dispose]());
  const attempt: ScoopAttempt = { epoch: options.epoch, get sent() { return sent; }, get sentAtAge() { return age; }, receipt, [Symbol.dispose]: dispose };
  return { attempt, signal, send() {
    options.issuedWater.markRecoverySent();
    if (!options.issuedWater.valid()) throw new Error("The issued source cannot be scooped with this bucket.");
    age = options.bot.time.age; sent = true; start(true);
    options.bot.activateItem();
  } };
}
/** Recheck the live body, source, dry support, reach and original single empty bucket before every effect. */
function canRecoverIssuedWater(options: RecoveryOptions, world: WorldView): boolean {
  const { bot, issuedWater, signal, epoch, current, check } = options;
  signal.throwIfAborted(); check();
  const sent = issuedWater.sent, bucket = sent && bot.inventory.slots[sent.slot];
  return current(epoch) && issuedWater.acknowledged() && issuedWater.valid() && bot.entity.onGround && !bot.entity.vehicle &&
    !bot.currentWindow && !bot.inventory.selectedItem && !!bucket && `${itemVariantKey(bucket)}:${bucket.count}` === sent?.expectedEmpty &&
    canAccessLiquid(world, bot.entity.position, issuedWater.cell, "water", observedEyeHeight(bot.entity));
}
/** Reclaim only this save's acknowledged source from safe dry ground; H owns flight handoff and protection. */
export async function recoverFailedWaterLanding(options: RecoveryOptions): Promise<Recovery> {
  const { bot, issuedWater, epoch, current } = options;
  const world: WorldView = { blockAt: liveBlockReader(bot), revision: 0, subscribe: () => () => {} };
  const pending = prepareScoopAttempt(options);
  const aimSignal = AbortSignal.any([pending.signal, options.aimSignal ?? pending.signal]);
  try {
    if (!canRecoverIssuedWater(options, world)) return current(epoch) ? "unavailable" : "replaced";
    options.onAttempt?.(pending.attempt);
    aimSignal.throwIfAborted();
    bot.setQuickBarSlot(issuedWater.sent!.slot - bot.inventory.hotbarStart);
    if (!canRecoverIssuedWater(options, world)) return current(epoch) ? "unavailable" : "replaced";
    {
      using _aim = acquireWaterLandingAim(bot, aimSignal);
      const { x, y, z } = issuedWater.cell;
      await raceSignal(bot.lookAt(new Vec3(x + .5, y + .9, z + .5), true), aimSignal);
      aimSignal.throwIfAborted();
      if (!canRecoverIssuedWater(options, world)) return current(epoch) ? "unavailable" : "replaced";
      pending.send();
    }
    const result = await raceSignal(pending.attempt.receipt, aimSignal);
    return current(epoch) ? result : "replaced";
  } catch {
    return current(epoch) ? "unavailable" : "replaced";
  } finally {
    const transferred = pending.attempt.sent && !current(epoch) && !!options.onAttempt;
    try { if (!transferred) pending.attempt[Symbol.dispose](); }
    catch { return current(epoch) ? "unavailable" : "replaced"; }
  }
}

/** Settle the ordinary wet landing, returning replacement to the owning flight scope. */
export async function settleWaterLanding(options: {
  readonly bot: Bot;
  readonly cell: BlockPosition;
  readonly signal: AbortSignal;
  readonly epoch: number;
  readonly current: (epoch: number) => boolean;
  readonly check: () => void;
  readonly evidence: WaterLandingEvidence;
  readonly publish: () => void;
  readonly scoop: (current: () => boolean) => Promise<"issued" | "replaced" | "missing">;
  readonly waterCount: () => number;
  readonly fullBefore: number;
  readonly fail: (reason: string) => WaterLandingEvidence;
}): Promise<WaterLandingEvidence | "replaced"> {
  const { bot, cell, signal, epoch, current, check, evidence, publish, scoop, waterCount, fullBefore, fail } = options;
  evidence.phase = "landed";
  publish();
  const result = await scoop(() => current(epoch));
  if (result === "replaced") return "replaced";
  if (result === "missing") return fail("No empty bucket remained for recovery.");
  for (let recovery = 0; recovery < 40; recovery++) {
    await waitForPhysicsTicks(bot, 1, signal);
    check();
    if (!current(epoch)) return "replaced";
    const after = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
    if (waterCount() === fullBefore && after && !isLiquidSource(bot, after, "water")) {
      evidence.waterRecovered = true;
      evidence.phase = "recovered";
      publish();
      return { ...evidence };
    }
  }
  return fail("The source removal and filled bucket were not both observed.");
}
