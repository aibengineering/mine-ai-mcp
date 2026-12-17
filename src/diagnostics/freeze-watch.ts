import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

/**
 * A freeze record, written from a worker thread while the main thread is wedged.
 * The supervisor kills a silent runtime with SIGKILL, which leaves nothing but what already crossed IPC; a worker
 * reads the shared state itself and writes its file synchronously, because its postMessage only arrives after the
 * main thread unblocks.
 */
export const MARKER_SLOTS = 64;
/** Slot: seq i32 @0, length i32 @4, time f64 @8, text @16, repeat count i32 @156. */
export const MARKER_BYTES = 140;
export const REPEATS_INDEX = 39;
export const HEADER_BYTES = 64;
export const SLOT_BYTES = 160;

/**
 * Sync sections (`sync-sections.ts`) follow the marker slots. Counters: depth i32 @0, overflow i32 @4, names i32 @8.
 * Entry `i` (of `SECTION_DEPTH`) is 16 bytes at 16 + 16i: nameId i32 @0, started f64 @8 (a main-thread `freezeClockMs()`).
 * Then the name table: `SECTION_NAME_CAPACITY` names of at most `SECTION_NAME_BYTES` UTF-8 bytes, each with its byte length
 * (`nameLengths`). The last id is `other`: it names every section past the table.
 */
export const SECTION_DEPTH = 8;
export const SECTION_NAME_CAPACITY = 512;
export const SECTION_NAME_BYTES = 48;
export const OTHER_SECTION_ID = SECTION_NAME_CAPACITY - 1;
const SECTIONS_OFFSET = HEADER_BYTES + MARKER_SLOTS * SLOT_BYTES;
const ENTRIES_OFFSET = 16;
const NAMES_OFFSET = ENTRIES_OFFSET + SECTION_DEPTH * 16;
const NAME_LENGTHS_OFFSET = NAMES_OFFSET + SECTION_NAME_CAPACITY * SECTION_NAME_BYTES;
const SECTIONS_BYTES = NAME_LENGTHS_OFFSET + SECTION_NAME_CAPACITY * 4;
/** Indexes into the `counters` view of the sync sections. */
export const SECTION_DEPTH_INDEX = 0;
export const SECTION_OVERFLOW_INDEX = 1;
export const SECTION_NAMES_INDEX = 2;

export interface FreezeWatchWorkerData {
  readonly shared: SharedArrayBuffer;
  readonly dir: string;
  readonly botName: string;
  readonly stallMs: number;
  /** The main thread's `wallMinusFreezeClockMs()` when it started the worker. */
  readonly mainWallMinusClockMs: number;
}

export interface FreezeWatchOptions {
  readonly dir: string;
  readonly botName: string;
  readonly stallMs?: number;
}

export interface FreezeWatch extends Disposable {
  /** Path of the newest freeze record this watch has seen written, if any. */
  lastRecord(): string | null;
}

let active: ReturnType<typeof freezeViews> | null = null;
let lastText: string | null = null;
const encoder = new TextEncoder();

/** Layout views over the shared buffer, used by both threads: header = [next seq (i32), -, lastBump (f64 @8)]. */
export function freezeViews(shared: SharedArrayBuffer) {
  return {
    head: new Int32Array(shared, 0, 2),
    bump: new Float64Array(shared, 8, 1),
    slots: new Int32Array(shared, HEADER_BYTES, (MARKER_SLOTS * SLOT_BYTES) / 4),
    times: new Float64Array(shared, HEADER_BYTES, (MARKER_SLOTS * SLOT_BYTES) / 8),
    text: new Uint8Array(shared, HEADER_BYTES, MARKER_SLOTS * SLOT_BYTES),
    sections: {
      counters: new Int32Array(shared, SECTIONS_OFFSET, 3),
      /** Per entry: nameId at `4 * depth` (i32 view). */
      entryNameIds: new Int32Array(shared, SECTIONS_OFFSET + ENTRIES_OFFSET, SECTION_DEPTH * 4),
      /** Per entry: the started stamp at `2 * depth + 1` (f64 view, the entry's byte 8). */
      entryStartedMs: new Float64Array(shared, SECTIONS_OFFSET + ENTRIES_OFFSET, SECTION_DEPTH * 2),
      nameBytes: new Uint8Array(shared, SECTIONS_OFFSET + NAMES_OFFSET, SECTION_NAME_CAPACITY * SECTION_NAME_BYTES),
      nameLengths: new Int32Array(shared, SECTIONS_OFFSET + NAME_LENGTHS_OFFSET, SECTION_NAME_CAPACITY),
    },
  };
}

