/** A bed `sleep` placed outside every protected region is broken and carried again, after a night slept to the morning or by day (specs 2026-12-07-l4b-bed-take-back D1-D3 and -shelter-bed D3, owner exceptions to Rule #0). */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { createMovements, type NavigationRuntime } from "../../navigation/index.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import { carriedCount } from "../../world/inventory-count.js";
import { findNewItemEntity, pickupObservedItem, snapshotEntityIds } from "../../world/item-pickup.js";
import { describeSafeZone, safeZoneAt, type SafeZone } from "../../world/safe-zone.js";
import { isSpectator } from "../../world/spectators.js";
import { MS_PER_ON_TIME_TICK, SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForWorldAge } from "../../world/world-age.js";
import type { WorldBlock } from "../../world/index.js";
import type { ActionContext } from "../action.js";
import { collectBlock } from "../collect-block/collect-block.js";
import { parseCollectBlockRequest } from "../collect-block/contract.js";
import { forgetPersonalRespawn, personalRespawnObservation } from "../portal-entry/respawn-knowledge.js";
import { isBedBlock } from "./bed-placement.js";
import { type BedTakeBack, type SleepEvidence, type SleepResult, sleepOutcomes } from "./contract.js";
import { type OwnBed, bedCells, forgetOwnBed, ownBedAt, whileTakingBackBed } from "./own-beds.js";
import { sleepingPositionOf } from "./sleeper-metadata.js";
import { BED_ROUTE_TICKS_PER_BLOCK, approachBed } from "./sleep.js";

// Real 1.21.4 at 20 and 10 tps, 2026-12-07 (facts "Bed break", "Bed occupied at wake").
/** The half dug. Either half's break takes both and drops one bed item at the head cell (contract check `bed-break`). */
const BED_DROP_HALF: "head" | "foot" = "head";
/** Server ticks the drop may lead or trail the air change (contract check `bed-break`). */
export const BED_DROP_SPAWN_TICKS = 1;
/** Server ticks the bed still reads occupied after the wake (contract check `bed-wake-occupied`). */
export const BED_WAKE_OCCUPIED_TICKS = 1;
/** Farther than this from the bed's head, the bot walks back before it digs. */
const WALK_BACK_DISTANCE = 4;
const DROP_SEARCH_DISTANCE = 4;
const PICKUP_MIN_TIMEOUT_MS = 5_000;
const SERVER_WAIT = { wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS } as const;

/** What one take-back has done so far; `brokenAtAge` is the world age at which both halves were seen gone. */
export interface TakeBackState {
  readonly bed: OwnBed;
  carriedBefore: number | null;
  digStarted: boolean;
  brokenAtAge: number | null;
  /** The entities seen before the dig: an item among them is not the dropped bed. */
  baseline: ReadonlySet<number>;
}

export interface BedTakeBackOperations {
  takeBack(state: TakeBackState, context: ActionContext): Promise<BedTakeBack>;
}

/** What the sleep answer says of the bed. */
export interface TakeBackReport {
  readonly takeBack: BedTakeBack;
  readonly sentence: string;
  /** False once the respawn record that named this bed is cleared. */
  readonly respawnKept: boolean;
}

function plainCell({ x, y, z }: Vec3) {
  return { x, y, z };
}

/** The bed is gone from the world: it is no longer ours, nor the respawn; true when the respawn record named it. */
function forgetBrokenBed(bot: Bot, bed: OwnBed): boolean {
  forgetOwnBed(bot, bed);
  return forgetPersonalRespawn(bot, [bed.head, bed.foot]);
}

/** The remembered bed that is exactly this one: both cells, since a bed sharing one cell is another bed. */
function ownBedExactly(bot: Bot, block: WorldBlock): OwnBed | null {
  const { head, foot } = bedCells(block);
  const own = ownBedAt(bot, head, block.name);
  return own && own.head.equals(head) && own.foot.equals(foot) ? own : null;
}

