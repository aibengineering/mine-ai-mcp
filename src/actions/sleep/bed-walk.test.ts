/** The bed walk's server deadline: each exit, reflex handoff and cleanup. */
import assert from "node:assert/strict";
import test from "node:test";
import { createNavigationRuntime, type NavigateOptions, type NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { armTimeout } from "../../utils/wall-timers.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { Vec3 } from "vec3";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import { waitForServerTicks, waitForWorldAge } from "../../world/world-age.js";
import type { FakeHarness } from "../../test-support/fake-bot/index.js";
import { createSleepAction } from "./sleep.js";
import { DAY, bedCells, sleeper } from "./sleep-fixtures.test.js";

/** Hold only the navigation boundary: the scenario proves movement; these cases control route exits. */
function bedWalk(h: FakeHarness, native: NavigationRuntime, ticks: readonly number[], bed = new Vec3(20, 64, 0)) {
  const requests: NavigateOptions[] = [];
  const exits: { age: number; ms: number }[] = [];
  let entering!: () => void;
  const entered = new Promise<void>(resolve => { entering = resolve; });
  const navigation: NavigationRuntime = { ...native, navigate: async (request) => {
    const index = requests.push(request) - 1;
    entering();
    const start = h.clock.now();
    using backstop = armTimeout(request.timeoutMs ?? Infinity);
    const signal = AbortSignal.any([backstop.signal, ...[request.signal, request.stopSignal].filter(s => s !== undefined)]);
    try {
      if (ticks[index] === -1) throw new Error("navigation threw");
      await waitForWorldAge(h.bot, ticks[index] ?? Infinity, { wallMs: Infinity, signal });
      h.bot.entity.position = bed.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: h.clock.now() - start };
    } catch (cause) {
      if (ticks[index] === -1) throw cause;
      request.signal?.throwIfAborted();
      return { status: "stopped", reason: String(cause), elapsedMs: h.clock.now() - start };
    } finally { exits.push({ age: h.bot.time.age, ms: h.clock.now() - start }); }
  } };
  return { navigation, requests, exits, entered };
}

/** Assert cleanup, then run a real next go_to (the runtime's navigate action) from the remaining position. */
async function afterBedWalk(h: FakeHarness, native: NavigationRuntime, runner: ActionRunner, idleTimers: number) {
  assert.equal(h.clock.pendingGlobalTimers(), idleTimers, "the bed deadline left no global waiter");
  assert.equal(h.clock.pendingTimers(), 0, "the bed deadline left no fake wait");
  const target = h.bot.entity.position.floored().offset(-1, 0, 0);
  const next = await h.clock.settle(runner.run(createNavigateAction(h.bot, native), { x: target.x, y: target.y, z: target.z, range: 0 }), 5_000)
    .catch(async cause => { await h.clock.settle(native.close(), 5_000); throw cause; });
  assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
  assert.equal(native.active, false);
  // Only server age matters after the move: avoid simulating three minutes of idle movement per exit.
  h.bot.physicsEnabled = false;
  try { await h.clock.advance(150_000, 1_000); }
  finally { h.bot.physicsEnabled = true; }
  assert.equal(h.clock.pendingGlobalTimers(), idleTimers, "nothing fires past the retired deadline");
  assert.equal(h.clock.pendingTimers(), 0);
}

