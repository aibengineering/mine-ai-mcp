import type { Goal } from "../goals/goal.js";
import { exactBlockGoal, nearGoal } from "../goals/index.js";
import { createMovementPolicy, LAVA_SPREAD_REASON } from "../movements/policy.js";
import { createNavigator } from "./navigator.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { FakeNavigationBot, flatWorld, observation, onEvent, settle } from "../../test-support/navigation.js";
import { HeldBot, heldWorld } from "../../test-support/held-body.js";
import { AnchorTravel } from "../../session/anchor-travel.js";
import { MineRouteGuard } from "../processes/mining/mine-route-guard.js";
import { createFakeBot, createFakeClock, flush, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { Vec3 } from "vec3";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import { MineflayerWorldView } from "../mineflayer/world.js";
import { fallBudget } from "../../world/fall-damage.js";
import type { NavigationRequest } from "./navigator.js";
import type { NavigationEvent } from "../telemetry/index.js";
import { walking } from "./navigation-run-fixtures.test.js";

/** A narrow stepped perch; shared physics supplies travel, while literal policy snapshots supply the admission input. */
function hurtingRun(blocks = 6, rate = 20, stacked = false) {
  const cells: Record<string, string> = { "0,62,0": "stone" };
  for (let y = 62 - blocks; y <= 65; y++) {
    for (let x = -1; x <= 3; x++) for (const z of [-1, 1]) cells[`${x},${y},${z}`] = "bedrock";
    cells[`-1,${y},0`] = "bedrock";
  }
  if (stacked) cells["1,56,0"] = "stone";
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 63, 0.5),
    groundY: stacked ? 50 : 62 - blocks, cells, server: { ticksPerSecond: rate, startAge: 0 } });
  const world = new MineflayerWorldView(harness.bot);
  const actuator = new MineflayerBot(mineflayerBotSurface(harness.bot), world);
  const added = listenersAddedSince(harness.bot);
  let live = { health: 20, criticalHealth: 8, budget: 12 as number | null, rule: { safe: 3, multiplier: 1 } };
  const events: NavigationEvent[] = [];
  let observeEvent = (_event: NavigationEvent) => {};
  const navigator = createNavigator({ world, bot: actuator, telemetry: onEvent(event => {
    events.push(event); observeEvent(event);
  }) });
  const policy = createMovementPolicy({ allowDigging: false, allowPlacing: false, allowParkour: false, allowSprinting: false,
    hurtingDropNow: () => live });
  const run = (options: Partial<NavigationRequest> = {}) => {
    const admission = navigator.startRun({ policy, goal: exactBlockGoal({ x: 2, y: stacked ? 51 : 63 - blocks, z: 0 }), escape: true, ...options });
    assert.equal(admission.kind, "started");
    if (admission.kind !== "started") throw new Error("busy");
    return admission.handle.outcome;
  };
  return { ...harness, fakeWorld: harness.world, world, actuator, added, events, navigator, policy, run,
    setLive: (health: number, criticalHealth = 8) => { live = { ...live, health, criticalHealth, budget: fallBudget(health, criticalHealth) }; },
    onEvent: (observe: typeof observeEvent) => { observeEvent = observe; } };
}

