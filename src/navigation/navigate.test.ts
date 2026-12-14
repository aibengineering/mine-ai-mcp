/**
 * What `runNavigation` adds over the navigator it drives: one composed stop
 * signal, one result shape, and the words a caller reads when a route ends.
 * The navigator is a fake here so that only the wrapper is under test; the
 * engine's own stopping and cleanup are proven in `orchestration/`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, flush, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { flatWorld, onEvent } from "../test-support/navigation.js";
import { watch } from "../test-support/pending.js";
import { exactBlockGoal } from "./goals/index.js";
import { MineflayerBot, mineflayerBotSurface } from "./mineflayer/bot.js";
import { createMovementCatalogue } from "./movements/catalogue.js";
import { createMovementPolicy } from "./movements/policy.js";
import { runNavigation, type NavigateOptions } from "./navigate.js";
import { createNavigator, type NavigationRequest, type Navigator } from "./orchestration/navigator.js";
import type { NavigationEvidence, NavigationFailure, NavigationOutcome } from "./orchestration/outcome.js";
import type { NavigationEvent } from "./telemetry/index.js";

const evidence = (unrestoredPassages: NavigationEvidence["unrestoredPassages"] = []) =>
  ({ unrestoredPassages }) as unknown as NavigationEvidence;

/** A navigator that records each request and settles it as the test says, or reports itself busy. */
function fakeNavigator(
  outcome: (request: NavigationRequest) => NavigationOutcome | Promise<NavigationOutcome>,
  busyWith: string | null = null,
) {
  const requests: NavigationRequest[] = [];
  const navigator = {
    startRun(request: NavigationRequest) {
      requests.push(request);
      if (busyWith) return { kind: "busy", activeRunId: busyWith } as const;
      return {
        kind: "started",
        handle: { runId: "fake", outcome: Promise.resolve(outcome(request)), cancel: () => undefined },
      } as const;
    },
    setStepFieldProvider: () => undefined,
    setRouteAdmissionProvider: () => undefined,
    active: null,
    cancelActive: () => undefined,
    terminateActive: () => undefined,
    abandonActive: () => undefined,
  } satisfies Navigator;
  return { navigator, requests };
}

/** Settles as stopped once the run's composed signal fires, naming what the signal carried. */
const whenStopped = (request: NavigationRequest) =>
  new Promise<NavigationOutcome>((resolve) => {
    const signal = request.signal!;
    const settle = () => {
      const reason: unknown = signal.reason;
      resolve({
        kind: "stopped",
        reason: typeof reason === "string" ? reason : (reason as Error).name,
        evidence: evidence(),
      });
    };
    if (signal.aborted) settle();
    else signal.addEventListener("abort", settle, { once: true });
  });

const request = { movements: createMovementPolicy(), goal: exactBlockGoal({ x: 6, y: 63, z: 0 }) };

for (const exit of ["completed", "stopped", "busy", "cancelled"] as const) {
  test(`navigation releases its deadline when ${exit}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const caller = new AbortController();
    const { navigator } = fakeNavigator(() => {
      if (exit === "cancelled") caller.abort(new Error("cancelled"));
      return exit === "stopped" ? { kind: "stopped", reason: "done", evidence: evidence() } : { kind: "completed", evidence: evidence() };
    }, exit === "busy" ? "other" : null);
    const work = runNavigation(navigator, { ...request, timeoutMs: 100, signal: caller.signal });
    if (exit === "busy" || exit === "cancelled") await assert.rejects(work, /busy|cancelled/);
    else assert.equal((await work).status, exit);
    assert.equal(clock.pendingGlobalTimers(), 0);
    await clock.advance(101);
    const completed = fakeNavigator(() => ({ kind: "completed", evidence: evidence() }));
    assert.equal((await runNavigation(completed.navigator, { ...request, timeoutMs: 100 })).status, "completed");
    const next = await clock.settle(runNavigation(fakeNavigator(whenStopped).navigator, { ...request, timeoutMs: 200 }), 200);
    assert.equal(next.status === "stopped" && next.reason, "TimeoutError");
  });
}

for (const rate of [20, 10, "stopped"] as const) {
  test(`navigation still stops at its wall deadline with server ${rate}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate === "stopped" ? 20 : rate } });
    using _timers = clock.install();
    if (rate === "stopped") h.server.stop();
    const work = runNavigation(fakeNavigator(whenStopped).navigator, { ...request, timeoutMs: 2_000 });
    const result = await clock.settle(work, 2_000);
    assert.equal(result.status === "stopped" && result.reason, "TimeoutError");
    assert.equal(h.bot.time.age, rate === "stopped" ? 24_000 : 24_000 + rate * 2);
  });
}

