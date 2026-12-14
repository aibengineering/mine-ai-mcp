// Per-request admission through the real runtime, navigation engine and shared fake physics.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeClock } from "../../test-support/fake-bot/index.js";
import { exactBlockGoal } from "../goals/index.js";
import { createMovementPolicy } from "../movements/policy.js";
import type { PlannedStep } from "../movements/movement.js";
import type { RouteAdmission, RouteAdmissionProvider } from "../route-admission.js";
import { createNavigationRuntime } from "../runtime.js";
import type { NavigationEvent } from "../telemetry/index.js";
import { Diving } from "../diving.js";
import { runNavigation } from "../navigate.js";
import { MineflayerWorldView } from "../mineflayer/world.js";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import { createNavigator } from "./navigator.js";

const movements = createMovementPolicy({ allowSprinting: false, allowDigging: false, allowPlacing: false });
const goal = exactBlockGoal({ x: 4, y: 63, z: 0 });

/** Record real route boundaries while the fake server supplies physics and time packets. */
function scene(clock: FakeClock, ticksPerSecond: number) {
  const { bot, server } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 63, 0.5),
    groundY: 62, server: { ticksPerSecond, startAge: 0 } });
  const added = listenersAddedSince(bot);
  const navigation = createNavigationRuntime(bot);
  const events: NavigationEvent[] = [];
  navigation.onEvent(event => events.push(event));
  const count = (kind: NavigationEvent["kind"]) => events.filter(event => event.kind === kind).length;
  const navigate = (routeAdmission?: RouteAdmissionProvider) => navigation.navigate({ movements, goal, routeAdmission });
  const close = async () => {
    navigation.releaseForTakeover("test cleanup");
    await clock.settle(navigation.close(), 2_050);
    for (const event of ["physicsTick", "death", "respawn", "end"]) assert.equal(added(event), 0, event);
    assert.equal(clock.pendingGlobalTimers(), 0);
  };
  return { bot, server, navigation, events, count, navigate, close };
}

