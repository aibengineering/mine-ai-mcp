// Crystal scheduling preserves outstanding work and retries only changed named cloud observations.
import assert from "node:assert/strict";
import test from "node:test";
import { waitForWorldAge } from "../../src/world/world-age.ts";
import { Vec3 } from "vec3";
import { endCombatActionResult } from "../../src/actions/end-combat-result.ts";
import { createFakeBot, createFakeClock, itemOf, listenersAddedSince } from "../../src/test-support/fake-bot/index.ts";
import { clearCrystals, type EndActionCall } from "./ender-dragon.ts";
import { destroyEndCrystalResultSchema } from "../../src/actions/destroy-end-crystal/contract.ts";
import { createMinecraftRuntime } from "../../src/runtime/minecraft-runtime.ts";
import { createMovements } from "../../src/navigation/index.ts";
import { columnRevision } from "../../src/world/column-changes.ts";

const refusal = '[CRYSTAL_STAIRCASE_INCOMPLETE] 26 cells remain; refused at {"x":-31,"y":63,"z":-22}: no path found after 2 ms compute; visited 132 nodes, generated 162; closest node was -32,63,-27; tried again when the clouds near the build, its cells or the bot\'s feet change. Dragon breath #433 at -27.3, 63.0, -20.4 (radius 7.0) meets the staircase\'s work box. Inspect or clear the blocked way to the named cell, or choose a different approach.';
/** Retain t00797's action receipt without inventing a bot or native pathfinding answer. */
function receipt(error?: string, blockingCloudIds: number[] | null = [433]): Awaited<ReturnType<EndActionCall>> {
  return { action: "destroy_end_crystal", durationMs: 0, result: { ...endCombatActionResult({ outcome: error ? "stopped" : "crystal_destroyed",
    reason: error ?? null, attacks: error ? 0 : 1, healthBefore: null, healthAfter: null }),
    ...(error && blockingCloudIds ? { blockingCloudIds } : {}) } };
}
/** The pre-existing call-gap override isolates ordering; cloud packets match crystal-staircase-routes.test.ts. */
function scene(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, dimension: "the_end", server: { startAge: 1_000, ticksPerSecond: rate }, overrides: { waitForTicks: async () => {} } });
  const crystals = Array.from({ length: 10 }, (_, i) => h.entities.spawn({ id: 100 + i, name: "end_crystal", position: { x: i * 10, y: 70 + i, z: 0 } }));
  const cloud = (id = 433, x = 1.01, y = 2.01, z = 3.01, radius = 7) => {
    const keys = h.bot.registry.entitiesByName.area_effect_cloud!.metadataKeys!;
    const metadata: unknown[] = [];
    metadata[keys.indexOf("particle")] = { type: "dragon_breath" }; metadata[keys.indexOf("radius")] = radius;
    const observed = h.bot.entities[id];
    if (!observed) h.entities.spawn({ id, name: "area_effect_cloud", position: { x, y, z }, metadata });
    else { observed.position.set(x, y, z); Object.assign(observed.metadata, metadata); h.bot.emit("entityUpdate", observed); }
  };
  cloud();
  const seen: number[] = [], destroyed: number[] = [];
  createMovements(h.bot); // Establish movement-policy.ts's per-bot break cache before measuring call-scoped listeners.
  columnRevision(h.bot); // Cave observation shares this bot-lifetime cache (2026-12-03 join).
  const added = listenersAddedSince(h.bot);
  const call = (respond: (id: number) => ReturnType<EndActionCall>): EndActionCall => async (_name, input, admit) => {
    admit?.();
    const id = (input as { entity_id: number }).entity_id; seen.push(id); return await respond(id);
  };
  const destroy = (id: number) => { destroyed.push(id); h.entities.remove(id); return receipt(); };
  return { ...h, cloud, seen, destroyed, crystals, call, destroy, clean() {
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
    for (const event of h.bot.eventNames()) assert.equal(added(String(event)), 0, String(event));
  } };
}

