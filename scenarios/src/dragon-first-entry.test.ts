/** First-entry waits preserve server time, cancellation and cleanup at both game rates. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import test from "node:test";
import { z } from "zod";
import { Vec3 } from "vec3";
import { defineAction } from "../../src/actions/action.ts";
import { outcomes as collectionOutcomes } from "../../src/actions/collect-block/contract.ts";
import { endCombatActionResult, interruptedEndCombatResult } from "../../src/actions/end-combat-result.ts";
import { BodyAbort } from "../../src/session/abort.ts";
import { ActionRunner } from "../../src/session/action-runner.ts";
import { createFakeBot, itemOf, NEW_LIFE_SETTLE_MS } from "../../src/test-support/fake-bot/index.ts";
import { watch } from "../../src/test-support/pending.ts";
import { carriedCount } from "../../src/world/inventory-count.ts";
import { ServerPacedExpired } from "../../src/world/server-paced.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "../../tests/minecraft/drivers/server-ticks.ts";
import { declareProductiveProgress } from "../../tests/minecraft/drivers/productive-progress.ts";
import type { ScenarioContext } from "../../tests/minecraft/scenario.ts";
import { run as runBow } from "./dragon-bow.ts";
import * as driver from "./dragon-first-entry.ts";
import { run as runDragon } from "./ender-dragon.ts";
import type { Runtime } from "./runtime.ts";
import { endTrial, trial, isolatedDriverTest as isolatedTest, isolatedDriverCases as isolatedCases } from "./end-driver-fixtures.test.ts";

const action = defineAction({
  name: "first_entry_test", description: "Wait for cancellation", execution: { kind: "information" },
  inputSchema: z.strictObject({}), resultSchema: z.strictObject({ status: z.literal("succeeded") }),
  parse: () => ({}), formatResult: () => "done", execute: async () => ({ status: "succeeded" as const }),
});

for (const floor of [63, 62, 61, 48]) test(`staging observes support at y${floor} without spending a block`, async () => {
  const h = createFakeBot({ dimension: "the_end", groundY: null,
    position: { x: 12.5, y: floor + 1, z: 0.5 }, cells: { [`12,${floor},0`]: "end_stone" } });
  const calls: { name: string; input: unknown }[] = [];
  const call: ScenarioContext["call"] = async (name, input) => {
    calls.push({ name, input });
    return { action: name, durationMs: 0, result: { status: "succeeded" }, summary: "done" };
  };
  try {
    await driver.returnToStaging(call, new Vec3(12, 64, 0), h.bot);
    assert.deepEqual(calls, [{ name: "navigate", input: { x: 12, y: floor + 1, z: 0, range: 1, build: true } }]);
  } finally { h.server.stop(); }
});

for (const [label, cells] of Object.entries<Record<string, string>>({
  unloaded: {}, unknown: { "12,63,0": "void" }, absent: {}, magma: { "12,63,0": "magma_block" },
  slab: { "12,63,0": "stone_slab" }, stairs: { "12,63,0": "stone_stairs" },
  water: { "12,63,0": "water" }, head: { "12,63,0": "end_stone", "12,65,0": "stone" },
  feet: { "12,63,0": "end_stone", "12,64,0": "magma_block" },
})) test(`staging refuses ${label} with zero navigation`, async () => {
  const h = createFakeBot({ dimension: "the_end", groundY: null, position: { x: 12.5, y: 64, z: 0.5 }, cells,
    ...(label === "unloaded" ? { loadedColumns: [] } : {}) });
  let calls = 0;
  try {
    await assert.rejects(driver.returnToStaging(async () => { calls++; }, new Vec3(12, 64, 0), h.bot), /supported staging/u);
    assert.equal(calls, 0);
  } finally { h.server.stop(); }
});

/** A staging fixture whose original feet cell (y 64) and the cells around it are `cells`. */
function stagingBot(cells: Record<string, string | { name: string; properties: Record<string, string | boolean> }>) {
  return createFakeBot({ dimension: "the_end", groundY: null, position: { x: 12.5, y: 64, z: 0.5 }, cells });
}

/** The navigate calls `returnToStaging` makes from `staging`; a refusal rejects. */
async function stagingCalls(bot: Parameters<typeof driver.returnToStaging>[2], staging: Vec3) {
  const calls: { name: string; input: unknown }[] = [];
  await driver.returnToStaging(async (name, input) => { calls.push({ name, input }); }, staging, bot);
  return calls;
}

// A raised column: the original feet cell holds full dry cubes, and staging stands on the top one.
const RAISED_ORIGINS = [{ x: 12, z: 0 }, { x: -37, z: 21 }] as const;
for (const { x, z } of RAISED_ORIGINS) for (const material of ["stone", "granite", "end_stone"]) for (const count of [1, 2]) {
  test(`staging stands on ${count} raised ${material} cube(s) at ${x},${z} with one navigation`, async () => {
    const cells = Object.fromEntries(Array.from({ length: count }, (_, i) => [`${x},${64 + i},${z}`, material]));
    const h = stagingBot(cells);
    try {
      assert.deepEqual(await stagingCalls(h.bot, new Vec3(x, 64, z)),
        [{ name: "navigate", input: { x, y: 64 + count, z, range: 1, build: true } }]);
    } finally { h.server.stop(); }
  });
}

test("staging stands at the highest raised footing whose feet and head fit in the column", async () => {
  const cells = Object.fromEntries(Array.from({ length: 190 }, (_, i) => [`12,${64 + i},0`, "stone"]));
  const h = stagingBot(cells);
  try {
    assert.deepEqual(await stagingCalls(h.bot, new Vec3(12, 64, 0)),
      [{ name: "navigate", input: { x: 12, y: 254, z: 0, range: 1, build: true } }]);
  } finally { h.server.stop(); }
});

test("staging refuses a raised column one footing higher than the column allows, with zero navigation", async () => {
  const cells = Object.fromEntries(Array.from({ length: 191 }, (_, i) => [`12,${64 + i},0`, "stone"]));
  const h = stagingBot(cells);
  let calls = 0;
  try {
    await assert.rejects(driver.returnToStaging(async () => { calls++; }, new Vec3(12, 64, 0), h.bot), /supported staging/u);
    assert.equal(calls, 0);
  } finally { h.server.stop(); }
});

// A raised column where the first clear cell above the stack is the candidate: a clear cell above it is not a footing.
test("staging stands on the first clear cell above the stack, not a platform further up", async () => {
  const h = stagingBot({ "12,64,0": "stone", "12,67,0": "stone" });
  try {
    assert.deepEqual(await stagingCalls(h.bot, new Vec3(12, 64, 0)),
      [{ name: "navigate", input: { x: 12, y: 65, z: 0, range: 1, build: true } }]);
  } finally { h.server.stop(); }
});

// A roof slab (bottom half) over the head blocks the raised footing: a partial overhead cell is not clearance.
test("raised staging refuses a bottom-slab roof over the head, with zero navigation", async () => {
  const h = stagingBot({ "12,64,0": "stone", "12,66,0": { name: "stone_slab", properties: { type: "bottom", waterlogged: false } } });
  let calls = 0;
  try {
    await assert.rejects(driver.returnToStaging(async () => { calls++; }, new Vec3(12, 64, 0), h.bot), /supported staging/u);
    assert.equal(calls, 0);
  } finally { h.server.stop(); }
});

