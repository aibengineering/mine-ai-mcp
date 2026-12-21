// P4-26 part 2 T5, task review item 1: the occupied-shelter follow-up (`followOccupiedShelter`) is a version-1 automatic
// decision with no driver admission, so it must not take the second flight: that flight is admitted and remembered only
// through `hostileScope`. With a flight that ran out already retained, the follow-up stays contact defence, as before T5.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../../navigation/index.js";
import { MemoryWorld } from "../../../navigation/world/memory-world.js";
import { combatTestContext, engagingCombat } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { contextPolicy } from "./context.js";
import { executeHostileResponse } from "./respond.js";
import { responseScope } from "./scopes/response.js";
import { FoeMarks } from "../../state/foe-marks.js";

/** An occupied shell: the zombie stands in its one open cell, so the hide refuses and the follow-up decides again. */
function occupiedShell(ticksPerSecond: number) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond, startAge: 1_000 },
    position: new Vec3(0.5, 64, 0.5), health: 11, carried: { cobblestone: 32, diamond_sword: 1 },
    cells: { "0,63,0": "bedrock", "0,66,0": "stone", "1,65,0": "stone", "-1,64,0": "stone", "-1,65,0": "stone",
      "0,64,1": "stone", "0,65,1": "stone", "0,64,-1": "stone", "0,65,-1": "stone" },
    entities: { 61: { name: "zombie", kind: "Hostile mobs", position: new Vec3(1.5, 64, 0.5) } } });
  const { bot } = harness;
  // A zombie the sword cannot clear keeps the melee margin under fight_margin, the premise of the second flight.
  harness.combat.updateEntityHealth(61, 100_000);
  let routes = 0;
  const navigation = { world: new MemoryWorld(), cancel: () => undefined, navigate: async () => {
    routes++;
    return { status: "completed" as const, elapsedMs: 0 };
  } } as unknown as NavigationRuntime;
  const base = combatTestContext(bot);
  const context = { ...base, perception: new CombatPerception(bot, new FoeMarks()) };
  // As `hostile-respond.test.ts` occupiedShelterFixture: once the refused hide is remembered a clear sensor seam admits the
  // follow-up's fresh decision (the shell's blocks no longer hide the zombie).
  const remember = context.survival.answered.remember.bind(context.survival.answered);
  context.survival.answered.remember = (scope, failure, temporal) => {
    const entry = remember(scope, failure, temporal);
    if (scope.response === "hide") {
      bot.world.raycast = () => null;
      // The shell's own blocks changed this cell's facts: the first flight that ran out is retained after them.
      const policy = () => ({ combat: contextPolicy(context)().combat, food: contextPolicy(context)().food });
      remember(responseScope(bot, policy, "evade"), { kind: "flight_ran_out", why: "seeded after the refused hide" }, null);
    }
    return entry;
  };
  const fights: number[] = [];
  const controller = engagingCombat(bot, async (targetId) => {
    fights.push(targetId);
    return { kind: "died", targetId, attacks: 1, stylesUsed: ["melee"], weaponsUsed: ["hand"], shieldRaisedSwings: 0,
      projectileGuards: 0, explosions: 0 };
  });
  const threat = { id: 61, name: "zombie", position: { x: 1.5, y: 64, z: 0.5 }, distance: 1 };
  const run = () => executeHostileResponse(bot, navigation, controller, { kind: "hide", reason: "hurt", threats: [threat] },
    context, 11, new AbortController().signal);
  return { ...harness, context, routes: () => routes, fights, run,
    policy: () => ({ combat: contextPolicy(context)().combat, food: contextPolicy(context)().food }) };
}

for (const ticksPerSecond of [20, 10]) test(`an occupied shell's follow-up after a flight that ran out defends: no unadmitted second flight (${ticksPerSecond} tps)`, async () => {
  const scene = occupiedShell(ticksPerSecond);
  using _timers = scene.clock.install();
  using _perception = scene.context.perception;
  const result = await scene.clock.settle(scene.run(), 30_000);
  assert.equal(result.response, "hide");
  assert.equal(result.followUp?.response, "fight", "the first flight is spent: contact defence, as before the second flight existed");
  assert.equal(scene.routes(), 0, "no flight ran");
  assert.deepEqual(scene.fights, [61]);
  assert.equal(scene.context.survival.answered.snapshot().some((entry) => entry.failure.kind === "second_flight_spent"), false);
});