for (const rate of [20, 10]) for (const leg of ["breathing", "cleanup"] as const) for (const local of [true, false]) {
  test(`${leg} return ${local ? "keeps the local veto" : "works without a local veto"} at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot, breath } = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 60, 0.5), groundY: 59,
      server: { ticksPerSecond: rate, startAge: 0 }, cells: { "0,60,0": "water", "0,61,0": "water", "0,62,0": "water", "0,63,0": "water" } });
    breath.setAirSupply(300);
    const added = listenersAddedSince(bot);
    const world = new MineflayerWorldView(bot);
    const events: NavigationEvent[] = [];
    const navigator = createNavigator({ world, bot: new MineflayerBot(mineflayerBotSurface(bot), world),
      telemetry: { emit: event => events.push(event), error: (_id, cause) => { throw cause; } } });
    const diving = new Diving(bot, world);
    let checks = 0;
    let calls = 0;
    const routeAdmission = local ? () => ({ check: () => { checks++; return "return veto"; } }) : undefined;
    const swim = createMovementPolicy({ allowSprinting: false, allowDigging: false, allowPlacing: false });
    try {
      await clock.advance(2_000);
      assert.equal(bot.time.age, rate === 20 ? 40 : 20, "world age at fake-clock 2000 ms");
      const pending = diving.run({ movements: swim, goal, routeAdmission,
        ...(leg === "breathing" ? { onArrival: () => ({ kind: "completed" as const }) } : {}) }, request => {
        if (++calls > 1) return runNavigation(navigator, request);
        // Select the real return branch; only its preceding route's result/last-air observation are arranged.
        bot.entity.position.y = 62.5;
        bot.emit("physicsTick");
        bot.entity.position.y = 60;
        return Promise.resolve(leg === "breathing" ? { status: "completed" as const, elapsedMs: 0 }
          : { status: "stopped" as const, reason: "preceding route stopped", elapsedMs: 0 });
      });
      await clock.settle(pending, 20_000);
      const committed = events.filter(event => event.kind === "route_committed").length;
      const asked = checks;
      assert.ok(calls >= 2, "the real Diving.run return path was reached");
      assert.equal(checks > 0, local);
      assert.equal(committed > 0, !local, "a vetoed return never commits");
      if (local) assert.deepEqual(bot.entity.position, new Vec3(0.5, 60, 0.5));
      assert.equal(diving.active, false);
      const next = await clock.settle(runNavigation(navigator, { movements: swim,
        goal: exactBlockGoal({ x: 2, y: 60, z: 0 }) }), 20_000);
      assert.equal(next.status, "completed");
      assert.equal(Math.floor(bot.entity.position.x), 2);
      assert.equal(checks, asked, "the next request has no old local veto");
    } finally {
      diving.cancel("test cleanup");
      navigator.terminateActive("test cleanup");
      world.close();
    }
    await clock.advance(30_000);
    for (const event of ["physicsTick", "death", "respawn", "breath", "blockUpdate", "chunkColumnLoad", "chunkColumnUnload"]) assert.equal(added(event), 0, event);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

/** An admission with independently observable endpoint and planned-step checks. */
function admission(label: string, calls: string[], at: "endpoints" | "commit" | "none"): RouteAdmission {
  return {
    refuteEndpoints() { calls.push(`${label}:endpoints`); return at === "endpoints" ? label : null; },
    check() { calls.push(`${label}:check`); return at === "commit" ? label : null; },
  };
}

for (const rate of [20, 10]) {
  for (const boundary of ["endpoints", "commit"] as const) {
    for (const refusing of ["global", "local", "both"] as const) {
      test(`${refusing} refusal wins at ${boundary}, global first, at ${rate} tps`, async () => {
        const clock = createFakeClock({ mode: "mocked" });
        using _timers = clock.install();
        const s = scene(clock, rate);
        const calls: string[] = [];
        const global = admission("global", calls, refusing === "local" ? "none" : boundary);
        const local = admission("local", calls, refusing === "global" ? "none" : boundary);
        s.navigation.setRouteAdmissionProvider(() => global);
        try {
          const result = await clock.settle(s.navigate(() => local), 20_000);
          assert.equal(result.status, "stopped");
          assert.equal(result.status === "stopped" && result.routeRefused, true);
          assert.equal(result.status === "stopped" && result.reason, `route_refused: ${refusing === "local" ? "local" : "global"}`);
          assert.equal(s.count("route_committed"), 0);
          assert.equal(s.count("step_started"), 0);
          assert.equal(s.count("search_started"), boundary === "endpoints" ? 0 : 1);
          const prefix = boundary === "endpoints" ? [] : ["global:endpoints", "local:endpoints"];
          const suffix = boundary === "endpoints" ? "endpoints" : "check";
          assert.deepEqual(calls, [...prefix, `global:${suffix}`, ...(refusing === "local" ? [`local:${suffix}`] : [])]);
          assert.deepEqual(s.bot.entity.position, new Vec3(0.5, 63, 0.5));
          const seen = calls.length;
          assert.equal((await clock.settle(s.navigate(), 20_000)).status, refusing === "local" ? "completed" : "stopped");
          assert.ok(calls.slice(seen).every(call => call.startsWith("global:")), "the next request has no local provider");
        } finally { await s.close(); }
      });
    }
  }

  test(`absent/null local preserves the global obligation and normal movement at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const s = scene(clock, rate);
    let refuse = true;
    s.navigation.setRouteAdmissionProvider(() => ({ check: () => refuse ? "global" : null }));
    try {
      for (const provider of [undefined, () => null]) {
        const result = await clock.settle(s.navigate(provider), 20_000);
        assert.equal(result.status === "stopped" && result.reason, "route_refused: global");
      }
      refuse = false;
      assert.equal((await clock.settle(s.navigate(() => null), 20_000)).status, "completed");
      assert.equal(Math.floor(s.bot.entity.position.x), 4);
      assert.ok(s.count("step_completed") > 0);
    } finally { await s.close(); }
  });

  for (const revision of ["global", "local", "harmless"] as const) {
    test(`${revision} revision rechecks the frozen remaining steps at ${rate} tps`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const s = scene(clock, rate);
      const checked: Parameters<RouteAdmission["check"]>[0][] = [];
      const allow: RouteAdmission = { check: () => null };
      let local: RouteAdmission = { check(plan) { checked.push(plan); return null; } };
      let frozen: readonly PlannedStep[] = [];
      s.navigation.setRouteAdmissionProvider(() => allow);
      const unwatch = s.navigation.onEvent(event => {
        if (event.kind === "route_committed") frozen = [...event.plan.steps];
        if (event.kind !== "step_completed") return;
        if (revision === "global") {
          s.navigation.setRouteAdmissionProvider(() => ({ check: () => "global revised" }));
        } else local = { check(plan) { checked.push(plan); return revision === "local" ? "local revised" : null; } };
      });
      try {
        await clock.advance(2_000);
        assert.equal(s.bot.time.age, rate === 20 ? 40 : 20, "fake-clock 2000 ms, server world age");
        const result = await clock.settle(s.navigate(() => local), 20_000);
        assert.ok(frozen.length > 1);
        assert.ok(checked.length > 0, "local admission must see the selected route");
        assert.equal(checked[0]!.steps[0], frozen[0], "the local caller retains the selected first-step identity");
        if (revision === "harmless") {
          assert.equal(result.status, "completed");
          assert.equal(s.count("step_completed"), frozen.length);
        } else {
          assert.equal(result.status === "stopped" && result.reason, `route_refused: ${revision} revised`);
          assert.equal(s.count("step_completed"), 1);
          assert.equal(s.count("step_started"), 1);
          assert.equal(Math.floor(s.bot.entity.position.x), frozen[0]!.to.x);
        }
        if (revision !== "global") {
          assert.equal(checked[1]!.steps[0], frozen[1], "the boundary retains the next selected step");
          assert.deepEqual(checked[1]!.start, frozen[0]!.to);
          assert.deepEqual(checked[1]!.steps, frozen.slice(1));
        }
        unwatch();
        s.navigation.setRouteAdmissionProvider(null);
        const localCalls = checked.length;
        assert.equal((await clock.settle(s.navigation.navigate({ movements,
          goal: exactBlockGoal({ x: -2, y: 63, z: 0 }) }), 20_000)).status, "completed");
        assert.equal(checked.length, localCalls);
        assert.equal(Math.floor(s.bot.entity.position.x), -2);
      } finally { await s.close(); }
    });
  }

  for (const exit of ["stop", "cancel", "reflex", "timeout", "throw"] as const) {
    test(`${exit} during local admission releases the request before the next owner at ${rate} tps`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const s = scene(clock, rate);
      const stop = new AbortController();
      const cancel = new AbortController();
      let calls = 0;
      const routeAdmission = () => ({ check() {
        calls++;
        if (exit === "stop") stop.abort("selected step changed");
        if (exit === "cancel") cancel.abort(new Error("caller cancelled"));
        if (exit === "reflex") s.navigation.releaseForTakeover("footing owns body");
        if (exit === "throw") throw new Error("local unavailable");
        return null;
      } });
      try {
        if (exit === "timeout") s.bot.physicsEnabled = false;
        const pending = s.navigation.navigate({ movements, goal, routeAdmission, stopSignal: stop.signal,
          signal: cancel.signal, ...(exit === "timeout" ? { timeoutMs: 100 } : {}) });
        if (exit === "cancel") await assert.rejects(clock.settle(pending, 20_000), /caller cancelled/);
        else assert.equal((await clock.settle(pending, 20_000)).status, "stopped");
        assert.equal(calls, 1);
        assert.equal(s.count("step_started"), exit === "timeout" ? 1 : 0, "by's stopSignal is honored before movement entry");
        assert.deepEqual(s.bot.entity.position, new Vec3(0.5, 63, 0.5));
        const oldCalls = calls;
        const settled = s.count("run_settled");
        s.server.stop();
        await clock.advance(30_000);
        assert.equal(calls, oldCalls);
        assert.equal(s.count("run_settled"), settled);
        assert.equal(s.navigation.active, false);
        s.server.resume();
        s.bot.physicsEnabled = true;
        assert.equal((await clock.settle(s.navigate(), 20_000)).status, "completed");
        assert.equal(calls, oldCalls, "the successor cannot inherit the old local admission");
      } finally { await s.close(); }
    });
  }
}
