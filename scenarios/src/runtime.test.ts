import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { Vec3 } from "vec3";
import { getEventListeners } from "node:events";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../src/test-support/fake-bot/index.ts";
import { watch } from "../../src/test-support/pending.ts";
import { declaredEntitiesArranged, openRuntimeWith, waitForScenarioChunks } from "./runtime.ts";
import { observe } from "../default/nether/hazards/pit.ts";
import type { MineAiScenarioContext } from "./scenario-client.ts";

interface StubRuntime extends AsyncDisposable {
  close(): Promise<void>;
  closes: number;
}

/** A runtime whose close either resolves, or rejects with `closeError` when one is given. */
function stubRuntime(closeError?: Error): StubRuntime {
  const runtime: StubRuntime = {
    closes: 0,
    async close() {
      runtime.closes += 1;
      if (closeError) throw closeError;
    },
    [Symbol.asyncDispose]() {
      return runtime.close();
    },
  };
  return runtime;
}

/** Records every watch the scenario starts and how often each is disposed. */
function stubWatches() {
  const started: { dir: string; botName: string; disposals: number }[] = [];
  const startWatch = ({ dir, botName }: { dir: string; botName: string }) => {
    const watch = { dir, botName, disposals: 0 };
    started.push(watch);
    return {
      lastRecord: () => null,
      [Symbol.dispose]() {
        watch.disposals += 1;
      },
    };
  };
  return { started, startWatch };
}

const { bot } = createFakeBot({ username: "Actor" });
const options = {};

test("a runtime that fails to create starts no freeze watch", async () => {
  const { started, startWatch } = stubWatches();
  const creation = new Error("connection refused");
  await assert.rejects(
    openRuntimeWith(
      { createRuntime: async () => { throw creation; }, startWatch },
      bot,
      "world",
      options,
      "/artifacts",
    ),
    creation,
  );
  assert.equal(started.length, 0);
});

test("closing the runtime disposes its freeze watch once, at the artifacts folder of its bot", async () => {
  const { started, startWatch } = stubWatches();
  const runtime = stubRuntime();
  const opened = await openRuntimeWith(
    { createRuntime: async () => runtime, startWatch },
    bot,
    "world",
    options,
    "/artifacts",
  );
  assert.equal(started.length, 1);
  assert.equal(started[0]!.dir, path.join("/artifacts", "Actor", "freezes"));
  assert.equal(started[0]!.botName, "Actor");
  await opened.close();
  assert.equal(runtime.closes, 1);
  assert.equal(started[0]!.disposals, 1);
});

test("a close that throws still disposes the freeze watch once and rethrows the error", async () => {
  const { started, startWatch } = stubWatches();
  const closeError = new Error("world save failed");
  const opened = await openRuntimeWith(
    { createRuntime: async () => stubRuntime(closeError), startWatch },
    bot,
    "world",
    options,
    "/artifacts",
  );
  await assert.rejects(opened.close(), closeError);
  assert.equal(started[0]!.disposals, 1);
});

test("close and asyncDispose, in either order, dispose the freeze watch once", async () => {
  const orders = [
    ["close", "asyncDispose"],
    ["asyncDispose", "close"],
  ] as const;
  for (const order of orders) {
    const { started, startWatch } = stubWatches();
    const opened = await openRuntimeWith(
      { createRuntime: async () => stubRuntime(), startWatch },
      bot,
      "world",
      options,
      "/artifacts",
    );
    for (const step of order) {
      if (step === "close") await opened.close();
      else await opened[Symbol.asyncDispose]();
    }
    assert.equal(started[0]!.disposals, 1, `order: ${order.join(" then ")}`);
  }
});

test("without an artifacts folder no freeze watch is started", async () => {
  const { started, startWatch } = stubWatches();
  const opened = await openRuntimeWith(
    { createRuntime: async () => stubRuntime(), startWatch },
    bot,
    "world",
    options,
    undefined,
  );
  await opened.close();
  assert.equal(started.length, 0);
});

// Two actual old client-tick owners, not immediate doubles: cancellation must stop their inner work.
for (const rate of [20, 10, "stopped"] as const) for (const owner of ["armour", "entities", "chunks"] as const) {
  for (const ending of ["abort", "death", "disconnect"] as const) {
    test(`${owner} wait releases inner work on ${ending} at ${rate} tps`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const h = createFakeBot({ clock, server: { ticksPerSecond: rate === "stopped" ? 20 : rate }, simulatePhysics: false,
        loadedColumns: owner === "chunks" ? [] : undefined });
      if (rate === "stopped") h.server.stop();
      const stop = new AbortController();
      const added = listenersAddedSince(h.bot);
      let reads = 0, settlements = 0;
      const context = { bot: h.bot, signal: stop.signal, scenario: {
        entities: [{ type: "minecraft:armor_stand", pos: [0, 64, 0] }],
      } } as unknown as MineAiScenarioContext;
      const pending = owner === "armour"
        ? observe(h.bot, () => { reads++; return false; }, "equipment", stop.signal)
        : owner === "chunks" ? waitForScenarioChunks(context) : declaredEntitiesArranged(context);
      void pending.then(() => settlements++, () => settlements++);
      const state = watch(pending);
      const rejection = assert.rejects(pending, /abort|died|disconnect/u);
      await clock.advance(50);
      const age = h.bot.time.age;
      if (ending === "abort") stop.abort(new Error("fixture abort"));
      else if (ending === "death") h.combat.setHealth(0);
      else h.bot.emit("end", "fixture disconnect");
      await clock.advance(50);
      assert.equal(state.over, true, "inner preparation wait must settle without a physics tick");
      await rejection;
      assert.equal(h.bot.time.age, age, "no server age packet was needed for cancellation");
      for (const event of ["death", "end", "physicsTick", "messagestr", "time", "chunkColumnLoad"]) assert.equal(added(event), 0, event);
      assert.equal(getEventListeners(stop.signal, "abort").length, 0);
      assert.equal(clock.pendingGlobalTimers(), 0, "the inner poll is cancelled immediately");
      const readsAtExit = reads;
      await clock.advance(45_000);
      assert.equal(reads, readsAtExit, "no predicate reads after cancellation past old deadline");
      assert.equal(settlements, 1);
      for (const event of ["death", "end", "physicsTick", "messagestr", "time"]) assert.equal(added(event), 0, event);
      assert.equal(getEventListeners(stop.signal, "abort").length, 0);
      assert.equal(clock.pendingTimers(), 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
    });
  }
}

