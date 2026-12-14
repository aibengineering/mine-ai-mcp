/** Native startup observes entity and cage answers together before issuing any action. */
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../src/test-support/fake-bot/index.ts";
import { watch } from "../../src/test-support/pending.ts";
import { clearCrystals, crystalIsCaged, type EndActionCall } from "./ender-dragon.ts";
import { awaitNativeCrystalCensus, readCrystalCage, readNativeCrystalCensus } from "./native-crystal-census.ts";

/** The missing neighbor is a real unloaded column, restored by the fake's authoritative cell control. */
function scene(rate: number, missing = false) {
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, dimension: "the_end", groundY: null,
    server: { startAge: 1_000, ticksPerSecond: rate },
    ...(missing ? { loadedColumns: [[0, 0], [-1, 0]] as const } : {}),
  });
  const spawn = (id: number) => h.entities.spawn({ id, name: "end_crystal", position: { x: id === 100 ? 15 : 4, y: 70, z: 4 } });
  const crystals = Array.from({ length: 10 }, (_, i) => spawn(100 + i));
  const controller = new AbortController(); const added = listenersAddedSince(h.bot);
  const calls: unknown[] = [], staging: unknown[] = [];
  const call: EndActionCall = async (_name, input) => {
    calls.push(input); h.entities.remove((input as { entity_id: number }).entity_id);
    return { action: "destroy_end_crystal", durationMs: 0, result: { status: "succeeded",
      combat: { outcome: "crystal_destroyed", attacks: 1, healthBefore: null, healthAfter: null, reason: null } } };
  };
  return { ...h, spawn, crystals, controller, calls, staging,
    consume: () => clearCrystals(h.bot, call, "mixed", async value => { staging.push(value); }, controller.signal),
    async clean() {
      assert.equal(clock.pendingGlobalTimers(), 0); assert.equal(clock.pendingTimers(), 0);
      for (const event of h.bot.eventNames()) assert.equal(added(String(event)), 0, String(event));
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      const before = [calls.length, staging.length]; await clock.advance(70_000);
      assert.deepEqual([calls.length, staging.length], before); assert.equal(clock.pendingGlobalTimers(), 0);
    } };
}