// A bottom slab as the floor is partial support, not a full cube: refused with zero navigation.
test("staging refuses a bottom slab below the original feet, with zero navigation", async () => {
  const h = createFakeBot({ dimension: "the_end", groundY: null, position: { x: 12.5, y: 64, z: 0.5 },
    cells: { "12,63,0": { name: "stone_slab", properties: { type: "bottom", waterlogged: false } } } });
  let calls = 0;
  try {
    await assert.rejects(driver.returnToStaging(async () => { calls++; }, new Vec3(12, 64, 0), h.bot), /supported staging/u);
    assert.equal(calls, 0);
  } finally { h.server.stop(); }
});

test("staging accepts a dry top slab below the original feet", async () => {
  const h = createFakeBot({ dimension: "the_end", groundY: null, position: { x: 12.5, y: 64, z: 0.5 },
    cells: { "12,63,0": { name: "stone_slab", properties: { type: "top", waterlogged: false } } } });
  try {
    assert.deepEqual(await stagingCalls(h.bot, new Vec3(12, 64, 0)),
      [{ name: "navigate", input: { x: 12, y: 64, z: 0, range: 1, build: true } }]);
  } finally { h.server.stop(); }
});

// The floor of a dimension below y 0: the scan stops at the dimension's own minimum (-64 in the overworld), so a column with no footing refuses.
test("staging refuses a negative-height column with no footing down to its minimum, with zero navigation", async () => {
  const h = createFakeBot({ dimension: "overworld", groundY: null, position: { x: 12.5, y: -60, z: 0.5 }, cells: {} });
  let calls = 0;
  try {
    await assert.rejects(driver.returnToStaging(async () => { calls++; }, new Vec3(12, -60, 0), h.bot), /supported staging/u);
    assert.equal(calls, 0);
  } finally { h.server.stop(); }
});

test("staging stands on a raised cube in a negative-height column", async () => {
  const h = createFakeBot({ dimension: "overworld", groundY: null, position: { x: 12.5, y: -60, z: 0.5 },
    cells: { "12,-60,0": "stone", "12,-59,0": "stone" } });
  try {
    assert.deepEqual(await stagingCalls(h.bot, new Vec3(12, -60, 0)),
      [{ name: "navigate", input: { x: 12, y: -58, z: 0, range: 1, build: true } }]);
  } finally { h.server.stop(); }
});

for (const [label, cells] of Object.entries<Record<string, string | { name: string; properties: Record<string, string | boolean> }>>({
  "partial base": { "12,64,0": { name: "stone_slab", properties: { type: "top", waterlogged: false } } },
  "partial added cube": { "12,64,0": "stone", "12,65,0": { name: "stone_slab", properties: { type: "top", waterlogged: false } } },
  "blocked head": { "12,64,0": "stone", "12,66,0": "stone" },
  "thin head": { "12,64,0": "stone", "12,66,0": "white_carpet" },
  "unknown cell above": { "12,64,0": "stone", "12,65,0": "void" },
  "hazard above": { "12,64,0": "stone", "12,65,0": "magma_block" },
  "water above": { "12,64,0": "stone", "12,65,0": "water" },
})) test(`raised staging refuses ${label} with zero navigation`, async () => {
  const h = stagingBot(cells);
  let calls = 0;
  try {
    await assert.rejects(driver.returnToStaging(async () => { calls++; }, new Vec3(12, 64, 0), h.bot), /supported staging/u);
    assert.equal(calls, 0);
  } finally { h.server.stop(); }
});

for (const rate of [20, 10]) for (const caller of ["first-entry", "fixture"] as const) {
  test(`${caller} executes the shared staging seam at ${rate} tps`, async () => {
    await using coverage = await mkdtempDisposable("/dev/shm/staging-seam-");
    const file = caller === "first-entry" ? "scenarios/src/dragon-first-entry.test.ts" :
      "tests/minecraft/drivers/supported-staging.test.ts";
    const name = caller === "first-entry" ? `first-entry guards crystal admission after revisit staging at ${rate} tps` :
      `the physical driver reaches a settled next crystal action after normal on the real runtime at ${rate} tps`;
    const child = spawnSync(process.execPath, ["test", "--timeout", "30000", "--coverage", "--coverage-reporter=lcov",
      "--coverage-dir", coverage.path, file, "--test-name-pattern", `^${name}$`], {
      encoding: "utf8", env: { ...process.env, FIRST_ENTRY_CANCEL_CHILD: "1" },
      timeout: 30_000, // limit: all four coverage children took 3.29 s on 2026-12-02; standard Bun hang bound.
    });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stderr);
    const source = readFileSync(new URL("./dragon-first-entry.ts", import.meta.url), "utf8");
    const line = source.split("\n").findIndex(text => text.startsWith("export async function returnToStaging(")) + 1;
    assert.ok(line > 0, "the original staging seam body must exist");
    const records = readFileSync(`${coverage.path}/lcov.info`, "utf8").split("end_of_record");
    const record = records.find(text => text.includes("SF:scenarios/src/dragon-first-entry.ts\n"));
    assert.ok(record, "the child must report coverage for the staging seam");
    const hit = new RegExp(`^DA:${line},(\\d+)$`, "mu").exec(record);
    assert.ok(hit && Number(hit[1]) > 0, `${caller} did not execute returnToStaging`);
  });
}

/** An action blocked on its caller's signal, without any game answers invented by the runtime stub. */
function waitingRuntime() {
  let activeAction: { action: string } | null = null;
  const runtime: Pick<Runtime, "run"> & { status: () => { owner: string; activeAction: { action: string } | null } } = {
    status: () => ({ owner: "foreground", activeAction }), run: async (_action, _input, signal) => {
    activeAction = { action: _action.name };
    assert.ok(signal);
    signal.throwIfAborted();
    return new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  } };
  return runtime;
}