/** Whether this very bed still stands; a cell that is not loaded says nothing (a dig then reports it). */
export function stillStands(bot: Bot, bed: OwnBed): boolean {
  const block = bot.blockAt(bed.head);
  if (block === null) return true;
  if (block.name !== bed.name) return false;
  const { head, foot } = bedCells(block);
  return head.equals(bed.head) && foot.equals(bed.foot);
}

/** The bed block she lies in, by her own metadata; null when it names none. */
export function bedSleptIn(bot: Bot): WorldBlock | null {
  const at = sleepingPositionOf(bot, bot.entity);
  return at && bot.blockAt(new Vec3(at.x, at.y, at.z));
}

/** Another player whose `sleeping_pos` names this head. The block's `occupied` flag is not read: ours may linger. */
function otherSleeperAt(bot: Bot, head: Vec3): string | null {
  for (const [username, player] of Object.entries(bot.players)) {
    if (username === bot.username || isSpectator(bot, username)) continue;
    const at = sleepingPositionOf(bot, player.entity);
    if (at && at.x === head.x && at.y === head.y && at.z === head.z) return username;
  }
  return null;
}

/** The safe zone over either half of an own bed: the head's, else the foot's. */
function bedZone(bot: Bot, bed: OwnBed): SafeZone | null {
  return safeZoneAt(bot, bed.head) ?? safeZoneAt(bot, bed.foot);
}

/** Whether the own bed may be broken now, else why it is left (D1). Gone is asked first: a broken bed does not "stay" anywhere. */
export function judgeTakeBack(bot: Bot, bed: OwnBed): BedTakeBack | "take" {
  const position = plainCell(bed.head);
  if (!stillStands(bot, bed)) return { outcome: "gone", position };
  const zone = bedZone(bot, bed);
  if (zone) return { outcome: "kept_region", position, region: describeSafeZone(zone) };
  const sleeper = otherSleeperAt(bot, bed.head);
  if (sleeper !== null) return { outcome: "kept_occupied", position, detail: sleeper };
  if (!hasInventorySpaceFor(bot.inventory, new Set([bed.name]))) return { outcome: "kept_no_room", position };
  return "take";
}

/** Whether the recorded respawn is this bed: either of its cells, as the use that recorded it saw them. */
function isRespawnBed(bot: Bot, bed: OwnBed): boolean {
  const at = personalRespawnObservation(bot)?.position;
  return at !== undefined && [bed.head, bed.foot].some((cell) => cell.equals(new Vec3(at.x, at.y, at.z)));
}

/** The answer's sentence for one outcome; a failed take-back says whether the bed still stands (`broken`). */
function takeBackSentence(bot: Bot, state: TakeBackState, done: BedTakeBack): string {
  const { takeBack } = sleepOutcomes;
  const { name } = state.bed;
  const broken = state.brokenAtAge !== null;
  switch (done.outcome) {
    case "taken": return takeBack.taken(name, done.position);
    case "kept_region": return takeBack.keptRegion(name, done.position, done.region ?? "a protected region");
    case "kept_occupied": return takeBack.keptOccupied(name, done.position, done.detail ?? "another player");
    case "kept_no_room": return takeBack.keptNoRoom(name, done.position, isRespawnBed(bot, state.bed));
    case "gone": return takeBack.gone(name, done.position);
    case "failed": return (broken ? takeBack.failedBroken : takeBack.failed)(name, done.position, done.detail ?? "no cause was given");
  }
}

/** A take-back not yet begun of the bed `block` is a half of; null when it is not one this bot placed. */
export function takeBackStateOf(bot: Bot, block: WorldBlock): TakeBackState | null {
  const bed = ownBedExactly(bot, block);
  return bed && { bed, carriedBefore: null, digStarted: false, brokenAtAge: null, baseline: new Set() };
}

/** A bed this take-back dug, or whose item it holds already, is carried on with; any other is judged as at the wake. */
function judgeState(bot: Bot, state: TakeBackState): BedTakeBack | "take" {
  const { bed, carriedBefore } = state;
  const dugIt = state.brokenAtAge !== null || (state.digStarted && !stillStands(bot, bed));
  const holdsIt = carriedBefore !== null && carriedCount(bot, bed.name) > carriedBefore && isCleared(bot, bed);
  return dugIt || holdsIt ? "take" : judgeTakeBack(bot, bed);
}

