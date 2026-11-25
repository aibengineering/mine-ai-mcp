/**
 * The sign watch (spec 2026-11-25-sign-claims D4): a bot passing signs reads them without being asked, remembers each
 * with what it claims (the room behind the door beside it, else an area) and forgets the ones it sees gone. Passive:
 * no action, no body; it runs on body ticks (a seated bot too), paced by world age so a slow server is read as often
 * per game time as a fast one, and only when the bot moved or a chunk came in.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { SignReading } from "../actions/read-signs/contract.js";
import { readSignAt } from "../actions/read-signs/read-signs.js";
import { signKey, type SignObservation } from "../bot-data/sign-observations.js";
import type { SignMemory, StoredClaim, StoredSign } from "../bot-data/sign-claims.js";
import { monotonicNow } from "../utils/index.js";
import { findLoadedBlockPositions } from "../world/index.js";
import { blockFamilyStates } from "../world/item-families.js";
import { claimOfSign, doorBeside, type ClaimSettings, type SignClaim } from "../world/sign-claim.js";
import { onBodyTick } from "./body-ticks.js";

export interface SignSettings {
  /** How far around the feet (horizontally) signs are read and remembered ones judged. */
  readonly scanDistance: number;
  /** The most signs read per scan, nearest first; as many remembered ones are judged. */
  readonly scanCap: number;
  /** Blocks the bot moves before the next scan (a chunk loaded within the distance also starts one). */
  readonly scanMove: number;
  /** An unchanged sign is written again, its claim recomputed, once its last sighting is this old. */
  readonly refreshMinutes: number;
  readonly claim: ClaimSettings;
}

/** The host's defaults (`--sign-scan-*`, `--claim-*`, spec D4). */
export const DEFAULT_SIGN_SETTINGS: SignSettings = Object.freeze({
  scanDistance: 32,
  scanCap: 16,
  scanMove: 4,
  refreshMinutes: 10,
  claim: Object.freeze({ radius: 4, scanSide: 16, scanCells: 4096 }),
});

/** World ticks between two scans: two time packets, so a server at 10 tps scans as often per game time as one at 20. */
export const SIGN_SCAN_TICKS = 40;
/** A scan longer than this, in real time, is logged (at most once per {@link LOG_EVERY_MS}). */
export const SLOW_SCAN_MS = 50;
const LOG_EVERY_MS = 60_000;

export interface SignScanReport {
  /** Known signs read this scan. */
  read: number;
  /** Sign rows written (each with its claim or the claim's removal). */
  written: number;
  /** Remembered signs seen gone and forgotten with their claims. */
  forgotten: number;
  /** Signs read this scan that hold a claim after it. */
  claims: number;
  /** The scan's real duration. */
  ms: number;
}

/** `now`: monotonic ms for the scan's cost; `wallNow`: the wall time written as a sighting's `observed_at`. */
export interface SignWatchClock {
  now(): number;
  wallNow(): Date;
}

export type SignWatch = Disposable & {
  /** Scan now, whatever the cadence; an error is thrown to the caller (the tick's scans log theirs). */
  scanNow(): SignScanReport;
};

interface Scan {
  readonly bot: Bot;
  readonly memory: SignMemory;
  readonly settings: SignSettings;
  readonly dimension: string;
  readonly at: Date;
  readonly claims: ReadonlyMap<string, StoredClaim>;
  readonly report: SignScanReport;
}

const sameLines = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((line, index) => line === right[index]);

function changedSince(stored: StoredSign, sign: SignReading): boolean {
  return stored.block !== sign.block || !sameLines(stored.front, sign.front) || !sameLines(stored.back, sign.back);
}

/** Last seen more than `refreshMinutes` ago (spec D4: "older than"). */
function seenLongAgo(stored: StoredSign, scan: Scan): boolean {
  return scan.at.getTime() - Date.parse(stored.observedAt) > scan.settings.refreshMinutes * 60_000;
}

/**
 * Another writer (read_signs, place_sign) wrote the sign row after the claim was checked: the row may already hold the
 * lines the watch would call changed, and its `observed_at` would put off the refresh. The watch's own writes give both
 * the same time.
 */
const rowNewerThanClaim = (stored: StoredSign, held: StoredClaim) => Date.parse(stored.observedAt) > Date.parse(held.checkedAt);

/**
 * What to write for a sign read now: its claim (or null, the claim's removal), or undefined when the row stands. A new,
 * changed, long-unseen or pending one is written with its claim computed again; an unchanged one gains a claim a door
 * added since gives, and loses its claim when the door beside it is gone.
 */
function claimToWrite(scan: Scan, reading: SignReading, stored: StoredSign | null, held: StoredClaim | undefined): SignClaim | null | undefined {
  const compute = () => claimOfSign(scan.bot, reading, scan.settings.claim);
  if (stored === null || changedSince(stored, reading) || seenLongAgo(stored, scan)) return compute();
  if (held !== undefined && (held.pending || rowNewerThanClaim(stored, held))) return compute();
  if (held === undefined) return compute() ?? undefined;
  // Unchanged and held: only the door's going is judged at each sighting; a changed room waits for the refresh.
  return doorBeside(scan.bot, reading.position) === null ? null : undefined;
}

/** Judge one known sign read now: write it when `claimToWrite` says so, and count it. */
function judgeSign(scan: Scan, reading: SignReading): void {
  const key = signKey(scan.dimension, reading.position);
  const held = scan.claims.get(key);
  const claim = claimToWrite(scan, reading, scan.memory.sign(key), held);
  scan.report.read += 1;
  if (claim !== undefined) {
    const sign: SignObservation = { dimension: scan.dimension, position: reading.position, block: reading.block, front: reading.front, back: reading.back };
    scan.memory.record(sign, claim, scan.at);
    scan.report.written += 1;
  }
  if (claim === undefined ? held !== undefined : claim !== null) scan.report.claims += 1;
}

