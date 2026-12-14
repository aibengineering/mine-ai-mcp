import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../src/test-support/fake-bot/index.ts";
import { watch } from "../../src/test-support/pending.ts";
import { interruptedEndCombatResult } from "../../src/actions/end-combat-result.ts";
import { BodyAbort } from "../../src/session/abort.ts";
import { clearCrystals, fightPerches, parseShortfall, prepare, type EndActionCall } from "./ender-dragon.ts";
import type { MineAiScenarioContext } from "./scenario-client.ts";
import { Vec3 } from "vec3";
import { createDestroyEndCrystalAction } from "../../src/actions/destroy-end-crystal/index.ts";
import { endCombatActionResult } from "../../src/actions/end-combat-result.ts";
import { createNavigationRuntime } from "../../src/navigation/index.ts";
import { createTestCombatController } from "../../src/test-support/combat.ts";
import { fixtureCell } from "../../src/test-support/crystal-shelter-scene.ts";
import tower from "../../src/survival/positioning/combat/first-entry-64510673-tower.fixture.json" with { type: "json" };

for (const rate of [20, 10]) test(`a real staircase refusal reaches crystal deferral and the next call at ${rate} tps`, async () => {
  const h = createFakeBot({
    cells: Object.fromEntries(Object.entries(tower.cells).map(([key, state]) => [key, fixtureCell(state)])),
    position: new Vec3(tower.position.x, tower.position.y, tower.position.z), dimension: "the_end", groundY: null,
    carried: { end_stone: 64, stone_pickaxe: 1, iron_sword: 1 }, simulatePhysics: true,
    clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
  });
  using _timers = h.clock.install();
  const crystal = h.entities.spawn({ id: 100, name: "end_crystal", position: tower.crystal });
  // The retained route fixture's cloud is outside the player's body but covers the first tread.
  // Its packet/geometry control is crystal-staircase-routes.test.ts, "the receipt names each cloud".
  h.entities.spawn({ id: 51, name: "area_effect_cloud", position: { x: -45.5, y: 80, z: -2.5 },
    metadata: { 8: 7, 10: { type: "dragon_breath" } } });
  await using navigation = createNavigationRuntime(h.bot);
  const action = createDestroyEndCrystalAction(h.bot, createTestCombatController(h.bot, navigation));
  const lifetime = new AbortController();
  try {
    const execute = action.begin(action.parse({ entity_id: crystal.id, weapon: "melee" }), lifetime.signal, () => {});
    const result = await h.clock.settle(execute({ signal: lifetime.signal }), 45_000);
    assert.equal(result.status, "failed");
    assert.deepEqual(result.blockingCloudIds, [51]);
    const refusal = action.outputSchema.parse({ action: action.name, durationMs: 0, result });
    for (let i = 1; i < 10; i++) h.entities.spawn({ id: 100 + i, name: "end_crystal",
      position: { x: tower.crystal.x + i * 10, y: tower.crystal.y, z: tower.crystal.z } });
    const calls: number[] = [];
    await h.clock.settle(clearCrystals(h.bot, async (_name, input) => {
      const { entity_id } = input as { entity_id: number }; calls.push(entity_id);
      if (calls.length === 1) return refusal;
      if (h.bot.entities[51]) h.entities.remove(51);
      h.entities.remove(entity_id);
      return { action: action.name, durationMs: 0, result: endCombatActionResult({ outcome: "crystal_destroyed",
        reason: null, attacks: 1, healthBefore: null, healthAfter: null }) };
    }, "melee"), 10_000);
    assert.deepEqual(calls, [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 100]);
    assert.equal(navigation.active, false);
  } finally { lifetime.abort(); }
});