for (const rate of [20, 10]) {
  test(`a reflex's native dig cannot count as suspended preparation at ${rate} tps`, async () => {
    const h = trial(rate, true, "overworld", true);
    const { bot, clock, assertClean } = h;
    using _timers = clock.install();
    const runner = new ActionRunner();
    const controller = new AbortController();
    const reasons: string[] = [];
    const progress = declareProductiveProgress(bot, reason => reasons.push(reason), controller.signal);
    const started = Promise.withResolvers<void>();
    let attemptSignal: AbortSignal | undefined;
    const preparation = { ...action, name: "prepare_dragon_perch", execution: { kind: "task" as const },
      execute: async (_input: {}, context: { signal?: AbortSignal }) => {
        attemptSignal = context.signal;
        started.resolve();
        return await new Promise<never>((_resolve, reject) => context.signal!.addEventListener("abort", () => reject(context.signal!.reason), { once: true }));
      } };
    const pending = driver.runActionWithin(runner, preparation, {}, bot, controller.signal, progress);
    const state = watch(pending);
    await started.promise;
    const released = Promise.withResolvers<void>();
    const dug = Promise.withResolvers<void>();
    const cell = new Vec3(1, 63, 0);
    h.world.setCell(cell, "dirt");
    const claim = runner.claim("fire_reflex", "escape fire", async signal => {
      await bot.dig(bot.blockAt(cell)!, "ignore");
      dug.resolve();
      await released.promise;
      assert.equal(signal.aborted, false, "progress accounting must not interrupt the reflex");
      return { value: null, continuation: { kind: "return" as const, reason: null } };
    });
    assert.equal(claim.kind, "claimed");
    if (claim.kind !== "claimed") throw new Error("reflex was not admitted");
    try {
      await clock.settle(dug.promise, 8_000);
      assert.equal(attemptSignal?.aborted, true);
      assert.equal(state.over, false, "the caller still waits for the reflex verdict");
      assert.equal(reasons.filter(reason => reason === "prepared").length, 0);
    } finally {
      released.resolve();
      await claim.outcome;
      await pending;
      progress[Symbol.dispose]();
    }
    // The released body can start a fresh preparation and credit this same cell.
    const nextProgress = declareProductiveProgress(bot, reason => reasons.push(reason), controller.signal);
    const next = driver.runActionWithin(runner, preparation, {}, bot, controller.signal, nextProgress);
    await clock.advance(0);
    h.world.setCell(cell, "dirt");
    await clock.settle(bot.dig(bot.blockAt(cell)!, "ignore"), 8_000);
    assert.equal(reasons.filter(reason => reason === "prepared").length, 1);
    controller.abort(new Error("done"));
    await next;
    nextProgress[Symbol.dispose]();
    await assertClean(controller.signal);
  });

  test(`bounded fight requests declare observation only while active at ${rate} tps`, async () => {
    for (const name of ["prepare_dragon_perch", "attack_dragon_perch", "navigate"]) {
      const h = trial(rate, true, "overworld", true);
      const { bot, clock, assertClean } = h;
      using _timers = clock.install();
      const controller = new AbortController();
      const reasons: string[] = [];
      const progress = declareProductiveProgress(bot, reason => reasons.push(reason), controller.signal);
      const pending = driver.runActionWithin(waitingRuntime(), { ...action, name }, {}, bot, controller.signal, progress);
      const rejected = assert.rejects(pending, /stop request/u);
      await clock.advance(20_000 / rate);
      assert.deepEqual(reasons, name === "navigate" ? [] : ["observing"], "a pending admitted fight observes server time");
      const cell = new Vec3(1, 63, 0);
      h.world.setCell(cell, "dirt");
      await clock.settle(bot.dig(bot.blockAt(cell)!, "ignore"), 8_000);
      assert.equal(reasons.filter(reason => reason === "prepared").length, name === "prepare_dragon_perch" ? 1 : 0,
        "only preparation activates confirmed-work evidence");
      controller.abort(new Error("stop request"));
      await clock.advance(0);
      await rejected;
      const declared = reasons.length;
      await clock.advance(40_000 / rate);
      assert.equal(reasons.length, declared, "abort ends observation before another packet");
      progress[Symbol.dispose]();
      await assertClean(controller.signal);
    }
  });

  test(`action budget aborts only after the +3620 packet at ${rate} tps`, async () => {
    const { bot, clock, assertClean } = trial(rate);
    using _timers = clock.install();
    const controller = new AbortController();
    const runtime = waitingRuntime();
    const pending = driver.runActionWithin(runtime, action, {}, bot, controller.signal);
    const state = watch(pending);
    const rejected = assert.rejects(pending, error => {
      assert.ok(error instanceof ServerPacedExpired);
      assert.equal(error.end, "ticks");
      assert.equal(error.elapsedTicks, 3_620);
      return true;
    });
    const packetMs = 3_620 * 1_000 / rate;
    await clock.advance(packetMs - 50);
    assert.equal(bot.time.age, 4_600);
    assert.equal(state.over, false);
    await clock.advance(50);
    assert.equal(bot.time.age, 4_620);
    assert.equal(state.over, false, "the packet arrives after this look");
    await clock.advance(50);
    await rejected;
    assert.equal(clock.now(), packetMs + 50);
    await assertClean(controller.signal);
  });

  test(`fight progress ends with its receipt, exception or original budget at ${rate} tps`, async () => {
    for (const exit of ["completed", "rejected", "ticks", "stopped", "plain-completed", "plain-rejected"]) {
      const { bot, clock, server, assertClean } = trial(rate);
      using _timers = clock.install();
      const controller = new AbortController();
      const reasons: string[] = [];
      const progress = exit.startsWith("plain-") ? undefined : declareProductiveProgress(bot, reason => reasons.push(reason), controller.signal);
      const receipt = Promise.withResolvers<void>();
      const reason = new Error("request rejected");
      const runtime: Pick<Runtime, "run"> = exit === "ticks" || exit === "stopped" ? waitingRuntime() : { run: async (definition, input, signal) => {
        await receipt.promise;
        if (!definition.execute) throw new Error("test action must be one-shot");
        return { action: definition.name, durationMs: 0, result: await definition.execute(definition.parse(input), { signal }) };
      } };
      const requested = progress ? { ...action, name: "prepare_dragon_perch" } : action;
      const pending = driver.runActionWithin(runtime, requested, {}, bot, controller.signal, progress);
      const settled = exit.endsWith("rejected") ? assert.rejects(pending, error => error === reason)
        : exit === "ticks" || exit === "stopped" ? assert.rejects(pending, error => error instanceof ServerPacedExpired)
          : pending.then(output => assert.equal(output.result.status, "succeeded"));
      await clock.advance(20_000 / rate);
      assert.deepEqual(reasons, progress ? ["observing"] : []);
      // The budget samples age on its existing 50ms look, after the packet callback.
      await clock.advance(50);
      if (exit === "ticks") await clock.advance(3_600_000 / rate + 50);
      else if (exit === "stopped") { server.stop(); await clock.advance(180_000); }
      else if (exit.endsWith("rejected")) receipt.reject(reason);
      else receipt.resolve();
      await clock.settle(settled, 0);
      const declared = reasons.length;
      server.resume();
      await clock.advance(40_000 / rate);
      assert.equal(reasons.length, declared, "neither a receipt nor an expired request observes later packets");
      // The same observer can admit the next action without inheriting the old window.
      const next = driver.runActionWithin(waitingRuntime(), { ...action, name: "attack_dragon_perch" }, {}, bot, controller.signal, progress);
      const cancelled = assert.rejects(next, /next request/u);
      await clock.advance(20_000 / rate);
      assert.equal(reasons.length, declared + (progress ? 1 : 0));
      controller.abort(new Error("next request"));
      await clock.settle(cancelled, 0);
      progress?.[Symbol.dispose]();
      await assertClean(controller.signal);
    }
  });

  test(`dragon removal at +220 ticks beats the removal budget at ${rate} tps`, async () => {
    const { bot, clock, entities, assertClean } = trial(rate);
    using _timers = clock.install();
    const dragon = entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
    const controller = new AbortController();
    const pending = driver.awaitDragonRemoval(bot, dragon, controller.signal);
    const state = watch(pending);
    const removalMs = 220 * 1_000 / rate;
    await clock.advance(removalMs);
    assert.equal(bot.time.age, 1_220);
    assert.equal(state.over, false);
    entities.remove(dragon.id);
    await clock.settle(pending, 50);
    assert.equal(clock.now(), removalMs + 50);
    await assertClean(controller.signal);
  });

  test(`missing dragon removal fails only after the +260 packet at ${rate} tps`, async () => {
    const { bot, clock, entities, assertClean } = trial(rate);
    using _timers = clock.install();
    const dragon = entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
    const controller = new AbortController();
    const pending = driver.awaitDragonRemoval(bot, dragon, controller.signal);
    const state = watch(pending);
    const rejected = assert.rejects(pending, /Native death\/removal.*ticks.*elapsedMs.*elapsedTicks/);
    await clock.advance(260 * 1_000 / rate);
    assert.equal(bot.time.age, 1_260);
    assert.equal(state.over, false);
    await clock.advance(50);
    await rejected;
    await assertClean(controller.signal);
  });

  for (const death of [true, false]) {
    test(`failure settle ${death ? "sees death at +10" : "waits past +60"} ticks at ${rate} tps`, async () => {
      const { bot, clock, combat, assertClean } = trial(rate);
      using _timers = clock.install();
      const controller = new AbortController();
      const pending = driver.settleFailure(bot, controller.signal);
      const state = watch(pending);
      const ticks = death ? 10 : 60;
      await clock.advance(ticks * 1_000 / rate);
      assert.equal(state.over, false);
      assert.equal(bot.time.age, death ? 1_000 : 1_060);
      if (death) combat.setHealth(0);
      await clock.settle(pending, 50);
      assert.equal(clock.now(), ticks * 1_000 / rate + 50);
      if (death) await clock.settle(new Promise<void>(resolve => bot.once("physicsTick", resolve)), NEW_LIFE_SETTLE_MS);
      await assertClean(controller.signal);
    });
  }
}

