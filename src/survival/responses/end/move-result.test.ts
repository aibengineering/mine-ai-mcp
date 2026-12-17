/** Preserve non-head route classification when observations and route failure race. */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, type NavigationRuntime } from "../../../navigation/index.js";
import { ActionRunner } from "../../../session/action-runner.js";
import { TestEndCombat } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { FootingRecovery } from "../footing.js";

const cases = ["ordinary", "danger", "footing", "unsupported", "failed", "abort", "stopped server"] as const;
for (const rate of [20, 10]) for (const stop of cases) {
  test(`non-head failed route preserves ${stop} precedence and releases its wait at ${rate} tps`, async () => {
    const { bot, clock, server, combat, entities, world } = createFakeBot({
      dimension: "the_end", clock: createFakeClock({ mode: "mocked" }),
      position: new Vec3(0.5, 64, 0.5), groundY: null, simulatePhysics: true,
      cells: Object.fromEntries([-2, -1, 0, 1, 2, 3].map(z => [`0,63,${z}`, "end_stone"])),
      server: { ticksPerSecond: rate },
      entities: { 8: { name: "zombie", position: new Vec3(-1.5, 64, 0.5) } },
    });
    using _timers = clock.install();
    await using runtime = createNavigationRuntime(bot);
    using footing = new FootingRecovery(bot, runtime.world);
    const caller = new AbortController(), cancelled = new Error("caller cancelled failed route");
    await clock.settle(waitForPhysicsTicks(bot, 2, caller.signal), 1_000);
    let obsolete = false, returns = 0, settlements = 0, stopSignal: AbortSignal | undefined;
    let frozenAge = -1;
    const navigate: NavigationRuntime["navigate"] = async options => {
      stopSignal = options.stopSignal;
      if (stop === "ordinary" || stop === "abort" || stop === "stopped server") obsolete = true;
      if (stop === "danger") entities.spawn({ id: 7, name: "area_effect_cloud",
        position: bot.entity.position.clone(), metadata: { 8: 3, 10: { type: "dragon_breath" } } });
      if (stop === "footing") {
        combat.hurtBot(1, 8);
        assert.equal(footing.needed, true, "the observed impulse needs the real footing owner");
        // Supply a catching floor so this classification test does not test scaffold placement.
        world.setCell(new Vec3(1, 63, 0), "end_stone");
      }
      if (stop === "unsupported" || stop === "stopped server") {
        server.sendPosition(bot.entity.position.offset(0, 1, 0));
        bot.entity.onGround = false;
      }
      await waitForPhysicsTicks(bot, 1, options.signal!);
      assert.equal(stopSignal?.aborted, !["unsupported", "failed"].includes(stop));
      if (stop === "abort") caller.abort(cancelled);
      if (stop === "stopped server") { server.stop(); frozenAge = server.gameTime; bot.physicsEnabled = false; }
      returns++;
      // Native runNavigation can report route failure despite a simultaneous local stop (navigate.ts:182-187).
      return { status: "stopped", routeFailed: true, reason: "observed route failure", elapsedMs: 0 };
    };
    const end = new TestEndCombat(bot, { ...runtime, navigate }, footing);
    const botAdded = listenersAddedSince(bot), clientAdded = listenersAddedSince(bot._client);
    const timers = clock.pendingGlobalTimers(), localTimers = clock.pendingTimers();
    const move = (signal: AbortSignal): Promise<{ kind: string; reason?: string }> =>
      Reflect.get(end, "moveBody").call(end, exactBlockGoal({ x: 0, y: 64, z: 2 }), signal,
        () => obsolete || end.danger, createMovements(bot));
    if (stop === "stopped server") {
      const runner = new ActionRunner({ clock, worldAge: () => bot.time.age, physicsStallMs: 1_000 });
      let rejected = false;
      const pending = runner.claim("hostile_reflex", "End movement", async signal => {
        try { await move(signal); } catch (error) { rejected = signal.aborted; throw error; }
        finally { settlements++; }
        return { value: null, continuation: { kind: "return" as const, reason: null } };
      });
      assert.equal(pending.kind, "claimed");
      if (pending.kind !== "claimed") throw new Error("End movement must own the body");
      await assert.rejects(clock.settle(pending.outcome, 2_000), /physics/i);
      assert.equal(rejected, true, "the owning physics-stall bound aborts settlement");
      assert.equal(server.gameTime, frozenAge);
      assert.equal(runner.status().busy, false);
      bot.physicsEnabled = true;
      server.resume();
    } else {
      const pending = move(caller.signal).finally(() => { settlements++; });
      if (stop === "abort") await assert.rejects(clock.settle(pending, 5_000), error => error === cancelled);
      else {
        const result = await clock.settle(pending, 5_000);
        assert.equal(bot.entity.onGround, true, "unsupported failure settles before returning");
        assert.equal(result.kind, stop === "failed" ? "failed" : "changed");
        if (stop === "failed") assert.equal(result.reason, "observed route failure");
        assert.equal(footing.needed, false);
        if (stop === "footing") assert.equal(footing.snapshot()?.phase, "landed");
      }
    }
    assert.equal(returns, 1);
    assert.equal(settlements, 1);
    assert.equal(runtime.active, false);
    for (const control of ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const)
      assert.equal(bot.getControlState(control), false, control);
    for (const event of ["physicsTick", "entitySpawn", "entityGone", "move", "death", "end"])
      assert.equal(botAdded(event), 0, event);
    for (const event of ["entity_velocity", "update_time", "position"])
      assert.equal(clientAdded(event), 0, event);
    assert.equal(getEventListeners(caller.signal, "abort").length, 0);
    if (stopSignal) assert.equal(getEventListeners(stopSignal, "abort").length, 0);
    assert.equal(clock.pendingGlobalTimers(), timers);
    assert.equal(clock.pendingTimers(), localTimers);
    if (stop === "danger") entities.remove(7);
    const next = await clock.settle(runtime.navigate({ goal: exactBlockGoal({ x: 0, y: 64, z: 2 }),
      movements: createMovements(bot), signal: new AbortController().signal }), 10_000);
    assert.equal(next.status, "completed", next.status === "stopped" ? next.reason : "");
    await clock.advance(2_000);
    assert.equal(settlements, 1);
    assert.equal(botAdded("physicsTick"), 0);
    assert.equal(clock.pendingGlobalTimers(), timers);
  });
}