/** Judge and run the take-back of one state, a fresh one or one a reflex cut off, and say what became of the bed. */
export function finishTakeBack(
  bot: Bot,
  state: TakeBackState,
  operations: BedTakeBackOperations,
  context: ActionContext,
): Promise<TakeBackReport> {
  return whileTakingBackBed(bot, async () => {
    const judged = judgeState(bot, state);
    const done = judged === "take" ? await operations.takeBack(state, context) : judged;
    const broken = state.brokenAtAge !== null;
    // A bed gone is no longer ours; its respawn record is cleared only when it named this bed.
    const cleared = done.outcome === "gone"
      ? forgetBrokenBed(bot, state.bed)
      : done.outcome === "taken" || (done.outcome === "failed" && broken);
    return { takeBack: done, sentence: takeBackSentence(bot, state, done), respawnKept: !cleared };
  });
}

/** A take-back one request still owes, after a morning it saw or by day: a resumed attempt does only that. */
export interface OwedTakeBack {
  readonly state: TakeBackState;
  /** The answer as it stood before the take-back: its observation opens the final one. */
  readonly before: SleepEvidence;
  /** What the answer says of the bed, read after the take-back; absent when the attempt found her already in it. */
  readonly bedEvidence?: () => Pick<SleepEvidence, "placedBed" | "bedPosition" | "warning">;
  /** The next step the answer names when the bed was left standing for want of a slot or a dig. */
  readonly retry?: string;
}

/** The take-back state of an own bed that stands in no safe zone, or null: a sheltered or foreign bed is not taken back. */
export function unshelteredTakeBackOf(bot: Bot, block: WorldBlock): TakeBackState | null {
  const state = takeBackStateOf(bot, block);
  return state && !bedZone(bot, state.bed) ? state : null;
}

/**
 * By day a bed this bot placed outside every safe zone is not used but taken back (spec 2026-12-07-l4b-shelter-bed D3):
 * what the call then owes, or null for a bed to use as any other.
 */
export function dayTakeBackOf(
  bot: Bot,
  block: WorldBlock,
  timeOfDay: number,
  bedEvidence: NonNullable<OwedTakeBack["bedEvidence"]>,
): OwedTakeBack | null {
  const state = unshelteredTakeBackOf(bot, block);
  if (!state) return null;
  const { dayTakeBack: observation, dayRetry: retry } = sleepOutcomes.takeBack;
  const before = { asleep: false, morning: false, respawnSet: false, timeOfDay, placedBed: false, observation };
  return { state, before, bedEvidence, retry };
}

/** The owed answer with what became of the bed. */
export async function answerOwedTakeBack(
  bot: Bot,
  owed: OwedTakeBack,
  operations: BedTakeBackOperations,
  context: ActionContext,
): Promise<SleepResult> {
  const done = await finishTakeBack(bot, owed.state, operations, context);
  // A warning read before was read with the bed still standing: only a reading made now may say it stays.
  const { warning: _beforeTakeBack, ...before } = owed.before;
  const { outcome } = done.takeBack;
  const stands = outcome === "kept_no_room" || (outcome === "failed" && owed.state.brokenAtAge === null);
  const observation = [before.observation, done.sentence, ...(stands && owed.retry ? [owed.retry] : [])].join(" ");
  // Only a night's sleep set a respawn there to keep: a day take-back sets none.
  const respawnSet = before.respawnSet && done.respawnKept;
  return { status: "succeeded", sleep: { ...before, ...owed.bedEvidence?.(), observation, respawnSet, bedTakeBack: done.takeBack } };
}

/** Whether the cell holds a bed; one that is not loaded cannot be read as cleared. */
function mayHoldBed(bot: Bot, cell: Vec3): boolean {
  const block = bot.blockAt(cell);
  return block === null || isBedBlock(bot, block.name);
}

/** Both halves read gone. */
function isCleared(bot: Bot, bed: OwnBed): boolean {
  return !mayHoldBed(bot, bed.head) && !mayHoldBed(bot, bed.foot);
}