for (const kind of ["action", "removal", "settle"] as const) {
  test(`stopped server bounds ${kind} and releases every resource`, async () => {
    const { bot, clock, server, entities, assertClean } = trial();
    using _timers = clock.install();
    server.stop();
    const dragon = entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
    const controller = new AbortController();
    const pending = kind === "action" ? driver.runActionWithin(waitingRuntime(), action, {}, bot, controller.signal)
      : kind === "removal" ? driver.awaitDragonRemoval(bot, dragon, controller.signal)
      : driver.settleFailure(bot, controller.signal);
    const state = watch<unknown>(pending);
    const finished = kind === "settle" ? pending : assert.rejects(pending, error => {
      if (kind === "action") {
        assert.ok(error instanceof ServerPacedExpired);
        assert.equal(error.end, "stalled");
        assert.equal(error.elapsedMs, 180_000);
        assert.equal(error.elapsedTicks, 0);
      } else assert.match(String(error), /Native death\/removal.*wall.*39000.*elapsedTicks/);
      return true;
    });
    const finishMs = kind === "action" ? 180_000 : kind === "removal" ? 39_000 : 9_000;
    await clock.advance(finishMs - 1);
    assert.equal(state.over, false);
    await clock.advance(1);
    await finished;
    assert.equal(bot.time.age, 1_000);
    await assertClean(controller.signal);
  });

  for (const alreadyAborted of [false, true]) {
    test(`${kind} preserves exact trial cancellation (already aborted ${alreadyAborted})`, async () => {
      const { bot, clock, entities, assertClean } = trial();
      using _timers = clock.install();
      const dragon = entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
      const controller = new AbortController();
      const reason = new Error("trial cancelled");
      if (alreadyAborted) controller.abort(reason);
      const pending = kind === "action" ? driver.runActionWithin(waitingRuntime(), action, {}, bot, controller.signal)
        : kind === "removal" ? driver.awaitDragonRemoval(bot, dragon, controller.signal)
        : driver.settleFailure(bot, controller.signal);
      const rejected = assert.rejects(pending, error => error === reason);
      if (!alreadyAborted) {
        await clock.advance(100);
        controller.abort(reason);
      }
      await rejected;
      await assertClean(controller.signal);
    });
  }
}

test("already removed dragon and settled death need no interval", async () => {
  const { bot, clock, combat, assertClean } = trial();
  using _timers = clock.install();
  const controller = new AbortController();
  await driver.awaitDragonRemoval(bot, undefined, controller.signal);
  combat.setHealth(0);
  await driver.settleFailure(bot, controller.signal);
  assert.equal(clock.now(), 0);
  await clock.settle(new Promise<void>(resolve => bot.once("physicsTick", resolve)), NEW_LIFE_SETTLE_MS);
  await assertClean(controller.signal);
});

// Defensive case outside measured game behaviour: Mineflayer's `time.age` is null until the first time packet and never goes
// back to null, so no game answer loses the age mid-wait. The detail must still not be a difference with a missing age.
// The cause is rate-independent, so one rate.
test("a removal wait that loses the world age names no tick count, not a difference with a missing age", async () => {
  const { bot, clock, entities, assertClean } = trial();
  using _timers = clock.install();
  const dragon = entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
  const controller = new AbortController();
  const rejected = assert.rejects(driver.awaitDragonRemoval(bot, dragon, controller.signal), /Native death\/removal.*"elapsedTicks":null/);
  await clock.advance(100);
  const heard = bot.time;
  Object.defineProperty(bot, "time", { value: { age: null }, configurable: true });
  await clock.advance(39_000);
  await rejected;
  Object.defineProperty(bot, "time", { value: heard, configurable: true });
  await assertClean(controller.signal);
});

test("without an initial world age each wait stays bounded and removal fails unobserved", async () => {
  const { bot, clock, server, entities, assertClean } = trial(20, false);
  using _timers = clock.install();
  server.stop();
  const dragon = entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
  const controller = new AbortController();
  const actionPending = driver.runActionWithin(waitingRuntime(), action, {}, bot, controller.signal);
  const actionRejected = assert.rejects(actionPending, error => error instanceof ServerPacedExpired && error.end === "unobserved");
  const removalRejected = assert.rejects(driver.awaitDragonRemoval(bot, dragon, controller.signal), /not observed.*unobserved/);
  const settle = driver.settleFailure(bot, controller.signal);
  const state = watch(settle);
  await clock.advance(1_999);
  assert.equal(state.over, false);
  await clock.advance(1);
  await settle;
  await clock.advance(178_000);
  await Promise.all([actionRejected, removalRejected]);
  await assertClean(controller.signal);
});

const driverCases = [
  ...[20, 10].flatMap(rate => ["ready", "ticks", "cancel", "settle-cancel"].map(mode => ({ mode, rate }))),
  { mode: "stalled", rate: 20 }, { mode: "unobserved", rate: 20 },
];

/** Keep Bun's module replacements out of the rest of the suite. */
function isolatedDriverTest(name: string, exercise: () => Promise<void>): void {
  isolatedTest(import.meta.filename, name, exercise);
}

/** Keep the case name and original failure while sharing child startup across fake clocks. */
function isolatedDriverCases<Case>(name: string, cases: readonly Case[], exercise: (sample: Case) => Promise<void>): void {
  isolatedCases(import.meta.filename, name, cases, exercise);
}

