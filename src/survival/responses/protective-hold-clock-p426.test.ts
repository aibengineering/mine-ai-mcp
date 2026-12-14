// Protective holds share the healing hold's world-age clock and stopped-physics exit.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { waitForPhysicsTicks, PHYSICS_TICK_WALL_MS } from "../../utils/physics-ticks.js";
import { serverPacedWallMs } from "../../world/world-age.js";
import { DEFAULT_SURVIVAL_POLICY } from "../policy/contract.js";
import { survivalResources } from "../state/resources.js";
import { recoverUnderCover } from "./recover.js";

for (const ticksPerSecond of [20, 10]) for (const stopped of ["none", "server", "physics"] as const) {
  test(`protective clock at ${ticksPerSecond} tps, stopped ${stopped}: original deadline and cleanup`, async () => {
    const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), health: 6, food: 4,
      server: { ticksPerSecond } });
    const { bot, clock, server } = harness;
    using _timers = clock.install();
    const added = listenersAddedSince(bot), timersBefore = clock.pendingGlobalTimers();
    const survival = survivalResources();
    const signal = new AbortController().signal;
    const startAge = bot.time.age, start = clock.now();
    if (stopped === "server") server.stop();
    if (stopped === "physics") bot.physicsEnabled = false;
    const result = await clock.settle(recoverUnderCover(bot, {
      signal, recoverTo: 18, maximumMs: 10_000,
      protective: { near: () => true }, isProtected: () => true,
      defendIntruder: async () => {}, releaseItemUse: () => {},
      wait: ticks => waitForPhysicsTicks(bot, ticks, signal, { wallMs: PHYSICS_TICK_WALL_MS * ticks }),
      survival, policy: () => DEFAULT_SURVIVAL_POLICY,
    }), 40_000);
    assert.equal(result.kind === "held" && result.stop, stopped === "physics" ? "unavailable" : "exhausted");
    if (stopped === "physics") {
      const reason = result.kind === "held" ? result.reason : "";
      assert.match(reason, /could not keep the shell closed while the threat is near; try again once the body ticks again$/);
      assert.doesNotMatch(reason, /could not wait for health/);
    }
    const elapsed = clock.now() - start;
    if (stopped === "none") {
      assert.equal(bot.time.age - startAge, 220);
      assert.ok(elapsed >= 220_000 / ticksPerSecond && elapsed <= 220_000 / ticksPerSecond + 100, `${elapsed} ms`);
    } else if (stopped === "server") {
      assert.equal(bot.time.age, startAge);
      assert.ok(elapsed >= serverPacedWallMs(200) && elapsed <= serverPacedWallMs(200) + 100);
    } else {
      assert.ok(elapsed <= PHYSICS_TICK_WALL_MS + 50);
      assert.deepEqual(survival.answered.snapshot(), []);
    }
    assert.equal(survival.answered.snapshot().length, stopped === "physics" ? 0 : 1);
    assert.deepEqual(survival.budgets.snapshot(), []);
    assert.equal(added("physicsTick"), 0);
    assert.equal(clock.pendingGlobalTimers(), timersBefore);
    await clock.advance(40_000);
    assert.equal(added("physicsTick"), 0);
  });
}

test("healing hold with physics stopped keeps the old wait-for-health text", async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), health: 6, food: 20,
    server: { ticksPerSecond: 20 } });
  const { bot, clock } = harness;
  using _timers = clock.install();
  const survival = survivalResources();
  const signal = new AbortController().signal;
  bot.physicsEnabled = false;
  const result = await clock.settle(recoverUnderCover(bot, {
    signal, recoverTo: 18, maximumMs: 10_000,
    isProtected: () => true,
    defendIntruder: async () => {}, releaseItemUse: () => {},
    wait: ticks => waitForPhysicsTicks(bot, ticks, signal, { wallMs: PHYSICS_TICK_WALL_MS * ticks }),
    survival, policy: () => DEFAULT_SURVIVAL_POLICY,
  }), 40_000);
  const reason = result.kind === "held" ? result.reason : "";
  assert.equal(result.kind === "held" && result.stop, "unavailable");
  assert.match(reason, /client physics stopped: .*, so the hold could not wait for health 6 \(required 18\); try again once the body ticks again$/);
  assert.doesNotMatch(reason, /could not keep the shell closed/);
});
