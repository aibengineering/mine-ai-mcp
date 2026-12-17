// A previously submerged swimmer must be able to start the next pond dive from the surface.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenerCounts } from "../test-support/fake-bot/index.js";
import { airSupplyTicks, watchAirHistory } from "../world/air-supply.js";
import { botEyesInWater } from "../world/eyes-in-water.js";
import { exactBlockGoal } from "./goals/index.js";
import { createMovementPolicy } from "./movements/policy.js";
import { createNavigationRuntime } from "./runtime.js";

/** A four-deep pond, below the open-sea span, with a solid bottom for the underwater goal. */
function pond(ticksPerSecond: number) {
  const h = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), simulatePhysics: true,
    position: new Vec3(0.5, 62.27, 0.5), groundY: null, server: { ticksPerSecond } });
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (let y = 59; y <= 66; y++) {
    h.world.setCell(new Vec3(x, y, z), y === 59 || Math.abs(x) === 2 || Math.abs(z) === 2
      ? "stone" : y <= 63 ? "water" : "air");
  }
  watchAirHistory(h.bot);
  h.bot.emit("login");
  h.bot.entity.position.y = 61;
  assert.equal(botEyesInWater(h.bot), true);
  h.bot.emit("physicsTick");
  h.bot.entity.position.y = 62.27;
  assert.equal(botEyesInWater(h.bot), false);
  assert.equal(airSupplyTicks(h.bot), null, "wet history prevents the cold-dry full-air inference");
  return h;
}

for (const ticksPerSecond of [20, 10])
  test(`an unknown-air surface refusal permits the next pond dive after reported air at ${ticksPerSecond} tps`, async () => {
    const h = pond(ticksPerSecond);
    using _timers = h.clock.install();
    const idle = listenerCounts(h.bot);
    const navigation = createNavigationRuntime(h.bot);
    const movements = createMovementPolicy({ allowDigging: false, allowPlacing: false });
    let heardAir: (() => void) | undefined;
    try {
      const result = await h.clock.settle(navigation.navigate({ movements,
        goal: exactBlockGoal({ x: 0, y: 60, z: 0 }) }), 30_000);
      assert.equal(result.status, "stopped", JSON.stringify(result));
      assert.equal(result.calculationFailed, true);
      assert.equal(airSupplyTicks(h.bot), null, "the first search grants no unreported air");
      // Real physics first dips the eyes; the measured fake report arrives at 150/200 ms at 20/10 tps (QW13, 2026-12-03).
      await h.clock.settle(new Promise<void>(resolve => {
        heardAir = resolve;
        h.bot.once("breath", heardAir);
      }), 1_000);
      assert.equal(airSupplyTicks(h.bot), 299);
      assert.equal(h.bot.time.age, 24_000, "the air packet arrives before the first periodic time packet");
      const observed = await h.clock.settle(navigation.navigate({ movements,
        goal: exactBlockGoal({ x: 0, y: 60, z: 0 }) }), 30_000);
      assert.equal(observed.status, "completed", JSON.stringify(observed));
      assert.equal(h.bot.entity.position.floored().y, 60);
      const next = await h.clock.settle(navigation.navigate({ movements,
        goal: exactBlockGoal({ x: 1, y: 60, z: 0 }) }), 30_000);
      assert.equal(next.status, "completed", JSON.stringify(next));
      assert.equal(h.bot.entity.position.floored().x, 1);
    } finally {
      if (heardAir) h.bot.off("breath", heardAir);
      await h.clock.settle(navigation.close(), 5_000);
      await h.clock.advance(60_000);
      assert.deepEqual(listenerCounts(h.bot), idle);
      assert.equal(h.clock.pendingGlobalTimers(), 0);
      h.bot.emit("end", "test finished");
    }
  });