test("hurting retries wait for free routes, require escape and a reader, and respect opt-out", async () => {
  for (const mode of ["default", "ordinary", "optout", "no_reader", "stale", "staircase"] as const) {
    const f = hurtingRun();
    using _timers = f.clock.install();
    let options: Partial<NavigationRequest> = mode === "ordinary" ? { escape: false } : mode === "optout" ? { hurtingDropRetry: false }
      : mode === "no_reader" ? { policy: createMovementPolicy({ ...f.policy, hurtingDropNow: undefined }) } : {};
    if (mode === "stale") f.onEvent(e => { if (e.kind === "step_started" && e.movement === "drop") f.setLive(9); });
    if (mode === "staircase") {
      f.fakeWorld.setCell(new Vec3(1, 60, 0), "stone");
      f.fakeWorld.setCell(new Vec3(2, 58, 0), "stone");
      options = { ...options, goal: exactBlockGoal({ x: 3, y: 57, z: 0 }) };
    }
    const result = await f.clock.settle(f.run(options), 20_000);
    assert.equal(result.kind, mode === "default" || mode === "staircase" ? "completed" : "failed");
    if (mode === "staircase") {
      assert.ok(!f.events.some(e => e.kind === "search_started" && e.reason === "calculation_failure"));
      const first = f.events.find(e => e.kind === "route_committed");
      assert.equal(first?.kind === "route_committed" && first.plan.steps.length, 3);
    // A 6-block drop with a second arrival is steered back over its landing cell (plan 2026-12-13-l6fix-long-drop Task 1): the goal
    // is the second arrival, so a continuation search follows the landing. The retry count is the searches before the route.
    } else assert.equal(f.events.filter(e => e.kind === "search_started" && e.reason !== "segment_continuation").length, mode === "default" ? 2 : mode === "stale" ? 3 : 1);
    assert.deepEqual(result.evidence.hurtingDrops, mode === "default" ? [{ blocks: 6, damage: 3 }] : undefined);
    assert.deepEqual(result.evidence.escapeRelaxed, mode === "default" ? ["fall_damage"] : []);
    assert.equal(f.navigator.active, null);
    await f.clock.advance(21_000);
    assert.equal(f.added("physicsTick"), 0);
    assert.equal(f.clock.pendingGlobalTimers(), 0);
    f.world.close();
  }
});

test("the hurting retry reads a function opt-out when it arms, at 20 and 10 tps", async () => {
  for (const rate of [20, 10] as const) {
    for (const mode of ["refused", "allowed", "spent_by_search"] as const) {
      const f = hurtingRun(6, rate);
      using _timers = f.clock.install();
      let searchesSettled = 0;
      const options: Partial<NavigationRequest> = mode === "refused" ? { hurtingDropRetry: () => false }
        : mode === "allowed" ? { hurtingDropRetry: () => true }
          : { hurtingDropRetry: () => searchesSettled === 0, onSearchSettled: () => { searchesSettled++; } };
      const result = await f.clock.settle(f.run(options), 20_000);
      const searches = f.events.filter(e => e.kind === "search_started" && e.reason !== "segment_continuation").length; // see the first test
      if (mode === "allowed") {
        assert.equal(result.kind, "completed", `${rate} tps ${mode}`);
        assert.equal(searches, 2, `${rate} tps ${mode}`);
        assert.deepEqual(result.evidence.hurtingDrops, [{ blocks: 6, damage: 3 }], `${rate} tps ${mode}`);
      } else {
        assert.equal(result.kind, "failed", `${rate} tps ${mode}`);
        assert.equal(searches, 1, `${rate} tps ${mode}`);
        assert.equal(result.evidence.hurtingDrops, undefined, `${rate} tps ${mode}`);
      }
      assert.equal(f.navigator.active, null);
      await f.clock.advance(21_000);
      assert.equal(f.added("physicsTick"), 0);
      assert.equal(f.clock.pendingGlobalTimers(), 0);
      f.world.close();
    }
  }
});