/** Both halves are loaded and read as bed. */
function isSeenStanding(bot: Bot, bed: OwnBed): boolean {
  return [bed.head, bed.foot].every((cell) => bot.blockAt(cell) !== null && mayHoldBed(bot, cell));
}

/**
 * With one half read gone and the other not, wait for the second. A dig on the server clock (the runtime's) predicts
 * nothing, and the server clears both halves in one packet (contract check `bed-break`); only a dig without that clock
 * clears the dug half on the client first.
 */
async function awaitOtherHalf(bot: Bot, bed: OwnBed, signal?: AbortSignal): Promise<void> {
  const cells = [bed.head, bed.foot];
  if (cells.every((cell) => mayHoldBed(bot, cell))) return;
  await waitForWorldAge(bot, SERVER_ANSWER_TICKS, { ...SERVER_WAIT, signal, until: () => !cells.some((cell) => mayHoldBed(bot, cell)) });
}

/**
 * Record the break once the bed is seen gone: both halves cleared, or, after a dig began, a head that no longer holds
 * this very bed, whatever stands there now (so it is never dug). From then it is neither ours nor the respawn, however
 * the call ends.
 */
function noteBreak(bot: Bot, state: TakeBackState): void {
  const gone = isCleared(bot, state.bed) || (state.digStarted && !stillStands(bot, state.bed));
  if (state.brokenAtAge !== null || !gone) return;
  state.brokenAtAge = bot.time.age;
  forgetBrokenBed(bot, state.bed);
}

/** Dig the drop half, noting the break on every exit, a cancel or a throw included; the collect's error, or null. */
async function digBed(bot: Bot, navigation: NavigationRuntime, state: TakeBackState, context: ActionContext): Promise<string | null> {
  const { bed } = state;
  const { x, y, z } = bed[BED_DROP_HALF];
  state.digStarted = true;
  const request = { ...parseCollectBlockRequest({ block_name: bed.name, x, y, z, scaffold: false }), maxBreaks: 1 };
  try {
    // With one break allowed the collect ends before the drop can be picked up: its `partial` is no verdict here.
    const collected = await collectBlock(bot, navigation, request, context);
    context.signal?.throwIfAborted();
    await awaitOtherHalf(bot, bed, context.signal);
    return collected.status === "succeeded" ? null : collected.error;
  } finally {
    noteBreak(bot, state);
  }
}

/** Walk back to a bed left farther than reach; why it could not, or null. */
async function walkBackToBed(bot: Bot, navigation: NavigationRuntime, bed: OwnBed, signal?: AbortSignal): Promise<string | null> {
  const block = bot.blockAt(bed.head);
  if (!block || bot.entity.position.distanceTo(bed.head) <= WALK_BACK_DISTANCE) return null;
  const routeFailure = await approachBed(bot, navigation, block, signal);
  return routeFailure === null ? null : `could not walk back to the bed: ${routeFailure}`;
}

/** Dig the bed; why it did not end broken, or null. */
async function digToBreak(bot: Bot, navigation: NavigationRuntime, state: TakeBackState, context: ActionContext): Promise<string | null> {
  const cause = await digBed(bot, navigation, state, context);
  return cause ?? (state.brokenAtAge === null ? "the server did not show both halves broken" : null);
}

/** Walk back when far, then dig the bed found there: what keeps it from the dig, why it ended short, or null. */
async function reachAndBreak(
  bot: Bot,
  navigation: NavigationRuntime,
  state: TakeBackState,
  context: ActionContext,
): Promise<BedTakeBack | string | null> {
  const noWay = await causeOf(walkBackToBed(bot, navigation, state.bed, context.signal), context.signal);
  if (noWay !== null) return noWay;
  // The walk takes time, and a bed swapped or claimed meanwhile is not dug: it is judged as it is on arrival.
  if (state.digStarted) noteBreak(bot, state);
  if (state.brokenAtAge !== null) return null;
  const arrived = judgeTakeBack(bot, state.bed);
  return arrived === "take" ? causeOf(digToBreak(bot, navigation, state, context), context.signal) : arrived;
}