test("the search and confirmed-break observations reach the navigator when the caller gives them, and are absent otherwise", async () => {
  const searchSettled = () => {};
  const breakConfirmed = () => {};
  const given = fakeNavigator(() => ({ kind: "completed", evidence: evidence() }));
  await runNavigation(given.navigator, { ...request, onSearchSettled: searchSettled, onBreakConfirmed: breakConfirmed });
  assert.equal(given.requests[0]?.onSearchSettled, searchSettled);
  assert.equal(given.requests[0]?.onBreakConfirmed, breakConfirmed);

  // Existing callers say nothing of them: the request carries no key at all, so their results are unchanged.
  const omitted = fakeNavigator(() => ({ kind: "completed", evidence: evidence() }));
  await runNavigation(omitted.navigator, request);
  assert.equal("onSearchSettled" in omitted.requests[0]!, false);
  assert.equal("onBreakConfirmed" in omitted.requests[0]!, false);
});

test("every way a route may stop is composed into the one signal the engine takes, and only the action's is rethrown", async () => {
  // A stop signal's words survive as the reason.
  const stop = new AbortController();
  const { navigator: stoppable } = fakeNavigator(whenStopped);
  const stopped = runNavigation(stoppable, { ...request, stopSignal: stop.signal });
  stop.abort("the requested quantity is in the inventory");
  const byStop = await stopped;
  assert.deepEqual(
    [byStop.status, byStop.status === "stopped" && byStop.reason],
    ["stopped", "the requested quantity is in the inventory"],
  );

  // The action's own cancellation is not a route result: before the run it
  // never starts one, and during the run it is rethrown to the action runner.
  const early = new AbortController();
  early.abort(new Error("action cancelled"));
  const { navigator: unstarted, requests } = fakeNavigator(whenStopped);
  await assert.rejects(runNavigation(unstarted, { ...request, signal: early.signal }), /action cancelled/);
  assert.equal(requests.length, 0);

  const late = new AbortController();
  const { navigator: interrupted } = fakeNavigator((run) => {
    late.abort(new Error("reflex took the body"));
    return whenStopped(run);
  });
  await assert.rejects(runNavigation(interrupted, { ...request, signal: late.signal }), /reflex took the body/);
});

test("a settled outcome becomes one result: failures in their own words, doorways left open appended, busy refused", async () => {
  const failed = await runNavigation(
    fakeNavigator(() => ({
      kind: "failed",
      failure: { kind: "no_progress", reason: "repeated_search", observation: "same question twice" },
      evidence: evidence(),
    })).navigator,
    request,
  );
  assert.deepEqual(
    [failed.status, failed.status === "stopped" && failed.reason],
    ["stopped", "repeated_search: same question twice"],
  );
  const stalled = await runNavigation(
    fakeNavigator(() => ({
      kind: "failed",
      failure: { kind: "no_progress", reason: "planning_stalled", observation: "20000 ms without a route commitment" },
      evidence: evidence(),
    })).navigator,
    request,
  );
  assert.equal(stalled.status, "stopped");
  assert.match(stalled.status === "stopped" ? stalled.reason : "", /planning_stalled: 20000 ms/);

  const doorway = [{ position: { x: 1, y: 63, z: 2 }, observation: "still open" }];
  const unrestored = await runNavigation(
    fakeNavigator(() => ({ kind: "stopped", reason: "no route", evidence: evidence(doorway) })).navigator,
    request,
  );
  assert.deepEqual(
    [unrestored.status, unrestored.status === "stopped" && unrestored.reason],
    ["stopped", "no route Doorway at 1,63,2: still open"],
  );

  // A cancelled action that left a door open says so in the error it throws.
  const cancelled = new AbortController();
  await assert.rejects(
    runNavigation(
      fakeNavigator(() => {
        cancelled.abort(new Error("cancelled"));
        return { kind: "completed", evidence: evidence(doorway) };
      }).navigator,
      { ...request, signal: cancelled.signal },
    ),
    /Navigation cancelled\. Doorway at 1,63,2: still open/,
  );

});

