// Driver lifecycle and action-result checks; real water physics belongs to the scenario.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame, ZERO_ARENA } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";
import { run } from "./idle-shallow-water.ts";

/** Supply observation-seam values, without pretending the fake simulates shallow-water buoyancy. */
function fixture(rate: number, offset = ZERO_ARENA, floorY = -60) {
  const clock = createFakeClock({ mode: "mocked" });
  const arena = arenaFrame(offset);
  const harness = createFakeBot({ clock, position: new Vec3(...arena.world([0.5, floorY, 0.5])),
    server: { ticksPerSecond: rate, startAge: 1_000 } });
  harness.world.setCell(new Vec3(...arena.world([0, floorY, 0])), "water");
  const controller = new AbortController();
  const calls: { action: string; input: Record<string, unknown>; age: number }[] = [];
  const logs: string[] = [];
  const state = { reads: 0, height: 0, grounded: true as boolean | ((read: number) => boolean), moved: true, output: {
    action: "navigate", durationMs: 0, summary: "navigate succeeded", result: { status: "succeeded" },
  } as ScenarioCall };
  const added = listenersAddedSince(harness.bot);
  const context = { ...scenarioTestContext({ bot: harness.bot, arena,
    scenario: scenarioDefinitionSchema.parse({ params: {
      standingAt: [0.5, floorY, 0.5], observeTicks: 200, maximumFeetHeight: 0.4, minimumGroundShare: 0.5,
      input: { x: 6, y: floorY, z: 0, range: 0, dig: false, scaffold: false },
    }, goal: { kind: "completion" } }),
    client: { body: () => {
      state.reads++;
      return { ...harness.bot.entity.position, y: floorY + state.height,
        onGround: calls.length > 0 || (typeof state.grounded === "function" ? state.grounded(state.reads) : state.grounded) };
    } },
    call: async (action, input) => {
      calls.push({ action, input, age: harness.bot.time.age });
      if (state.moved) harness.bot.entity.position.set(...arena.world([6.5, floorY, 0.5]));
      return state.output;
    } }), signal: controller.signal, log: (message: string) => logs.push(message) };
  return { ...harness, clock, controller, calls, logs, state, context,
    clean: () => {
      assert.equal(added("physicsTick"), 0, "the observation listener was removed");
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      assert.equal(clock.pendingTimers(), 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } };
}

for (const rate of [20, 10]) {
  for (const offset of rate === 20 ? [ZERO_ARENA, { x: 64, z: 1536 }] : [{ x: 64, z: 1536 }])
    test(`idle observation precedes a framed next navigate at ${rate} tps, offset ${offset.z}`, async () => {
      const h = fixture(rate, offset);
      using _timers = h.clock.install();
      const completion = await h.clock.settle(run(h.context), 25_000);
      assert.equal(completion.status, "succeeded", completion.detail ?? completion.status);
      assert.deepEqual(h.calls, [{ action: "navigate", input: {
        x: 6 + offset.x, y: -60, z: offset.z, range: 0, dig: false, scaffold: false,
      }, age: 1_220 }], "no action runs before 200 server ticks plus the time-packet margin");
      h.clean();
      const reads = h.state.reads;
      await h.clock.advance(DRIVER_CLOCK_STOPPED_MS + 100, 1_000);
      assert.equal(h.state.reads, reads, "retired observers never sample the next action");
      h.clean();
    });

  for (const ending of rate === 20 ? ["stopped", "abort", "body-throws"] : ["stopped", "abort"])
    test(`idle observation releases resources on ${ending} at ${rate} tps`, async () => {
      const h = fixture(rate);
      using _timers = h.clock.install();
      if (ending === "stopped") h.server.stop();
      if (ending === "abort") h.clock.after(100, () => h.controller.abort(new Error("observation cancelled")));
      // A failing initial read must leave no observer behind.
      const context = ending === "body-throws" ? { ...h.context, client: { ...h.context.client,
        body: () => { throw new Error("body unavailable"); } } } : h.context;
      let settlements = 0;
      await assert.rejects(h.clock.settle(run(context).finally(() => { settlements++; }), 31_000),
        ending === "stopped" ? /idle observation: stalled/ : ending === "abort" ? /observation cancelled/ : /body unavailable/);
      assert.equal(h.calls.length, 0);
      if (ending === "stopped") assert.equal(h.bot.time.age, 1_000);
      h.clean();
      const reads = h.state.reads;
      await h.clock.advance(DRIVER_CLOCK_STOPPED_MS + 100, 1_000);
      assert.equal(h.state.reads, reads);
      assert.equal(settlements, 1);
      h.clean();
    });
}

for (const status of ["failed", "partial", "cancelled", "threw", "wrong-arrival"])
  test(`a next navigate that ${status} cannot become a successful completion`, async () => {
    const h = fixture(20);
    using _timers = h.clock.install();
    if (status === "wrong-arrival") h.state.moved = false;
    else if (status !== "threw") h.state.output = { ...h.state.output,
      summary: `navigate ${status}`, result: { status, error: "next action failed" } } as ScenarioCall;
    const context = status === "threw" ? { ...h.context, call: async () => { throw new Error("navigate threw"); } } : h.context;
    await assert.rejects(h.clock.settle(run(context), 25_000),
      status === "threw" ? /navigate threw/ : status === "wrong-arrival" ? /next navigate arrival/ : /next navigate: navigate/);
    h.clean();
  });

for (const rate of [20, 10]) for (const variant of ["height-equal", "height-above", "ground-equal", "ground-below"])
  test(`observation limits ${variant} at ${rate} tps`, async () => {
    // A zero-height floor keeps the 0.4 equality exact, without subtracting a negative world coordinate.
    const h = fixture(rate, ZERO_ARENA, 0);
    using _timers = h.clock.install();
    // Begin between the first client tick and the next time packet: the observation has an even sample count.
    await h.clock.advance(50);
    if (variant.startsWith("height")) h.state.height = variant === "height-equal" ? 0.4 : 0.400001;
    else h.state.grounded = read => read % 2 === 0 && (variant !== "ground-below" || read !== 2);
    const pending = run(h.context);
    if (variant.endsWith("equal")) assert.equal((await h.clock.settle(pending, 25_000)).status, "succeeded");
    else {
      await assert.rejects(h.clock.settle(pending, 25_000), variant === "height-above" ? /idle feet height/ : /idle ground share/);
      assert.equal(h.calls.length, 0, "a rejected observation never navigates");
    }
    const logged = h.logs.find(line => line.startsWith("idle_shallow_water "));
    assert.ok(logged, "measurements survive a failing bound");
    if (variant === "ground-equal") assert.equal(JSON.parse(logged.slice("idle_shallow_water ".length)).groundShare, 0.5);
    h.clean();
    const reads = h.state.reads, calls = h.calls.length;
    await h.clock.advance(DRIVER_CLOCK_STOPPED_MS + 100, 1_000);
    assert.equal(h.state.reads, reads);
    assert.equal(h.calls.length, calls);
    h.clean();
  });
