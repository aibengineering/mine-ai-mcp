import { sleepCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import { createMovements, nearGoal, type NavigationRuntime } from "../../navigation/index.js";
import { raceSignal } from "../../utils/index.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForWorldAge } from "../../world/world-age.js";
import {
  awaitOwnPlacement,
  forgetPlacement,
  isBedSleepTime,
  recordPlacementSent,
  startOwnPlacement,
  ticksToMinutes,
  ticksUntilDay,
  ticksUntilNight,
  usableSafeZoneAt,
  type OwnPlacement,
  type WorldBlock,
} from "../../world/index.js";
import type { ObserveRequest } from "../../session/request.js";
import { carriedCount } from "../../world/inventory-count.js";
import { defineAction, type ActionContext, type RequestExecution } from "../action.js";
import { describeNavigation } from "../navigation-result.js";
import { personalRespawnObservation, recordPersonalRespawn } from "../portal-entry/respawn-knowledge.js";
import { bedHead } from "./bed-head.js";
import { describeBedMisses, isBedBlock, isBedItem, placeCarriedBed, type RefusedBedPlacement } from "./bed-placement.js";
import { closePocketRoof, withRoofClosed, type RoofClose } from "./bed-roof.js";
import { bedSiteAllowed, findUnoccupiedBed, isBedOccupied, standsInUsableSafeZone } from "./bed-site.js";
import { answerOwedTakeBack, bedSleptIn, bedTakeBackOperations, dayTakeBackOf, stillStands, takeBackStateOf } from "./bed-take-back.js";
import type { BedTakeBackOperations, OwedTakeBack } from "./bed-take-back.js";
import { useDayBedWithConfirmation } from "./day-bed-use.js";
import { formatSleepResult } from "./sleep-format.js";
import { otherPlayerSleepStates } from "./sleeper-metadata.js";
import { bedCells, rememberOwnBed } from "./own-beds.js";
import {
  SLEEP,
  SLEEP_DESCRIPTION,
  parseSleepRequest,
  sleepResultSchema,
  sleepAnnotations,
  sleepInputSchema,
  sleepOutcomes,
  type SleepResult,
  type SleepEvidence,
  type SleepRequest,
} from "./contract.js";

const BED_USE_DISTANCE = 3.2;
/**
 * A free bed is used from where the bot stands when its head lies within this many blocks of the bot in x and z, and in
 * y. Mineflayer's click box (`node_modules/mineflayer/lib/plugins/bed.js`, clickRange [2, -3, -3, 2] by facing) holds at
 * least -3..+2 in x and z for every facing, and -2..+2 in y. The server measured 2.0 blocks above the bed: slept 3/3;
 * 2.5 above: refused 0/3 (`.agent/plans/2026-11-08-p4-10-upkeep-purpose-a6.md`, Cause; `.agent/reports/2026-11-29-sleep-far-bed-analysis.md`).
 * The x and z limits and the bot below the bed are not measured on the server **(unverified)**.
 */
const BED_USABLE_RANGE = 2;
const BED_ROUTE_TIMEOUT_MS = 30_000;
/** Complete cave walks' worst ticks/block x 1.5, rounded up (bed-walks report, B1, 2026-12-05). */
export const BED_ROUTE_TICKS_PER_BLOCK = 14.41;
const BED_ROUTE_BACKSTOP_TPS = 5;
const HOSTILE_SLEEP_HORIZONTAL_RANGE = 8;
const HOSTILE_SLEEP_VERTICAL_RANGE = 5;

interface AvailableBed {
  readonly block: WorldBlock;
  readonly placed: boolean;
  /** A free bed that stood within use where the call began: by day, an own one outside every safe zone is taken back. */
  readonly stoodInReach?: boolean;
}

interface NearbySleepHostile {
  readonly name: string;
  readonly distance: number;
  readonly position: { x: number; y: number; z: number };
}

/** `unreachedError` replaces the unreachable answer for a bed taken instead of a refused carried one. */
type BedAvailability = { kind: "available"; bed: AvailableBed; unreachedError?: string } | { kind: "failed"; error: string };

function timeUntilNight(timeOfDay: number): Pick<SleepEvidence, "ticksUntilNight" | "minutesUntilNight"> {
  const ticks = ticksUntilNight(timeOfDay);
  return { ticksUntilNight: ticks, minutesUntilNight: ticksToMinutes(ticks) };
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * A bed the bot can sleep in from where it stands: its head within BED_USABLE_RANGE in x, z and y, and the block itself
 * clickable (`bot.canDigBlock`, `digging.js`, which `bed.js` asks of the block it is given: the foot of a resumed sleep).
 */
function usableFromHere(bot: Bot, block: WorldBlock): boolean {
  const head = bedHead(block);
  const feet = bot.entity.position;
  const cell = feet.floored();
  return (
    Math.abs(cell.x - head.x) <= BED_USABLE_RANGE &&
    Math.abs(cell.z - head.z) <= BED_USABLE_RANGE &&
    Math.abs(feet.y - head.y) <= BED_USABLE_RANGE &&
    bot.canDigBlock(block)
  );
}

/** Whether using `bed` means walking first: it is neither usable from here nor within `BED_USE_DISTANCE` of the bot (`approachBed` walks only then). */
function needsWalkTo(bot: Bot, bed: WorldBlock): boolean {
  return !usableFromHere(bot, bed) && bot.entity.position.distanceTo(bed.position) > BED_USE_DISTANCE;
}

/** One request's placement: its sent cells, and which bed item left with how many of it carried at the send. */
export type SentBed = OwnPlacement & { item?: string; carriedAtSend?: number };

/** What one request keeps across its attempts: the bed it sent, the roof block it sent, and a take-back still owed (`woke`: after a morning, or by day). */
export type SleepMemory = SentBed & { woke?: OwedTakeBack; roof?: RoofClose };

/** Whether `block` is the bed this request sent: that item, on the sent foot and head. The block shows no owner. */
function isSentBed(block: WorldBlock, sent: SentBed): boolean {
  const { foot, head } = bedCells(block);
  const [sentFoot, sentHead] = sent.cells;
  return block.name === sent.item && foot.equals(sentFoot!) && head.equals(sentHead!);
}

/** Whether a bed used now is slept in: the night window, or a thunderstorm by day. */
const bedSleepsNow = (bot: Bot) => isBedSleepTime(bot.time.timeOfDay) || (bot.isRaining && bot.thunderState > 0);

/**
 * A carried bed that did not go down. With no site for it, a free bed standing in a safe zone is walked to before any
 * refusal (spec 2026-12-07-l4b-shelter-bed D2); not reached, the refusal stands, so the caller may still dig for the bed.
 */
function answerRefusedPlacement(bot: Bot, placement: RefusedBedPlacement): BedAvailability {
  if (placement.reason === "placement_failed") return { kind: "failed", error: sleepOutcomes.placementFailed(placement.error) };
  const fullZone = placement.reason === "no_footprint" && usableSafeZoneAt(bot, bot.entity.position.floored()) !== null;
  const refusal = fullZone
    ? sleepOutcomes.placementFailed(placement.error)
    : sleepOutcomes.noSafeZone(placement.origins, describeBedMisses(placement.misses), bedSleepsNow(bot));
  const sheltered = findUnoccupiedBed(bot, (block) => standsInUsableSafeZone(bot, block));
  if (!sheltered) return { kind: "failed", error: refusal };
  const unreachedError = refusal + sleepOutcomes.shelteredBedUnreached(sheltered.position);
  return { kind: "available", bed: { block: sheltered, placed: false }, unreachedError };
}

/**
 * The bed to sleep in: the request's own, a free one the bot can use from where it stands, one placed from the inventory
 * on an allowed site (else `answerRefusedPlacement`), or, with no bed carried, the nearest free one however far at a
 * sleeping hour (approachBed walks to it), by day one out of reach is only named. `placed` is true only for a bed standing in the request's own cells: a free bed found instead
 * is not ours, whatever the carried count says (review 2026-10-19: carried fewer beds because a reflex used one).
 */
async function findOrPlaceBed(bot: Bot, ownBed: SentBed, signal?: AbortSignal): Promise<BedAvailability> {
  // The bed this request's own packet put down (foot and head cells, recorded at the send), kept across attempts so a
  // resumed sleep uses it and never places another; a bed in those cells that our packet did not put there is not ours.
  const sent = await awaitOwnPlacement(bot, ownBed, (block) => isBedBlock(bot, block.name), signal);
  if (sent.kind === "landed" && !isSentBed(sent.block, ownBed)) forgetPlacement(ownBed);
  else if (sent.kind === "landed" && !isBedOccupied(sent.block)) {
    // A refused packet leaves the bed carried: the one standing there is then another's, used but never taken back.
    if (carriedCount(bot, sent.block.name) < (ownBed.carriedAtSend ?? 0)) rememberOwnBed(bot, sent.block);
    return { kind: "available", bed: { block: sent.block, placed: true } };
  }
  if (sent.kind === "unloaded") return { kind: "failed", error: sleepOutcomes.placedBedNotLoaded(sent.cell) };
  if (sent.kind === "not_landed") forgetPlacement(ownBed);
  // A free bed in reach comes before any walk: a bed the bot would have to walk to is not used while one is carried.
  const inReach = findUnoccupiedBed(bot, (block) => usableFromHere(bot, block));
  if (inReach) return { kind: "available", bed: { block: inReach, placed: false, stoodInReach: true } };

  const placement = await placeCarriedBed(bot, signal, (cells, item) => {
    recordPlacementSent(ownBed, cells, bot.time?.age);
    Object.assign(ownBed, { item, carriedAtSend: carriedCount(bot, item) });
  }, (foot, head) => bedSiteAllowed(bot, foot, head) !== null);
  if (placement.kind === "placed") {
    rememberOwnBed(bot, placement.block);
    return { kind: "available", bed: { block: placement.block, placed: true } };
  }
  forgetPlacement(ownBed); // no bed went down: a bed another player puts there later is not ours
  if (placement.reason !== "missing_bed") return answerRefusedPlacement(bot, placement);
  // No bed carried: the nearest free bed, however far, is walked to at a sleeping hour (approachBed's route and its time bound).
  const nearest = findUnoccupiedBed(bot);
  // By day the walk would only set a respawn point there, wherever the bed stands (spawn 181 blocks and 93 below, run 55 set):
  // a bed that needs a walk is named, and going there is the model's choice (a bed in reach was taken above, before any placement).
  if (nearest && !bedSleepsNow(bot) && needsWalkTo(bot, nearest)) {
    const below = bot.entity.position.floored().y - nearest.position.y;
    return { kind: "failed", error: sleepOutcomes.farBedByDay(nearest.position, bot.entity.position.distanceTo(nearest.position), below) };
  }
  if (nearest) return { kind: "available", bed: { block: nearest, placed: false } };
  return { kind: "failed", error: sleepOutcomes.noBedFound };
}

/** Walk within use distance of the bed under a server-tick deadline; the reason it could not, or null. */
export async function approachBed(
  bot: Bot,
  navigation: NavigationRuntime,
  bed: WorldBlock,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!needsWalkTo(bot, bed)) return null;

  const ticks = Math.ceil(bot.entity.position.distanceTo(bed.position) * BED_ROUTE_TICKS_PER_BLOCK);
  const timeoutMs = Math.max(BED_ROUTE_TIMEOUT_MS, ticks * 1_000 / BED_ROUTE_BACKSTOP_TPS);
  const stopped = new AbortController();
  const deadline = waitForWorldAge(bot, ticks, { wallMs: timeoutMs, signal: stopped.signal }).then(
    (result) => stopped.abort(result === "moved" ? `Bed walk exceeded ${ticks} server ticks.` : "Bed walk real-time backstop expired."),
    () => undefined, // The route's finally aborts and joins this waiter on every exit.
  );
  try {
    const route = await navigation.navigate({
      movements: createMovements(bot),
      goal: nearGoal({ x: bed.position.x, y: bed.position.y, z: bed.position.z }, 2),
      timeoutMs,
      stopSignal: stopped.signal,
      signal,
    });
    return bot.entity.position.distanceTo(bed.position) <= BED_USE_DISTANCE ? null : describeNavigation(route);
  } catch (cause) {
    signal?.throwIfAborted();
    return message(cause);
  } finally {
    stopped.abort();
    await deadline;
  }
}

function bedPosition(bed: AvailableBed) {
  return {
    x: bed.block.position.x,
    y: bed.block.position.y,
    z: bed.block.position.z,
  };
}

function bedUseEvidence(bot: Bot, bed: AvailableBed): Pick<SleepEvidence, "placedBed" | "bedPosition" | "warning"> {
  const position = bedPosition(bed);
  const hasCarriedBed = bot.inventory.items().some((item) => isBedItem(bot, item.name));
  // The world as it is now, not as the lookup saw it: a bed broken, taken back or replaced does not "stay" (unloaded: unknown, as before).
  const mayStand = stillStands(bot, { name: bed.block.name, ...bedCells(bed.block) });
  return {
    placedBed: bed.placed,
    bedPosition: position,
    ...(!hasCarriedBed && mayStand && { warning: sleepOutcomes.noBedInInventory(bed.block.name, position) }),
  };
}

/** Observe the vanilla-sized hostile exclusion area around the selected bed. */
function nearbySleepHostiles(bot: Bot, bed: WorldBlock): NearbySleepHostile[] {
  return Object.values(bot.entities)
    .filter((entity) => {
      if (entity.type !== "hostile") return false;
      const offset = entity.position.minus(bed.position);
      return (
        Math.abs(offset.x) <= HOSTILE_SLEEP_HORIZONTAL_RANGE &&
        Math.abs(offset.y) <= HOSTILE_SLEEP_VERTICAL_RANGE &&
        Math.abs(offset.z) <= HOSTILE_SLEEP_HORIZONTAL_RANGE
      );
    })
    .map((entity) => ({
      name: entity.name ?? entity.displayName ?? "hostile mob",
      distance: entity.position.distanceTo(bed.position),
      position: {
        x: Math.floor(entity.position.x),
        y: Math.floor(entity.position.y),
        z: Math.floor(entity.position.z),
      },
    }))
    .sort((left, right) => left.distance - right.distance);
}

function hostileSleepFailure(bot: Bot, bed: AvailableBed, timeOfDay: number): SleepResult | null {
  const nearbyHostiles = nearbySleepHostiles(bot, bed.block);
  if (nearbyHostiles.length === 0) return null;
  const error = sleepOutcomes.hostilesNearby(nearbyHostiles);
  return {
    status: "failed",
    error,
    sleep: {
      asleep: false,
      morning: false,
      respawnSet: false,
      timeOfDay,
      ...bedUseEvidence(bot, bed),
      nearbyHostiles,
      observation: error,
    },
  };
}

async function setRespawnAtBed(
  bot: Bot,
  bed: AvailableBed,
  timeOfDay: number,
  signal?: AbortSignal,
): Promise<SleepResult> {
  let alreadyRespawn = false;
  try {
    alreadyRespawn = (await useDayBedWithConfirmation(bot, bed, signal)) === "already";
    // "Already" with no record is the server's kept spawn of a bed taken back: this bed is the respawn again.
    if (!alreadyRespawn || !personalRespawnObservation(bot)) recordPersonalRespawn(bot, bedPosition(bed));
  } catch (cause) {
    signal?.throwIfAborted();
    const error = sleepOutcomes.respawnRejected(message(cause));
    return {
      status: "failed",
      error,
      sleep: {
        asleep: false,
        morning: false,
        respawnSet: false,
        timeOfDay,
        ...bedUseEvidence(bot, bed),
        observation: error,
      },
    };
  }

  return {
    status: "succeeded",
    sleep: {
      asleep: false,
      morning: false,
      respawnSet: true,
      timeOfDay,
      ...timeUntilNight(timeOfDay),
      ...bedUseEvidence(bot, bed),
      observation: alreadyRespawn ? sleepOutcomes.respawnAlready(timeOfDay) : sleepOutcomes.daytimeRespawnSet(timeOfDay),
    },
  };
}

async function sleepInBed(
  bot: Bot,
  bed: AvailableBed,
  timeBefore: number,
  memory: SleepMemory,
  takeBack: BedTakeBackOperations,
  context: ActionContext,
): Promise<SleepResult> {
  const { signal } = context;
  await closePocketRoof(bot, bed.block, memory, signal);
  const observedHostiles = hostileSleepFailure(bot, bed, timeBefore);
  if (observedHostiles) return observedHostiles;

  try {
    await raceSignal(bot.sleep(bed.block), signal);
    // Mineflayer resolves only after the native entitySleep event.
    recordPersonalRespawn(bot, bedPosition(bed));
  } catch (cause) {
    signal?.throwIfAborted();
    const hostilesAfterRejection = hostileSleepFailure(bot, bed, timeBefore);
    if (hostilesAfterRejection) return hostilesAfterRejection;
    const reason = message(cause);
    return {
      status: "failed",
      error: sleepOutcomes.sleepRejected(reason),
      sleep: {
        asleep: false,
        morning: false,
        respawnSet: false,
        timeOfDay: timeBefore,
        ...bedUseEvidence(bot, bed),
        observation: sleepOutcomes.sleepRejectedObservation(reason),
      },
    };
  }

  if (isBedSleepTime(bot.time.timeOfDay)) return awaitMorningAndTakeBack(bot, bed.block, bed, memory, takeBack, context);
  // A bed used outside the bed window: a thunderstorm by day, or a bed entered in the window's last seconds and answered after 23459 (clear weather).
  // How the server ends that sleep is unmeasured, so it answers as it did before, with what the bot sees (the weather, whether she is in bed)
  // instead of a night slept or a morning.
  signal?.throwIfAborted();
  const observation = sleepOutcomes.inBedByDay({ thunder: bot.thunderState > 0, inBed: bot.isSleeping, timeOfDay: bot.time.timeOfDay });
  return { status: "succeeded", sleep: wakeEvidence(bot, bed, observation) };
}

/**
 * Wait out the night in `slept` (`bed` is null when the attempt found her in it), and after a morning take the bot's own
 * bed back. The take-back is kept on the request first: an attempt resumed after this finishes it and never uses the bed again.
 */
async function awaitMorningAndTakeBack(
  bot: Bot,
  slept: WorldBlock | null,
  bed: AvailableBed | null,
  memory: SleepMemory,
  takeBack: BedTakeBackOperations,
  context: ActionContext,
): Promise<SleepResult> {
  const woke = await awaitWake(bot, bed, context.signal);
  // `succeeded` is the morning only: a wake at night or a sleep still going is `partial`.
  if (woke.status !== "succeeded" || !slept) return woke;
  const state = takeBackStateOf(bot, slept);
  if (!state) return woke;
  memory.woke = { state, before: woke.sleep, ...(bed && { bedEvidence: () => bedUseEvidence(bot, bed) }) };
  return answerOwedTakeBack(bot, memory.woke, takeBack, context);
}

/** What the bed she reached is for at this hour: a sleep, a day use, or by day the take-back of an own unsheltered bed. */
async function useReachedBed(bot: Bot, bed: AvailableBed, memory: SleepMemory, takeBack: BedTakeBackOperations, context: ActionContext): Promise<SleepResult> {
  const timeOfDay = bot.time.timeOfDay;
  const night = isBedSleepTime(timeOfDay);
  // A bed this request placed, or walked to, is used: only one that already stood in reach is taken back (spec D3).
  const owed = !night && bed.stoodInReach ? dayTakeBackOf(bot, bed.block, timeOfDay, () => bedUseEvidence(bot, bed)) : null;
  if (owed) {
    memory.woke = owed;
    return answerOwedTakeBack(bot, owed, takeBack, context);
  }
  if (bedSleepsNow(bot)) return sleepInBed(bot, bed, timeOfDay, memory, takeBack, context);
  return setRespawnAtBed(bot, bed, timeOfDay, context.signal);
}

/** The evidence of a sleep that ended: `bed` is null when the bot was already asleep, so no bed was found or placed. */
function wakeEvidence(bot: Bot, bed: AvailableBed | null, observation: string): SleepEvidence {
  const timeOfDay = bot.time.timeOfDay;
  const otherPlayers = otherPlayerSleepStates(bot);
  return {
    asleep: bot.isSleeping,
    morning: !isBedSleepTime(timeOfDay),
    respawnSet: true,
    timeOfDay,
    ...(bed ? bedUseEvidence(bot, bed) : { placedBed: false }),
    otherPlayers: otherPlayers.length > 0 ? otherPlayers : undefined,
    observation,
  };
}

/**
 * A night sleep lasts until the bot is out of bed (plan 2026-11-08-p4-10-upkeep-purpose-a7 Design A; report 2026-11-29-p410sc-sleep-answer-analysis:
 * the old 30 s wall wait answered `succeeded` in the middle of the night, 8 of 8 stored sleeps). With too few sleepers for a skip the server wakes
 * her itself at the dawn (contract check `bed-wake-at-dawn`: client time 23441-23459 when heard). The wait counts world age, so a slow server gets
 * the same game time, and a stopped one ends it by the stall bound. It ends when she is out of bed, then waits up to one server answer for the
 * client's time to leave the window (the client's time is up to 19 ticks old), and answers from what it sees: the morning, a wake at night, or still in bed.
 * The time at the start is read at each call, a resumed one included: the bound belongs to the night that is left.
 */
async function awaitWake(bot: Bot, bed: AvailableBed | null, signal?: AbortSignal): Promise<SleepResult> {
  const ageAtStart = bot.time.age ?? 0;
  const wait = { signal, wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS } as const;
  let ended = await waitForWorldAge(bot, ticksUntilDay(bot.time.timeOfDay) + SERVER_ANSWER_TICKS, { ...wait, until: () => !bot.isSleeping });
  if (!bot.isSleeping && isBedSleepTime(bot.time.timeOfDay)) {
    ended = await waitForWorldAge(bot, SERVER_ANSWER_TICKS, { ...wait, until: () => !isBedSleepTime(bot.time.timeOfDay) });
  }
  signal?.throwIfAborted();

  const timeOfDay = bot.time.timeOfDay;
  const nightOver = !isBedSleepTime(timeOfDay);
  if (!bot.isSleeping && nightOver) return { status: "succeeded", sleep: wakeEvidence(bot, bed, sleepOutcomes.sleptMorning) };
  const { stillInBedWhy } = sleepOutcomes;
  const error = bot.isSleeping
    ? sleepOutcomes.stillInBed(
        Math.max(0, (bot.time.age ?? ageAtStart) - ageAtStart),
        timeOfDay,
        ended === "stalled" ? stillInBedWhy.clockStopped : nightOver ? stillInBedWhy.dayCameNoWake : stillInBedWhy.nightContinues,
      )
    : sleepOutcomes.wokeAtNight(timeOfDay);
  return { status: "partial", error, sleep: wakeEvidence(bot, bed, error) };
}

/** Execute the complete sleep lifecycle: finding, approaching, placing if needed, and sleeping/setting respawn. */
export async function executeSleep(
  bot: Bot,
  navigation: NavigationRuntime,
  _request: SleepRequest,
  signal?: AbortSignal,
  memory: SleepMemory = startOwnPlacement(),
  takeBack: BedTakeBackOperations = bedTakeBackOperations(bot, navigation),
  context: ActionContext = { signal },
): Promise<SleepResult> {
  const result = await sleepSteps(bot, navigation, signal, memory, takeBack, context);
  // Two statements: the steps set `memory.roof` while they are awaited.
  return withRoofClosed(bot, memory.roof, result);
}

/** One attempt's steps, up to the answer `executeSleep` adds the roof block to. */
async function sleepSteps(
  bot: Bot,
  navigation: NavigationRuntime,
  signal: AbortSignal | undefined,
  memory: SleepMemory,
  takeBack: BedTakeBackOperations,
  context: ActionContext,
): Promise<SleepResult> {
  signal?.throwIfAborted();
  if (bot.game.dimension !== "overworld") {
    return {
      status: "failed",
      error: sleepOutcomes.dimensionUnsafe,
    };
  }

  // This request already owes a take-back: only that is left, never a use of that bed.
  if (memory.woke) return answerOwedTakeBack(bot, memory.woke, takeBack, context);

  if (bot.isSleeping) {
    // At night a sleeper is waited for like one this call put to bed (a resumed sleep, or a reflex that gave the body back with her in bed).
    // The bed is read before the wait: once she is up, her metadata names none.
    if (isBedSleepTime(bot.time.timeOfDay)) return awaitMorningAndTakeBack(bot, bedSleptIn(bot), null, memory, takeBack, context);
    const timeOfDay = bot.time.timeOfDay;
    return {
      status: "succeeded",
      sleep: {
        asleep: true,
        morning: !isBedSleepTime(timeOfDay),
        respawnSet: true,
        placedBed: false,
        timeOfDay,
        observation: sleepOutcomes.alreadySleeping,
      },
    };
  }

  const availability = await findOrPlaceBed(bot, memory, signal);
  if (availability.kind === "failed") {
    return {
      status: "failed",
      error: availability.error,
    };
  }
  const { bed } = availability;

  const routeFailure = await approachBed(bot, navigation, bed.block, signal);
  if (routeFailure !== null) {
    return {
      status: "failed",
      error:
        availability.unreachedError ??
        sleepOutcomes.unreachable(bed.block.position, routeFailure, bot.entity.position.distanceTo(bed.block.position)),
    };
  }

  return useReachedBed(bot, bed, memory, takeBack, context);
}

/** One request's executor: its bed and its owed take-back are remembered, and a sleep that succeeded is not repeated. */
export function beginSleep(
  bot: Bot,
  navigation: NavigationRuntime,
  request: SleepRequest,
  observe: ObserveRequest,
): RequestExecution<SleepResult> {
  const timeBefore = bot.time.timeOfDay;
  const memory: SleepMemory = startOwnPlacement();
  let succeeded: SleepResult | null = null;
  observe(() => ({ baseline: { timeOfDay: timeBefore },
    checkpoint: { phase: memory.woke ? "taking_back_bed" : bot.isSleeping ? "sleeping" : "finding_or_entering_bed", asleep: bot.isSleeping, timeOfDay: bot.time.timeOfDay },
    completion: { kind: "event", observed: false, owes: "The sleep executor must confirm sleeping, respawn setting, or morning." },
  }));
  return async (context) => {
    if (succeeded) return succeeded;
    const result = await executeSleep(bot, navigation, request, context.signal, memory, undefined, context);
    if (result.status === "succeeded") succeeded = result;
    return result;
  };
}

/** Define the standalone sleep action. */
export function createSleepAction(bot: Bot, navigation: NavigationRuntime) {
  return defineAction({
    checkpointSchema: sleepCheckpointSchema,
    name: SLEEP,
    description: SLEEP_DESCRIPTION,
    inputSchema: sleepInputSchema,
    resultSchema: sleepResultSchema,
    formatResult: formatSleepResult,
    execution: { kind: "resumable_task" },
    annotations: sleepAnnotations,
    parse: parseSleepRequest,
    begin: (request, _lifetime, observe) => beginSleep(bot, navigation, request, observe),
  });
}