test("own regions, style relaxation and process continuation precede hurting admission", async () => {
  for (const mode of ["own_region", "style", "revised_goal", "completed", "pending_abort"] as const) {
    const f = hurtingRun();
    using _timers = f.clock.install();
    let open = false;
    let revision = 0;
    const control = new AbortController();
    const policy = createMovementPolicy({ ...f.policy,
      ...(mode === "own_region" && { ownRegionEscape: { inside: () => true, open: () => { open = true; }, close: () => { open = false; } },
        decideStep: () => open ? { kind: "allowed" } : { kind: "prohibited", reason: "own region" } }),
      ...(mode === "style" && { decideStep: () => ({ kind: "prohibited", reason: LAVA_SPREAD_REASON }) }) });
    if (mode === "own_region" || mode === "style") {
      f.fakeWorld.setCell(new Vec3(1, 62, 0), "stone"); f.fakeWorld.setCell(new Vec3(2, 62, 0), "stone");
    }
    let callbackEntered!: () => void;
    const entered = new Promise<void>(resolve => { callbackEntered = resolve; });
    let release!: () => void;
    const target = exactBlockGoal({ x: 2, y: 63, z: 0 });
    const goal: Goal = { resolve: at => revision > 0 ? target.resolve(at)
      : (mode === "own_region" || mode === "style" ? target : exactBlockGoal({ x: 2, y: 57, z: 0 })).resolve(at) };
    const pending = f.run({ policy, goal, signal: control.signal,
      ...(mode !== "own_region" && mode !== "style" && { onCalculationFailure: async () => {
        callbackEntered();
        if (mode === "pending_abort") await new Promise<void>(resolve => { release = resolve; });
        if (mode === "revised_goal") { revision++; f.fakeWorld.setCell(new Vec3(1, 62, 0), "stone"); f.fakeWorld.setCell(new Vec3(2, 62, 0), "stone"); return { kind: "continue" as const }; }
        return { kind: "completed" as const };
      } }) });
    if (mode === "pending_abort") { await f.clock.settle(entered, 10_000); control.abort("process cancelled"); release(); }
    const result = await f.clock.settle(pending, 20_000);
    assert.equal(result.kind, mode === "pending_abort" ? "stopped" : "completed", mode);
    assert.equal(f.events.filter(e => e.kind === "search_started").length, ["style", "completed", "pending_abort"].includes(mode) ? 1 : 2, mode);
    assert.ok(f.events.filter(e => e.kind === "route_committed").every(e => e.kind === "route_committed" && !e.plan.steps.some(s => s.hurtingDrop)));
    assert.equal(result.evidence.hurtingDrops, undefined);
    assert.deepEqual(result.evidence.escapeRelaxed, []);
    assert.equal(open, false);
    await f.clock.advance(21_000);
    assert.equal(f.navigator.active, null);
    assert.equal(f.added("physicsTick"), 0);
    f.world.close();
  }
});

test("each hurting landing replans from fresh health and retains earlier receipts after a failure", async () => {
  for (const failSecond of [false, true]) {
    const f = hurtingRun(6, 20, true);
    using _timers = f.clock.install();
    let landings = 0;
    f.onEvent(event => { if (event.kind === "step_completed" && event.movement === "drop") f.setLive(++landings === 1 && failSecond ? 9 : 17); });
    const result = await f.clock.settle(f.run(), 20_000);
    assert.equal(result.kind, failSecond ? "failed" : "completed");
    assert.deepEqual(result.evidence.hurtingDrops, Array.from({ length: failSecond ? 1 : 2 }, () => ({ blocks: 6, damage: 3 })));
    assert.ok(f.events.filter(e => e.kind === "route_committed").every(e => e.kind === "route_committed" &&
      e.plan.steps.filter(s => s.hurtingDrop).length <= 1));
    f.world.close();
  }
});

test("armed refusal uses the search's chosen landing and fresh health and critical line", async () => {
  for (const [blocks, initial, terminal, critical, damage] of [[37, 20, 20, 8, 34], [6, 10, 10, 8, 3], [37, 20, 18, 6, 34], [37, 20, 8, 8, 34]]) {
    const f = hurtingRun(blocks);
    using _timers = f.clock.install();
    f.setLive(initial, 8);
    let searches = 0;
    f.onEvent(event => { if (event.kind === "search_started" && ++searches === 2) f.setLive(terminal, critical); });
    const result = await f.clock.settle(f.run(), 20_000);
    assert.equal(result.kind, "failed");
    if (result.kind !== "failed" || result.failure.kind !== "no_path") assert.fail(JSON.stringify(result));
    assert.equal(result.failure.refusedDrop?.blocks, blocks);
    assert.equal(result.failure.refusedDrop?.damage, damage);
    assert.equal(result.failure.health, terminal);
    assert.equal(result.failure.criticalHealth, critical);
    assert.equal(result.evidence.hurtingDrops, undefined);
    f.world.close();
  }
});