/** The byte size of a freeze watch's shared buffer: the markers, then the sync sections. */
export const FREEZE_SHARED_BYTES = SECTIONS_OFFSET + SECTIONS_BYTES;

/** The running watch's shared views, or null when no watch is active. */
export function activeFreezeViews(): ReturnType<typeof freezeViews> | null {
  return active;
}

/**
 * The clock the heartbeat and the marker times are written with by the main thread and aged with by the worker.
 * `timeOrigin + now()` is monotonic, so a step of WSL's wall clock cannot hide a freeze or invent one. Each thread's
 * `timeOrigin` is the wall clock at the thread's own start (measured on Bun 1.4.2: the two sums agree within 1.4 ms when
 * no step came between the two starts): the worker calibrates to the main thread's reading (`offsetToMainClockMs`).
 */
export function freezeClockMs(): number {
  return performance.timeOrigin + performance.now();
}

/** Wall clock minus `freezeClockMs()` on this thread: 0 until a step of the wall clock comes after the thread's start. */
export function wallMinusFreezeClockMs(): number {
  return Date.now() - freezeClockMs();
}

/**
 * What the worker adds to its `freezeClockMs()` to read the main thread's: a wall step between the two threads' starts
 * shifts one origin from the other by the step. Both offsets are read within the worker's start-up, a few ms apart.
 */
export function offsetToMainClockMs(mainWallMinusClockMs: number): number {
  return wallMinusFreezeClockMs() - mainWallMinusClockMs;
}

/** Milliseconds since `stampedAtMs`, a main-thread `freezeClockMs()` reading; `offsetToMain` is the worker's, else 0. */
export function stalledForMs(stampedAtMs: number, offsetToMain = 0): number {
  return freezeClockMs() + offsetToMain - stampedAtMs;
}

/**
 * Cheap main-thread breadcrumb: the newest 64 are kept. A marker equal to the previous one takes no new slot (a
 * per-tick marker would push everything else out of the ring); it refreshes that slot's time and repeat count.
 * A no-op until a watch is running.
 */
export function markPhase(text: string): void {
  if (!active) return;
  const sequence = Atomics.load(active.head, 0);
  if (sequence > 0 && text === lastText) {
    const previous = (sequence - 1) % MARKER_SLOTS;
    active.times[previous * (SLOT_BYTES / 8) + 1] = freezeClockMs();
    active.slots[previous * (SLOT_BYTES / 4) + REPEATS_INDEX]!++;
    return;
  }
  lastText = text;
  const slot = sequence % MARKER_SLOTS;
  const bytes = active.text.subarray(slot * SLOT_BYTES + 16, slot * SLOT_BYTES + 16 + MARKER_BYTES);
  const { written } = encoder.encodeInto(text, bytes);
  active.slots[slot * (SLOT_BYTES / 4) + 1] = written;
  active.slots[slot * (SLOT_BYTES / 4) + REPEATS_INDEX] = 1;
  active.times[slot * (SLOT_BYTES / 8) + 1] = freezeClockMs();
  Atomics.store(active.slots, slot * (SLOT_BYTES / 4), sequence + 1);
  Atomics.store(active.head, 0, sequence + 1);
}

/** Main-thread name ids of the sync sections of the running watch (its name table is in the shared buffer). */
let sectionIds = new Map<string, number>();