isolatedDriverCases("driver admission preserves budgets and cleanup", driverCases, async ({ mode, rate }) => {
  const { mock } = await import("bun:test");
  const { bot, clock, server, assertClean } = trial(rate, mode !== "unobserved");
  using _timers = clock.install();
  await using artifacts = await mkdtempDisposable("/dev/shm/first-entry-");
  process.env.MINE_LABS_ARTIFACTS_DIR = artifacts.path;
  if (mode === "stalled" || mode === "unobserved") server.stop();
  let captures = 0, closed = 0, busy = mode !== "settle-cancel", startedAt: number | null = null;
  let active: AbortSignal | undefined;
  mock.module("./source-identity.ts", () => ({ recordSourceIdentity: async () => {} }));
  mock.module("./runtime.ts", () => ({ openRuntime: async () => ({
    actions: [{ ...action, name: "view_status" }], status: () => ({ busy }),
    run: async (_action: unknown, _input: unknown, signal: AbortSignal) => {
      startedAt = clock.now();
      active = signal;
      if (mode === "settle-cancel") throw new Error("action failed");
      return await waitingRuntime().run(action, {}, signal);
    },
    captureIncident: async () => { captures++; return {}; }, flushIncidents: async () => {},
    [Symbol.asyncDispose]: async () => { closed++; },
  }) }));
  const controller = new AbortController();
  const reason = new Error("cancel trial");
  const context = {
    bot, signal: controller.signal, log: () => {}, progress: () => {},
    scenario: { world: { seed: 1 } } as Parameters<typeof driver.run>[0]["scenario"],
    get navigation(): never { throw new Error("navigation is outside the failure-settle path"); },
    get pathfinder(): never { throw new Error("pathfinder is outside the failure-settle path"); },
  };
  const pending = driver.run(context);
  const state = watch(pending);
  const packetMs = 3_620 * 1_000 / rate;
  if (mode === "ready") {
    await clock.advance(packetMs - 50);
    assert.equal(startedAt, null);
    busy = false;
    await clock.advance(50);
    assert.equal(startedAt, packetMs);
    await clock.advance(packetMs);
    assert.equal(active?.aborted, false, "admission leaves a fresh full action budget");
    assert.equal(bot.time.age, 8_240);
    await clock.advance(50);
    assert.ok(active?.reason instanceof ServerPacedExpired);
    assert.equal(active.reason.end, "ticks");
    assert.equal(active.reason.elapsedTicks, 3_620);
  } else if (mode === "cancel" || mode === "settle-cancel") {
    await clock.advance(100);
    assert.equal(mode === "cancel" ? startedAt : captures, mode === "cancel" ? null : 0);
  } else {
    const endMs = mode === "ticks" ? packetMs + 50 : 180_000;
    await clock.advance(endMs - 1);
    assert.equal(state.over, false);
    assert.equal(captures, 0);
    await clock.advance(1);
    assert.equal(startedAt, null, "an expired admission must never start the action");
    assert.equal(captures, 0, "failure settlement follows the admission expiry");
    const result = await clock.settle(pending, 9_000);
    assert.equal(result.status, "failed");
    const failure = JSON.parse(result.detail!);
    for (const part of ["Runtime remained busy", `"end":"${mode}"`, `"elapsedMs":${endMs}`,
      `"elapsedTicks":${mode === "ticks" ? 3_620 : mode === "unobserved" ? "null" : 0}`]) {
      assert.ok(failure.error.includes(part), failure.error);
    }
    assert.equal(captures, 1);
  }
  if (mode === "ready" || mode === "cancel" || mode === "settle-cancel") {
    assert.equal(state.over, false);
    const rejected = assert.rejects(pending, error => error === reason);
    controller.abort(reason);
    await clock.advance(0);
    assert.equal(state.over, true, "trial cancel settles immediately");
    await rejected;
    assert.equal(captures, 0);
  }
  assert.equal(closed, 1);
  await assertClean(controller.signal);
});

/** Action receipts and server packets are independent evidence. */
function endReceipt(outcome: string) {
  return { result: { status: "succeeded", combat: { outcome, attacks: 0, healthBefore: null, healthAfter: null, reason: null } } };
}

/** Replay setup can add inventory or arrange a tower before the fight. */
function firstEntrySetup(name: string) {
  return { result: { status: "succeeded" }, ...(name === "view_status" ? { survivalPolicy: { revision: 1 } } : {}) };
}

isolatedDriverCases("first-entry forwards scoped progress and closes it on death cancellation or receipts", [20, 10].flatMap(rate =>
  ["death", "cancel", "refused", "preempted", "dimension"].map(exit => ({ rate, exit }))), async ({ rate, exit }) => {
  await using h = await endTrial(rate);
  for (let i = 0; i < 10; i++) h.spawnTower(i * 5);
  const dragon = h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
  const admitted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let prepares = 0;
  const pending = h.start(driver.run, "full", async (name, input, signal) => {
    if (name === "destroy_end_crystal") { h.entities.remove((input as { entity_id: number }).entity_id); return endReceipt("crystal_destroyed"); }
    if (name !== "prepare_dragon_perch") return firstEntrySetup(name);
    if (++prepares > 1) return refusedCrystal("end preparation replay");
    admitted.resolve();
    if (exit === "refused" || exit === "preempted" || exit === "dimension") {
      await finish.promise;
      if (exit === "dimension") return refusedCrystal("left the End");
      if (exit === "refused") { h.combat.hurtBot(1, dragon.id); return refusedCrystal("preparation damaged"); }
      return { result: interruptedEndCombatResult({ outcome: "stopped", attacks: 0, healthBefore: null, healthAfter: null, reason: null },
        new BodyAbort({ kind: "preempted", by: "recover_footing" }, "footing")) };
    }
    return waitingRuntime().run(action, {}, signal);
  });
  const outcome = pending.then(result => result.status, error => String(error));
  await h.clock.settle(admitted.promise, 10_000);
  await h.clock.advance(20_000 / rate);
  assert.deepEqual(h.progress, ["observing"]);
  if (exit === "death") h.combat.setHealth(0);
  else if (exit === "cancel") h.controller.abort(new Error("cancel active preparation"));
  else { if (exit === "dimension") h.bot.game.dimension = "overworld"; finish.resolve(); }
  assert.match(await h.clock.settle(outcome, exit === "death" || exit === "cancel" ? 0 : 9_000), exit === "cancel" ? /cancel active preparation/u : /^failed$/u);
  await h.clock.advance(40_000 / rate);
  assert.deepEqual(h.progress, ["observing"]);
  await h.assertClosed();
});

const cloudRefusal = '[CRYSTAL_STAIRCASE_INCOMPLETE] 26 cells remain; refused at {"x":-31,"y":63,"z":-22}: no path found. Dragon breath #433 at -27.3, 63.0, -20.4 (radius 7.0) meets the staircase\'s work box. Inspect or clear the blocked way to the named cell, or choose a different approach.';
/** Use the action-result seam; no destruction or packet is implied by a refusal. */
function refusedCrystal(error = cloudRefusal, blockingCloudIds: number[] | null = error === cloudRefusal ? [433] : null) {
  return { result: { ...endReceipt("stopped").result, status: "failed", error,
    ...(blockingCloudIds ? { blockingCloudIds } : {}),
    combat: { ...endReceipt("stopped").result.combat, reason: error } } };
}
isolatedDriverCases("structured cloud refusal survives rewording and retries the deferred crystal", [20, 10].flatMap(rate =>
  ["shared", "first-entry"].map(label => ({ rate, label }))), async ({ rate, label }) => {
  await using h = await endTrial(rate);
  const towers = Array.from({ length: 10 }, (_, i) => h.spawnTower(i * 5)); h.spawnCloud();
  h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
  const requests: number[] = [];
  const pending = h.start(label === "shared" ? runDragon : driver.run, "crystals", (name, input) => {
    if (name === "prepare_dragon_perch") h.controller.abort(new Error("crystals finished"));
    if (name !== "destroy_end_crystal") return firstEntrySetup(name);
    const { entity_id } = input as { entity_id: number }; requests.push(entity_id);
    if (requests.length === 1) {
      return refusedCrystal("The staircase route is blocked; inspect the work area or choose another approach.", [433]);
    }
    if (h.bot.entities[433]) h.entities.remove(433);
    h.entities.remove(entity_id); return endReceipt("crystal_destroyed");
  }, () => false, "melee");
  if (label === "first-entry") {
    // First-entry continues to the perch after clearing, unlike the crystal-only shared driver.
    await h.clock.settle(assert.rejects(pending, /crystals finished/u), 10_000);
  } else assert.equal((await h.clock.settle(pending, 10_000)).status, "succeeded");
  assert.deepEqual(requests, [...towers.map(t => t.id), towers[0]!.id]);
  await h.assertClosed();
});
const revisitCases = [20, 10].flatMap(rate => ["shared", "first-entry"].flatMap(label =>
  [false, true].flatMap(admission => ["death", "cancel", "dimension", ...(label === "first-entry" && !admission ? ["staging", "refill"] : [])]
    .map(exit => ({ rate, label, exit, admission })))));