for (const rate of [20, 10]) {
  test(`sparse named cloud remains deferred through radius arrival and growth at ${rate} tps`, async () => {
    const h = scene(rate); using _timers = h.clock.install();
    const cloud = h.bot.entities[433]!;
    const radiusKey = h.bot.registry.entitiesByName.area_effect_cloud!.metadataKeys!.indexOf("radius");
    delete cloud.metadata[radiusKey];
    const pending = clearCrystals(h.bot, h.call(async id => {
      if (id === 100 && h.seen.length === 1) return receipt(refusal);
      return h.destroy(id);
    }), "melee", undefined, undefined, "staircase", 1240);
    await h.clock.advance(2_000);
    assert.equal(h.seen.length, 10);
    for (const radius of [3, 3.1]) {
      Reflect.set(cloud.metadata, radiusKey, radius);
      await h.clock.advance(2_000);
      assert.equal(h.seen.length, 10, "radius arrival and growth cannot reopen unchanged deferred work");
    }
    h.entities.remove(433);
    await h.clock.settle(pending, 2_000);
    assert.deepEqual(h.seen, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 100]);
    h.clean();
  });
  test(`cloud window is finite and never renewed by retries at ${rate} tps`, async () => {
    for (const longAction of [false, true]) {
      const h = scene(rate); using _timers = h.clock.install(); let admittedSignal: AbortSignal | undefined;
      const stop = new AbortController();
      const pending = clearCrystals(h.bot, h.call(async id => {
        if (id !== 109) return h.destroy(id);
        if (h.seen.length === 11) {
          admittedSignal = stop.signal;
          await new Promise<void>(resolve => h.clock.after((longAction ? 100_000 : 40_000) / rate, resolve));
          assert.equal(stop.signal.aborted, false, "window expiration must not interrupt an active action");
        }
        return receipt(refusal + ` receipt ${h.seen.length}`);
      }), "melee", undefined, stop.signal, "staircase", 60);
      const caught = pending.catch(error => error);
      await h.clock.advance(40_000 / rate); h.cloud(433, 2);
      const error = await h.clock.settle(caught, 120_000 / rate + 100);
      assert.match(String(error), /observation ended.*ticks/su);
      assert.ok(String(error).includes("receipt 11")); assert.equal(h.seen.length, 11);
      assert.ok(h.bot.time.age <= (longAction ? 1_160 : 1_100), "no renewed window after the latest receipt");
      assert.equal(admittedSignal, stop.signal); h.clean();
    }
  });
  test(`cloud observation exits preserve receipts and release the next navigation at ${rate} tps`, async () => {
    for (const end of ["expiry", "stopped", "cancel", "death", "dimension", "missing"] as const) {
      const h = scene(rate); using _timers = h.clock.install(); const stop = new AbortController();
      const ready = Promise.withResolvers<void>();
      const pending = clearCrystals(h.bot, h.call(async id => {
        if (id !== 109) return h.destroy(id);
        ready.resolve(); return receipt(refusal);
      }),
        "melee", undefined, stop.signal, "staircase", end === "stopped" ? 1240 : 60);
      const caught = pending.catch(error => error); await h.clock.settle(ready.promise, 100); h.bot.physicsEnabled = false;
      const respawn = end === "death" ? new Promise<void>(resolve => h.bot.once("spawn", resolve)) : undefined;
      const physicsReady = end === "death" ? new Promise<void>(resolve => h.bot.once("forcedMove", resolve)) : undefined;
      if (end === "stopped") h.server.stop();
      if (end === "cancel") stop.abort(new Error("cancel cloud observation"));
      if (end === "death") h.combat.setHealth(0);
      if (end === "dimension") h.bot.game.dimension = "overworld";
      if (end === "missing") h.entities.remove(109);
      const error = await h.clock.settle(caught, end === "stopped" ? 30_100 : 80_000 / rate + 100);
      assert.match(String(error), end === "expiry" ? /observation ended.*ticks/su : end === "stopped" ? /observation ended.*stalled/su :
        end === "cancel" ? /cancel cloud observation/u : end === "death" ? /died/u : end === "dimension" ? /left the End/u : /missing without observed/u);
      assert.equal(h.seen.length, 10);
      if (respawn) {
        await h.clock.settle(respawn, 1_000);
        await h.clock.settle(waitForWorldAge(h.bot, Infinity, { wallMs: 1_000, until: () => h.bot.health === 20 }), 1_000);
        await h.clock.settle(physicsReady!, 2_000);
      }
      h.clean();
      h.bot.health = 20; h.bot.game.dimension = "the_end"; h.bot.physicsEnabled = true;
      h.bot.setMaxListeners(50);
      const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" },
        identity: { worldId: "cloud-next", scope: { kind: "bot", botId: h.bot.username } } } });
      const p = h.bot.entity.position.floored();
      try {
        const action = runtime.actions.find(a => a.name === "navigate"); assert.ok(action);
        const result = await h.clock.settle(runtime.run(action, { x: p.x, y: p.y, z: p.z, range: 1 }), 10_000);
        assert.equal(result.result.status, "succeeded", `${end}: ${JSON.stringify(result.result)}`);
      } finally { await runtime.close(); }
      const before = h.seen.length;
      await h.clock.advance(200_000, 1_000); assert.equal(h.seen.length, before); h.clean();
    }
  });
}