/** Each row breaks one thing a run depends on; the run must still release the navigator and say what failed. */
const BROKEN = [
  {
    name: "a failed control release",
    breakIt: (bot: FakeNavigationBot) => {
      bot.clearOwnedControls = () => {
        throw new Error("control release failed");
      };
    },
    message: "control release failed",
    lastEvents: ["cleanup_completed", "run_settled"],
  },
  {
    name: "a failed world subscription",
    breakIt: (_bot: FakeNavigationBot, world: ReturnType<typeof flatWorld>) => {
      world.subscribe = () => {
        throw new Error("world subscription failed");
      };
    },
    message: "world subscription failed",
  },
  {
    name: "a failed goal and a failed cleanup",
    breakIt: (bot: FakeNavigationBot) => {
      bot.clearOwnedControls = () => {
        throw new Error("control release failed");
      };
    },
    goal: {
      resolve() {
        throw new Error("goal resolution failed");
      },
    } satisfies Goal,
    message: "goal resolution failed; cleanup failed: control release failed",
  },
];

test("repeated start invalidation settles as planning_stalled and releases the navigation owner", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const bot = new FakeNavigationBot();
  bot.current = { ...bot.current, position: { ...bot.current.position, x: 0.99 } };
  const world = flatWorld();
  let retries = 0;
  const navigator = createNavigator({ world, bot, telemetry: onEvent((event) => {
    if (event.kind === "search_started") {
      now += 4_000;
      if (event.reason === "start_changed") retries++;
    }
    if (event.kind === "search_slice")
      bot.current = { ...bot.current, position: { ...bot.current.position, x: bot.current.position.x < 1 ? 1.01 : 0.99 } };
  }) });
  const outcome = await settle(navigator, { goal: exactBlockGoal({ x: 6, y: 63, z: 0 }), policy: walking() });
  assert.equal(outcome.kind, "failed");
  if (outcome.kind !== "failed" || outcome.failure.kind !== "no_progress") assert.fail(JSON.stringify(outcome));
  assert.equal(outcome.failure.reason, "planning_stalled");
  assert.ok(retries >= 3);
  assert.equal(outcome.evidence.plans, 0);
  assert.equal(navigator.active, null);
  assert.equal(world.listenerCount, 0);
  assert.deepEqual(outcome.evidence.cleanup, { listeners: 0, controls: 0, expectations: 0 });
});

// ── Admission, stopping, and cleanup ─────────────────────────────────────────

test("the service admits one run and settles from observed final state", async () => {
  const world = flatWorld();
  const actuator = new FakeNavigationBot();
  const navigator = createNavigator({ world, bot: actuator, createId: () => "run-1" });
  const admission = navigator.startRun({ goal: exactBlockGoal({ x: 2, y: 63, z: 0 }), policy: createMovementPolicy() });
  assert.equal(admission.kind, "started");
  assert.equal(
    navigator.startRun({ goal: exactBlockGoal({ x: 1, y: 63, z: 0 }), policy: createMovementPolicy() }).kind,
    "busy",
  );
  if (admission.kind !== "started") return;
  const outcome = await admission.handle.outcome;
  assert.equal(outcome.kind, "completed");
  assert.equal(actuator.current.position.x, 2.5);
  assert.equal(navigator.active, null);
  assert.equal(world.listenerCount, 0);
  // Measured after cleanup, so a leak would show here rather than being hidden.
  assert.deepEqual(outcome.evidence.cleanup, { listeners: 0, controls: 0, expectations: 0 });
});

// Run 14b: a route whose owner was gone waited for a physics tick for good; its admission must not outlive it.
test("an abandoned run frees admission at once, and its aborted control stops it when it wakes", async () => {
  const world = flatWorld();
  const actuator = new FakeNavigationBot();
  let id = 0;
  const navigator = createNavigator({ world, bot: actuator, createId: () => `run-${++id}` });
  const first = navigator.startRun({ goal: exactBlockGoal({ x: 2, y: 63, z: 0 }), policy: createMovementPolicy() });
  assert.equal(first.kind, "started");
  navigator.abandonActive("its owner is gone");
  assert.equal(navigator.active, null);
  const next = navigator.startRun({ goal: exactBlockGoal({ x: -2, y: 63, z: 0 }), policy: createMovementPolicy() });
  assert.equal(next.kind, "started");
  if (first.kind !== "started" || next.kind !== "started") return;
  assert.equal((await first.handle.outcome).kind, "stopped");
  assert.equal((await next.handle.outcome).kind, "completed");
  assert.equal(actuator.current.position.x, -1.5, "only the new run moved the body");
});