isolatedDriverCases("cloud revisit keeps terminal admission and staging boundaries", revisitCases, async ({ rate, label, exit, admission }) => {
  await using h = await endTrial(rate);
  const towers = Array.from({ length: 10 }, (_, i) => h.spawnTower(i * 5));
  h.spawnCloud();
  const requests: number[] = [], completed: number[] = [], stages: number[] = [];
  let injected = false;
  const inject = () => {
    if (injected) return; injected = true;
    if (exit === "death") h.combat.setHealth(0);
    if (exit === "cancel") h.controller.abort(new Error("cancel revisit"));
    if (exit === "dimension") h.bot.game.dimension = "overworld";
  };
  const pending = h.start(label === "shared" ? runDragon : driver.run, "crystals", (name, input) => {
    if (name === "navigate") {
      stages.push(requests.length);
      if (requests.length === 10) {
        if (!admission) inject();
        if (exit === "staging") return { result: { status: "failed", error: "staging rejected" } };
      }
    }
    if (name === "collect_block") return { result: { status: "failed", error: "refill rejected" } };
    if (name !== "destroy_end_crystal") return firstEntrySetup(name);
    const { entity_id, weapon, approach } = input as { entity_id: number; weapon: string; approach: string };
    assert.equal(weapon, "melee"); assert.equal(approach, "staircase"); requests.push(entity_id);
    assert.ok(requests.length <= 11, "terminal revisit must not submit another crystal");
    if (requests.length === 1) return refusedCrystal();
    if (requests.length === 11) {
      assert.equal(exit, "refill", "terminal revisit must not submit the deferred crystal");
      return refusedCrystal("[CRYSTAL_STAIRCASE_SHORTFALL] Tower: 70 end_stone blocks still needed; carrying 64.", null);
    }
    if (h.bot.entities[433]) h.entities.remove(433);
    h.entities.remove(entity_id); completed.push(entity_id);
    if (label === "shared" && requests.length === 10 && !admission) inject();
    return endReceipt("crystal_destroyed");
  }, () => { if (requests.length === 10 && admission) inject(); return false; }, "melee");
  if (exit === "cancel") await h.clock.settle(assert.rejects(pending, /cancel revisit/u), 10_000);
  else {
    const result = await h.clock.settle(pending, 10_000);
    assert.equal(result.status, "failed");
    assert.match(result.detail!, exit === "death" ? /death|died/u : exit === "dimension" ? /left the End/u : new RegExp(`${exit} rejected`, "u"));
  }
  assert.deepEqual(requests, [...towers.map(t => t.id), ...(exit === "refill" ? [towers[0]!.id] : [])]);
  assert.deepEqual(completed, towers.slice(1).map(t => t.id)); assert.equal(towers[0]!.isValid, true);
  if (label === "first-entry") assert.deepEqual(stages, Array.from({ length: admission && exit !== "dimension" ? 10 : 11 }, (_, i) => i));
  assert.deepEqual(h.progress, []); await h.assertClosed();
});

for (const rate of [20, 10]) isolatedDriverTest(`first-entry guards crystal admission after revisit staging at ${rate} tps`, async () => {
  await using h = await endTrial(rate);
  const towers = Array.from({ length: 10 }, (_, i) => h.spawnTower(i * 5)); h.spawnCloud();
  const requests: number[] = []; let revisitStaged = false;
  const pending = h.start(driver.run, "crystals", (name, input) => {
    if (name === "navigate" && requests.length === 10) revisitStaged = true;
    if (name !== "destroy_end_crystal") return firstEntrySetup(name);
    const { entity_id } = input as { entity_id: number }; requests.push(entity_id);
    if (requests.length === 1) return refusedCrystal();
    if (requests.length === 11) throw new Error("forbidden outside-End crystal submission");
    if (h.bot.entities[433]) h.entities.remove(433);
    h.entities.remove(entity_id); return endReceipt("crystal_destroyed");
  }, () => { if (revisitStaged) h.bot.game.dimension = "overworld"; return false; }, "melee");
  const result = await h.clock.settle(pending, 10_000);
  try {
    assert.deepEqual(requests, towers.map(t => t.id), "dimension loss after revisit staging must prevent crystal submission");
    assert.equal(result.status, "failed"); assert.match(result.detail!, /left the End/u);
    assert.equal(towers[0]!.isValid, true); assert.deepEqual(h.progress, []);
  } finally { await h.assertClosed(); }
});

const receiptCases = [20, 10].flatMap(rate => ["shared", "first-entry"].flatMap(label =>
  ["cancel", "preempted", "completed-preemption", "failed-return"].map(exit => ({ rate, label, exit }))));
isolatedDriverCases("crystal cancellation preemption and return credit preserve their policy", receiptCases, async ({ rate, label, exit }) => {
  await using h = await endTrial(rate); const towers = Array.from({ length: 10 }, (_, i) => h.spawnTower(i * 5));
  h.spawnCloud(); h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
  const requests: unknown[] = []; let perches = 0;
  const pending = h.start(label === "shared" ? runDragon : driver.run, "crystals", (name, input) => {
    if (name === "prepare_dragon_perch") { perches++; h.controller.abort(new Error("crystals finished")); }
    if (name !== "destroy_end_crystal") return firstEntrySetup(name);
    requests.push(input); const { entity_id } = input as { entity_id: number };
    if (requests.length === 1) return refusedCrystal();
    if (requests.length === 11) {
      if (exit === "failed-return") {
        h.entities.remove(entity_id);
        return { ...refusedCrystal("return failed", null), request: { evidence: { completion: { observed: true } } } };
      }
      if (exit === "completed-preemption") {
        h.entities.remove(entity_id);
        return { result: interruptedEndCombatResult({ outcome: "crystal_destroyed", attacks: 0, healthBefore: null, healthAfter: null, reason: null },
          new BodyAbort({ kind: "preempted", by: "recover_footing" }, "footing")) };
      }
      if (exit === "cancel") h.controller.abort(new Error("active cancellation"));
      return { result: interruptedEndCombatResult({ outcome: "stopped", attacks: 0, healthBefore: null, healthAfter: null, reason: cloudRefusal },
        new BodyAbort(exit === "preempted" ? { kind: "preempted", by: "recover_footing" } : { kind: "cancelled", by: "runtime" }, cloudRefusal)) };
    }
    if (h.bot.entities[433]) h.entities.remove(433);
    h.entities.remove(entity_id); return endReceipt("crystal_destroyed");
  }, () => false, "melee");
  if (exit === "cancel" || label === "first-entry")
    await h.clock.settle(assert.rejects(pending, exit === "cancel" ? /active cancellation/u : /crystals finished/u), 10_000);
  else assert.equal((await h.clock.settle(pending, 10_000)).status, "succeeded");
  const ids = [...towers.map(t => t.id), towers[0]!.id, ...(exit === "preempted" ? [towers[0]!.id] : [])];
  assert.deepEqual(requests, ids.map(entity_id => ({ entity_id, weapon: "melee", approach: "staircase" })));
  assert.equal(perches, label === "first-entry" && exit !== "cancel" ? 1 : 0);
  assert.deepEqual(h.progress, []); await h.assertClosed();
});

const refusalCases = [20, 10].flatMap(rate => ["shared", "first-entry"].flatMap(label =>
  ["crystal", "living", "unloaded", "replacement", "dimension", "cancel", "dead"].map(exit => ({ rate, label, exit }))));