/** Preparation never uses navigation or pathfinder telemetry. Entity answers use the shared spawn/remove handlers. */
function crystalPreparation(rate: number, phase: "crystals" | "perch" | "full") {
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, server: { startAge: 1_000, ticksPerSecond: rate }, overrides: {
    chat: () => {},
    // Mineflayer blocks.js:70-94 returns once its surrounding columns are loaded; this fixture starts loaded.
    waitForChunksToLoad: async () => {},
  } });
  const controller = new AbortController();
  const commands: string[] = [];
  h.bot.chat = message => { commands.push(message); };
  const context: MineAiScenarioContext = {
    bot: h.bot, signal: controller.signal, log() {}, progress() {},
    scenario: scenarioDefinitionSchema.parse({ params: { phase }, goal: { kind: "completion" } }),
    get navigation(): never { throw new Error("preparation does not navigate"); },
    get pathfinder(): never { throw new Error("preparation does not read telemetry"); },
  };
  const added = listenersAddedSince(h.bot);
  const spawn = () => {
    for (let i = 0; i < 10; i++) h.entities.spawn({ id: 100 + i, name: "end_crystal", position: { x: i * 10, y: 70, z: 0 } });
  };
  if (phase === "perch") spawn();
  return { ...h, controller, context, commands, spawn, remove() {
    for (let i = 0; i < 10; i++) h.entities.remove(100 + i);
  }, async assertClean() {
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(clock.pendingTimers(), 0);
    for (const event of h.bot.eventNames()) assert.equal(added(String(event)), 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await clock.advance(70_000);
    assert.equal(clock.pendingGlobalTimers(), 0);
  } };
}

/** Consume crystals through the real sequence; action receipts remove only the chosen entity. */
function consume(h: ReturnType<typeof crystalPreparation>) {
  return clearCrystals(h.bot, async (_name, input) => {
    h.entities.remove((input as { entity_id: number }).entity_id);
    return output("crystal_destroyed");
  }, "mixed", undefined, h.controller.signal);
}

for (const rate of [20, 10]) {
  for (const [phase, answerTicks, deadlineTicks] of [["crystals", 300, 420], ["perch", 80, 120]] as const) {
    test(`${phase === "crystals" ? "initial crystal consumption" : "perch preparation"} accepts its answer at +${answerTicks} server ticks at ${rate} tps`, async () => {
      const h = crystalPreparation(rate, phase);
      using _timers = h.clock.install();
      const pending = phase === "crystals" ? consume(h) : prepare(h.context);
      const state = watch(pending);
      await h.clock.advance(answerTicks * 1_000 / rate);
      assert.equal(h.bot.time.age, 1_000 + answerTicks);
      assert.equal(state.over, false);
      if (phase === "crystals") h.spawn();
      else h.remove();
      await h.clock.settle(pending, 50);
      assert.equal(h.clock.now(), answerTicks * 1_000 / rate + 50);
      await h.assertClean();
    });

    test(`${phase === "crystals" ? "initial crystal consumption" : "perch preparation"} rejects a missing answer after +${deadlineTicks} at ${rate} tps`, async () => {
      const h = crystalPreparation(rate, phase);
      using _timers = h.clock.install();
      const pending = phase === "crystals" ? consume(h) : prepare(h.context);
      const rejected = assert.rejects(pending, phase === "crystals" ? /Native crystal census.*ticks.*found 0/u : /Zero-crystal setup.*ticks/u);
      const state = watch(pending);
      await h.clock.advance(deadlineTicks * 1_000 / rate);
      assert.equal(h.bot.time.age, 1_000 + deadlineTicks);
      assert.equal(state.over, false);
      await h.clock.settle(rejected, 50);
      assert.equal(h.clock.now(), deadlineTicks * 1_000 / rate + 50);
      await h.assertClean();
    });
  }
}

for (const end of ["stopped", "cancelled"] as const) {
  test(`perch preparation releases its wait when ${end}`, async () => {
    const h = crystalPreparation(10, "perch");
    using _timers = h.clock.install();
    if (end === "stopped") h.server.stop();
    const pending = prepare(h.context);
    const reason = new Error("scenario cancelled");
    const rejected = assert.rejects(pending, end === "cancelled" ? error => error === reason : /Zero-crystal setup.*wall/u);
    await h.clock.advance(0);
    if (end === "cancelled") h.controller.abort(reason);
    await h.clock.settle(rejected, end === "cancelled" ? 0 : 18_000);
    assert.equal(h.bot.time.age, 1_000);
    await h.assertClean();
  });
}

