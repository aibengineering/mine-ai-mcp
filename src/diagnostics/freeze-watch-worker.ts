import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { createFreezeCheck, readMarkers, readOpenSections } from "./freeze-watch-check.js";
import {
  freezeClockMs,
  freezeViews,
  offsetToMainClockMs,
  SECTION_OVERFLOW_INDEX,
  stalledForMs,
  type FreezeWatchWorkerData,
} from "./freeze-watch.js";

const { shared, dir, botName, stallMs, mainWallMinusClockMs }: FreezeWatchWorkerData = workerData;
const toMainClock = offsetToMainClockMs(mainWallMinusClockMs);
const views = freezeViews(shared);
const shouldRecord = createFreezeCheck(stallMs);

/** A main-thread stamp as a time of day: the wall clock now minus its age, so a record lines up with the other logs. */
function wallTimeOf(stampedAtMs: number): string {
  return new Date(Date.now() - stalledForMs(stampedAtMs, toMainClock)).toISOString();
}

/** Ask the paused main thread where it is; Bun may not implement this, which is itself worth recording. */
async function mainThreadStack(budgetMs: number): Promise<string | string[]> {
  try {
    const { Session } = await import("node:inspector");
    const session = new Session();
    session.connectToMainThread();
    const frames = await new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no pause within ${budgetMs} ms`)), budgetMs);
      session.on("Debugger.paused", (message) => {
        clearTimeout(timer);
        const callFrames = (message.params as { callFrames: { functionName: string; url: string; location: { lineNumber: number } }[] }).callFrames;
        resolve(callFrames.map((frame) => `${frame.functionName || "(anonymous)"} ${frame.url}:${frame.location.lineNumber + 1}`));
      });
      session.post("Debugger.enable", (cause) => {
        if (cause) return reject(cause);
        session.post("Debugger.pause", (failure) => failure && reject(failure));
      });
    });
    session.post("Debugger.resume");
    session.disconnect();
    return frames;
  } catch (cause) {
    return `unavailable: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
}

async function record(stalled: number): Promise<void> {
  const stallStart = wallTimeOf(views.bump[0]!);
  const snapshot = readMarkers(views, wallTimeOf);
  // The sections hold main-thread stamps: read them on the main clock, as the stall is measured.
  const openSections = readOpenSections(views, freezeClockMs() + toMainClock);
  const sectionOverflow = Atomics.load(views.sections.counters, SECTION_OVERFLOW_INDEX);
  const stack = await mainThreadStack(500);
  const memory = process.memoryUsage();
  const file = path.join(dir, `freeze-${stallStart.replace(/[:.]/g, "-")}.json`);
  fs.mkdirSync(dir, { recursive: true });
  const fd = fs.openSync(file, "w");
  try {
    fs.writeSync(
      fd,
      JSON.stringify(
        { bot: botName, stallStart, stalledForMs: stalled, stallMs, markers: snapshot, openSections, sectionOverflow, memory, stack },
        null,
        2,
      ),
    );
  } finally {
    fs.closeSync(fd);
  }
  parentPort?.postMessage({ file });
}

setInterval(() => {
  const stalled = stalledForMs(views.bump[0]!, toMainClock);
  if (!shouldRecord(stalled)) return;
  void record(stalled).catch((cause) => process.stderr.write(`[mine-ai-mcp] freeze record failed: ${cause}\n`));
}, 100);