test("a route ended by a failed break names the block, and only a break is named", async () => {
  const movement = (kind: "break" | "place") => ({
    kind: "operation_failed" as const,
    stepId: "dig",
    phase: "breaking" as const,
    observation: "No face of the block at 8,-57,0 is in view",
    operation: { kind, position: { x: 8, y: -57, z: 0 } },
  });
  const repeated = await runNavigation(
    fakeNavigator(() => ({
      kind: "failed",
      failure: {
        kind: "no_progress",
        reason: "repeated_movement_failure",
        observation: "No face of the block at 8,-57,0 is in view",
        movement: movement("break"),
      },
      evidence: evidence(),
    })).navigator,
    request,
  );
  assert.deepEqual(repeated.status === "stopped" && repeated.failedBreak, { x: 8, y: -57, z: 0 });

  const once = await runNavigation(
    fakeNavigator(() => ({ kind: "failed", failure: { kind: "movement_failed", movement: movement("break") }, evidence: evidence() })).navigator,
    request,
  );
  assert.deepEqual(once.status === "stopped" && once.failedBreak, { x: 8, y: -57, z: 0 });

  const placement = await runNavigation(
    fakeNavigator(() => ({ kind: "failed", failure: { kind: "movement_failed", movement: movement("place") }, evidence: evidence() })).navigator,
    request,
  );
  assert.equal(placement.status === "stopped" && placement.failedBreak, undefined);
});

test("a route is marked failed only when the route or the movement itself failed", async () => {
  const closest = { position: { x: 0, y: 63, z: 0 }, heuristic: 1, routeCost: 1, basis: "best_heuristic_search_node" as const };
  const search = { queued: 0, visited: 9, farthestVisited: 3, generated: 9, slices: 1, computeMs: 5 };
  const movement = { kind: "operation_failed" as const, stepId: "s", phase: "moving" as const, observation: "no" };
  const failures: ReadonlyArray<readonly [NavigationFailure, boolean]> = [
    [{ kind: "no_path", search, closest }, true],
    [{ kind: "search_limit", search, limit: { kind: "search_time", limit: 2000, observed: 2001, closest } }, true],
    [{ kind: "no_progress", reason: "planning_stalled", observation: "20000 ms" }, true],
    [{ kind: "no_progress", reason: "route_refused", observation: "[COVER_ROUTE_REFUSED] x" }, true],
    [{ kind: "movement_failed", movement }, true],
    [{ kind: "invalid_goal", observation: "the goal is a portal" }, false],
    [{ kind: "world_unavailable", observation: "chunks not loaded" }, false],
    [{ kind: "resource_changed", observation: "the pickaxe is gone" }, false],
    [{ kind: "restoration_incomplete", observation: "a doorway stayed open" }, false],
    [{ kind: "internal_error", message: "boom" }, false],
  ];
  for (const [failure, expected] of failures) {
    const result = await runNavigation(fakeNavigator(() => ({ kind: "failed", failure, evidence: evidence() })).navigator, request);
    assert.equal(result.status === "stopped" && result.routeFailed === true, expected, failure.kind);
    // Only a refusal by the caller's route admission carries the marker that stops the action's recovery legs.
    const refused = failure.kind === "no_progress" && failure.reason === "route_refused";
    assert.equal(result.status === "stopped" && result.routeRefused === true, refused, failure.kind);
  }
  const stopped = await runNavigation(fakeNavigator(() => ({ kind: "stopped", reason: "the pickaxe broke", evidence: evidence() })).navigator, request);
  assert.equal(stopped.status === "stopped" && stopped.routeFailed, undefined);
});

test("an escape request reaches the run as an escape, and a plain one does not", async () => {
  const { navigator, requests } = fakeNavigator(() => ({ kind: "completed", evidence: evidence() }));
  await runNavigation(navigator, { ...request, escape: true });
  await runNavigation(navigator, request);
  assert.deepEqual(requests.map((started) => started.escape), [true, undefined]);
});