test("a run stops in the words of whoever asked, before it moves, and a timeout reads as a timeout", async () => {
  const far = { goal: exactBlockGoal({ x: 6, y: 63, z: 0 }), policy: createMovementPolicy() };

  const caller = new AbortController();
  caller.abort("the requested quantity is in the inventory");
  const bot = new FakeNavigationBot();
  const byCaller = await settle(createNavigator({ world: flatWorld(), bot }), { ...far, signal: caller.signal });
  assert.equal(byCaller.kind, "stopped");
  if (byCaller.kind === "stopped") assert.equal(byCaller.reason, "the requested quantity is in the inventory");
  assert.equal(bot.current.position.x, 0.5);

  const timeout = AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError"));
  const byTimeout = await settle(createNavigator({ world: flatWorld(), bot: new FakeNavigationBot() }), {
    ...far,
    signal: timeout,
  });
  assert.equal(byTimeout.kind, "stopped");
  if (byTimeout.kind === "stopped") assert.equal(byTimeout.reason, "navigation timeout");

  const world = flatWorld();
  const navigator = createNavigator({ world, bot: new FakeNavigationBot() });
  const admission = navigator.startRun(far);
  assert.equal(admission.kind, "started");
  if (admission.kind !== "started") return;
  navigator.cancelActive("operator stop");
  const byOperator = await admission.handle.outcome;
  assert.equal(byOperator.kind, "stopped");
  if (byOperator.kind === "stopped") assert.equal(byOperator.reason, "operator stop");
  assert.equal(navigator.active, null);
  assert.equal(world.listenerCount, 0);
  assert.equal(byOperator.evidence.cleanup.listeners, 0);
});

test("a run that cannot set up or clean up reports why, releases the navigator, and admits the next run", async () => {
  for (const row of BROKEN) {
    const world = flatWorld();
    const bot = new FakeNavigationBot();
    const events: string[] = [];
    const navigator = createNavigator({ world, bot, telemetry: onEvent((event) => events.push(event.kind)) });
    const request = { goal: row.goal ?? exactBlockGoal({ x: 0, y: 63, z: 0 }), policy: createMovementPolicy() };
    const pristine = { subscribe: world.subscribe.bind(world), clearOwnedControls: bot.clearOwnedControls };
    row.breakIt(bot, world);

    const outcome = await settle(navigator, request);
    assert.equal(outcome.kind, "failed", row.name);
    if (outcome.kind !== "failed") continue;
    assert.deepEqual(outcome.failure, { kind: "internal_error", message: row.message }, row.name);
    assert.equal(outcome.evidence.cleanup.listeners, 0, row.name);
    assert.equal(world.listenerCount, 0, row.name);
    assert.equal(navigator.active, null, row.name);
    if (row.lastEvents) assert.deepEqual(events.slice(-2), row.lastEvents, row.name);

    world.subscribe = pristine.subscribe;
    bot.clearOwnedControls = pristine.clearOwnedControls;
    assert.equal(
      (await settle(navigator, { ...request, goal: exactBlockGoal({ x: 0, y: 63, z: 0 }) })).kind,
      "completed",
      row.name,
    );
  }
});