isolatedDriverCases("unhandled refusals stop first entry and preparation death requires the same tracked dragon", refusalCases, async ({ rate, label, exit }) => {
  await using h = await endTrial(rate);
  if (label === "first-entry" || exit === "crystal") for (let i = 0; i < 10; i++) h.spawnTower(i * 5);
  const dragon = h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
  let refusals = 0, attacks = 0;
  const pending = h.start(label === "shared" ? runDragon : driver.run, exit === "crystal" ? "crystals" : "perch", (name, input) => {
    if (name === "destroy_end_crystal" && exit !== "crystal") { h.entities.remove((input as { entity_id: number }).entity_id); return endReceipt("crystal_destroyed"); }
    if (name === "attack_dragon_perch") { attacks++; throw new Error("forbidden attack"); }
    if (name !== (exit === "crystal" ? "destroy_end_crystal" : "prepare_dragon_perch")) return firstEntrySetup(name);
    if (++refusals > 1) { h.controller.abort(new Error("unexpected retry")); return refusedCrystal("unexpected retry"); }
    if (["dead", "dimension", "cancel"].includes(exit)) h.combat.updateEntityHealth(dragon.id, 0);
    if (exit === "dead") h.combat.kill(dragon.id);
    if (exit === "unloaded" || exit === "replacement") h.entities.remove(dragon.id);
    if (exit === "replacement") { h.entities.spawn({ id: dragon.id, name: "ender_dragon", position: dragon.position }); h.combat.updateEntityHealth(dragon.id, 0); }
    if (exit === "dimension") { h.combat.kill(dragon.id); h.bot.game.dimension = "overworld"; }
    if (exit === "cancel") { h.combat.kill(dragon.id); h.controller.abort(new Error("cancel preparation")); }
    return { ...refusedCrystal(exit === "living" ? "[PERCH_PREPARATION_DAMAGED] escaped" : "original refusal"), ...(exit === "crystal" ? {} : { request: { evidence: { completion: { observed: true } } } }) };
  });
  if (exit === "cancel") await h.clock.settle(assert.rejects(pending, /cancel preparation/u), 10_000);
  else {
    const state = watch(pending); await h.clock.advance(0);
    if (exit === "dead") assert.equal(state.over, false, "a death observed during preparation still owes objective confirmation");
    const result = await h.clock.settle(pending, 15_000);
    assert.equal(result.status, exit === "dead" ? "succeeded" : "failed");
    if (exit === "living") assert.ok(result.detail!.includes("prepare_dragon_perch: [PERCH_PREPARATION_DAMAGED] escaped"));
    else if (exit !== "dead") assert.match(result.detail!, exit === "dimension" ? /left the End/u : /original refusal/u);
  }
  assert.equal(refusals, 1); assert.equal(attacks, 0); assert.deepEqual(h.progress, []); await h.assertClosed();
});

isolatedDriverCases("first entry fills to 70 after partial pickup", [[20, 64, [6, 3]], [10, 34, [32, 7]]] as const, async ([rate, start, requests]) => {
  await using h = await endTrial(rate);
  const towers = Array.from({ length: 10 }, (_, i) => h.spawnTower(i * 5));
  h.inventory.updateSlot(9, itemOf(h.bot.registry, "end_stone", start));
  const requested: unknown[] = [];
  const visited: number[] = [];
  let retriedWith: number | undefined;
  const reason = `[CRYSTAL_STAIRCASE_SHORTFALL] Tower at (0, 70, 0): 70 end_stone blocks still needed; carrying ${start}. Gather at least ${70 - start} more end_stone and retry this crystal.`;
  const pending = h.start(driver.run, "full", async (name, input) => {
    // The live staging route spent one freshly collected block before the retry.
    if (name === "navigate" && visited.length === 1) {
      const stack = h.bot.inventory.items().find(item => item.name === "end_stone" && item.count > 1)!;
      h.inventory.updateSlot(stack.slot, itemOf(h.bot.registry, "end_stone", stack.count - 1));
    }
    if (name === "collect_block") {
      const { count } = input as { count: number };
      const first = requested.length === 0;
      requested.push(input);
      const gained = first ? 70 - start - requests[1] : requests[1];
      const pickedUp = new Promise<void>(resolve => h.bot.once("playerCollect", () => resolve()));
      h.entities.spawn({ name: "item", position: h.bot.entity.position, item: { name: "end_stone", count: gained }, pickupDelayTicks: 10 });
      await pickedUp;
      const brokenAt = Array.from({ length: count }, (_, x) => ({ x, y: 63, z: 0, distanceFromStart: x + 1 }));
      const collected = { requested: count, gained, gainedByItem: { end_stone: gained }, blocksBroken: count, brokenAt };
      return { result: first
        ? { status: "partial", error: collectionOutcomes.dropAttemptsExhausted(count, gained, count), collected }
        : { status: "succeeded", collected } };
    }
    if (name !== "destroy_end_crystal") return firstEntrySetup(name);
    const { entity_id } = input as { entity_id: number };
    visited.push(entity_id);
    if (visited.length === 1) return { result: { ...endReceipt("stopped").result, status: "failed", error: reason,
      combat: { ...endReceipt("stopped").result.combat, reason } } };
    if (visited.length === 2) retriedWith = carriedCount(h.bot, "end_stone");
    else h.controller.abort(new Error("advanced to the next tower"));
    h.entities.remove(entity_id);
    return endReceipt("crystal_destroyed");
  });
  const advanced = assert.rejects(pending, /advanced to the next tower/u);
  const pickupMs = 10_000 / rate;
  await h.clock.advance(pickupMs - 1);
  assert.equal(h.bot.time.age, 1_000);
  assert.equal(carriedCount(h.bot, "end_stone"), start, "stock is unchanged before the fake server's pickup");
  await h.clock.settle(advanced, 6_000);
  assert.deepEqual(requested, requests.map(count => ({ block_name: "end_stone", count })));
  assert.equal(retriedWith, 70, "the retried action sees the receipt's requested total in the inventory");
  assert.deepEqual(visited, [towers[0]!.id, towers[0]!.id, towers[1]!.id]);
  await h.assertClosed();
});

const progressCases = [["shared", runDragon, 20], ["first-entry", driver.run, 20],
  ["bow", runBow, 20], ["bow", runBow, 10], ["bow", runBow, "stalled"]] as const;
isolatedDriverCases("End drivers report a server hit and release their observer at exit", progressCases, async ([label, run, rate]) => {
  const source = Promise.withResolvers<void>();
  await using h = await endTrial(rate === "stalled" ? 20 : rate, "the_end", source.promise);
  const dragon = h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 }, metadata: { 9: 200 } });
  let busy = label === "bow", shots = 0;
  const pending = h.start(run, "perch", name => {
    assert.equal(name, "shoot_dragon");
    shots++;
    h.combat.kill(dragon.id);
    return { result: endCombatActionResult({ outcome: "dragon_died", attacks: 0, healthBefore: 199, healthAfter: 0, reason: null }) };
  }, () => busy);
  h.combat.hurt(dragon.id, h.bot.entity.id, 1);
  await h.clock.advance(100);
  assert.deepEqual(h.progress, ["hit"], "the driver watches for confirmed hits while recording its source");
  source.resolve();
  if (label !== "bow") {
    const reason = new Error("stop after recording the hit");
    const cancelled = assert.rejects(pending, error => error === reason);
    h.controller.abort(reason);
    await h.clock.settle(cancelled, 0);
  } else if (rate === "stalled") {
    h.server.stop();
    const state = watch(pending);
    const failed = assert.rejects(pending, /Bow fighter waiting for the body stalled/u);
    await h.clock.advance(DRIVER_CLOCK_STOPPED_MS - 1);
    assert.equal(h.bot.time.age, 1_000);
    assert.equal(state.over, false);
    await h.clock.settle(failed, 1);
    assert.equal(shots, 0);
    h.server.resume();
  } else {
    const packetMs = 20_000 / rate;
    await h.clock.advance(packetMs - h.clock.now());
    assert.equal(h.bot.time.age, 1_020);
    assert.equal(shots, 0);
    busy = false;
    assert.equal((await h.clock.settle(pending, 50)).status, "succeeded");
    assert.equal(shots, 1);
    await h.clock.advance(packetMs);
  }
  const other = h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
  h.combat.hurt(other.id, h.bot.entity.id, 1);
  assert.deepEqual(h.progress, ["hit"]);
  await h.clock.advance(100);
  await h.assertClosed();
});