test("the public route forwards hurting opt-out and preserves only observed landing and refusal evidence", async () => {
  const drop = { blocks: 6, damage: 3 };
  const refusedDrop = { blocks: 37, damage: 34, landing: { x: 1, y: 26, z: 0 }, into: "ground" as const };
  for (const exit of ["completed", "stopped", "failed", "cancelled"] as const) {
    const caller = new AbortController();
    const { navigator, requests } = fakeNavigator(() => {
      if (exit === "cancelled") caller.abort(new Error("cancel before takeoff"));
      const observed = { ...evidence(), ...(exit !== "cancelled" && { hurtingDrops: [drop], escapeRelaxed: ["fall_damage"] }) };
      return exit === "failed" ? { kind: "failed", failure: { kind: "no_path", refusedDrop, health: 18, criticalHealth: 6,
        search: { visited: 1, generated: 1, computeMs: 0, queued: 0, slices: 1, farthestVisited: 0 },
        closest: { position: { x: 0, y: 63, z: 0 }, heuristic: 1, routeCost: 0, basis: "best_heuristic_search_node" } }, evidence: observed }
        : exit === "stopped" ? { kind: "stopped", reason: "stopped after landing", evidence: observed }
          : { kind: "completed", evidence: observed };
    });
    const pending = runNavigation(navigator, { ...request, signal: caller.signal, hurtingDropRetry: false });
    if (exit === "cancelled") await assert.rejects(pending, /cancel before takeoff/);
    else {
      const result = await pending;
      assert.deepEqual(result.hurtingDrops, [drop], `${exit}: the wrapper lost the confirmed landing`);
      if (result.status === "stopped") {
        assert.deepEqual(result.refusedDrop, exit === "failed" ? refusedDrop : undefined);
        assert.equal(result.health, exit === "failed" ? 18 : undefined);
        assert.equal(result.criticalHealth, exit === "failed" ? 6 : undefined);
      }
    }
    assert.equal(requests[0]!.hurtingDropRetry, false);
  }
  const defaults = fakeNavigator(() => ({ kind: "completed", evidence: evidence() }));
  const plain = await runNavigation(defaults.navigator, request);
  assert.equal(defaults.requests[0]!.hurtingDropRetry, undefined);
  assert.equal(plain.hurtingDrops, undefined, "no receipt before takeoff");
});

/** Exercise the public wrapper and actual navigator on a supported floor. */
function supportedNavigation(observe?: (event: NavigationEvent, bot: ReturnType<typeof createFakeBot>["bot"]) => void) {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot } = createFakeBot({ clock, position: new Vec3(0.5, 63, 0.5), simulatePhysics: true });
  const world = flatWorld();
  const port = mineflayerBotSurface(bot);
  const events: NavigationEvent[] = [];
  const policies = new Set<ReturnType<typeof createMovementPolicy>>();
  const catalogue = createMovementCatalogue();
  const navigator = createNavigator({
    world, bot: new MineflayerBot(port, world), telemetry: onEvent((event) => {
      events.push(event);
      observe?.(event, bot);
    }),
    catalogue: { generate: (...args) => { policies.add(args[1].policy); return catalogue.generate(...args); } },
  });
  const goal = exactBlockGoal({ x: 2, y: 63, z: 0 });
  const start = (supportedWalkGuard?: NavigateOptions["supportedWalkGuard"], lifetime?: Pick<NavigateOptions, "signal" | "timeoutMs">) =>
    runNavigation(navigator, { ...request, ...lifetime, goal, ...(supportedWalkGuard && { supportedWalkGuard }) });
  const left = listenersAddedSince(bot);
  return { clock, bot, port, world, navigator, events, policies, start, left };
}

