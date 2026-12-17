// Dig preparation: the successor route after a dig with no caller refusal, and stop ordering before the swing.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { createMovements, createNavigationRuntime, exactBlockGoal, installNativeDigClock } from "../index.js";
import type { PlannedOperation } from "../movements/movement.js";
import { MineflayerBot, mineflayerBotSurface } from "./bot.js";

/** Shared game answers; only preparation awaits are instrumented. */
function admissionRun(rate: number) {
  const run = createFakeBot({ clock: createFakeClock({ mode: "mocked" }),
    position: new Vec3(4.99, 64, 0.5), groundY: 63, simulatePhysics: true,
    cells: { "0,64,0": "stone", "4,66,0": "stone" }, carried: { stone_pickaxe: 1 },
    server: { ticksPerSecond: rate },
  });
  installNativeDigClock(run.bot);
  const port = mineflayerBotSurface(run.bot);
  let releases = 0;
  const hold = port.holdWaterStance;
  port.holdWaterStance = (...args) => { const release = hold(...args); return () => { releases++; release(); }; };
  const actuator = new MineflayerBot(port, { revision: 1 });
  const operation: Extract<PlannedOperation, { kind: "break" }> = { kind: "break", position: { x: 0, y: 64, z: 0 }, brings: [],
    expectedStateId: run.bot.registry.blocksByName.stone!.defaultState!,
    toolType: run.bot.registry.itemsByName.stone_pickaxe!.id,
  };
  const packets = () => run.server.packets.filter(p => p.name === "block_dig");
  return { ...run, port, actuator, operation, packets, releases: () => releases };
}

/** Every preparation exit releases its listeners, controls, hold and timers. */
function cleanupProof(run: ReturnType<typeof admissionRun>) {
  const added = listenersAddedSince(run.bot);
  const clientAdded = listenersAddedSince(run.bot._client);
  const timers = run.clock.pendingGlobalTimers();
  const localTimers = run.clock.pendingTimers();
  return () => {
    for (const event of ["block_change", "multi_block_change", "map_chunk", "end"]) assert.equal(clientAdded(event), 0, event);
    for (const event of ["physicsTick", "death", "end"]) assert.equal(added(event), 0, event);
    assert.equal(run.releases(), 1);
    assert.equal(run.actuator.ownedControlCount, 0);
    assert.equal(run.clock.pendingGlobalTimers(), timers);
    assert.equal(run.clock.pendingTimers(), localTimers);
  };
}

for (const rate of [20, 10]) {
  for (const mode of ["absent", "support"] as const) {
    test(`dig ${mode} at ${rate} tps leaves a real successor route`, async () => {
      const run = admissionRun(rate);
      using _clock = run.clock.install();
      const clean = cleanupProof(run);
      if (mode === "support") {
        run.bot.entity.position.set(0.5, 65, 0.5);
        Object.assign(run.operation, { retainSupport: true });
      }
      let settlements = 0;
      const effect = run.actuator.startEffect(run.operation,
        { runId: "admission", planId: "admission", stepId: mode, attempt: 0 }, new AbortController().signal);
      const result = await run.clock.settle(effect.completion.then(value => { settlements++; return value; }), 10_000);
      const accepted = mode === "absent";
      assert.equal(run.packets().length > 0, accepted, "a refused dig must issue no physical dig");
      assert.equal(effect.issued, accepted);
      assert.equal(result.kind, accepted ? "accepted" : "failed");
      if (result.kind === "failed") {
        assert.equal(result.cause, "support");
        assert.match(result.observation, /only support/);
      }
      clean();
      const packets = run.packets().length;
      await run.clock.advance(21_000);
      assert.equal(settlements, 1);
      assert.equal(run.packets().length, packets);
      clean();
      await using navigation = createNavigationRuntime(run.bot);
      const next = await run.clock.settle(navigation.navigate({ movements: createMovements(run.bot),
        goal: exactBlockGoal({ x: 6, y: 64, z: 2 }) }), 10_000);
      assert.equal(next.status, "completed");
      assert.equal(Math.floor(run.bot.entity.position.x), 6);
    });
  }
  for (const stage of ["equip", "lookAt"] as const) for (const stop of ["abort", "death", "end"] as const) {
    test(`${stop} during ${stage} issues no dig at ${rate} tps`, async () => {
      const run = admissionRun(rate);
      using _clock = run.clock.install();
      const clean = cleanupProof(run);
      const controller = new AbortController();
      const cancel = () => controller.abort(new Error(stop));
      if (stop !== "abort") run.bot.once(stop, cancel);
      const original = run.port[stage];
      // Caller owns lifetime cancellation; the physical adapter consumes its signal.
      if (stage === "equip") run.port.equip = async (...args) => {
        await (original as typeof run.port.equip)(...args);
        if (stop === "abort") cancel();
        else if (stop === "death") run.bot.emit("death");
        else run.bot.emit("end", "test disconnect");
      };
      else run.port.lookAt = async (...args) => {
        await (original as typeof run.port.lookAt)(...args);
        if (stop === "abort") cancel();
        else if (stop === "death") run.bot.emit("death");
        else run.bot.emit("end", "test disconnect");
      };
      let settlements = 0;
      const effect = run.actuator.startEffect(run.operation,
        { runId: "stop", planId: "stop", stepId: stage, attempt: 0 }, controller.signal);
      const result = await run.clock.settle(effect.completion.then(value => { settlements++; return value; }), 10_000);
      assert.equal(result.kind, "failed");
      clean();
      await run.clock.advance(21_000);
      assert.equal(settlements, 1);
      assert.equal(run.packets().length, 0);
      assert.equal(effect.issued, false);
      clean();
    });
  }
}