for (const rate of [20, 10, "stopped"] as const) for (const owner of ["armour", "entities", "chunks"] as const) {
  test(`${owner} missing predicate expires on server age or stalled age at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { startAge: 0, ticksPerSecond: rate === "stopped" ? 20 : rate },
      loadedColumns: owner === "chunks" ? [] : undefined, simulatePhysics: false });
    if (rate === "stopped") h.server.stop();
    const stop = new AbortController(), added = listenersAddedSince(h.bot);
    const context = { bot: h.bot, signal: stop.signal, scenario: { entities: [{ type: "minecraft:armor_stand", pos: [0, 64, 0] }] } } as unknown as MineAiScenarioContext;
    let reads = 0;
    const pending = owner === "armour" ? observe(h.bot, () => { reads++; return false; }, "equipment", stop.signal)
      : owner === "chunks" ? waitForScenarioChunks(context) : declaredEntitiesArranged(context);
    const state = watch(pending), rejection = assert.rejects(pending, rate === "stopped" ? /stalled/u : /moved/u);
    const ticks = owner === "chunks" ? 200 : 400;
    const deadlineMs = rate === "stopped" ? 30_000 : ticks * 1_000 / rate;
    await clock.advance(deadlineMs - 50);
    assert.equal(state.over, false, "never expire early at the slower rate");
    await clock.settle(rejection, 100);
    assert.equal(h.bot.time.age, rate === "stopped" ? 0 : ticks);
    const readCount = reads;
    await clock.advance(45_000);
    assert.equal(reads, readCount);
    for (const event of ["death", "end", "physicsTick", "messagestr", "time", "chunkColumnLoad"]) assert.equal(added(event), 0, event);
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(clock.pendingTimers(), 0);
  });
}

for (const rate of [20, 10]) {
  test(`chunk readiness captures the confirmed position after height arrives at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const columns: [number, number][] = [];
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) columns.push([x, z]);
    const h = createFakeBot({ clock, position: { x: 0.5, y: 64, z: 0.5 }, loadedColumns: columns,
      server: { ticksPerSecond: rate }, simulatePhysics: false });
    const height = h.bot.entity.height;
    h.bot.entity.height = 0;
    const stop = new AbortController(), added = listenersAddedSince(h.bot);
    const context = { bot: h.bot, signal: stop.signal };
    const pending = waitForScenarioChunks(context), state = watch(pending);
    try {
      h.bot.entity.position.set(160.5, 64, 160.5);
      h.bot.entity.height = height;
      await clock.advance(50);
      assert.equal(state.over, false, "old-position columns cannot establish confirmed-position readiness");
      h.bot.entity.position.set(320.5, 64, 320.5);
      for (const [x, z] of columns) h.world.setCell(new Vec3((x + 10) * 16, 64, (z + 10) * 16), "air");
      await clock.settle(pending, 50);
      h.bot.entity.position.set(160.5, 64, 160.5);
      await waitForScenarioChunks(context);
      for (const event of ["death", "end", "chunkColumnLoad", "time"]) assert.equal(added(event), 0, event);
      await clock.advance(30_000);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally {
      stop.abort(new Error("fixture cleanup"));
      await pending.catch(() => {});
    }
  });

  test(`chunk readiness needs every native column and can be called again at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const columns: [number, number][] = [];
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) if (x !== 2 || z !== 2) columns.push([x, z]);
    const h = createFakeBot({ clock, position: { x: 0.5, y: 64, z: 0.5 }, loadedColumns: columns,
      server: { startAge: 0, ticksPerSecond: rate }, simulatePhysics: false });
    const stop = new AbortController(), added = listenersAddedSince(h.bot);
    const context = { bot: h.bot, signal: stop.signal };
    const pending = waitForScenarioChunks(context), state = watch(pending);
    await clock.advance(50);
    assert.equal(state.over, false, "one missing corner must prevent readiness");
    const height = h.bot.entity.height;
    h.bot.entity.height = 0;
    h.world.setCell(new Vec3(32, 64, 32), "air");
    await clock.advance(50);
    assert.equal(state.over, false, "unconfirmed position must prevent readiness even with every column");
    h.bot.entity.height = height;
    await clock.settle(pending, 50);
    await waitForScenarioChunks(context);
    for (const event of ["death", "end", "chunkColumnLoad", "time"]) assert.equal(added(event), 0, event);
    await clock.advance(30_000);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}
