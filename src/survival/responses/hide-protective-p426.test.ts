// Actual hostile hide execution preserves healing, protective and occupied-shell settlement paths.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, installNativeDigClock } from "../../navigation/index.js";
import { combatTestContext, engagingCombat } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { useNativeDigging } from "../../test-support/fake-bot/native-digging.js";
import { SEALED_BOX } from "../../test-support/shelter-shell.js";
import { executeHostileResponse } from "../control/combat/respond.js";
import { completeResponse, encounterReceipt } from "../control/combat/settlement.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { hideInPlace } from "./hide.js";
import { FoeMarks } from "../state/foe-marks.js";

/** A closed shell and one directive threat; the real navigation is also available to the follow-up. */
function hideScene(food = 4, sealed = true) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), health: 6, food,
    cells: sealed ? SEALED_BOX : {}, carried: { dirt: sealed ? 0 : 32 },
    entities: { 7: { name: "zombie", kind: "Hostile mobs", position: new Vec3(3, 64, 0.5) } } });
  const { bot } = harness;
  const navigation = createNavigationRuntime(bot);
  const base = combatTestContext(bot);
  const context = { ...base, attackerIds: new Set<number>(), perception: new CombatPerception(bot, new FoeMarks()),
    policy: { ...base.policy, recovery_timeout_ms: 10_000, hide: "when_exposed" as const } };
  let engagements = 0;
  const controller = engagingCombat(bot, async targetId => {
    engagements++;
    return { kind: "unreachable", observation: "target is unreachable", targetId, attacks: 0, stylesUsed: [], weaponsUsed: [],
      shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0 };
  });
  const request = { kind: "hide" as const, reason: "hurt" as const,
    threats: [{ id: 7, name: "zombie", position: { x: 3, y: 64, z: 0.5 }, distance: 3 }] };
  const run = () => executeHostileResponse(bot, navigation, controller, request, context, 6, new AbortController().signal);
  return { ...harness, navigation, context, controller, request, run, engagements: () => engagements };
}

for (const food of [4, 20]) {
  test(`hostile hide with hunger ${food} selects ${food === 4 ? "protective" : "healing"} recovery`, async () => {
    const scene = hideScene(food);
    const { bot, clock, server } = scene;
    using _timers = clock.install();
    using _perception = scene.context.perception;
    const start = server.gameTime;
    const release = server.onTick(() => {
      if (server.gameTime - start >= 100) bot.health = 18;
      if (server.gameTime - start >= 200) { bot.entities[7]!.position.x = 100; release(); }
    });
    const result = await clock.settle(scene.run(), 40_000);
    assert.equal(result.response, "hide");
    if (result.response !== "hide") return;
    assert.equal(result.result.kind, food === 4 ? "held" : "recovered");
    if (food === 4) {
      assert.equal(result.result.recovery?.kind === "held" && result.result.recovery.stop, "unavailable");
      assert.ok(server.gameTime - start >= 200);
    } else assert.ok(server.gameTime - start < 200, "healing still ends on recovered health");
    assert.equal(result.followUp, null);
  });
}

for (const departure of ["range", "invalid", "unloaded", "already_outside"] as const) {
  test(`protective hide uses live directive entities: ${departure} ends unremembered`, async () => {
    const scene = hideScene();
    const { bot, clock, server, context } = scene;
    using _timers = clock.install();
    using _perception = context.perception;
    const range = context.policy.evade_safe_range;
    bot.entities[7]!.position = bot.entity.position.offset(range + (departure === "already_outside" ? 0.01 : 0), 0, 0);
    const start = server.gameTime;
    const release = server.onTick(() => {
      if (server.gameTime - start < 100) return;
      if (departure === "range") bot.entities[7]!.position.x += 0.01;
      if (departure === "invalid") bot.entities[7]!.isValid = false;
      if (departure === "unloaded") delete bot.entities[7];
    });
    try {
      const result = await clock.settle(scene.run(), 40_000);
      assert.equal(result.response === "hide" && result.result.recovery?.kind === "held" && result.result.recovery.stop, "unavailable");
      assert.ok(departure === "already_outside" ? server.gameTime - start < 100 : server.gameTime - start >= 100,
        "a valid loaded threat exactly at the range boundary holds until it leaves");
      assert.deepEqual(context.survival.answered.snapshot(), []);
    } finally { release(); }
  });
}