/** Writes `name` (cut to `SECTION_NAME_BYTES` UTF-8 bytes, whole characters only) into table slot `id`. */
function writeSectionName(views: ReturnType<typeof freezeViews>, id: number, name: string): void {
  const bytes = views.sections.nameBytes.subarray(id * SECTION_NAME_BYTES, (id + 1) * SECTION_NAME_BYTES);
  views.sections.nameLengths[id] = encoder.encodeInto(name, bytes).written;
}

/** The id of a section name, registered on first use; every name past the table's last real id is `other`. */
function sectionIdOf(views: ReturnType<typeof freezeViews>, name: string): number {
  const known = sectionIds.get(name);
  if (known !== undefined) return known;
  const count = Atomics.load(views.sections.counters, SECTION_NAMES_INDEX);
  if (count >= OTHER_SECTION_ID) return OTHER_SECTION_ID;
  writeSectionName(views, count, name);
  sectionIds.set(name, count);
  Atomics.store(views.sections.counters, SECTION_NAMES_INDEX, count + 1);
  return count;
}

/**
 * Opens a sync section on the running watch's stack and returns the depth it took, for `leaveSection`. Past
 * `SECTION_DEPTH` it counts an overflow and takes no entry. -1 while no watch runs (every section is then a no-op).
 */
export function enterSection(name: string): number {
  const views = active;
  if (!views) return -1;
  const counters = views.sections.counters;
  const depth = Atomics.load(counters, SECTION_DEPTH_INDEX);
  if (depth >= SECTION_DEPTH) {
    Atomics.add(counters, SECTION_OVERFLOW_INDEX, 1);
    return SECTION_DEPTH;
  }
  views.sections.entryNameIds[depth * 4] = sectionIdOf(views, name);
  views.sections.entryStartedMs[depth * 2 + 1] = freezeClockMs();
  Atomics.store(counters, SECTION_DEPTH_INDEX, depth + 1);
  return depth;
}

/** Runs `work` inside the named section; the section closes whether `work` returns or throws. */
export function inSection<T>(name: string, work: () => T): T {
  const depth = enterSection(name);
  try {
    return work();
  } finally {
    leaveSection(depth);
  }
}

/** Closes the sections down to `depth` (the value `enterSection` returned): a missed leave is repaired by the next outer one. */
export function leaveSection(depth: number): void {
  const views = active;
  if (!views || depth < 0) return;
  const counters = views.sections.counters;
  if (Atomics.load(counters, SECTION_DEPTH_INDEX) > depth) Atomics.store(counters, SECTION_DEPTH_INDEX, depth);
}

export function startFreezeWatch({ dir, botName, stallMs = 3000 }: FreezeWatchOptions): FreezeWatch {
  const shared = new SharedArrayBuffer(FREEZE_SHARED_BYTES);
  const views = freezeViews(shared);
  active = views;
  lastText = null;
  sectionIds = new Map();
  writeSectionName(views, OTHER_SECTION_ID, "other");
  views.bump[0] = freezeClockMs();
  const workerFile = new URL(
    import.meta.url.endsWith(".ts") ? "./freeze-watch-worker.ts" : "./freeze-watch-worker.js",
    import.meta.url,
  );
  const data: FreezeWatchWorkerData = { shared, dir, botName, stallMs, mainWallMinusClockMs: wallMinusFreezeClockMs() };
  const worker = new Worker(fileURLToPath(workerFile), { workerData: data });
  let last: string | null = null;
  worker.on("message", (message: { file: string }) => {
    last = message.file;
    process.stderr.write(
      `[mine-ai-mcp] freeze recovered after ${Math.round(stalledForMs(views.bump[0]!))} ms (record: ${message.file})\n`,
    );
  });
  worker.on("error", (cause) => process.stderr.write(`[mine-ai-mcp] freeze watch worker failed: ${cause}\n`));
  worker.unref();
  const beat = setInterval(() => {
    views.bump[0] = freezeClockMs();
  }, 100);
  beat.unref();
  return {
    lastRecord: () => last,
    [Symbol.dispose]() {
      clearInterval(beat);
      void worker.terminate();
      if (active === views) active = null;
    },
  };
}