for (const rate of [20, 10]) {
  for (const phase of ["crystals", "full"] as const) test(`${phase} preparation leaves the census budget to consumption at ${rate} tps`, async () => {
    const h = crystalPreparation(rate, phase); using _timers = h.clock.install();
    await h.clock.settle(prepare(h.context), 0);
    assert.deepEqual(h.commands, []); assert.equal(h.bot.time.age, 1_000);
    await h.assertClean();
  });
  for (const end of ["answer", "expiry", "cancelled", "stopped"] as const) test(`perch initial census ${end} preserves its own budget at ${rate} tps`, async () => {
    const h = crystalPreparation(rate, "perch"); using _timers = h.clock.install(); h.remove();
    if (end === "stopped") h.server.stop();
    const pending = prepare(h.context); const state = watch(pending);
    const caught = pending.catch(error => error);
    await h.clock.advance(40_000 / rate);
    assert.equal(state.over, false); assert.deepEqual(h.commands, []);
    if (end === "answer") {
      assert.equal(h.bot.time.age, 1_040); h.spawn();
      await h.clock.advance(50);
      assert.deepEqual(h.commands, ["/execute in minecraft:the_end run kill @e[type=end_crystal]"]);
      assert.equal(state.over, false); h.remove(); await h.clock.settle(pending, 50);
    } else {
      if (end === "cancelled") h.controller.abort(new Error("cancel initial census"));
      const result = await h.clock.settle(caught, end === "stopped" ? 20_000 : 420_000 / rate);
      assert.match(String(result), end === "cancelled" ? /cancel initial census/u : new RegExp(`native crystals.*${end === "stopped" ? "stalled" : "ticks"}`, "u"));
      assert.deepEqual(h.commands, []);
    }
    await h.assertClean();
  });
}

function output(outcome: string, status: "succeeded" | "failed" = "succeeded", reason: string | null = null) {
  return { action: "end_test", durationMs: 0, result: { status, ...(status === "failed" ? { error: reason ?? "missed" } : {}),
    combat: { outcome, attacks: 0, healthBefore: null, healthAfter: null, reason } } } as Awaited<ReturnType<EndActionCall>>;
}

const shortfallText = '[CRYSTAL_STAIRCASE_SHORTFALL] Tower at (1, 70, 2): 70 end_stone blocks still needed; carrying 64. Gather at least 6 more end_stone and retry this crystal. Existing staircase blocks will be reused. Alternatively, approach "pillar" scaffolds straight up beside the tower with about 20 carried scaffold blocks.';

test("the crystal refill reads the requested total and material from the staircase receipt alone", () => {
  assert.deepEqual(parseShortfall(shortfallText), { name: "end_stone", needed: 70, carried: 64 });
  assert.equal(parseShortfall(shortfallText.replace("CRYSTAL_STAIRCASE_SHORTFALL", "PERCH_PASSAGE_CLOUDED")), null);
});

test("crystal shortfall fails on the same refusal after a refill gained nothing", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, entities } = createFakeBot({ clock, carried: { end_stone: 64 } });
  const towers = Array.from({ length: 10 }, (_, i) => entities.spawn({ name: "end_crystal", position: { x: i * 5, y: 70, z: 0 } }));
  const refills: unknown[] = [];
  let attempts = 0;
  const call: EndActionCall = async (_name, input) => {
    assert.equal((input as { entity_id: number }).entity_id, towers[0]!.id);
    assert.ok(++attempts <= 2, "the same shortfall reached a third action call");
    return output("stopped", "failed", shortfallText);
  };
  const pending = clearCrystals(bot, call, "melee", async shortfall => {
    refills.push(shortfall);
  });
  await clock.settle(assert.rejects(pending, error => error instanceof Error && error.message === shortfallText), 10_000);
  assert.equal(attempts, 2);
  assert.deepEqual(refills, [null, { name: "end_stone", needed: 70, carried: 64 }]);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const strategy of ["mixed", "bow", "melee"] as const) {
  test(`crystal sequence ${strategy} classifies cages, preserves explicit methods and retries a missed shot`, async () => {
    // Crystal ids 1..10 as in the assertions: id 1 replaces the fake's own entities[1] entry, as the old fixture's did (bot.entity stays the bot).
    const { bot } = createFakeBot({
      cells: { "2,70,0": "iron_bars", "12,71,0": "iron_bars" },
      groundY: null,
      entities: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, { name: "end_crystal", position: { x: i * 10, y: 70 + i, z: 0 } }])),
    });
    const calls: Array<{ entity_id: number; weapon: string }> = [];
    let missed = false, prepared = 0;
    const call: EndActionCall = async (name, input) => {
      assert.equal(name, "destroy_end_crystal");
      const shot = input as { entity_id: number; weapon: string };
      calls.push(shot);
      if (shot.weapon === "bow" && !missed) { missed = true; return output("shot_missed", "failed"); }
      bot.entities[shot.entity_id]!.isValid = false;
      return output("crystal_destroyed");
    };
    await clearCrystals(bot, call, strategy, async () => { prepared++; });
    const ids = [...new Set(calls.map(c => c.entity_id))];
    assert.deepEqual(ids, strategy === "mixed" ? [3, 4, 5, 6, 7, 8, 9, 10, 1, 2] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(prepared, 10);
    assert.equal(calls.length, strategy === "melee" ? 10 : 11);
    for (const call of calls) assert.equal(call.weapon, strategy === "mixed" ? (call.entity_id <= 2 ? "melee" : "bow") : strategy);
  });
}