test("cancelling a stationary search releases its position hold", async () => {
  const bot = new FakeNavigationBot();
  const abort = new AbortController();
  let holding = false;
  bot.holdPosition = () => {
    holding = true;
    return () => {
      holding = false;
    };
  };
  const navigator = createNavigator({
    world: flatWorld(),
    bot,
    telemetry: onEvent((event) => {
      if (event.kind === "search_started") {
        assert.equal(holding, true);
        abort.abort("cancel during calculation");
      }
    }),
  });
  const outcome = await settle(navigator, {
    goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
    policy: createMovementPolicy(),
    signal: abort.signal,
  });
  assert.equal(outcome.kind, "stopped");
  assert.equal(holding, false);
});

for (const cancelled of [false, true]) {
  test(`an airborne search retains its hold until landing before ${cancelled ? "cancellation" : "replanning"}`, async () => {
    const bot = new FakeNavigationBot();
    const abort = new AbortController();
    let holding = false;
    let hit = false;
    let landed = false;
    bot.holdPosition = () => {
      holding = true;
      return () => {
        holding = false;
      };
    };
    bot.stabilize = async () => {
      assert.equal(holding, true, "the search must not relinquish steering during knockback");
      bot.current = observation();
      landed = true;
      return { kind: "stable" };
    };
    const navigator = createNavigator({
      world: flatWorld(),
      bot,
      telemetry: onEvent((event) => {
        if (!hit && event.kind === "search_started") {
          hit = true;
          bot.current = { ...bot.current, stance: "airborne" };
          if (cancelled) abort.abort("reflex requested body during knockback");
        }
      }),
    });
    const outcome = await settle(navigator, {
      goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
      policy: createMovementPolicy(),
      signal: abort.signal,
    });
    assert.equal(outcome.kind, cancelled ? "stopped" : "completed");
    assert.equal(landed, true);
    assert.equal(holding, false);
  });
}