const dragonConfirmCases = [
  ["shared", runDragon, 20, "survives"], ["shared", runDragon, 10, "survives"],
  ["first-entry", driver.run, 20, "survives"], ["first-entry", driver.run, 10, "survives"],
  ["shared", runDragon, 20, "preempted"], ["shared", runDragon, 20, "dead"],
  ["shared", runDragon, 20, "left"], ["shared", runDragon, 20, "stalled"], ["shared", runDragon, 20, "cancelled"],
  ["shared", runDragon, 20, "unloaded"],
] as const;
isolatedDriverCases("dragon confirmation keeps the live End fighter until the objective is settled", dragonConfirmCases, async ([label, run, rate, exit]) => {
    await using h = await endTrial(rate);
    if (label === "first-entry") for (let i = 0; i < 10; i++) h.spawnTower(i * 5);
    const dragon = h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
    let attacks = 0;
    const pending = h.start(run, "perch", (name, input) => {
      if (name === "destroy_end_crystal") {
        h.entities.remove((input as { entity_id: number }).entity_id);
        return endReceipt("crystal_destroyed");
      }
      if (name === "prepare_dragon_perch") return endReceipt("perch_ready");
      if (name !== "attack_dragon_perch") return firstEntrySetup(name);
      assert.equal(++attacks, 1, "the confirmed death must not prompt another dragon attack");
      if (exit === "unloaded") {
        h.entities.remove(dragon.id);
        return { result: endCombatActionResult({ outcome: "stopped", attacks: 0, healthBefore: 200, healthAfter: null, reason: "Dragon left observation" }) };
      }
      h.combat.kill(dragon.id);
      const combat = { outcome: "dragon_died" as const, attacks: 0, healthBefore: 200, healthAfter: 0, reason: null };
      const footing = new BodyAbort({ kind: "preempted", by: "recover_footing" }, "footing");
      return { result: exit === "preempted" ? interruptedEndCombatResult(combat, footing) : endCombatActionResult(combat) };
    });
    const state = watch(pending);
    await h.clock.advance(0);
    assert.equal(attacks, 1);
    if (exit !== "unloaded") assert.equal(state.over, false, "a death witness starts confirmation and cannot complete the run immediately");
    const packetMs = 20_000 / rate;
    if (exit === "survives" || exit === "preempted") {
      if (label === "first-entry") {
        assert.equal(dragon.isValid, true, "death precedes the server removal packet");
        // The shared fake removes the dead entity after the 19-tick animation.
        await h.clock.advance(19_000 / rate + 50);
        assert.equal(dragon.isValid, false);
      }
      const confirmationAge = h.bot.time.age;
      const lowerPacketMs = (confirmationAge + 40 - 1_000) * 1_000 / rate;
      await h.clock.advance(lowerPacketMs - h.clock.now());
      assert.equal(h.bot.time.age, confirmationAge + 40);
      assert.equal(state.over, false, "a cached +40 age may include ticks before death/removal was observed");
      await h.clock.advance(packetMs + 100);
      assert.equal(h.bot.time.age, confirmationAge + 60);
      assert.equal(state.over, true, "the death witness survives the footing handoff without another attack");
      assert.equal((await pending).status, "succeeded");
      assert.equal(attacks, 1);
    } else if (exit === "unloaded") {
      const result = await h.clock.settle(pending, packetMs);
      assert.equal(result.status, "failed"); assert.match(result.detail!, /Dragon left observation/u);
    } else if (exit === "cancelled") {
      const reason = new Error("cancel dragon confirmation");
      const cancelled = assert.rejects(pending, error => error === reason);
      h.controller.abort(reason);
      await h.clock.settle(cancelled, 0);
      await h.clock.advance(packetMs);
    } else {
      if (exit === "dead") h.combat.setHealth(0);
      // Mineflayer game.js applies the new dimension from respawn before clients can read it.
      if (exit === "left") h.bot.game.dimension = "overworld";
      if (exit === "stalled") {
        h.server.stop();
        await h.clock.advance(DRIVER_CLOCK_STOPPED_MS - 1);
        assert.equal(state.over, false);
        assert.equal(h.bot.time.age, 1_000);
        await h.clock.advance(1);
        h.server.resume();
      }
      const result = await h.clock.settle(pending, packetMs);
      assert.equal(result.status, "failed");
      assert.match(result.detail!, exit === "dead" ? /died/u : exit === "stalled" ? /stalled/u : /left the End/u);
      await h.clock.advance(exit === "dead" ? NEW_LIFE_SETTLE_MS : packetMs);
    }
    await h.assertClosed();
});

const crystalConfirmationCases = [
  ["absence", 20], ["absence", 10], ["reappears", 20], ["reappears", 10],
  ["stalled", 20], ["dead", 20], ["cancelled", 20], ["outside the End", 20],
] as const;
isolatedDriverCases("crystal objective settles and cleans up once", crystalConfirmationCases, async ([exit, rate]) => {
    await using h = await endTrial(rate, exit === "outside the End" ? "overworld" : "the_end");
    for (let i = 0; i < 10; i++) h.spawnTower(i * 5);
    if (exit === "stalled") h.server.stop();
    const pending = h.start(runDragon, "crystals", (_name, input) => {
      h.entities.remove((input as { entity_id: number }).entity_id);
      return endReceipt("crystal_destroyed");
    });
    const state = watch(pending);
    await h.clock.advance(0);
    const packetMs = 20_000 / rate;
    if (exit === "absence" || exit === "reappears") {
      if (exit === "reappears") {
        await h.clock.advance(packetMs);
        assert.equal(h.bot.time.age, 1_020);
        const crystal = h.spawnTower(0);
        // A packet between clock looks still interrupts the continuous absence.
        h.entities.remove(crystal.id);
        assert.equal(state.over, false);
      }
      const baseAge = exit === "reappears" ? 1_020 : 1_000;
      await h.clock.advance(packetMs * 2);
      assert.equal(h.bot.time.age, baseAge + 40);
      assert.equal(state.over, false, "the last cached age may predate the absence by one packet");
      await h.clock.advance(packetMs + 100);
      assert.equal(h.bot.time.age, baseAge + 60);
      assert.equal(state.over, true, "three time packets confirm at least 40 server ticks without crystals");
      assert.equal((await pending).status, "succeeded");
    } else if (exit === "cancelled") {
      const reason = new Error("cancel crystal observation");
      const cancelled = assert.rejects(pending, error => error === reason);
      h.controller.abort(reason);
      await h.clock.advance(0);
      assert.equal(state.over, true, "cancel releases the absence observation immediately");
      await cancelled;
    } else {
      if (exit === "dead") h.combat.setHealth(0);
      if (exit === "stalled") {
        await h.clock.advance(DRIVER_CLOCK_STOPPED_MS - 1);
        assert.equal(state.over, false);
        assert.equal(h.bot.time.age, 1_000);
      }
      await h.clock.advance(exit === "dead" ? NEW_LIFE_SETTLE_MS : 1);
      assert.equal(state.over, true, "completion requires a living player in the End and a ticking server");
      const result = await pending;
      assert.equal(result.status, "failed");
      assert.match(result.detail!, exit === "dead" ? /died/u : exit === "stalled" ? /stalled/u : /left the End/u);
    }
    await h.assertClosed();
});