test("protective exposure retains the structured T7 refusal", async () => {
  const scene = hideScene();
  const { clock, server, world } = scene;
  using _timers = clock.install();
  using _perception = scene.context.perception;
  const start = server.gameTime;
  const release = server.onTick(() => {
    if (server.gameTime - start < 40) return;
    world.setCell(new Vec3(1, 64, 0), "air");
    release();
  });
  const result = await clock.settle(scene.run(), 40_000);
  assert.equal(result.response === "hide" && result.result.kind, "failed");
  if (result.response !== "hide" || result.result.kind !== "failed") return;
  assert.equal(result.result.refusal?.cause, "exposed");
  assert.ok(result.result.refusal?.shell.some(cell => cell.block === "air"));
  assert.ok(Array.isArray(result.result.refusal?.margin));
});

test("occupied shell keeps one bounded follow-up through actual hostile hide execution and settlement", async () => {
  const scene = hideScene(4, false);
  const { bot, clock, context } = scene;
  using _timers = clock.install();
  using _perception = context.perception;
  bot.entities[7]!.position = new Vec3(1.05, 64, 0.5);
  context.attackerIds.add(7);
  context.policy.retreat = false;
  const result = await clock.settle(executeHostileResponse(bot, scene.navigation, scene.controller,
    { ...scene.request, recovery: { recoverTo: 18, maximumMs: 90_000 } }, context, 6, new AbortController().signal), 150_000);
  assert.equal(result.response, "hide");
  assert.equal(result.response === "hide" && result.result.kind, "failed");
  if (result.response !== "hide" || result.result.kind !== "failed") return;
  assert.equal(result.result.refusal?.cause, "occupied");
  assert.equal(result.followUp?.response, "fight");
  assert.equal(scene.engagements(), 1);
  const complete = completeResponse(result, new AbortController().signal);
  assert.ok(complete.physical?.response === "hide");
  assert.equal(complete.physical.followUp?.response, "fight");
  const receipt = encounterReceipt(complete);
  assert.equal(receipt.response, "hide", "an unconfirmed contact end retains the failed hide");
  assert.deepEqual(receipt.followUp, result.followUp);
});

for (const ticksPerSecond of [20, 10]) for (const state of ["unavailable", "exhausted"] as const) {
  test(`a distinct navigate leaves a protective ${state} shell at ${ticksPerSecond} tps`, async () => {
    const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }),
      health: 6, food: 4, cells: SEALED_BOX, simulatePhysics: true, server: { ticksPerSecond } });
    const { bot, clock, server } = harness;
    using _timers = clock.install();
    useNativeDigging(harness);
    installNativeDigClock(bot);
    await using navigation = createNavigationRuntime(bot);
    const start = server.gameTime;
    const result = await clock.settle(hideInPlace(bot, {
      navigation, signal: new AbortController().signal, threatContext: combatTestContext(bot),
      recoverTo: 18, maximumMs: 10_000,
      protective: { near: () => state === "exhausted" || server.gameTime - start < 100 },
    }), 40_000);
    assert.equal(result.kind, "held");
    assert.equal(result.recovery?.kind === "held" && result.recovery.stop, state);
    assert.ok(server.gameTime - start >= (state === "exhausted" ? 200 : 100));
    const next = await clock.settle(navigation.navigate({
      movements: createMovements(bot), goal: exactBlockGoal({ x: 1, y: 64, z: 0 }),
    }), 60_000);
    assert.equal(next.status, "completed", JSON.stringify(next));
  });
}
