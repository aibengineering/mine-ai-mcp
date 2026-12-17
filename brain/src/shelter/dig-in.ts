// The shelter flow: walk to a spot, dig the hole, step into it, roof it, wait inside for the day, climb out.
import { sleepMs } from "../wall-timers.ts";
import type { ActOutcome } from "../body.ts";
import { withPeerAreas } from "../protected-areas.ts";
import type { BotRuntime, BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { DEPTH, describeNoSpot, entryOf, isInHole, shelterBox, shelterSpots, spotCells, type ShelterSpot, type SpotOptions, type SpotSearch } from "./spot.ts";
import { cellOf, finishShelter, isBusy, resumeShelter, retryBusy, roofAfterReturn, roofFromFloor, stopped, timingsOf, withResumes, type ShelterAct, type ShelterContext, type ShelterProgress } from "./resume.ts";

export type { ShelterContext, ShelterHole, ShelterTimings } from "./resume.ts";

/**
 * The shelter flow of the skill `dig_shelter`: finds ground where a closed hole can be dug (`shelter/spot.ts`), walks
 * there, digs it three deep, steps into it when the bot's box rests on a neighbour and stays up, roofs it with a carried
 * block that stays put, waits inside for the day, then digs the roof and climbs out.
 *
 * The model calls it as `dig_shelter`; P4-18 owns the night decision. There is no automatic night trigger.
 */

/** The most physics ticks she walks forward to drop into a hole her box rests over (the centre of the cell is at most 0.5 away). */
const STEP_IN_MAX_TICKS = 5;
// Game knowledge: walking is about 0.2 blocks a physics tick once going (Minecraft wiki "Walking": 4.317 blocks a
// second at 20 ticks a second is 0.216), less from rest: scenario `shelter/off-centre-drop-in` measured 0.25 blocks
// for 2 ticks. The ticks to the middle of the cell are rounded up; the box only has to come within 0.2 of the middle.
const WALK_BLOCKS_PER_TICK = 0.2;

export const WHY = "Night is dangerous: I dig in and wait for the day.";

/** What a night already spent before this shelter: its interruptions count toward the resume bound, its wait toward the total. */
export interface ShelterSpent {
  readonly causes: readonly string[];
  readonly waitedMs: number;
}

export interface ShelterOptions {
  /** Minutes to hide when begun by day; a shelter begun at night waits for day. */
  readonly minutes?: number;
  /** Given by the bed shelter when it falls back to this one. */
  readonly spent?: ShelterSpent;
}

/** Where players and the nearest mobs stand, from the status: two bots never share a 1x1 hole. */
function occupantsOf(status: BotSnapshot): readonly Position[] {
  const players = status.players.flatMap((player) => (player.position === null ? [] : [player.position]));
  return [...players, ...status.mobs.flatMap((mob) => (mob.position === undefined ? [] : [mob.position]))];
}

/** Waits until the status shows her feet at `spot.y - depth` (the fall after a dig); false when it does not within the bound. */
async function awaitLanding(context: ShelterContext, spot: ShelterSpot, depth: number): Promise<boolean> {
  const { landingMs, landingPollMs } = timingsOf(context);
  const deadline = performance.now() + landingMs;
  for (;;) {
    if (Math.floor((await context.runtime.status()).position.y) <= spot.y - depth) return true;
    if (context.signal.aborted || performance.now() >= deadline) return false;
    await sleepMs(landingPollMs, context.signal).catch(() => undefined);
  }
}

/**
 * Walks forward onto the middle of the dug cell: a bot whose centre is over the hole but whose box rests on the
 * neighbour does not fall by itself (scenarios `shelter/off-centre-stays-up` and `off-centre-drop-in`). Nothing to do
 * when she is already in the middle of the cell.
 */
async function stepIntoCell(context: ShelterContext, act: ShelterAct, spot: ShelterSpot): Promise<void> {
  const { position } = await context.runtime.status();
  const [toX, toZ] = [spot.x + 0.5 - position.x, spot.z + 0.5 - position.z];
  const ticks = Math.min(STEP_IN_MAX_TICKS, Math.ceil(Math.max(Math.abs(toX), Math.abs(toZ)) / WALK_BLOCKS_PER_TICK));
  if (ticks === 0) return;
  // `look` at a cell takes whole block coordinates (the runtime refuses 0.5), so the heading is given as angles: the
  // yaw mineflayer's `lookAt` computes for a point (`Math.atan2(-dx, -dz)`), level, since only the yaw steers `forward`.
  const looked = await act("raw_action", { operation: "look", yaw: Math.atan2(-toX, -toZ), pitch: 0 });
  // A refused look leaves the heading unknown: walking then could take her anywhere on the surface at night.
  if (context.signal.aborted || looked.status !== "succeeded") return;
  await act("raw_action", { operation: "control", state: "forward", ticks });
}

/**
 * The first cell dug: she drops in, or is walked in once when her box rests on the neighbour; a result when she does
 * not land, with nothing dug below (no hole to wait in yet, so the model is told at once).
 */
async function dropIntoFirstCell(context: ShelterContext, act: ShelterAct, spot: ShelterSpot): Promise<SkillResult | null> {
  if (await awaitLanding(context, spot, 1)) return null;
  if (context.signal.aborted) return stopped;
  await stepIntoCell(context, act, spot);
  if (context.signal.aborted) return stopped;
  if (await awaitLanding(context, spot, 1)) return null;
  if (context.signal.aborted) return stopped;
  const feet = cellOf((await context.runtime.status()).position);
  return { status: "failed", detail: `could not drop into the hole at ${spot.x} ${spot.y - 1} ${spot.z} (feet at ${feet}); go_to a spot a few blocks away and dig in there` };
}

/**
 * Digs down one cell at a time and waits for the fall after each (a cell already open is only waited for). The day
 * coming stops the digging at the depth reached. `landed` is whether she was seen on the lowest cell dug: below the
 * first cell an unseen fall is a late client (`LANDING_MS`), not a reason to leave the hole she is most likely in, so
 * the digging goes on and the roof is skipped.
 */
export async function digIn(context: ShelterContext, act: ShelterAct, spot: ShelterSpot, startDepth: number): Promise<{ readonly depth: number; readonly landed: boolean; readonly failure?: ActOutcome } | SkillResult> {
  let landed = true;
  for (let depth = startDepth + 1; depth <= DEPTH; depth += 1) {
    if (await context.dayCame()) return { depth: depth - 1, landed };
    if (depth > spot.dug) {
      const dug = await act("raw_action", { operation: "dig", x: spot.x, y: spot.y - depth, z: spot.z });
      if (context.signal.aborted) return stopped;
      if (dug.status !== "succeeded") return { depth: depth - 1, landed, failure: dug };
    }
    if (depth === 1) {
      const unlanded = await dropIntoFirstCell(context, act, spot);
      if (unlanded !== null) return unlanded;
    } else {
      landed = await awaitLanding(context, spot, depth);
      if (context.signal.aborted) return stopped;
    }
  }
  return { depth: DEPTH, landed };
}

export type DayWait = { readonly outcome: "day"; readonly waitedMs: number } | { readonly outcome: "stopped"; readonly waitedMs: number } | { readonly outcome: "left"; readonly now: Position; readonly waitedMs: number };

/**
 * Waits for the day, looking at where she is: `left` when she is no longer in the hole (a death, a reflex, a push);
 * `until` when the caller's own end of the wait holds first (the bed window).
 */
export function waitForDay(context: ShelterContext, spot: ShelterSpot): Promise<DayWait>;
export function waitForDay(context: ShelterContext, spot: ShelterSpot, until: (status: BotSnapshot) => boolean): Promise<DayWait | { readonly outcome: "until"; readonly waitedMs: number }>;
export async function waitForDay(context: ShelterContext, spot: ShelterSpot, until?: (status: BotSnapshot) => boolean): Promise<DayWait | { readonly outcome: "until"; readonly waitedMs: number }> {
  const now = context.now ?? (() => performance.now());
  const started = now();
  for (;;) {
    if (context.signal.aborted) return { outcome: "stopped", waitedMs: now() - started };
    const status = await context.runtime.status();
    if (!isInHole(status.position, spot)) return { outcome: "left", now: status.position, waitedMs: now() - started };
    if (await context.dayCame()) return { outcome: "day", waitedMs: now() - started };
    if (until?.(status) === true) return { outcome: "until", waitedMs: now() - started };
    context.alive?.();
    await sleepMs(timingsOf(context).waitSliceMs, context.signal).catch(() => undefined);
  }
}

/**
 * Why the spot's own cells cannot be trusted, read cell by cell: a waterlogged block (a stair, a slab) fills a wall
 * with water the per-name kinds of the box read cannot see, and an unloaded cell is unknown. Null when they are fine;
 * also null when the read itself failed: the dig's own results then tell what the hole is.
 */
async function cellFlaw(runtime: BotRuntime, spot: ShelterSpot): Promise<"open_walls" | "unknown_cells" | null> {
  const cells = await runtime.cellsAt(spotCells(spot)).catch(() => null);
  if (cells === null) return null;
  if (cells.some((cell) => !cell.loaded)) return "unknown_cells";
  return cells.some((cell) => cell.holdsWater) ? "open_walls" : null;
}

/** Walks to the hole's spot; the error when she could not, null when she stands on it. */
async function walkToSpot(context: ShelterContext, act: ShelterAct, spot: ShelterSpot): Promise<string | null> {
  const here = (await context.runtime.status()).position;
  const entry = entryOf(spot);
  if (Math.floor(here.x) === entry.x && Math.floor(here.z) === entry.z && Math.floor(here.y) === entry.y) return null;
  const moved = await act("navigate", { ...entry, range: 0 });
  return moved.status === "succeeded" ? null : `${moved.error ?? moved.status}`;
}

/**
 * The first candidate she can stand on: one whose cells read clean, then walked to; a failed walk tries the next.
 * A result when none could be (counting the ones dropped by the cell read in the no-spot text) or an order stopped her.
 */
export async function reachASpot(context: ShelterContext, act: ShelterAct, search: SpotSearch): Promise<ShelterSpot | SkillResult> {
  const dropped = { open_walls: 0, unknown_cells: 0 };
  let walked = 0;
  let lastError = "";
  for (const spot of search.spots) {
    const flaw = await cellFlaw(context.runtime, spot);
    if (flaw !== null) { dropped[flaw] += 1; continue; }
    walked += 1;
    const error = await walkToSpot(context, act, spot);
    if (context.signal.aborted) return stopped;
    if (error === null) return spot;
    if (await context.dayCame()) return { status: "done", detail: "the shelter time ended before reaching a spot" };
    lastError = error;
  }
  if (walked > 0) return { status: "failed", detail: `could not reach any of ${walked} spots to dig in: ${lastError}; go_to another place and dig in there` };
  // The best spots are neighbours that share cells, so one flawed cell drops them all: say the other columns were not read.
  return { status: "failed", detail: `the ${search.spots.length} best spots each had water or an unloaded cell around their hole (${dropped.open_walls} with water, ${dropped.unknown_cells} unloaded); the other columns were not read: go_to another place and dig in there` };
}

/**
 * The one ground search of the flow, of the bed shelter and of the menu that offers them (`agent/shelter-ground.ts`):
 * they cannot disagree on one world. `areas` are her own; the other bots' areas near her are read here, one read per
 * search, so no caller can miss them: a hole dug inside one is refused by the runtime (plan 2026-11-28-sign-claims-a5 T19).
 */
export async function searchShelter(runtime: Pick<BotRuntime, "blocksIn" | "peerRegions">, status: BotSnapshot, areas: readonly ProtectedArea[], options: SpotOptions = {}): Promise<SpotSearch> {
  const box = shelterBox(status.position, options);
  const everyone = await withPeerAreas(areas, runtime, status.position);
  return shelterSpots(await runtime.blocksIn(box.min, box.max), status.position, everyone, occupantsOf(status), options);
}

/** Find and reach a fresh shelter from the current position. */
async function findShelter(context: ShelterContext, act: ShelterAct): Promise<ShelterSpot | SkillResult> {
  const status = await context.runtime.status();
  const search = await searchShelter(context.runtime, status, context.areas);
  return search.spots.length === 0 ? { status: "failed", detail: describeNoSpot(search) } : reachASpot(context, act, search);
}

/**
 * What ends a shelter right after its digging, before any roof: the shelter's time over (while passing open cells, on a
 * busy body, or with nothing dug). Null when the digging leaves a hole to go on with, or a failure to resume from.
 */
export async function endAfterDig(context: ShelterContext, act: ShelterAct, state: ShelterProgress, failure: ActOutcome | undefined, waitedMs: number): Promise<SkillResult | null> {
  if (failure === undefined && state.depth < state.spot.dug && isInHole((await context.runtime.status()).position, state.spot)) {
    state.depth = state.spot.dug;
    return finishShelter(context, act, state, waitedMs);
  }
  if (failure !== undefined && isBusy(failure) && await context.dayCame()) {
    const position = (await context.runtime.status()).position;
    return state.depth > 0 && isInHole(position, state.spot) ? finishShelter(context, act, state, waitedMs) : { status: "done", detail: `the shelter time ended; now at ${cellOf(position)}` };
  }
  return failure === undefined && state.depth === 0 ? { status: "done", detail: "the shelter time ended when I reached the spot: nothing dug" } : null;
}

/**
 * An open hole: one wait slice, then the roof tried again from the floor (`roofFromFloor`: a late fall or a refused place
 * left it open), then the wait for the day as before. The retry comes a slice later: a refused place answers 0.1-0.14 s
 * after the dig (run 54), so an immediate retry would likely be refused too.
 */
async function waitThenRoof(context: ShelterContext, act: ShelterAct, state: ShelterProgress): Promise<DayWait> {
  let slices = 0;
  const slice = await waitForDay(context, state.spot, () => { slices += 1; return slices >= 2; });
  if (slice.outcome !== "until") return slice;
  state.roof = await roofFromFloor(context, act, state);
  if (context.signal.aborted) return { outcome: "stopped", waitedMs: slice.waitedMs };
  if (state.roof.placed) context.onHole?.({ x: state.spot.x, y: state.spot.y, z: state.spot.z, depth: state.depth, roofed: true });
  const rest = await waitForDay(context, state.spot);
  return { ...rest, waitedMs: slice.waitedMs + rest.waitedMs };
}

/** Run the shelter stages, retaining the dug depth and interruption causes across resumes. */
async function runShelter(context: ShelterContext, act: ShelterAct, rawAct: ShelterAct, spent: ShelterSpent = { causes: [], waitedMs: 0 }): Promise<SkillResult> {
  let spot = await findShelter(context, act);
  if ("status" in spot) return withResumes(spot, spent.causes);
  const state: ShelterProgress = { spot, depth: 0, landed: true, roof: null, causes: [...spent.causes] };
  let { waitedMs } = spent;
  for (;;) {
    const dug = await digIn(context, act, state.spot, state.depth);
    if ("status" in dug) return withResumes(dug, state.causes);
    state.depth = dug.depth; state.landed = dug.landed;
    let cause = dug.failure?.error ?? (dug.failure === undefined ? undefined : dug.failure.status);
    let what = `could not dig the hole at ${state.spot.x} ${state.spot.y - state.depth - 1} ${state.spot.z}`;
    const ended = await endAfterDig(context, rawAct, state, dug.failure, waitedMs);
    if (ended !== null) return withResumes(ended, state.causes);
    if (cause === undefined) {
      state.roof = await roofAfterReturn(context, rawAct, state);
      if (context.signal.aborted) return stopped;
      context.onHole?.({ x: state.spot.x, y: state.spot.y, z: state.spot.z, depth: state.depth, roofed: state.roof.placed });
      const wait = state.roof.placed ? await waitForDay(context, state.spot) : await waitThenRoof(context, rawAct, state);
      waitedMs += wait.waitedMs;
      if (wait.outcome === "stopped") return stopped;
      if (wait.outcome === "day") return withResumes(await finishShelter(context, rawAct, state, waitedMs), state.causes);
      cause = `left the hole at ${cellOf(wait.now)}`;
      what = "could not stay in the hole";
    }
    const resumed = await resumeShelter(context, act, state, cause, what);
    if (typeof resumed !== "string") return withResumes(resumed, state.causes);
    if (resumed === "end") {
      const position = (await context.runtime.status()).position;
      const result = isInHole(position, state.spot) ? await finishShelter(context, rawAct, state, waitedMs) : { status: "done" as const, detail: "the shelter time ended" };
      return withResumes(result, state.causes);
    }
    if (resumed === "search") {
      spot = await findShelter(context, act);
      if ("status" in spot) return withResumes(spot, state.causes);
      state.spot = spot; state.depth = 0; state.landed = true; state.roof = null;
    }
  }
}

/** Digs, shelters until the requested end, and climbs out, resuming interruptions within a bound. */
export async function digShelterFlow(context: ShelterContext, options: ShelterOptions = {}, shouldFinish?: () => boolean, onBegun?: (byDay: boolean) => void): Promise<SkillResult> {
  if (context.signal.aborted) return stopped;
  const startedByDay = await context.dayCame();
  if (startedByDay && options.minutes === undefined) return withResumes({ status: "done", detail: "no night here: nothing to shelter from; give minutes to stay in a while" }, []);
  onBegun?.(startedByDay && options.minutes !== undefined);
  const now = context.now ?? (() => performance.now());
  const deadline = !startedByDay || options.minutes === undefined ? Infinity : now() + options.minutes * timingsOf(context).minuteMs;
  const originalDayCame = context.dayCame;
  let finishedOnRequest = false;
  context = { ...context, dayCame: async () => {
    if (shouldFinish?.() === true) { finishedOnRequest = true; return true; }
    return now() >= deadline || (!startedByDay && await originalDayCame());
  } };
  const { body, signal } = context;
  const act: ShelterAct = (tool, input) => body.act(tool, input, WHY, { signal });
  const result = await runShelter(context, retryBusy(context, act), act, options.spent);
  return result.status !== "stopped" && !finishedOnRequest && !startedByDay && options.minutes !== undefined
    ? { ...result, detail: `${result.detail}; minutes ignored because a shelter begun at night waits for day` } : result;
}