test("shared perch caller attacks an early landing, resumes unfinished preparation, then reuses readiness", async () => {
  const metadata = { 9: 200, 16: 0 };
  const { bot } = createFakeBot({ dimension: "the_end", entities: { 42: { name: "ender_dragon", position: { x: 0, y: 70, z: 0 }, metadata } } });
  const calls: string[] = [];
  let preparations = 0, attacks = 0;
  const call: EndActionCall = async (name, input) => {
    calls.push(name);
    assert.deepEqual(input, { entity_id: 42 });
    if (name === "prepare_dragon_perch") return output(++preparations === 1 ? "perch_approaching" : "perch_ready");
    metadata[9] = ++attacks === 3 ? 0 : 200 - attacks * 56;
    return output(attacks === 3 ? "dragon_died" : "perch_ended");
  };
  await fightPerches(bot, call, new AbortController().signal);
  assert.deepEqual(calls, ["prepare_dragon_perch", "attack_dragon_perch", "prepare_dragon_perch", "attack_dragon_perch", "attack_dragon_perch"]);
});

for (const rate of [20, 10]) {
  for (const when of ["before", "between"] as const) test(`missing pending crystal fails unconfirmed rather than waiting (${when}, ${rate} tps)`, async () => {
    const h = crystalPreparation(rate, "perch"); using _timers = h.clock.install();
    let calls = 0;
    const pending = clearCrystals(h.bot, async () => {
      calls++; h.entities.remove(100); return output("shot_missed", "failed", "unconfirmed");
    }, "bow", async () => { if (when === "before") h.entities.remove(100); }, h.controller.signal);
    const state = watch(pending); const caught = pending.catch(error => error);
    await h.clock.advance(4_000);
    const settled = state.over, age = h.bot.time.age;
    h.controller.abort(new Error("observation ended"));
    const error = await h.clock.settle(caught, 1_000);
    assert.equal(age, 1_000 + (rate === 20 ? 80 : 40));
    assert.equal(settled, true, "missing terminal error: Crystal 100 at its recorded site is missing without observed destruction");
    assert.match(String(error), /100.*\{"x":0,"y":70,"z":0\}.*missing without observed destruction/u);
    assert.equal(calls, when === "before" ? 0 : 1); await h.assertClean();
  });
  for (const kind of ["failure", "nonterminal", "cancelled", "runtime"] as const) test(`loaded crystal ${kind} is unhandled once at ${rate} tps`, async () => {
    const h = crystalPreparation(rate, "perch"); using _timers = h.clock.install(); let calls = 0;
    const pending = clearCrystals(h.bot, async () => {
      calls++; if (calls > 1) h.controller.abort(new Error("unexpected retry"));
      if (kind === "runtime") return { action: "destroy_end_crystal", durationMs: 0, result: { kind: "runtime_failure", status: "failed", error: "runtime refused" } };
      if (kind === "cancelled") return { ...output("stopped"), result: interruptedEndCombatResult({ outcome: "stopped", attacks: 0, healthBefore: null, healthAfter: null, reason: null }, new BodyAbort({ kind: "cancelled", by: "runtime" }, "runtime cancelled")) };
      return output("stopped", kind === "nonterminal" ? "succeeded" : "failed", "[END_SHELTER_STOPPED] Shelter unsafe");
    }, "melee", undefined, h.controller.signal);
    const error = await h.clock.settle(pending.catch(error => error), 5_000);
    assert.match(String(error), kind === "nonterminal" ? /destroy_end_crystal.*unconfirmed/u : kind === "runtime" ? /destroy_end_crystal.*runtime refused/u : kind === "cancelled" ? /destroy_end_crystal.*runtime cancelled/u : /destroy_end_crystal.*END_SHELTER_STOPPED/u);
    assert.equal(calls, 1); await h.assertClean();
  });
  test(`unhandled attack_dragon_perch refusal is returned once without another preparation at ${rate} tps`, async () => {
    const h = crystalPreparation(rate, "crystals"); using _timers = h.clock.install(); h.bot.game.dimension = "the_end";
    h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
    const calls: string[] = []; let refusals = 0;
    const pending = fightPerches(h.bot, async name => {
      calls.push(name); if (name === "prepare_dragon_perch") return output("perch_ready");
      if (++refusals > 1) h.controller.abort(new Error("unexpected retry"));
      return output("stopped", "failed", "[PERCH_PREPARATION_DAMAGED] escaped");
    }, h.controller.signal);
    const error = await h.clock.settle(pending.catch(error => error), 5_000);
    assert.ok(String(error).includes("attack_dragon_perch: [PERCH_PREPARATION_DAMAGED] escaped"));
    assert.deepEqual(calls, ["prepare_dragon_perch", "attack_dragon_perch"]); await h.assertClean();
  });
  for (const action of ["prepare_dragon_perch", "attack_dragon_perch"] as const) test(`${action} retries only explicit footing preemption at ${rate} tps`, async () => {
    for (const by of ["recover_footing", "runtime"] as const) {
      const h = crystalPreparation(rate, "crystals"); using _timers = h.clock.install(); h.bot.game.dimension = "the_end";
      h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
      const calls: string[] = []; let attempts = 0;
      const pending = fightPerches(h.bot, async name => {
        calls.push(name);
        if (name !== action || ++attempts > 1) return output(name === "prepare_dragon_perch" ? "perch_ready" : "dragon_died");
        return { ...output("stopped"), result: interruptedEndCombatResult({ outcome: "stopped", attacks: 0, healthBefore: null, healthAfter: null,
          reason: "[PERCH_PASSAGE_CLOUDED] historical blocker" }, new BodyAbort(by === "runtime" ? { kind: "cancelled", by } : { kind: "preempted", by }, "original cancellation")) };
      }, h.controller.signal);
      const result = await h.clock.settle(pending.catch(error => error), 6_100);
      if (by === "runtime") { assert.match(String(result), /original cancellation/u); assert.equal(attempts, 1); }
      else assert.deepEqual(calls, action === "prepare_dragon_perch" ? [action, action, "attack_dragon_perch"] : ["prepare_dragon_perch", action, action]);
      await h.assertClean();
    }
  });
}
for (const rate of [20, 10]) for (const branch of ["missing", "prepare_dragon_perch", "attack_dragon_perch"] as const) {
  for (const end of ["answer", "cancel", "stopped"] as const) test(`perch ${branch} wait ${end} cleans up at ${rate} tps`, async () => {
    const h = crystalPreparation(rate, "crystals"); using _timers = h.clock.install(); h.bot.game.dimension = "the_end";
    const spawn = () => h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 } });
    let dragon = branch === "missing" ? undefined : spawn();
    const calls: string[] = []; let blocked = false;
    const pending = fightPerches(h.bot, async (name, input) => {
      calls.push(name);
      assert.deepEqual(input, { entity_id: dragon!.id });
      if (name === branch && !blocked) { blocked = true; return output("stopped", "failed", "[PERCH_PASSAGE_CLOUDED] Wait for clearance"); }
      return output(name === "prepare_dragon_perch" ? "perch_ready" : "dragon_died");
    }, h.controller.signal);
    const caught = pending.catch(error => error); await h.clock.advance(0); const before = calls.length;
    if (end === "answer") { if (branch === "missing") dragon = spawn(); }
    if (end === "cancel") h.controller.abort(new Error("cancel explicit wait"));
    if (end === "stopped") h.server.stop();
    const result = await h.clock.settle(caught, end === "stopped" ? 30_100 : 6_100);
    if (end !== "answer") { assert.match(String(result), end === "cancel" ? /cancel explicit wait/u : /stalled/u); assert.equal(calls.length, before); }
    else {
      assert.ok(!(result instanceof Error)); assert.ok(h.bot.time.age >= 1_040);
      if (branch === "attack_dragon_perch") assert.deepEqual(calls, ["prepare_dragon_perch", branch, "prepare_dragon_perch", branch]);
    }
    await h.assertClean();
  });
}