for (const rate of [20, 10]) test(`revoked admission preserves its staging callback and last receipt at ${rate} tps`, async () => {
  const h = scene(rate); using _timers = h.clock.install(); let staged = 0, revoked = false;
  const pending = clearCrystals(h.bot, async (_name, input, admit) => {
    const id = (input as { entity_id: number }).entity_id;
    if (admit && !revoked) {
      revoked = true; h.cloud(); h.clock.after(40_000 / rate, () => h.cloud(433, 3));
    }
    admit?.(); h.seen.push(id);
    if (h.seen.length === 1) return receipt(refusal);
    if (id === 109) h.cloud(433, 2);
    return h.destroy(id);
  }, "melee", async () => { staged++; }, undefined, "staircase", 1240);
  await h.clock.settle(pending, 50_000 / rate + 100);
  assert.equal(staged, 11, "revocation earns no extra staging callback");
  assert.equal(h.seen.length, 11); h.clean();
});

for (const rate of [20, 10]) test(`changed refusals cannot renew a stopped cloud clock at ${rate} tps`, async () => {
  const h = scene(rate); using _timers = h.clock.install(); h.server.stop(); h.bot.physicsEnabled = false;
  const pending = clearCrystals(h.bot, h.call(async id => id === 109 ? receipt(refusal) : h.destroy(id)),
    "melee", undefined, undefined, "staircase", 1240);
  const caught = pending.catch(error => error);
  const stopChanges = h.clock.every(() => h.cloud(433, h.bot.entities[433]!.position.x + 1), 5_000);
  try {
    const error = await h.clock.settle(caught, 30_050);
    assert.match(String(error), /observation ended.*stalled/su);
    assert.equal(h.bot.time.age, 1_000); assert.equal(h.clock.now(), 30_000);
    assert.ok(h.seen.length > 10, "changed refusals exercise repeated observation entries");
  } finally { stopChanges(); }
  h.clean();
});

