/** Cave observations across sampling, life changes, storage failures and teardown. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { unreadEventsPageQuery } from "../actions/read-recent-events/read-recent-events.js";
import { readSqlQuery } from "../bot-data/index.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeBotOptions } from "../test-support/fake-bot/index.js";
import { captureStderr } from "../test-support/stderr.js";
import { caveReader } from "../world/cave.js";
import { watchCaves } from "./cave-watch.js";

const ownedEvents = ["death", "spawn", "respawn", "forcedMove"] as const;

/** Prewarm bot-lifetime revision listeners before measuring watcher-owned resources. */
function fixture(t: TestContext, options: FakeBotOptions = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, groundY: 63, ...options });
  caveReader(harness.bot);
  const added = listenersAddedSince(harness.bot);
  const data = temporaryBotData({ botId: harness.bot.username });
  const events = () => readSqlQuery(data, unreadEventsPageQuery.bind({ botId: harness.bot.username, readThroughEventId: 0, limit: 100 }));
  const watchers: ReturnType<typeof watchCaves>[] = [];
  const watcher = () => {
    const watched = watchCaves(harness.bot, data);
    watchers.push(watched);
    return watched;
  };
  t.after(() => { try { for (const watched of watchers) watched.stop(); } finally { data.close(); } });
  return { ...harness, data, events, added, watcher };
}

/** Arrival uses the shared fake's position packet handler, including its forcedMove event. */
function arrive(bot: ReturnType<typeof fixture>["bot"], x: number, y: number, z: number) {
  bot._client.emit("position", { x, y, z, teleportId: 1 });
}

for (const health of [0, 1]) {
  test(`initial health ${health} gates observations until alive`, async (t) => {
    const f = fixture(t, { health, cells: { "0,70,0": "stone" } });
    using _timers = f.clock.install();
    const timers = f.clock.pendingGlobalTimers();
    const watched = f.watcher();
    const expected = health === 0 ? [] : ["cave_entered"];
    assert.deepEqual(f.events().map((event) => event.type), expected);
    await f.clock.advance(5000);
    assert.deepEqual(f.events().map((event) => event.type), expected);
    watched.stop();
    for (const event of ownedEvents) assert.equal(f.added(event), 0, event);
    assert.equal(f.clock.pendingGlobalTimers(), timers);
    const count = f.events().length;
    await f.clock.advance(10000);
    assert.equal(f.events().length, count);
    assert.equal(f.clock.pendingGlobalTimers(), timers);
  });
}

test("initial open clears stale state, entering and leaving are sampled once at 5000 ms", async (t) => {
  const f = fixture(t, { position: { x: -0.2, y: 64.9, z: 0.8 } });
  using _timers = f.clock.install();
  const watched = f.watcher();
  assert.deepEqual(f.events().map((event) => event.type), ["cave_left"]);
  assert.deepEqual(f.events()[0]!.payload, { position: { x: -1, y: 64, z: 0 }, dimension: "overworld" });
  f.world.setCell(new Vec3(-1, 70, 0), "stone");
  await f.clock.advance(4999);
  assert.equal(f.events().length, 1);
  await f.clock.advance(1);
  assert.equal(f.events()[1]!.type, "cave_entered");
  assert.equal(f.events()[1]!.observedAt, "1970-01-01T00:00:05.000Z");
  await f.clock.advance(5000);
  assert.equal(f.events().length, 2, "a repeated true does not start another stay");
  f.world.setCell(new Vec3(-1, 70, 0), "air");
  await f.clock.advance(5000);
  assert.deepEqual(f.events().map((event) => event.type), ["cave_left", "cave_entered", "cave_left"]);
  watched.stop();
});

test("walking into a cave starts immediately there and leaving records the new feet", async (t) => {
  const f = fixture(t, { cells: { "0,70,0": "stone" } });
  using _timers = f.clock.install();
  const watched = f.watcher();
  assert.equal(f.events()[0]!.type, "cave_entered");
  f.bot.entity.position.set(2.8, 64, 0.3);
  await f.clock.advance(5000);
  assert.deepEqual(f.events()[1]!.payload, { position: { x: 2, y: 64, z: 0 }, dimension: "overworld" });
  watched.stop();
});