for (const ticksPerSecond of [20, 10]) {
  for (const exit of ["arrival", "long-arrival", "deadline", "rounded-deadline", "stopped", "stopped-near", "cancel", "death", "throw"] as const) {
    test(`bed walk ${exit} owns and retires its server deadline at ${ticksPerSecond} tps`, async () => {
      const bed = new Vec3(exit === "long-arrival" || exit === "rounded-deadline" ? 50 : exit === "stopped-near" ? 4 : 20, 64, 0);
      // A day thunderstorm: the bot may sleep, so the far bed is walked to (by clear day it is only named), and the answer comes at once.
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY, weather: "thunder" }, simulatePhysics: true,
        cells: bedCells("white_bed", bed) });
      using _timers = h.clock.install();
      await using native = createNavigationRuntime(h.bot);
      const added = listenersAddedSince(h.bot);
      const idleTimers = h.clock.pendingGlobalTimers();
      const walk = bedWalk(h, native, [exit === "arrival" ? 40 : exit === "long-arrival" ? 640 : exit === "throw" ? -1 : Infinity], bed);
      const runner = new ActionRunner({ clock: h.clock });
      const age = h.bot.time.age;
      const pending = runner.run(createSleepAction(h.bot, walk.navigation), {});
      await h.clock.settle(walk.entered, 1_000);
      const request = walk.requests[0]!;
      // 20 straight blocks x 14.41 -> 289 ticks; the first real time packet beyond it is age +300.
      if (exit === "deadline" || exit === "rounded-deadline") {
        // 50 blocks x 14.41 -> 721 ticks: rounding down would end at 720 instead of 740.
        await h.clock.advance((exit === "deadline" ? 280 : 720) * 1_000 / ticksPerSecond);
        assert.equal(walk.exits.length, 0, "the route must survive the packet before its budget");
      }
      if (exit === "stopped" || exit === "stopped-near") h.server.stop();
      if (exit === "cancel") runner.cancelActive("cancel bed walk");
      if (exit === "death") {
        h.bot.once("death", () => { runner.cancelActive("bot died", { kind: "death" }); });
        h.combat.setHealth(0);
      }
      const output = await h.clock.settle(pending, 150_000);
      assert.equal(output.result.status, exit === "arrival" || exit === "long-arrival" ? "succeeded" : exit === "cancel" || exit === "death" ? "cancelled" : "failed");
      if (exit === "deadline") assert.equal(walk.exits[0]!.age - age, 300);
      if (exit === "rounded-deadline") assert.equal(walk.exits[0]!.age - age, 740);
      if (exit === "long-arrival") assert.equal(walk.exits[0]!.age - age, 640, "a moving server is allowed more than 30 wall seconds");
      if (exit === "stopped" || exit === "stopped-near") {
        assert.equal(h.bot.time.age, age);
        assert.equal(walk.exits[0]!.ms, exit === "stopped-near" ? 30_000 : 57_800, "5 tps backstop, with the original 30 s minimum");
        h.server.resume();
      }
      if (exit === "throw" && "error" in output.result) assert.match(output.result.error, /navigation threw/);
      assert.ok(request.stopSignal, "the walk owns a separate route deadline");
      assert.equal(request.signal?.aborted, exit === "cancel" || exit === "death", "a deadline never cancels the logical action");
      assert.equal(walk.exits.length, 1);
      if (exit === "death") await h.clock.settle(waitForServerTicks(h.bot, 60), 7_000);
      await afterBedWalk(h, native, runner, idleTimers);
      for (const event of ["death", "respawn", "physicsTick", "time", "message"]) assert.equal(added(event), 0, event);
      assert.equal(walk.exits.length, 1, "the retired walk settles once");
    });
  }

  for (const cancelHeld of [false, true]) test(`bed walk reflex ${cancelHeld ? "cancel while held" : "resume with fresh budget"} at ${ticksPerSecond} tps`, async () => {
    const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY, weather: "thunder" }, simulatePhysics: true,
      cells: bedCells("white_bed", new Vec3(20, 64, 0)) });
    using _timers = h.clock.install();
    await using native = createNavigationRuntime(h.bot);
    const added = listenersAddedSince(h.bot);
    const idleTimers = h.clock.pendingGlobalTimers();
    const walk = bedWalk(h, native, [Infinity, 280]);
    const runner = new ActionRunner({ clock: h.clock });
    const pending = runner.run(createSleepAction(h.bot, walk.navigation), {});
    await h.clock.settle(waitForServerTicks(h.bot, 40), 5_000);
    let holding!: () => void;
    const entered = new Promise<void>(resolve => { holding = resolve; });
    let released = false;
    const claim = runner.claim("hunger_reflex", "food handoff", async () => {
      holding();
      assert.equal(walk.exits.length, 1, "sleep releases its old walk before the reflex owns the body");
      assert.equal(h.clock.pendingGlobalTimers(), idleTimers, "no bed waiter survives the handoff");
      await waitForServerTicks(h.bot, 400);
      released = true;
      return { value: null, continuation: { kind: "resume" as const } };
    });
    assert.equal(claim.kind, "claimed");
    await h.clock.settle(entered, 1_000);
    if (cancelHeld) runner.cancelRequest(runner.request()!.id, "cancel while eating");
    if (claim.kind === "claimed") await h.clock.settle(claim.outcome, 45_000);
    assert.equal(released, true, "request cancellation leaves the reflex untouched");
    const output = await h.clock.settle(pending, 40_000);
    assert.equal(output.result.status, cancelHeld ? "cancelled" : "succeeded");
    assert.equal(walk.exits.length, cancelHeld ? 1 : 2);
    assert.ok(walk.requests[0]!.stopSignal, "even a cancelled held request retires its own deadline");
    if (!cancelHeld) assert.notEqual(walk.requests[0]!.stopSignal, walk.requests[1]!.stopSignal);
    await afterBedWalk(h, native, runner, idleTimers);
    for (const event of ["death", "respawn", "physicsTick", "time", "message"]) assert.equal(added(event), 0, event);
  });
}