/** The sign at `cell` read, when it is one and its text is known (an unknown reading is never written blank). */
function readKnownSign(scan: Scan, cell: Vec3): SignReading | null {
  const reading = readSignAt(scan.bot, cell);
  return reading?.known ? reading : null;
}

/**
 * Remembered signs of this dimension near the bot the read left out: a loaded cell with no sign is forgotten with its
 * claim; a sign still there (past the read's cap) is judged as one read; an unloaded cell is never judged.
 */
function judgeRemembered(scan: Scan, remembered: readonly StoredSign[], judged: ReadonlySet<string>, signStates: ReadonlySet<number>): void {
  for (const stored of remembered) {
    if (judged.has(stored.key)) continue;
    const cell = new Vec3(stored.position.x, stored.position.y, stored.position.z);
    const block = scan.bot.blockAt(cell);
    if (block === null) continue;
    if (!signStates.has(block.stateId)) {
      scan.memory.forget(scan.dimension, stored.position);
      scan.report.forgotten += 1;
      continue;
    }
    const sign = readKnownSign(scan, cell);
    if (sign !== null) judgeSign(scan, sign);
  }
}

/** One scan: the nearest known signs read and judged, then the remembered ones near the bot checked. */
function scanSigns(bot: Bot, memory: SignMemory, settings: SignSettings, at: Date): SignScanReport {
  memory.refresh();
  const dimension = bot.game.dimension;
  const claims = new Map(memory.claims().filter((claim) => claim.dimension === dimension).map((claim) => [signKey(dimension, claim.sign), claim]));
  const scan: Scan = { bot, memory, settings, dimension, at, claims, report: { read: 0, written: 0, forgotten: 0, claims: 0, ms: 0 } };
  const feet = bot.entity.position;
  // Taken before the read writes: a sign first seen now must not push a remembered one past the cap unjudged.
  const remembered = memory.signsNear(dimension, feet, settings.scanDistance, settings.scanCap);
  const signStates = blockFamilyStates(bot, "sign");
  const judged = new Set<string>();
  for (const cell of findLoadedBlockPositions(bot, { center: feet, radius: settings.scanDistance, stateIds: signStates, limit: settings.scanCap })) {
    const sign = readKnownSign(scan, cell);
    if (sign === null) continue;
    judged.add(signKey(dimension, sign.position));
    judgeSign(scan, sign);
  }
  judgeRemembered(scan, remembered, judged, signStates);
  return scan.report;
}

/** True at most once per {@link LOG_EVERY_MS}, for monotonic times `at` given in order. */
function oncePerMinute(): (at: number) => boolean {
  let last = Number.NEGATIVE_INFINITY;
  return (at) => {
    if (at - last < LOG_EVERY_MS) return false;
    last = at;
    return true;
  };
}

/** Whether a chunk column whose corner is `corner` comes within `distance` blocks of `feet`, horizontally. */
function columnWithin(corner: Vec3, feet: Vec3, distance: number): boolean {
  const dx = Math.max(corner.x - feet.x, 0, feet.x - (corner.x + 15));
  const dz = Math.max(corner.z - feet.z, 0, feet.z - (corner.z + 15));
  return dx * dx + dz * dz <= distance * distance;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Watch the signs around `bot`: on a body tick, once the world age moved {@link SIGN_SCAN_TICKS} since the last scan and
 * the bot moved `scanMove` blocks or a chunk loaded within `scanDistance` (or no scan ran yet), scan synchronously. A
 * scan's error is logged and the next one runs at the cadence; a slow scan is logged.
 */
export function attachSignWatch(
  bot: Bot,
  memory: SignMemory,
  settings: SignSettings,
  clock: SignWatchClock = { now: monotonicNow, wallNow: () => new Date() },
  log: (line: string) => void = (line) => console.warn(line),
): SignWatch {
  let lastAge: number | null = null;
  let lastFeet: Vec3 | null = null;
  let chunkLoaded = false;
  const slowLogDue = oncePerMinute();
  const failureLogDue = oncePerMinute();
  const scanNow = (): SignScanReport => {
    lastAge = bot.time?.age ?? null;
    lastFeet = bot.entity.position.clone();
    chunkLoaded = false;
    const started = clock.now();
    // One reload after the scan's writes, not one per write (`SignMemory.batch`).
    const report = memory.batch(() => scanSigns(bot, memory, settings, clock.wallNow()));
    const ended = clock.now();
    report.ms = ended - started;
    if (report.ms > SLOW_SCAN_MS && slowLogDue(ended)) log(`[sign-watch] scan took ${report.ms} ms (${report.read} signs, ${report.claims} claims)`);
    return report;
  };
  const due = (): boolean => {
    const age = bot.time?.age;
    if (typeof age !== "number" || !bot.entity) return false;
    if (lastAge !== null && age >= lastAge && age - lastAge < SIGN_SCAN_TICKS) return false;
    return lastFeet === null || chunkLoaded || bot.entity.position.distanceTo(lastFeet) >= settings.scanMove;
  };
  const stopTicks = onBodyTick(bot, () => {
    if (!due()) return;
    try {
      scanNow();
    } catch (error) {
      if (failureLogDue(clock.now())) log(`[sign-watch] scan failed: ${errorText(error)}`);
    }
  });
  const onChunk = (corner: Vec3) => {
    if (bot.entity && columnWithin(corner, bot.entity.position, settings.scanDistance)) chunkLoaded = true;
  };
  bot.on("chunkColumnLoad", onChunk);
  return {
    scanNow,
    [Symbol.dispose]: () => {
      stopTicks();
      bot.off("chunkColumnLoad", onChunk);
    },
  };
}