test("unloaded feet stay unknown, including between a known cave and recovery", async (t) => {
  const f = fixture(t, { loadedColumns: [] });
  using _timers = f.clock.install();
  const watched = f.watcher();
  assert.equal(f.events().length, 0);
  f.world.setCell(new Vec3(0, 70, 0), "stone");
  await f.clock.advance(5000);
  assert.equal(f.events()[0]!.type, "cave_entered");
  f.bot._client.emit("unload_chunk", { chunkX: 0, chunkZ: 0 });
  f.world.setCell(new Vec3(0, 64, 0), "void");
  await f.clock.advance(5000);
  assert.equal(f.events().length, 1, "unknown never closes the stay");
  f.world.setCell(new Vec3(0, 64, 0), "air");
  await f.clock.advance(5000);
  assert.equal(f.events().length, 1, "recovered true continues the stay");
  watched.stop();
  assert.equal(f.events()[1]!.type, "cave_left");
});

test("sampling continues when physics and server ticks stop", async (t) => {
  const f = fixture(t);
  using _timers = f.clock.install();
  const watched = f.watcher();
  f.bot.physicsEnabled = false;
  f.server.stop();
  const age = f.bot.time.age;
  f.world.setCell(new Vec3(0, 70, 0), "stone");
  await f.clock.advance(5000);
  assert.equal(f.bot.time.age, age);
  assert.equal(f.events()[1]!.type, "cave_entered");
  watched.stop();
});

test("respawn closes old coordinates and waits for arrival before reading new geometry", async (t) => {
  const f = fixture(t, { cells: { "0,70,0": "stone", "5,80,0": "stone" } });
  using _timers = f.clock.install();
  const watched = f.watcher();
  f.bot.game.dimension = "the_nether";
  f.bot.emit("respawn");
  assert.deepEqual(f.events()[1]!.payload, { position: { x: 0, y: 64, z: 0 }, dimension: "overworld" });
  f.bot.emit("spawn");
  await f.clock.advance(5000);
  assert.equal(f.events().length, 2, "spawn cannot bypass the arrival gate");
  arrive(f.bot, 5.9, 74, 0.3);
  assert.deepEqual(f.events()[2]!.payload, { position: { x: 5, y: 74, z: 0 }, dimension: "the_nether" });
  assert.equal(f.events()[2]!.type, "cave_entered");
  f.bot.emit("respawn");
  arrive(f.bot, 8, 74, 0);
  assert.equal(f.events()[4]!.type, "cave_left", "same-dimension respawn resets geometry too");
  watched.stop();
});

for (const arrivalFirst of [false, true]) {
  test(`death and arrival gates stay independent with arrival first=${arrivalFirst}`, async (t) => {
    const f = fixture(t, { cells: { "0,70,0": "stone", "5,80,0": "stone" } });
    using _timers = f.clock.install();
    const watched = f.watcher();
    f.bot.emit("death");
    assert.equal(f.events()[1]!.type, "cave_left");
    f.bot.game.dimension = "the_end";
    f.bot.emit("respawn");
    if (arrivalFirst) arrive(f.bot, 5, 74, 0);
    else f.bot.emit("spawn");
    await f.clock.advance(5000);
    assert.equal(f.events().length, 2);
    if (arrivalFirst) f.bot.emit("spawn");
    else arrive(f.bot, 5, 74, 0);
    assert.equal(f.events()[2]!.type, "cave_entered");
    watched.stop();
  });
}

