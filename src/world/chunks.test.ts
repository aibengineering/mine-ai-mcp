import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../test-support/fake-bot/index.js";
import { watch } from "../test-support/pending.js";
import { CHUNK_WIDTH, chunkCoordinate, chunkPosition, loadedColumns, ownColumnReady, waitForOwnColumn } from "./chunks.js";

test("maps block coordinates to their containing chunks across zero and exact boundaries", () => {
  assert.equal(CHUNK_WIDTH, 16);
  assert.deepEqual([15.999, 16, -0.001, -16, -16.001].map(chunkCoordinate), [0, 1, -1, -1, -2]);
});

test("maps one structural horizontal position to chunk coordinates", () => {
  assert.deepEqual(chunkPosition({ x: -0.001, z: 31.999 }), { chunkX: -1, chunkZ: 1 });
});

test("loadedColumns lists the shared fake's columns with their coordinates as numbers, negative and zero ones included", () => {
  const { bot } = createFakeBot({ loadedColumns: [[-1, -1], [0, 0]] });
  // The fake lists strings as the game does (fake-world-columns.test.ts holds it); `loadedColumns` gives numbers.
  const listed = loadedColumns(bot.world);
  assert.deepEqual(listed.map(({ chunkX, chunkZ }) => [chunkX, chunkZ]), [[-1, -1], [0, 0]]);
  assert.equal(listed[0]!.column, bot.world.getColumn(-1, -1));
});

test("loadedColumns of a world with no column is an empty list", () => {
  assert.deepEqual(loadedColumns(createFakeBot({ loadedColumns: [] }).bot.world), []);
});

test("loadedColumns refuses a coordinate that is not an integer, naming the entry", () => {
  const column = {};
  for (const bad of ["1.5", "x", "", undefined, null, Number.NaN, "1e400", "9007199254740993"]) {
    assert.throws(
      () => loadedColumns({ getColumns: () => [{ chunkX: 2, chunkZ: bad, column }] }),
      (error: Error) => error.message.includes("chunkZ") && error.message.includes(JSON.stringify(bad) ?? String(bad)),
      `chunkZ ${String(bad)}`,
    );
  }
  assert.throws(() => loadedColumns({ getColumns: () => [{ chunkX: "1.5", chunkZ: "0", column }] }), /chunkX.*"1\.5"/);
});

test("own column is ready only when it contains blocks", () => {
  const missing = createFakeBot({ position: new Vec3(8, 70, 8), groundY: null, loadedColumns: [] });
  assert.equal(ownColumnReady(missing.bot), false);
  const empty = createFakeBot({ position: new Vec3(8, 70, 8), groundY: null, loadedColumns: [[0, 0]] });
  assert.equal(ownColumnReady(empty.bot), false);
  empty.world.setCell(new Vec3(8, 69, 8), "stone");
  assert.equal(ownColumnReady(empty.bot), true);
});

test("a ready column answers at once; missing and light-only columns wait for blocks at either server rate", async () => {
  for (const ticksPerSecond of [20, 10]) for (const loadedColumns of [[], [[0, 0]]] as const) {
    const clock = createFakeClock({ mode: "manual" });
    const { bot, world } = createFakeBot({ clock, server: { startAge: 1_000, ticksPerSecond },
      position: new Vec3(8, 70, 8), groundY: null, loadedColumns });
    const timing = { now: clock.now, sleep: clock.sleep };
    const pending = waitForOwnColumn(bot, timing);
    const state = watch(pending);
    await clock.advance(1_000);
    assert.equal(state.over, false, "a light-only column is not a ready column either");
    assert.equal(clock.now(), 1_000);
    assert.equal(bot.time.age, ticksPerSecond === 20 ? 1_020 : 1_000);
    world.setCell(new Vec3(8, 69, 8), "stone");
    assert.equal(await clock.settle(pending, 50), "until");
    assert.equal(clock.now(), 1_050);
    const age = bot.time.age;
    assert.equal(age, ticksPerSecond === 20 ? 1_020 : 1_000);
    assert.equal(await clock.settle(waitForOwnColumn(bot, timing), 0), "until");
    assert.equal(clock.now(), 1_050);
    assert.equal(bot.time.age, age);
    assert.equal(clock.pendingTimers(), 0);
  }
});

test("own-column waits end at their tick, stopped-clock or wall bound, never before it", async () => {
  const rows = [
    { name: "20 tps ticks", ticksPerSecond: 20, stopAtMs: null, beforeMs: 3_000, beforeAge: 1_060, endMs: 4_000, endAge: 1_080, outcome: "moved" },
    { name: "10 tps ticks", ticksPerSecond: 10, stopAtMs: null, beforeMs: 6_000, beforeAge: 1_060, endMs: 8_000, endAge: 1_080, outcome: "moved" },
    { name: "stopped after moving", ticksPerSecond: 20, stopAtMs: 1_000, beforeMs: 20_900, beforeAge: 1_020, endMs: 21_000, endAge: 1_020, outcome: "stalled" },
    // At 5 tps the measured 80-tick budget expires before the wall; 1 tps reaches the wall first.
    { name: "1 tps stress wall", ticksPerSecond: 1, stopAtMs: null, beforeMs: 49_900, beforeAge: 1_040, endMs: 50_000, endAge: 1_040, outcome: "timeout" },
  ];
  for (const row of rows) {
    const clock = createFakeClock({ mode: "manual" });
    const { bot, server } = createFakeBot({ clock, server: { startAge: 1_000, ticksPerSecond: row.ticksPerSecond },
      position: new Vec3(8, 70, 8), groundY: null, loadedColumns: [] });
    const pending = waitForOwnColumn(bot, { now: clock.now, sleep: clock.sleep });
    const state = watch(pending);
    if (row.stopAtMs !== null) {
      await clock.advance(row.stopAtMs);
      server.stop();
    }
    await clock.advance(row.beforeMs - clock.now());
    assert.equal(clock.now(), row.beforeMs, row.name);
    assert.equal(bot.time.age, row.beforeAge, row.name);
    assert.equal(state.over, false, row.name);
    assert.equal(await clock.settle(pending, row.endMs - row.beforeMs), row.outcome, row.name);
    assert.equal(clock.now(), row.endMs, row.name);
    assert.equal(bot.time.age, row.endAge, row.name);
    assert.equal(clock.pendingTimers(), 0);
  }
});

test("cancelling an own-column wait removes its timer and abort listener and settles once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock, server: { startAge: 1_000 }, groundY: null, loadedColumns: [] });
  const stop = new AbortController();
  const reason = new Error("column wait cancelled");
  let settlements = 0;
  const pending = waitForOwnColumn(bot, { signal: stop.signal });
  void pending.then(() => settlements += 1, () => settlements += 1);
  const rejected = assert.rejects(pending, (error) => error === reason);
  await clock.advance(1_000);
  assert.equal(bot.time.age, 1_020);
  assert.equal(getEventListeners(stop.signal, "abort").length, 1);
  stop.abort(reason);
  await clock.settle(rejected, 0);
  assert.equal(getEventListeners(stop.signal, "abort").length, 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
  await clock.advance(50_000);
  assert.equal(clock.now(), 51_000);
  assert.equal(bot.time.age, 2_020);
  assert.equal(settlements, 1);
  assert.equal(clock.pendingGlobalTimers(), 0);
});