test("cloud observation rejects invalid tick budgets before any work", async () => {
  {
  const h = scene(20); using _timers = h.clock.install();
  for (const ticks of [-1, 0.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(Reflect.apply(clearCrystals, undefined, [h.bot, h.call(async id => h.destroy(id)), "melee", undefined, undefined, "staircase", ticks]), /nonnegative safe integer/u);
  assert.deepEqual(h.seen, []); h.clean();
  }
  for (const ticks of [0, Number.MAX_SAFE_INTEGER]) {
    const ready = scene(20); using _timers = ready.clock.install();
    await clearCrystals(ready.bot, async (_name, input) => {
      assert.equal(ready.clock.pendingGlobalTimers(), 0, "eligible work must not start a cloud window");
      return ready.destroy((input as { entity_id: number }).entity_id);
    }, "melee", undefined, undefined, "staircase", ticks);
    assert.equal(ready.destroyed.length, 10); ready.clean();
  }
});
for (const rate of [20, 10]) test(`cloud refusal chooses another remaining crystal at ${rate} tps`, async () => {
  const h = scene(rate); using _timers = h.clock.install();
  await clearCrystals(h.bot, h.call(async id => {
    if (h.seen.length === 1) return receipt(refusal);
    if (h.bot.entities[433]) h.entities.remove(433); return h.destroy(id);
  }), "melee");
  assert.deepEqual(h.seen, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 100]);
  assert.deepEqual(h.destroyed, [101, 102, 103, 104, 105, 106, 107, 108, 109, 100]);
  assert.equal(Object.values(h.bot.entities).filter(e => e.isValid && e.name === "end_crystal").length, 0); h.clean();
});

test("crystal refusals validate cloud IDs as optional nonempty nonnegative integers", () => {
  assert.deepEqual(destroyEndCrystalResultSchema.parse(receipt("reworded refusal", [0, 9, 433]).result).blockingCloudIds, [0, 9, 433]);
  assert.equal(destroyEndCrystalResultSchema.parse(receipt(refusal, null).result).blockingCloudIds, undefined);
  for (const blockingCloudIds of [[], [-1], [1.5], ["433"], [NaN], [Infinity]])
    assert.equal(destroyEndCrystalResultSchema.safeParse({ ...receipt(refusal).result, blockingCloudIds }).success, false);
});

for (const rate of [20, 10]) {
  test(`last named refusal observes removal after forty server ticks at ${rate} tps`, async () => {
    const h = scene(rate); using _timers = h.clock.install(); let callbacks = 0;
    const pending = Reflect.apply(clearCrystals, undefined, [h.bot, h.call(async id =>
      id === 109 && h.bot.entities[433] ? receipt(refusal) : h.destroy(id)), "melee",
    async () => { callbacks++; }, undefined, "staircase", 1240]);
    const caught = pending.catch((error: unknown) => error);
    await h.clock.advance(40_000 / rate);
    assert.equal(h.bot.time.age, 1_040);
    assert.deepEqual(h.seen, h.crystals.map(c => c.id));
    h.entities.remove(433);
    assert.equal(await h.clock.settle(caught, 50), undefined, "named removal must resume the outstanding crystal instead of retaining the immediate all-blocked error");
    assert.deepEqual(h.seen, [...h.crystals.map(c => c.id), 109]);
    assert.equal(callbacks, 11); assert.equal(h.destroyed.length, 10); h.clean();
  });
  for (const all of [true, false]) test(`stable blocked work fails with every retained receipt (${all}, ${rate} tps)`, async () => {
    const h = scene(rate); using _timers = h.clock.install(); h.server.stop();
    await assert.rejects(clearCrystals(h.bot, h.call(async id => {
      assert.ok(h.seen.length <= 10, "unchanged cloud must never be retried");
      return all || id === 109 ? receipt(refusal + ` target ${id}`) : h.destroy(id);
    }), "melee"), error => {
      for (const id of all ? h.crystals.map(c => c.id) : [109]) {
        assert.ok(String(error).includes(`target ${id}`)); assert.ok(String(error).includes(`\"x\":${(id - 100) * 10}`));
      }
      return true;
    });
    assert.equal(h.seen.length, 10); assert.equal(h.destroyed.length, all ? 0 : 9); assert.equal(h.bot.time.age, 1_000); h.clean();
  });
  test(`named geometry boundaries admit only changed observations at ${rate} tps`, async () => {
    for (const [axis, end, retry] of [["x", 1.04, false], ["x", 1.06, true], ["y", 2.04, false], ["y", 2.06, true],
    ["z", 3.04, false], ["z", 3.06, true], ["radius", 3.1, false], ["radius", 5, true],
    ["missing", 0, false], ["remove", 0, true], ["unrelated", 0, false]] as const) {
      const h = scene(rate); using _timers = h.clock.install();
      if (retry && axis !== "radius" && axis !== "remove") h.cloud(433, axis === "x" ? 1.04 : 1.01, axis === "y" ? 2.04 : 2.01, axis === "z" ? 3.04 : 3.01);
      if (axis === "radius") h.cloud(433, 1.01, 2.01, 3.01, 3);
      if (axis === "missing") h.entities.remove(433);
      await assert.rejects(clearCrystals(h.bot, h.call(async id => {
        assert.ok(h.seen.length <= 11, "a renewed refusal needs a new named observation");
        if (id === 100) return receipt(refusal);
        if (id === 101) {
          if (axis === "remove") h.entities.remove(433);
          else if (axis !== "missing") h.cloud(433, axis === "x" ? end : 1.01, axis === "y" ? end : 2.01,
            axis === "z" ? end : 3.01, axis === "radius" ? end : 7);
          h.cloud(999); h.bot.entity.position.x++; h.world.setCell(new Vec3(0, 63, 0), "stone");
          h.inventory.updateSlot(9, itemOf(h.bot.registry, "end_stone", 64));
          h.entities.spawn({ name: "ender_dragon", position: { x: 50, y: 90, z: 50 } });
          await h.clock.advance(2_000); // State input: world-age packets cannot reopen an unchanged named stamp.
        }
        return h.destroy(id);
      }), "melee"), /433/u);
      assert.deepEqual(h.seen, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, ...(retry ? [100] : [])], `${axis}=${end}`); h.clean();
    }
  });
  test(`two named blockers keep FIFO fairness, missing and reappearing observations at ${rate} tps`, async () => {
    const h = scene(rate); using _timers = h.clock.install(); h.cloud(9);
    const error = refusal + " Dragon breath #9 at 1.0, 2.0, 3.0 (radius 7.0) meets the staircase's work box.";
    await assert.rejects(clearCrystals(h.bot, h.call(async id => {
      assert.ok(h.seen.length <= 15, "stable missing observations cannot reopen");
      if (id > 102) { if (id === 109) h.cloud(433, 2); return h.destroy(id); }
      if (h.seen.length === 11) h.entities.remove(9);
      if (h.seen.length === 12) { h.cloud(9); h.cloud(433, 3); }
      return receipt(`${error} receipt ${h.seen.length}`, [9, 433]);
    }), "melee"), /433/u);
    assert.deepEqual(h.seen, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 100, 101, 102, 100]); h.clean();
  });
  test(`original successful methods preserve request order at ${rate} tps`, async () => {
    for (const strategy of ["melee", "mixed", "bow"] as const) for (const approach of ["staircase", "pillar"] as const) {
      const h = scene(rate); using _timers = h.clock.install(); h.world.setCell(new Vec3(2, 70, 0), "iron_bars");
      const calls: unknown[] = [];
      await clearCrystals(h.bot, async (_name, input) => {
        calls.push(input); return h.destroy((input as { entity_id: number }).entity_id);
      }, strategy, undefined, undefined, approach);
      const ids = strategy === "mixed" ? [101, 102, 103, 104, 105, 106, 107, 108, 109, 100] : h.crystals.map(c => c.id);
      assert.deepEqual(calls, ids.map(id => ({ entity_id: id,
        weapon: strategy === "mixed" ? id === 100 ? "melee" : "bow" : strategy, approach }))); h.clean();
    }
  });
  test(`nonqualifying refusals stop at the original receipt at ${rate} tps`, async () => {
    for (const [strategy, approach, error, ids] of [["bow", "staircase", refusal, [433]], ["melee", "pillar", refusal, [433]],
      ["melee", "staircase", "no path", null], ["melee", "staircase", refusal, null]] as const) {
      const h = scene(rate); using _timers = h.clock.install();
      await assert.rejects(clearCrystals(h.bot, h.call(async id => h.seen.length === 1 ? receipt(error, ids ? [...ids] : null) : h.destroy(id)), strategy,
        undefined, undefined, approach), cause => String(cause).includes(error));
      assert.deepEqual(h.seen, [100]); assert.deepEqual(h.destroyed, []); h.clean();
    }
  });
  test(`shortfall no-gain survives deferral; each visit stages once at ${rate} tps`, async () => {
    const h = scene(rate); using _timers = h.clock.install(); const callbacks: unknown[] = [];
    const shortfall = "[CRYSTAL_STAIRCASE_SHORTFALL] Tower: 70 end_stone blocks still needed; carrying 64.";
    await assert.rejects(clearCrystals(h.bot, h.call(async id => {
      assert.ok(h.seen.length <= 12); if (id !== 100) { if (h.bot.entities[433]) h.entities.remove(433); return h.destroy(id); }
      return h.seen.length === 2 ? receipt(refusal) : receipt(shortfall, null);
    }), "melee", async value => { callbacks.push(value); }), error => String(error).includes(shortfall));
    assert.deepEqual(h.seen, [100, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 100]);
    assert.deepEqual(callbacks, [null, { name: "end_stone", needed: 70, carried: 64 }, ...Array(10).fill(null)]); h.clean();
  });
  test(`abort and missing deferred entity stop selection at ${rate} tps`, async () => {
    for (const end of ["abort", "callback", "missing", "missing-callback"] as const) {
      const h = scene(rate); using _timers = h.clock.install(); const stop = new AbortController(); let visits = 0;
      await assert.rejects(clearCrystals(h.bot, h.call(async id => {
        assert.ok(h.seen.length <= 10);
        if (id === 100) { if (end === "abort") stop.abort(new Error("cancel selection")); return receipt(refusal); }
        if (h.bot.entities[433]) h.entities.remove(433); if (end === "missing" && h.bot.entities[100]) h.entities.remove(100); return h.destroy(id);
      }), "melee", async () => {
        if (++visits === 2 && end === "callback") stop.abort(new Error("cancel callback"));
        if (visits === 11 && end === "missing-callback") h.entities.remove(100);
      }, stop.signal), end.startsWith("missing") ? /100.*(missing|observ)/u : /cancel/u);
      assert.equal(h.seen.length, end.startsWith("missing") ? 10 : 1); h.clean();
    }
  });
}