/** Why a step ended short, returned or thrown; a cancel is thrown on. */
async function causeOf(step: Promise<string | null>, signal?: AbortSignal): Promise<string | null> {
  try {
    return await step;
  } catch (error) {
    signal?.throwIfAborted();
    return error instanceof Error ? error.message : String(error);
  }
}

/** The walk onto the drop, a few blocks: the bed walk's measured rate over the distance, never under the minimum. */
export function pickupTimeoutMs(distance: number): number {
  return Math.max(PICKUP_MIN_TIMEOUT_MS, Math.ceil(distance * BED_ROUTE_TICKS_PER_BLOCK) * MS_PER_ON_TIME_TICK);
}

/** Wait for the dropped bed, counted from the break, and walk onto it; why it did not reach the inventory, or null. */
async function carryDrop(bot: Bot, navigation: NavigationRuntime, state: TakeBackState, context: ActionContext): Promise<string | null> {
  const { bed, baseline } = state;
  const { signal } = context;
  const carries = () => carriedCount(bot, bed.name) > state.carriedBefore!;
  const findDrop = () =>
    findNewItemEntity(bot, { baseline, itemName: bed.name, source: bed.head, maxDistance: DROP_SEARCH_DISTANCE });
  const bound = BED_DROP_SPAWN_TICKS + SERVER_ANSWER_TICKS;
  // Zero for a take-back resumed after the bound: it looks once and does not wait again.
  const ticksLeft = Math.max(0, state.brokenAtAge! + bound - bot.time.age);
  const waited = await waitForWorldAge(bot, ticksLeft, {
    ...SERVER_WAIT, signal, until: () => carries() || findDrop() !== null,
  });
  if (carries()) return null;
  const drop = findDrop();
  if (!drop) {
    if (ticksLeft === 0) return `no dropped ${bed.name} is seen within ${DROP_SEARCH_DISTANCE} blocks of where the bed stood`;
    return waited === "stalled"
      ? `the server clock stopped before the dropped ${bed.name} appeared`
      : `the dropped ${bed.name} never appeared within ${bound} server ticks`;
  }
  const picked = await pickupObservedItem(bot, {
    entityId: drop.id,
    navigate: navigation.navigate,
    movements: createMovements(bot),
    hasArrived: carries,
    timeoutMs: pickupTimeoutMs(bot.entity.position.distanceTo(drop.position)),
    signal,
  });
  return picked.kind === "collected" ? null : `the pickup of the dropped ${bed.name} ended ${picked.kind}`;
}

/** Break the bed and carry it; `taken` only with the bed seen gone and one more of it in the inventory. */
async function breakAndCarry(bot: Bot, navigation: NavigationRuntime, state: TakeBackState, context: ActionContext): Promise<BedTakeBack> {
  const { bed } = state;
  const position = plainCell(bed.head);
  // A state run again may find the break done. What tells the drop apart is read again while the bed is seen standing;
  // once it is gone, the earlier reading stays.
  noteBreak(bot, state);
  if (state.brokenAtAge === null && (state.carriedBefore === null || isSeenStanding(bot, bed))) {
    state.baseline = snapshotEntityIds(bot);
    state.carriedBefore = carriedCount(bot, bed.name);
  }
  const reached = state.brokenAtAge === null ? await reachAndBreak(bot, navigation, state, context) : null;
  if (reached !== null && typeof reached !== "string") return reached;
  let cause = reached;
  if (state.brokenAtAge !== null) cause = (await causeOf(carryDrop(bot, navigation, state, context), context.signal)) ?? cause;
  context.signal?.throwIfAborted();
  if (state.brokenAtAge === null) return { outcome: "failed", position, detail: cause ?? "the break was not seen" };
  if (carriedCount(bot, bed.name) > state.carriedBefore!) return { outcome: "taken", position };
  return { outcome: "failed", position, detail: cause ?? `the dropped ${bed.name} is not carried` };
}

export function bedTakeBackOperations(bot: Bot, navigation: NavigationRuntime): BedTakeBackOperations {
  return { takeBack: (state, context) => breakAndCarry(bot, navigation, state, context) };
}
