import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { readOpenSections } from "./freeze-watch-check.js";
import {
  activeFreezeViews,
  enterSection,
  freezeClockMs,
  leaveSection,
  SECTION_OVERFLOW_INDEX,
  startFreezeWatch,
} from "./freeze-watch.js";
import { sectionName, watchSyncSections } from "./sync-sections.js";

/** A freeze watch for the test's own thread (its stall limit is far away: no record is written). */
function watchingHere() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sync-sections-"));
  const watch = startFreezeWatch({ dir, botName: "Test", stallMs: 60_000 });
  return {
    [Symbol.dispose]() {
      watch[Symbol.dispose]();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The sections open now, as the freeze file reads them. */
function openNow() {
  return readOpenSections(activeFreezeViews()!, freezeClockMs());
}

test("a bot listener reads its own section as the only open one, named by its event and its listener", () => {
  using _watch = watchingHere();
  const { bot } = createFakeBot();
  watchSyncSections(bot);
  let seen: ReturnType<typeof openNow> = [];
  function onTick() {
    seen = openNow();
  }
  bot.on("physicsTick", onTick);
  const index = bot.rawListeners("physicsTick").indexOf(onTick);
  bot.emit("physicsTick");
  assert.deepEqual(
    seen.map(({ name, depth }) => ({ name, depth })),
    [{ name: `bot physicsTick #${index} onTick`, depth: 0 }],
  );
  assert.ok(seen[0]!.openMs >= 0);
  assert.deepEqual(openNow(), []);
});

test("a packet emitted inside a bot listener opens a second section one level deeper", () => {
  using _watch = watchingHere();
  const { bot } = createFakeBot();
  watchSyncSections(bot);
  let seen: ReturnType<typeof openNow> = [];
  function onChunk() {
    seen = openNow();
  }
  bot._client.on("map_chunk", onChunk);
  const chunkIndex = bot._client.rawListeners("map_chunk").indexOf(onChunk);
  function onTick() {
    bot._client.emit("map_chunk", {});
  }
  bot.on("physicsTick", onTick);
  const tickIndex = bot.rawListeners("physicsTick").indexOf(onTick);
  bot.emit("physicsTick");
  assert.deepEqual(
    seen.map(({ name, depth }) => ({ name, depth })),
    [
      { name: `bot physicsTick #${tickIndex} onTick`, depth: 0 },
      { name: `packet map_chunk #${chunkIndex} onChunk`, depth: 1 },
    ],
  );
});

test("a throwing listener propagates its error unchanged, closes its section and stops the emit", () => {
  using _watch = watchingHere();
  const { bot } = createFakeBot();
  watchSyncSections(bot);
  const failure = new Error("listener failed");
  let laterRan = false;
  bot.on("rain", function throwing() {
    throw failure;
  });
  bot.on("rain", function later() {
    laterRan = true;
  });
  let caught: unknown = null;
  try {
    bot.emit("rain");
  } catch (error) {
    caught = error;
  }
  assert.equal(caught, failure);
  assert.equal(laterRan, false);
  assert.deepEqual(openNow(), []);
  // The next action from the state the throw left: an emit of another event, its listener's section opens at depth 0.
  let next: ReturnType<typeof openNow> = [];
  bot.on("login", function recorder() {
    next = openNow();
  });
  bot.emit("login");
  assert.deepEqual(
    next.map(({ name, depth }) => ({ name, depth })),
    [{ name: "bot login #0 recorder", depth: 0 }],
  );
});

test("the wrapped emit keeps EventEmitter's answers: a packet's return value, an error event with and without a listener, a listener added during an emit", () => {
  using _watch = watchingHere();
  const { bot } = createFakeBot();
  watchSyncSections(bot);
  assert.equal(bot._client.emit("map_chunk", {}), false, "no packet listener: false");
  bot._client.on("map_chunk", () => {});
  assert.equal(bot._client.emit("map_chunk", {}), true, "a packet listener: true");
  assert.throws(() => bot.emit("error", new Error("boom")), /boom/, "an error with no listener throws");
  bot.on("error", () => {});
  assert.equal(bot.emit("error", new Error("handled")), true, "an error with a listener is handled");
  let lateRan = false;
  bot.on("rain", function adder() {
    bot.on("rain", function late() {
      lateRan = true;
    });
  });
  bot.emit("rain");
  assert.equal(lateRan, false, "a listener added during an emit waits for the next one");
});

test("without a freeze watch a section is a no-op: enterSection returns -1 and nothing is written", () => {
  assert.equal(activeFreezeViews(), null);
  assert.equal(enterSection("navigation search slice"), -1);
  assert.doesNotThrow(() => leaveSection(-1));
  assert.equal(activeFreezeViews(), null);
});

test("nine nested sections hold depth 8 and count one overflow; leaving them all brings depth to 0", () => {
  using _watch = watchingHere();
  const depths = Array.from({ length: 9 }, (_, index) => enterSection(`nested ${index}`));
  assert.deepEqual(depths, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(openNow().length, 8);
  assert.equal(activeFreezeViews()!.sections.counters[SECTION_OVERFLOW_INDEX], 1);
  for (const depth of depths.toReversed()) leaveSection(depth);
  assert.deepEqual(openNow(), []);
});

test("sectionName cuts a game event to its name: raw events and packets name no section", () => {
  assert.equal(sectionName("raw"), null);
  assert.equal(sectionName("raw.map_chunk"), null);
  assert.equal(sectionName("packet"), null);
  assert.equal(sectionName("setSlot:3"), "setSlot");
  assert.equal(sectionName("chat:pattern"), "chat");
  assert.equal(sectionName("confirmTransaction12"), "confirmTransaction");
  assert.equal(sectionName("physicsTick"), "physicsTick");
});

/** Nanoseconds per emit of `event` with three listeners, on the wrapped emitter of the fake bot (`MEASURE=1` only). */
function nanosecondsPerEmit(emit: () => void, events: number): number {
  const start = performance.now();
  for (let index = 0; index < events; index++) emit();
  return ((performance.now() - start) * 1e6) / events;
}

test("bench: the wrapped emit's cost per event with and without a watch (MEASURE=1)", { skip: process.env.MEASURE !== "1" }, () => {
  const events = 1_000_000;
  const measure = (watching: boolean) => {
    const dispose = watching ? watchingHere() : null;
    try {
      const { bot } = createFakeBot();
      watchSyncSections(bot);
      let heard = 0;
      for (let listener = 0; listener < 3; listener++) bot.on("rain", () => void (heard += 1));
      for (let listener = 0; listener < 3; listener++) bot._client.on("map_chunk", () => void (heard += 1));
      const botEvent = nanosecondsPerEmit(() => bot.emit("rain"), events);
      const packet = nanosecondsPerEmit(() => bot._client.emit("map_chunk", {}), events);
      assert.equal(heard, 6 * events);
      return { botEvent, packet };
    } finally {
      dispose?.[Symbol.dispose]();
    }
  };
  const plain = new EventEmitter();
  let plainHeard = 0;
  for (let listener = 0; listener < 3; listener++) plain.on("rain", () => void (plainHeard += 1));
  const unwrapped = nanosecondsPerEmit(() => plain.emit("rain"), events);
  assert.equal(plainHeard, 3 * events);
  console.log(`sync sections, unwrapped EventEmitter: bot event ${unwrapped.toFixed(0)} ns per emit (3 listeners)`);
  for (const watching of [false, true]) {
    const { botEvent, packet } = measure(watching);
    console.log(`sync sections, watch ${watching ? "on" : "off"}: bot event ${botEvent.toFixed(0)} ns, packet ${packet.toFixed(0)} ns per emit (3 listeners)`);
  }
});

test("a once listener runs once and is removed; emit reports whether anything listened", () => {
  using _watch = watchingHere();
  const { bot } = createFakeBot();
  watchSyncSections(bot);
  let runs = 0;
  let inside: ReturnType<typeof openNow> = [];
  bot.once("rain", function onceListener() {
    runs += 1;
    inside = openNow();
  });
  assert.equal(bot.emit("rain"), true);
  assert.equal(bot.emit("rain"), false);
  assert.equal(runs, 1);
  assert.deepEqual(
    inside.map(({ name }) => name),
    ["bot rain #0 onceListener"],
  );
  assert.equal(bot.listenerCount("rain"), 0);
});