for (const rate of [20, 10]) {
  test(`ready census returns the current objects immediately at ${rate} tps`, async () => {
    const h = scene(rate); using _timers = h.clock.install();
    h.world.setCell(new Vec3(17, 73, 6), "iron_bars");
    const targets = await h.clock.settle(awaitNativeCrystalCensus(h.bot, h.controller.signal), 0);
    assert.equal(targets.length, 10); assert.equal(targets[0]!.entity, h.crystals[0]);
    assert.deepEqual(targets.map(target => target.caged), [true, false, false, false, false, false, false, false, false, false]);
    assert.equal(h.clock.now(), 0); assert.equal(h.bot.time.age, 1_000); await h.clean();
  });

  test(`census counts below, at and above ten before reading cages at ${rate} tps`, async () => {
    const h = scene(rate, true); using _timers = h.clock.install(); h.entities.remove(100);
    assert.equal(readNativeCrystalCensus(h.bot), null);
    h.spawn(100); assert.equal(readNativeCrystalCensus(h.bot), null);
    h.world.setCell(new Vec3(16, 70, 4), "air");
    assert.equal(readNativeCrystalCensus(h.bot)!.length, 10);
    h.spawn(110); assert.equal(readNativeCrystalCensus(h.bot), null);
    h.entities.remove(110);
    h.entities.spawn({ name: "cow", position: { x: 4, y: 70, z: 4 } });
    assert.equal(readNativeCrystalCensus(h.bot)!.length, 10); await h.clean();
  });

  test(`re-announced ID uses its new position and object at ${rate} tps`, async () => {
    const h = scene(rate); using _timers = h.clock.install(); h.entities.remove(100);
    const pending = awaitNativeCrystalCensus(h.bot, h.controller.signal);
    let replacement: typeof h.bot.entity | undefined;
    h.clock.after(40_000 / rate, () => {
      replacement = h.entities.spawn({ id: 100, name: "end_crystal", position: { x: -15, y: 80, z: 4 } });
      h.world.setCell(new Vec3(-17, 79, 2), "iron_bars");
    });
    await h.clock.advance(40_000 / rate); assert.equal(h.bot.time.age, 1_040);
    const targets = await h.clock.settle(pending, 50);
    assert.equal(targets[0]!.entity, replacement); assert.notEqual(replacement, h.crystals[0]);
    assert.equal(targets[0]!.caged, true); assert.equal(h.clock.now(), 40_000 / rate + 50); await h.clean();
  });

  for (const side of [-1, 1]) test(`cage coverage crosses the ${side < 0 ? "negative" : "positive"} column boundary at ${rate} tps`, async () => {
    const h = scene(rate, true); using _timers = h.clock.install();
    const crystal = h.crystals[0]!; crystal.position.x = side < 0 ? 1 : 15;
    // Both x=-1 and x=16 are neighbors of these centers; an explicit void is also unknown data.
    const edge = new Vec3(side < 0 ? -1 : 16, 69, 2);
    h.world.setCell(edge, "void"); h.world.setCell(crystal.position, "iron_bars");
    assert.equal(readCrystalCage(h.bot, crystal), null);
    assert.throws(() => crystalIsCaged(h.bot, crystal), /cage area is not loaded/u);
    h.world.setCell(edge, "air"); assert.equal(readCrystalCage(h.bot, crystal), true);
    h.world.setCell(crystal.position, "air"); assert.equal(readCrystalCage(h.bot, crystal), false);
    await h.clean();
  });

  test(`only the existing 5 by 5 by 5 cage volume classifies bars at ${rate} tps`, async () => {
    const h = scene(rate); using _timers = h.clock.install(); const crystal = h.crystals[0]!;
    for (const [x, y, z, want] of [[-2, -1, -2, true], [2, 3, 2, true], [-3, 0, 0, false], [3, 0, 0, false],
      [0, -2, 0, false], [0, 4, 0, false], [0, 0, -3, false], [0, 0, 3, false]] as const) {
      const cell = crystal.position.offset(x, y, z); h.world.setCell(cell, "iron_bars");
      assert.equal(readCrystalCage(h.bot, crystal), want, `${x},${y},${z}`); h.world.setCell(cell, "air");
    }
    await h.clean();
  });

  test(`unloaded cage expiry retains its cause at the +420 packet at ${rate} tps`, async () => {
    const h = scene(rate, true); using _timers = h.clock.install();
    const pending = h.consume(); const state = watch(pending);
    const rejected = assert.rejects(pending, /Native crystal census.*ticks.*cage area is not loaded: 100/u);
    await h.clock.advance(420_000 / rate); assert.equal(h.bot.time.age, 1_420); assert.equal(state.over, false);
    await h.clock.settle(rejected, 50); assert.deepEqual(h.calls, []); await h.clean();
  });

  for (const end of ["cancel-before", "cancel-during", "death", "dimension", "stopped"] as const) {
    test(`initial census ${end} issues no action and releases observation at ${rate} tps`, async () => {
      const h = scene(rate, true); using _timers = h.clock.install(); const reason = new Error("cancel census");
      if (end === "cancel-before") h.controller.abort(reason);
      if (end === "stopped") h.server.stop();
      const pending = h.consume(); const state = watch(pending); const caught = pending.catch(error => error);
      await h.clock.advance(0);
      if (end === "cancel-during") h.controller.abort(reason);
      if (end === "death") h.combat.setHealth(0);
      if (end === "dimension") {
        h.bot.game.dimension = "overworld"; h.bot.emit("game");
        h.bot.game.dimension = "the_end"; h.bot.emit("game");
      }
      if (end === "stopped") {
        await h.clock.advance(19_999); assert.equal(state.over, false); assert.equal(h.bot.time.age, 1_000);
      }
      const result = await h.clock.settle(caught, end === "stopped" ? 1 : 50);
      if (end.startsWith("cancel")) assert.equal(result, reason);
      else assert.match(String(result), new RegExp(end === "death" ? "died" : end === "dimension" ? "left the dimension" : "stalled", "u"));
      assert.deepEqual(h.calls, []); assert.deepEqual(h.staging, []);
      // The shared fake starts its measured new life after death; let that server-owned cleanup finish.
      if (end === "death") await h.clock.settle(new Promise<void>(resolve => h.bot.once("physicsTick", resolve)), 2_000);
      await h.clean();
    });
  }

  test(`cancelled initial census leaves the next ready sequence free at ${rate} tps`, async () => {
    const h = scene(rate, true); using _timers = h.clock.install();
    const rejected = assert.rejects(h.consume(), /cancel first census/u);
    h.controller.abort(new Error("cancel first census")); await rejected;
    h.world.setCell(new Vec3(16, 70, 4), "air");
    const inputs: unknown[] = [];
    await clearCrystals(h.bot, async (_name, input) => {
      inputs.push(input); h.entities.remove((input as { entity_id: number }).entity_id);
      return { action: "destroy_end_crystal", durationMs: 0, result: { status: "succeeded",
        combat: { outcome: "crystal_destroyed", attacks: 1, healthBefore: null, healthAfter: null, reason: null } } };
    }, "bow");
    assert.deepEqual(inputs[0], { entity_id: 100, weapon: "bow", approach: "staircase" });
    assert.equal(inputs.length, 10); assert.deepEqual(h.calls, []); await h.clean();
  });
}

for (const rate of [20, 10]) for (const missing of [true, false]) {
  test(`initial crystal consumption waits for ${missing ? "neighbor cage data" : "a removed crystal to return"} at ${rate} tps`, async () => {
    const h = scene(rate, missing); using _timers = h.clock.install();
    if (!missing) h.entities.remove(100);
    const pending = h.consume(); const caught = pending.catch(error => error); const state = watch(pending);
    h.clock.after(40_000 / rate, () => {
      if (missing) h.world.setCell(new Vec3(16, 70, 4), "iron_bars");
      else h.spawn(100);
    });
    await h.clock.advance(40_000 / rate);
    assert.equal(h.bot.time.age, 1_040);
    assert.equal(state.over, false, `must remain pending until current readiness; got ${String(await Promise.race([caught, Promise.resolve("pending")]))}`);
    assert.deepEqual(h.calls, []); assert.deepEqual(h.staging, []);
    await h.clock.settle(pending, 50);
    assert.deepEqual(h.calls[0], { entity_id: missing ? 101 : 100, weapon: "bow", approach: "staircase" });
    assert.deepEqual(h.calls.at(-1), { entity_id: missing ? 100 : 109, weapon: missing ? "melee" : "bow", approach: "staircase" });
    assert.equal(h.staging.length, 10); await h.clean();
  });
}