test("knockback before the guarded preparation look retains admission until landing", async () => {
  let noteImpulse!: () => void;
  let knockedBack = false;
  const impulse = new Promise<void>((resolve) => { noteImpulse = resolve; });
  const run = supportedNavigation((event, bot) => {
    if (event.kind !== "step_started" || knockedBack) return;
    knockedBack = true;
    bot.entity.position.y = 63.4;
    bot.entity.onGround = false;
    bot.physicsEnabled = false;
    noteImpulse();
  });
  using _clock = run.clock.install();
  const route = run.start(() => null);
  const stopped = watch(route);
  await run.clock.settle(impulse, 3_000);
  await flush();
  assert.equal(stopped.over, false, "guarded route must retain ownership until the airborne body lands");
  assert.equal(run.bot.getControlState("forward"), false);
  await assert.rejects(run.start(), /Navigation is busy/);
  run.bot.entity.position.y = 63;
  run.bot.entity.onGround = true;
  run.bot.physicsEnabled = true;
  const result = await run.clock.settle(route, 3_000);
  assert.equal(result.status, "stopped");
  assert.match(result.reason, /lost supported footing/);
  assert.equal(run.left("physicsTick"), 0);
  assert.equal((await run.clock.settle(run.start(), 3_000)).status, "completed");
  assert.equal(run.world.listenerCount, 0);
});

test("a guarded route refuses once with the caller's evidence and an ordinary successor reaches the goal", async () => {
  const run = supportedNavigation();
  using _clock = run.clock.install();
  let calls = 0;
  const observation = "The held shield no longer covers the route.";
  const refused = await run.clock.settle(run.start(() => { calls++; return observation; }), 3_000);
  assert.equal(refused.status, "stopped", "the caller's veto must stop the real navigator");
  assert.equal(refused.routeRefused, true);
  assert.equal(refused.reason, `route_refused: ${observation}`);
  assert.equal(calls, 1);
  const evidence = run.events.filter((event) => event.kind === "route_refused");
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0]?.observation, observation);
  assert.ok(evidence[0]?.planId);
  assert.equal(run.bot.entity.position.x, 0.5);
  assert.equal(run.left("physicsTick"), 0);
  assert.equal(run.world.listenerCount, 0);
  assert.ok(run.policies.size > 0);
  for (const policy of run.policies) {
    assert.deepEqual([policy.allowDigging, policy.allowPlacing, policy.allowDoors, policy.allowSprinting], [false, false, false, false]);
    assert.equal(policy.decideMovement?.("step_up", { x: 0, y: 63, z: 0 }, { x: 1, y: 64, z: 0 }).kind, "prohibited");
  }
  run.policies.clear();
  const next = await run.clock.settle(run.start(), 3_000);
  assert.equal(next.status, "completed");
  assert.equal(run.bot.entity.position.floored().x, 2);
  assert.equal(calls, 1);
  assert.ok(run.policies.size > 0);
  for (const policy of run.policies)
    assert.deepEqual([policy.allowDigging, policy.allowPlacing, policy.allowDoors, policy.allowSprinting], [true, true, true, true]);
  assert.equal(run.left("physicsTick"), 0);
  assert.equal(run.world.listenerCount, 0);
});

for (const stop of ["caller abort", "cancelActive", "timeout"] as const) {
  test(`a guarded route releases before its successor on ${stop}`, async () => {
    const run = supportedNavigation();
    using _clock = run.clock.install();
    const control = new AbortController();
    let noteForward!: () => void;
    const forward = new Promise<void>((resolve) => { noteForward = resolve; });
    const setControlState = run.port.setControlState;
    run.port.setControlState = (...args) => {
      setControlState(...args);
      if (args[0] === "forward" && args[1]) noteForward();
    };
    const old = run.start(() => null, stop === "timeout" ? { timeoutMs: 500 } : { signal: control.signal });
    await run.clock.settle(forward, 3_000);
    if (stop === "caller abort") {
      const cause = new Error("caller withdrew");
      const rejected = assert.rejects(old, (error) => error === cause);
      control.abort(cause);
      await run.clock.settle(rejected, 3_000);
    } else {
      if (stop === "cancelActive") run.navigator.cancelActive("active route stopped");
      else run.bot.physicsEnabled = false;
      const settled = await run.clock.settle(old, 3_000);
      assert.equal(settled.status, "stopped");
      assert.equal(settled.reason, stop === "timeout" ? "navigation timeout" : "active route stopped");
    }
    assert.equal(run.left("physicsTick"), 0);
    assert.equal(run.bot.getControlState("forward"), false);
    run.bot.physicsEnabled = true;
    assert.equal((await run.clock.settle(run.start(), 3_000)).status, "completed");
    assert.equal(run.left("physicsTick"), 0);
    assert.equal(run.world.listenerCount, 0);
  });
}