test("death closes at last sampled feet and no timer or forced move reopens until spawn", async (t) => {
  const f = fixture(t, { cells: { "0,70,0": "stone", "1,70,0": "stone" } });
  using _timers = f.clock.install();
  const watched = f.watcher();
  f.bot.entity.position.set(1.5, 64, 0.5);
  await f.clock.advance(5000);
  f.bot.entity.position.set(7, 64, 0);
  f.bot.emit("death");
  assert.deepEqual(f.events()[1]!.payload, { position: { x: 1, y: 64, z: 0 }, dimension: "overworld" });
  arrive(f.bot, 0, 64, 0);
  await f.clock.advance(5000);
  assert.equal(f.events().length, 2);
  f.bot.emit("spawn");
  assert.equal(f.events()[2]!.type, "cave_entered");
  watched.stop();
});

for (const pending of ["death", "respawn"] as const) {
  test(`stop during ${pending} is final and removes every owned listener and timer`, async (t) => {
    const f = fixture(t, { cells: { "0,70,0": "stone" } });
    using _timers = f.clock.install();
    const timers = f.clock.pendingGlobalTimers();
    const watched = f.watcher();
    f.bot.emit(pending);
    watched.stop();
    watched.stop();
    assert.equal(f.events().length, 2);
    for (const event of ownedEvents) assert.equal(f.added(event), 0, event);
    assert.equal(f.clock.pendingGlobalTimers(), timers);
    f.data.close();
    f.bot.emit("spawn");
    f.bot.emit("forcedMove");
    f.bot.emit("death");
    f.bot.emit("respawn");
    await f.clock.advance(10000);
    assert.equal(f.clock.pendingGlobalTimers(), timers);
  });
}

test("a failed sample is lost without retry, later transitions recover and failures deduplicate", async (t) => {
  const f = fixture(t);
  using _timers = f.clock.install();
  const stderr = captureStderr(t);
  let fail = true;
  let attempts = 0;
  const transaction = f.data.transaction.bind(f.data);
  t.mock.method(f.data, "transaction", (...args: Parameters<typeof transaction>) => {
    attempts++;
    if (fail) throw new Error("cave test storage unavailable");
    return transaction(...args);
  });
  const watched = f.watcher();
  f.world.setCell(new Vec3(0, 70, 0), "stone");
  await f.clock.advance(5000);
  assert.equal(stderr.length, 1);
  assert.match(stderr[0]!, /^\[cave-watch\]/);
  fail = false;
  await f.clock.advance(5000);
  assert.equal(attempts, 2, "failed transitions advance observed state");
  assert.equal(f.events().length, 0);
  f.world.setCell(new Vec3(0, 70, 0), "air");
  await f.clock.advance(5000);
  assert.equal(f.events()[0]!.type, "cave_left");
  fail = true;
  f.world.setCell(new Vec3(0, 70, 0), "stone");
  await f.clock.advance(5000);
  assert.equal(stderr.length, 2, "successful write resets failure deduplication");
  fail = false;
  watched.stop();
  assert.equal(f.events()[1]!.type, "cave_left");
});

test("failed closing write and throwing remover still finish cleanup once", async (t) => {
  const f = fixture(t, { cells: { "0,70,0": "stone" } });
  using _timers = f.clock.install();
  const timers = f.clock.pendingGlobalTimers();
  const stderr = captureStderr(t);
  const watched = f.watcher();
  let closingWrites = 0;
  t.mock.method(f.data, "transaction", () => { closingWrites++; throw new Error("closing write failed"); });
  const off = f.bot.off.bind(f.bot);
  t.mock.method(f.bot, "off", (event, listener) => {
    off(event, listener);
    if (event === "death") throw new Error("remover failed");
    return f.bot;
  });
  assert.throws(() => watched.stop(), /remover failed/);
  assert.doesNotThrow(() => watched.stop());
  assert.equal(closingWrites, 1);
  assert.equal(stderr.length, 1);
  for (const event of ownedEvents) assert.equal(f.added(event), 0, event);
  assert.equal(f.clock.pendingGlobalTimers(), timers);
  f.bot.emit("spawn");
  f.bot.emit("forcedMove");
  await f.clock.advance(10000);
  assert.equal(closingWrites, 1);
});