for (const duringLanding of [false, true]) {
  test(`a stationary search terminated ${duringLanding ? "during" : "before"} the landing wait releases without another physics tick`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const bot = new FakeNavigationBot();
    const world = flatWorld();
    let holding = false;
    let releases = 0;
    let settlements = 0;
    let landingWaits = 0;
    let finishLanding!: () => void;
    const landing = new Promise<void>(resolve => { finishLanding = resolve; });
    bot.holdPosition = () => {
      holding = true;
      return () => { holding = false; releases++; };
    };
    // Like MineflayerBot.stabilize: reject an already-aborted signal and remove the pending wait on abort.
    bot.stabilize = async (signal) => {
      signal!.throwIfAborted();
      landingWaits++;
      let aborted!: () => void;
      const stop = new Promise<never>((_resolve, reject) => {
        aborted = () => reject(signal!.reason);
        signal!.addEventListener("abort", aborted, { once: true });
      });
      try { await Promise.race([landing, stop]); return { kind: "stable" }; }
      finally { signal!.removeEventListener("abort", aborted); }
    };
    const navigator = createNavigator({ world, bot, telemetry: onEvent(event => {
      if (event.kind === "search_started") {
        bot.current = { ...bot.current, stance: "airborne" };
        if (!duringLanding) navigator.terminateActive("footing takeover");
      }
      if (event.kind === "run_settled") settlements++;
    }) });
    const admission = navigator.startRun({ goal: nearGoal({ x: 5, y: 63, z: 0 }, 0), policy: createMovementPolicy() });
    if (admission.kind !== "started") assert.fail("navigation was not admitted");
    try {
      await flush();
      if (duringLanding) {
        assert.equal(landingWaits, 1);
        assert.equal(holding, true, "the landing wait still owns the stationary hold");
        navigator.terminateActive("footing takeover");
      }
      const outcome = await clock.settle(admission.handle.outcome, 1, 1);
      assert.equal(outcome.kind, "stopped");
      assert.equal(holding, false);
      assert.equal(landingWaits, duringLanding ? 1 : 0);
      assert.equal(releases, 1);
      assert.equal(settlements, 1);
      assert.equal(navigator.active, null);
      assert.equal(world.listenerCount, 0);
      assert.equal(bot.ticks.size, 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
      finishLanding();
      await clock.advance(2_050);
      assert.deepEqual({ holding, releases, settlements }, { holding: false, releases: 1, settlements: 1 });
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally { finishLanding(); await admission.handle.outcome; }
  });
}

test("an arrival cancelled by observed pickup is stopped rather than an internal error", async () => {
  const abort = new AbortController();
  const errors: unknown[] = [];
  const navigator = createNavigator({
    world: flatWorld(),
    bot: new FakeNavigationBot(),
    telemetry: { emit: () => undefined, error: (_runId, cause) => errors.push(cause) },
  });
  const outcome = await settle(navigator, {
    goal: exactBlockGoal({ x: 0, y: 63, z: 0 }),
    policy: createMovementPolicy(),
    signal: abort.signal,
    onArrival: () => {
      abort.abort("the requested quantity is in the inventory");
      abort.signal.throwIfAborted();
      return { kind: "completed" };
    },
  });
  assert.equal(outcome.kind, "stopped");
  assert.deepEqual(errors, []);
});

// The pinned body's ceiling is dug outside the route's steps: its confirmation must reach the mining guard too (2026-12-06).
for (const rate of [20, 10]) for (const answer of ["confirm", "unconfirmed"] as const) {
  const credit = answer === "confirm" ? "starts the mining guard's count again" : "the server never shows gives the mining guard no credit";
  test(`after three unproductive searches a held body's ceiling break ${credit}, at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const fake = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    const world = heldWorld();
    // A confirming answer shows with the server's next time packet.
    const bot = Object.assign(new HeldBot(world, answer, (show) => fake.bot.once("time", show)), { worldAge: () => fake.bot.time.age });
    const guard = new MineRouteGuard(fake.bot, new AnchorTravel());
    using run = guard.watchRun({ routesToTargets: true, nearestTargetDistance: () => 10 }, () => 0);
    using route = run.route();
    let searches = 0;
    const charge = (count: number) => {
      for (let index = 0; index < count; index += 1)
        route.options.onSearchSettled?.({ searchId: `held:${++searches}`, kind: "failed", unharvestable: new Map([[1, 1]]) });
    };
    charge(3);
    const allow = () => ({ decision: { kind: "allowed" as const }, tool: { itemType: 42, expectedTicks: 10 } });
    const admission = createNavigator({ world, bot }).startRun({ goal: exactBlockGoal({ x: 2, y: 63, z: 0 }),
      policy: createMovementPolicy({ evaluateBreak: allow }),
      routeAdmission: route.options.routeAdmission, onBreakConfirmed: route.options.onBreakConfirmed });
    if (admission.kind !== "started") assert.fail("busy");
    const outcome = await clock.settle(admission.handle.outcome, 60_000);
    assert.equal(outcome.kind, answer === "confirm" ? "completed" : "failed", JSON.stringify(outcome));
    assert.ok(bot.breaks.length >= 1, "the ceiling was dug");
    if (answer === "confirm") {
      charge(3);
      assert.equal(route.refuses(), false, "three fresh searches are not four");
    }
    charge(1);
    assert.equal(route.refuses(), true);
    guard.dispose();
  });
}

// A count that is reached while the dig is issued and unanswered, on a server that keeps moving (review 2026-12-06).
for (const rate of [20, 10]) for (const answer of ["confirm", "unconfirmed"] as const) {
  const after = answer === "confirm" ? "its confirmation withdraws the refusal" : "its failure gives no credit and leaves one refusal";
  test(`a count reached under an issued ceiling break stops nothing, and ${after}, at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const fake = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    const world = heldWorld();
    const bot = Object.assign(new HeldBot(world, answer, (show) => fake.bot.once("time", show)), { worldAge: () => fake.bot.time.age });
    const guard = new MineRouteGuard(fake.bot, new AnchorTravel());
    using run = guard.watchRun({ routesToTargets: true, nearestTargetDistance: () => 10 }, () => 0);
    using route = run.route();
    let searches = 0;
    const charge = (count: number) => {
      for (let index = 0; index < count; index += 1)
        route.options.onSearchSettled?.({ searchId: `issued:${++searches}`, kind: "failed", unharvestable: new Map([[1, 1]]) });
    };
    charge(3);
    const allow = () => ({ decision: { kind: "allowed" as const }, tool: { itemType: 42, expectedTicks: 10 } });
    const admission = createNavigator({ world, bot }).startRun({ goal: exactBlockGoal({ x: 2, y: 63, z: 0 }),
      policy: createMovementPolicy({ evaluateBreak: allow }),
      routeAdmission: route.options.routeAdmission, onBreakConfirmed: route.options.onBreakConfirmed });
    if (admission.kind !== "started") assert.fail("busy");
    await clock.advance(500);
    assert.equal(bot.breaks.length, 1, "the ceiling dig is issued and not yet answered");
    const issuedAt = fake.bot.time.age;
    charge(1);
    assert.equal(route.options.stopSignal.aborted, false, "issued work is never stopped for the count");
    const outcome = await clock.settle(admission.handle.outcome, 60_000);
    assert.ok(fake.bot.time.age > issuedAt, "the world went on under the dig");
    assert.equal(outcome.kind, answer === "confirm" ? "completed" : "failed", JSON.stringify(outcome));
    assert.equal(route.options.stopSignal.aborted, false);
    if (answer === "confirm") {
      assert.equal(route.refuses(), false, "the confirmed break withdrew the pending refusal");
      charge(3);
      assert.equal(route.refuses(), false);
      charge(1);
    }
    assert.equal(route.refuses(), true);
    assert.equal(run.settle()?.unproductiveSearches, 4);
    assert.equal(run.settle(), null, "one settlement");
    guard.dispose();
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

for (const rate of [20, 10]) {
  test(`a count reached while a ceiling break waits on a server that stops is refused once the break's own bound answers, at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const fake = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    const world = heldWorld();
    const bot = Object.assign(new HeldBot(world, "unconfirmed"), { worldAge: () => fake.bot.time.age });
    const guard = new MineRouteGuard(fake.bot, new AnchorTravel());
    using run = guard.watchRun({ routesToTargets: true, nearestTargetDistance: () => 10 }, () => 0);
    using route = run.route();
    const allow = () => ({ decision: { kind: "allowed" as const }, tool: { itemType: 42, expectedTicks: 10 } });
    const admission = createNavigator({ world, bot }).startRun({ goal: exactBlockGoal({ x: 2, y: 63, z: 0 }),
      policy: createMovementPolicy({ evaluateBreak: allow }),
      routeAdmission: route.options.routeAdmission, onBreakConfirmed: route.options.onBreakConfirmed });
    if (admission.kind !== "started") assert.fail("busy");
    await clock.advance(500);
    assert.equal(bot.breaks.length, 1, "the ceiling dig is issued and unanswered");
    for (let index = 0; index < 4; index += 1)
      route.options.onSearchSettled?.({ searchId: `held:${index}`, kind: "failed", unharvestable: new Map([[1, 1]]) });
    fake.server.stop();
    const age = fake.bot.time.age;
    // A stopped server clock ends the dig's confirmation after 20 s, well before the guard's 80 s backstop.
    const outcome = await clock.settle(admission.handle.outcome, 21_000);
    assert.equal(outcome.kind, "failed", JSON.stringify(outcome));
    assert.equal(fake.bot.time.age, age);
    assert.equal(route.options.stopSignal.aborted, false, "the guard did not cut the issued dig");
    assert.equal(run.settle()?.unproductiveSearches, 4);
    assert.equal(run.settle(), null, "one settlement");
    guard.dispose();
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("a plan-ahead search that arrives after the caller stopped the run rejects nothing unhandled", () => {
  // Live 2026-10-09: the runtime exited on the bare abort reason of a mining
  // route. The scenario runs in a child process so the runtime's own verdict
  // on an unhandled rejection is what is asserted.
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./continuation-abort.fixture.ts", import.meta.url))], {
    encoding: "utf8",
  });
  const output = `${child.stdout}${child.stderr}`;
  assert.match(output, /OUTCOME stopped arrivals=1/u, output);
  assert.doesNotMatch(output, /UNHANDLED|ERROR/u, output);
  assert.equal(child.status, 0, output);
});