test("an approving guard that transfers control cannot steer or clear its successor's inputs", async () => {
  const run = supportedNavigation();
  using _clock = run.clock.install();
  const reportSupported = () => { run.bot.entity.onGround = true; };
  run.bot.prependListener("physicsTick", reportSupported);
  let oldSteering = 0;
  const look = run.port.look!;
  run.port.look = (...args) => {
    oldSteering++;
    return look(...args);
  };
  const stop = run.start(() => {
    if (run.bot.getControlState("forward")) {
      run.bot.off("physicsTick", reportSupported);
      run.navigator.abandonActive("reflex took control");
      run.bot.setControlState("sneak", true);
    }
    return null;
  });
  const result = await run.clock.settle(stop, 3_000);
  assert.equal(result.status, "stopped");
  assert.equal(result.reason, "reflex took control");
  assert.equal(oldSteering, 0);
  assert.equal(run.bot.getControlState("forward"), false);
  assert.equal(run.bot.getControlState("sneak"), true);
  run.bot.setControlState("sneak", false);
  assert.equal((await run.clock.settle(run.start(), 3_000)).status, "completed");
  assert.equal(run.left("physicsTick"), 0);
  assert.equal(run.world.listenerCount, 0);
});

test("abandoning guarded preparation preserves the next route's controls through the late look acknowledgment", async () => {
  const run = supportedNavigation();
  using _clock = run.clock.install();
  let finishOldLook!: () => void;
  const oldLook = new Promise<void>((resolve) => { finishOldLook = resolve; });
  let noteLook!: () => void;
  const started = new Promise<void>((resolve) => { noteLook = resolve; });
  let noteForward!: () => void;
  const forward = new Promise<void>((resolve) => { noteForward = resolve; });
  const lookAt = run.port.lookAt;
  const setControlState = run.port.setControlState;
  run.port.lookAt = async (...args) => {
    run.port.lookAt = lookAt;
    await lookAt(...args);
    noteLook();
    await oldLook;
  };
  run.port.setControlState = (...args) => {
    setControlState(...args);
    if (args[0] === "forward" && args[1]) noteForward();
  };
  const old = run.start(() => null);
  const stopped = watch(old);
  try {
    await run.clock.settle(started, 3_000);
    run.navigator.abandonActive("death transferred control");
    const next = run.start();
    await run.clock.settle(forward, 3_000);
    await flush();
    assert.equal(stopped.over, true, "the abandoned route must settle without its old look acknowledgment");
    const settled = await old;
    assert.equal(settled.status, "stopped");
    assert.equal(settled.reason, "death transferred control");
    finishOldLook();
    await run.clock.advance(0);
    assert.equal(run.bot.getControlState("forward"), true);
    assert.equal((await run.clock.settle(next, 3_000)).status, "completed");
    assert.equal(run.left("physicsTick"), 0);
    assert.equal(run.world.listenerCount, 0);
  } finally {
    finishOldLook();
  }
});

/** A route that takes `legMs` of the installed clock, steps the wall clock by `wallStepMs` in the middle, and completes. */
async function elapsedAcrossWallStep(legMs: number, wallStepMs: number): Promise<number> {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  // Live the two clocks read unrelated values (uptime vs epoch): a start taken on the wrong one cannot pass.
  clock.stepWallClock(5_000);
  const { navigator } = fakeNavigator(async () => {
    await clock.sleep(legMs / 2);
    clock.stepWallClock(wallStepMs);
    await clock.sleep(legMs / 2);
    return { kind: "completed", evidence: evidence() };
  });
  const result = await clock.settle(runNavigation(navigator, request), legMs + 1_000);
  assert.equal(result.status, "completed");
  return result.elapsedMs;
}

test("elapsedMs ignores backwards and forwards wall-clock steps on short and long routes", async () => {
  for (const [legMs, wallStepMs] of [[3_000, -800], [200, -800], [3_000, 1_200]] as const) {
    assert.equal(await elapsedAcrossWallStep(legMs, wallStepMs), legMs);
  }
});
