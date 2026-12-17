// The night shelter with a bed: a hole with a two-cell bed pocket beside it, one night slept there, then the climb out.
import { sleepResultSchema } from "#src/actions/sleep/contract.js";
import { bedtimeActive } from "../agent/situations.ts";
import type { ActOutcome } from "../body.ts";
import type { BlockKind, BotRuntime, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { digIn, digShelterFlow, endAfterDig, reachASpot, searchShelter, waitForDay, WHY, type DayWait, type ShelterSpent } from "./dig-in.ts";
import { cellOf, finishShelter, isBusy, resumeShelter, retryBusy, roofAfterReturn, roofFromFloor, stopped, withResumes, type ShelterAct, type ShelterContext, type ShelterProgress } from "./resume.ts";
import { DEPTH, describeNoSpot, isInHole, pocketCells, type ShelterSpot } from "./spot.ts";

/** What a `sleep` call told: whether it reached the morning, and what the model is told. */
interface BedNight {
  readonly morning: boolean;
  readonly words: string;
}

interface BedProgress extends ShelterProgress {
  /** Null until the night's `sleep` call answered (a cut call is no answer: she sleeps again). */
  night: BedNight | null;
  /** The words of the last `sleep` call that was cut before it answered. */
  cut: string | null;
  /** Whether a `sleep` call was sent from this hole: from then on a bed may stand there. */
  sleepSent: boolean;
  /** The bed's cell, as a `sleep` answer or a read of the pocket showed it. */
  bed: Position | null;
  /** A `sleep` answer said the bed no longer stands: taken back, or gone. */
  bedGone: boolean;
  /** Set once the pocket's digs are over: a later pass never digs there again, where the bed may stand. */
  pocketDug: boolean;
  /** The bed window came with the roof not placed, so no `sleep` was sent; false again once a roof is on. */
  openPocket: boolean;
  waitedMs: number;
  /** Whether a cooperative end is asked: the night may still be on, so no further `sleep` call. */
  readonly finishAsked: () => boolean;
}

/** The two ways to submit: `act` waits out a busy body, `rawAct` does not. */
interface BedActs {
  readonly act: ShelterAct;
  readonly rawAct: ShelterAct;
}

/** Why a round of the shelter must be resumed. */
interface Interruption {
  readonly cause: string;
  readonly what: string;
}

/** No column holds a bed pocket: the plain shelter instead, the bed still carried, on what this night already spent. */
async function plainShelter(context: ShelterContext, spent: ShelterSpent, shouldFinish: (() => boolean) | undefined): Promise<SkillResult> {
  let dug = false;
  const onHole: ShelterContext["onHole"] = (hole) => { dug = true; context.onHole?.(hole); };
  const result = await digShelterFlow({ ...context, onHole }, { spent }, shouldFinish);
  if (result.status === "stopped") return result;
  return { ...result, detail: `no room for a bed beside a hole here: ${dug ? "dug" : "tried"} a plain shelter; ${result.detail}` };
}

/** A spot with a bed pocket, walked to; else the whole result: the plain shelter's, or why there is no ground at all. */
async function findBedShelter(context: ShelterContext, act: ShelterAct, spent: ShelterSpent, shouldFinish: (() => boolean) | undefined): Promise<ShelterSpot | SkillResult> {
  const status = await context.runtime.status();
  const search = await searchShelter(context.runtime, status, context.areas, { bed: true });
  if (search.spots.length > 0) {
    const reached = await reachASpot(context, act, search);
    return "status" in reached ? withResumes(reached, spent.causes) : reached;
  }
  const plain = await searchShelter(context.runtime, status, context.areas);
  if (plain.spots.length > 0) return plainShelter(context, spent, shouldFinish);
  return withResumes({ status: "failed", detail: `no ground for a shelter with a bed: ${describeNoSpot(search, "sleep")}` }, spent.causes);
}

/** The kind of the block in each cell, undefined where unloaded; null when the read failed. */
async function kindsAt(runtime: BotRuntime, cells: readonly Position[]): Promise<readonly (BlockKind | undefined)[] | null> {
  const read = await runtime.cellsAt(cells).catch(() => null);
  const kinds = read === null ? null : await runtime.blockKinds(read.map((cell) => cell.name)).catch(() => null);
  if (read === null || kinds === null) return null;
  return read.map((cell) => (cell.loaded ? kinds[cell.name] : undefined));
}

/** The game's `beds` tag. */
const isBed = (kind: BlockKind | undefined) => kind?.tags?.includes("beds") === true;

/**
 * The cells to dig: not those read as open, nor a bed left standing by an earlier night.
 * `unread` when the read failed: all of them then, and each dig's result tells what the cell is.
 */
async function cellsToDig(runtime: BotRuntime, cells: readonly Position[]): Promise<{ readonly cells: readonly Position[]; readonly unread: boolean }> {
  const kinds = await kindsAt(runtime, cells);
  if (kinds === null) return { cells, unread: true };
  return { cells: cells.filter((_, index) => kinds[index]?.solid !== false && !isBed(kinds[index])), unread: false };
}

/** Digs the bed pocket from the shaft until done or the day comes; the cell and outcome of a dig that failed. */
async function digPocket(context: ShelterContext, act: ShelterAct, spot: ShelterSpot): Promise<{ readonly cell: Position; readonly outcome: ActOutcome } | null> {
  const { cells, unread } = await cellsToDig(context.runtime, pocketCells(spot));
  for (const cell of cells) {
    if (context.signal.aborted || await context.dayCame()) return null;
    const outcome = await act("raw_action", { operation: "dig", x: cell.x, y: cell.y, z: cell.z });
    // An unread cell whose block did not change was most likely open already (`raw-action.ts` fails a dig of air).
    const alreadyOpen = unread && outcome.code === "RAW_DIG_NOT_OBSERVED";
    if (outcome.status !== "succeeded" && !alreadyOpen) return { cell, outcome };
  }
  return null;
}

/**
 * The refusals that answer the night's `sleep` (spec 2026-12-07-l4b-shelter-bed D4): she waits for day. Any other
 * failure of the call is an interruption.
 */
const REFUSALS: ReadonlySet<string> = new Set(["BED_HOSTILES_NEARBY", "BED_SLEEP_REJECTED", "BED_NO_SAFE_ZONE", "BED_PLACEMENT_FAILED"]);

const isAnswer = ({ status, code }: ActOutcome) =>
  status === "succeeded" || status === "partial" || (status === "failed" && REFUSALS.has(code ?? ""));

/** Records what a `sleep` call told of the bed; the morning only when the runtime's result says so. */
function noteSleep(state: BedProgress, outcome: ActOutcome): BedNight {
  const sleep = sleepResultSchema.safeParse(outcome.result).data?.sleep;
  state.sleepSent = true;
  state.bed = sleep?.bedPosition ?? state.bed;
  const takeBack = sleep?.bedTakeBack?.outcome;
  state.bedGone ||= takeBack === "taken" || takeBack === "gone";
  const morning = outcome.status === "succeeded" && sleep?.morning === true;
  return { morning, words: outcome.error ?? sleep?.observation ?? `sleep ${outcome.status}` };
}

/** A bed a `sleep` from this hole left. `seen` false: the call was cut and the pocket cannot be read, so it may stand. */
interface LeftBed {
  readonly at: Position;
  readonly seen: boolean;
}

/**
 * Looks for the bed a `sleep` from this hole left standing, and remembers the cell it saw: the cell an answer named, or
 * a pocket cell read as a bed when the call was cut. A cell that cannot be read keeps what is known; null when no bed.
 */
async function lookForBed(context: ShelterContext, state: BedProgress): Promise<LeftBed | null> {
  if (!state.sleepSent || state.bedGone) return null;
  const cells = state.bed === null ? pocketCells(state.spot) : [state.bed];
  const kinds = await kindsAt(context.runtime, cells);
  const found = cells.find((_, index) => isBed(kinds?.[index]));
  const unread = kinds === null || kinds.includes(undefined);
  state.bed = found ?? state.bed;
  if (state.bed !== null) return found !== undefined || unread ? { at: state.bed, seen: true } : null;
  // An answer that names no bed placed none; only a cut call can have placed one unsaid.
  return state.night === null && unread ? { at: cells[0]!, seen: false } : null;
}

const bedClause = ({ at, seen }: LeftBed) => (seen ? `the bed stays at ${cellOf(at)}` : `a bed may stand at ${cellOf(at)}`);

/** Tells the hole as its roof step left it; a roof that is on closes the pocket. */
function noteHole(context: ShelterContext, state: BedProgress): void {
  const { x, y, z } = state.spot;
  const roofed = state.roof?.placed === true;
  if (roofed) state.openPocket = false;
  context.onHole?.({ x, y, z, depth: state.depth, roofed });
}

/** Tries a missing roof again from the shaft floor, and tells the hole anew only when that put it on. */
async function roofAgain(context: ShelterContext, act: ShelterAct, state: BedProgress): Promise<void> {
  const wasPlaced = state.roof?.placed === true;
  state.roof = await roofFromFloor(context, act, state);
  if (!wasPlaced && state.roof.placed) noteHole(context, state);
}

/**
 * Steps onto the shaft floor (a bot in a pocket cell blocks every bed footprint) and sleeps once, in a roofed hole only:
 * `open` when the roof is still not placed, and no call is sent. An interruption when the step failed or the call was
 * cut; null when the shelter ended before a sleep (the day, a cooperative exit, a body busy until then).
 */
async function sleepFromFloor(context: ShelterContext, act: ShelterAct, state: BedProgress): Promise<BedNight | Interruption | "open" | null> {
  const floor = { x: state.spot.x, y: state.spot.y - DEPTH, z: state.spot.z };
  if (cellOf((await context.runtime.status()).position) !== cellOf(floor)) {
    const moved = await act("navigate", { ...floor, range: 0 });
    if (await context.dayCame()) return null;
    if (moved.status !== "succeeded") return { cause: moved.error ?? moved.status, what: "could not step to the shaft floor" };
  }
  await roofAgain(context, act, state);
  // A stop, the day or a cooperative end is never told as an open pocket.
  if (context.signal.aborted || await context.dayCame()) return null;
  if (state.roof?.placed !== true) {
    state.openPocket = true;
    return "open";
  }
  // A busy body at the roof try is waited out, and the reflex may have moved her off the floor read above.
  const { position } = await context.runtime.status();
  if (cellOf(position) !== cellOf(floor)) return { cause: `left the shaft floor, now at ${cellOf(position)}`, what: "could not sleep in my bed" };
  const outcome = await act("sleep", {});
  // `retryBusy` gives a busy refusal back only once the shelter is over.
  if (isBusy(outcome)) return null;
  const night = noteSleep(state, outcome);
  if (isAnswer(outcome)) {
    state.night = night;
    return night;
  }
  state.cut = night.words;
  return { cause: night.words, what: "could not sleep in my bed" };
}

/** What the model reads about the bed, before the words of the climb. */
function bedWords(state: BedProgress): string {
  const floor = `${state.spot.x} ${state.spot.y - state.depth} ${state.spot.z}`;
  if (state.night?.morning === true) return `slept in my bed in a shelter at ${floor}: ${state.night.words}`;
  const unsent = state.openPocket
    ? "not used: no sleep call, a carried bed is placed only in a closed pocket and this hole is open"
    : "not used, the shelter ended before I slept";
  const unanswered = state.cut === null ? unsent : `sleep interrupted (${state.cut})`;
  return `sheltered at ${floor}; the bed: ${state.night?.words ?? unanswered}`;
}

/** By day, from the hole, one `sleep` beside the bed still standing (the runtime takes it back); its words, else null. */
async function sleepByDay(context: ShelterContext, rawAct: ShelterAct, state: BedProgress): Promise<string | null> {
  if ((await lookForBed(context, state))?.seen !== true) return null;
  if (!isInHole((await context.runtime.status()).position, state.spot)) return null;
  if (context.signal.aborted || state.finishAsked()) return null;
  return noteSleep(state, await rawAct("sleep", {})).words;
}

/** Calls `sleep` by day when a bed was left standing, climbs out and tells what became of the bed. */
async function finishBed(context: ShelterContext, rawAct: ShelterAct, state: BedProgress): Promise<SkillResult> {
  const night = bedWords(state);
  const byDay = await sleepByDay(context, rawAct, state);
  if (context.signal.aborted) return stopped;
  const result = await finishShelter(context, rawAct, state, state.waitedMs);
  const words = byDay === null ? night : `${night}; by day: ${byDay}`;
  return result.status === "stopped" ? result : { ...result, detail: `${words}; ${result.detail}` };
}

/** What a wait in the hole that ended on a stop, the day or a push means for the shelter. */
async function waitEnded(context: ShelterContext, rawAct: ShelterAct, state: BedProgress, wait: DayWait): Promise<SkillResult | Interruption> {
  if (wait.outcome === "stopped") return stopped;
  if (wait.outcome === "day") return finishBed(context, rawAct, state);
  return { cause: `left the hole at ${cellOf(wait.now)}`, what: "could not stay in the hole" };
}

/** The night's sleep, its time counted as time sheltered; what {@link sleepFromFloor} answered. */
async function sleepOnce(context: ShelterContext, act: ShelterAct, state: BedProgress): ReturnType<typeof sleepFromFloor> {
  const now = context.now ?? (() => performance.now());
  const started = now();
  const slept = await sleepFromFloor(context, act, state);
  state.waitedMs += now() - started;
  return slept;
}

/** Waits in the hole for the bed window, sleeps until a call answers, and waits out what is left of the night. */
async function stayTheNight(context: ShelterContext, { act, rawAct }: BedActs, state: BedProgress): Promise<SkillResult | Interruption> {
  if (state.night === null) {
    const wait = await waitForDay(context, state.spot, bedtimeActive);
    state.waitedMs += wait.waitedMs;
    if (wait.outcome !== "until") return waitEnded(context, rawAct, state, wait);
    const slept = await sleepOnce(context, act, state);
    if (context.signal.aborted) return stopped;
    // An open pocket waits out the night as after an answer; `night` stays null, so a later round may still sleep.
    if (slept !== "open") {
      if (slept !== null && "cause" in slept) return slept;
      if (slept === null || slept.morning) return finishBed(context, rawAct, state);
    }
  }
  const wait = await waitForDay(context, state.spot);
  state.waitedMs += wait.waitedMs;
  return waitEnded(context, rawAct, state, wait);
}

/** One pass from the depth reached: the shaft, its roof, then the pocket under cover, then the night. */
async function shelterRound(context: ShelterContext, acts: BedActs, state: BedProgress): Promise<SkillResult | Interruption> {
  const { act, rawAct } = acts;
  const dug = await digIn(context, act, state.spot, state.depth);
  if ("status" in dug) return dug;
  state.depth = dug.depth; state.landed = dug.landed;
  const ended = await endAfterDig(context, rawAct, state, dug.failure, state.waitedMs);
  if (ended !== null) return ended;
  if (dug.failure !== undefined) return { cause: dug.failure.error ?? dug.failure.status, what: `could not dig the hole at ${state.spot.x} ${state.spot.y - state.depth - 1} ${state.spot.z}` };
  state.roof = await roofAfterReturn(context, rawAct, state);
  if (context.signal.aborted) return stopped;
  noteHole(context, state);
  const stuck = state.pocketDug ? null : await digPocket(context, act, state.spot);
  if (context.signal.aborted) return stopped;
  if (stuck === null) {
    state.pocketDug = true;
    await roofAgain(context, rawAct, state);
    if (context.signal.aborted) return stopped;
    return stayTheNight(context, acts, state);
  }
  if (isBusy(stuck.outcome) && await context.dayCame()) return finishBed(context, rawAct, state);
  return { cause: stuck.outcome.error ?? stuck.outcome.status, what: `could not dig the bed pocket at ${cellOf(stuck.cell)}` };
}

/** Every end of a dug bed shelter but a stop: its resumes, then the bed when one stands or may. */
async function endOfNight(context: ShelterContext, state: BedProgress, result: SkillResult): Promise<SkillResult> {
  const ended = withResumes(result, state.causes);
  if (ended.status === "stopped") return ended;
  const bed = await lookForBed(context, state);
  return bed === null ? ended : { ...ended, detail: `${ended.detail}; ${bedClause(bed)}` };
}

/** Displaced too far to return: with a bed there, or maybe there, the shelter ends, never a second pocket. Else null. */
async function bedLeftBehind(context: ShelterContext, state: BedProgress, { what, cause }: Interruption): Promise<SkillResult | null> {
  const bed = await lookForBed(context, state);
  if (bed === null) return null;
  const here = cellOf((await context.runtime.status()).position);
  if (context.signal.aborted) return stopped;
  const next = bed.seen ? "go back and call sleep by day to take it back" : "the pocket could not be read: go back and look";
  return withResumes({ status: "failed", detail: `${what}: ${cause}; ${bedClause(bed)} (${next}); now at ${here}` }, state.causes);
}

/** Runs the shelter's rounds, retaining the dug depth, the bed, the night's answer and the causes across resumes. */
async function runBedShelter(context: ShelterContext, acts: BedActs, shouldFinish: (() => boolean) | undefined): Promise<SkillResult> {
  const spot = await findBedShelter(context, acts.act, { causes: [], waitedMs: 0 }, shouldFinish);
  if ("status" in spot) return spot;
  const state: BedProgress = {
    spot, depth: 0, landed: true, roof: null, causes: [], night: null, cut: null, sleepSent: false, bed: null, bedGone: false,
    pocketDug: false, openPocket: false, waitedMs: 0, finishAsked: () => shouldFinish?.() === true,
  };
  for (;;) {
    const round = await shelterRound(context, acts, state);
    if ("status" in round) return endOfNight(context, state, round);
    const resumed = await resumeShelter(context, acts.act, state, round.cause, round.what);
    if (typeof resumed !== "string") return endOfNight(context, state, resumed);
    if (resumed === "end") {
      const inHole = isInHole((await context.runtime.status()).position, state.spot);
      const result = inHole ? await finishBed(context, acts.rawAct, state) : { status: "done" as const, detail: "the shelter time ended" };
      return endOfNight(context, state, result);
    }
    if (resumed === "search") {
      const left = await bedLeftBehind(context, state, round);
      if (left !== null) return left;
      const next = await findBedShelter(context, acts.act, state, shouldFinish);
      if ("status" in next) return next;
      state.spot = next; state.depth = 0; state.landed = true; state.roof = null; state.pocketDug = false;
      state.sleepSent = false; state.bed = null; state.bedGone = false; state.openPocket = false;
    }
  }
}

/**
 * Digs a hole with a bed pocket, roofs it, sleeps there once the bed window opens (no call while the roof is not placed)
 * and climbs out by day, calling `sleep` once more by day when the bed still stands; where no pocket fits, the plain
 * night shelter. A cut sleep is resumed. `shouldFinish` asks for a cooperative end: no further sleep call, she climbs out.
 * `context.dayCame` is the end of the shelter's night (the evening is still night).
 */
export async function bedShelterFlow(context: ShelterContext, shouldFinish?: () => boolean): Promise<SkillResult> {
  context.shelterPhase?.(true);
  try {
    if (context.signal.aborted) return stopped;
    const own: ShelterContext = { ...context, dayCame: async () => shouldFinish?.() === true || await context.dayCame() };
    if (await own.dayCame()) return withResumes({ status: "done", detail: "no night here: nothing to shelter from" }, []);
    const rawAct: ShelterAct = (tool, input) => own.body.act(tool, input, WHY, { signal: own.signal });
    return await runBedShelter(own, { act: retryBusy(own, rawAct), rawAct }, shouldFinish);
  } finally {
    context.shelterPhase?.(false);
  }
}
