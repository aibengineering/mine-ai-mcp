// What a navigation run tells its caller about each terminal search and each server-confirmed break.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { type BreakAnswer, HeldBot, heldWorld, LEAF } from "../../test-support/held-body.js";
import { FakeNavigationBot, flatWorld, observation, onEvent, settle } from "../../test-support/navigation.js";
import type { Goal } from "../goals/goal.js";
import { exactBlockGoal } from "../goals/index.js";
import { type BreakEvaluation, createMovementPolicy, type MovementPolicy } from "../movements/policy.js";
import type { NavigationEvent } from "../telemetry/index.js";
import type { BlockPosition } from "../world/world.js";
import { EARLY_COMMIT, walking } from "./navigation-run-fixtures.test.js";
import { createNavigator } from "./navigator.js";
import type { NavigationSearchSettled } from "./process-events.js";

/** The terminal kind each search result is reported as; `progress`, `stale` and `cancelled` are not terminal calculations. */
const TERMINAL_KIND = { complete: "complete", segment_ready: "partial", no_path: "failed", limit: "failed" } as const;

const REFUSED_UNHARVESTABLE: BreakEvaluation = {
  decision: { kind: "prohibited", reason: "no carried tool can harvest this block", cause: "unharvestable", blockType: 1 },
  tool: { itemType: null, expectedTicks: 20 },
};
const FULL_SHAPE = [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }];
const ALLOW_BREAK = () => ({ decision: { kind: "allowed" as const }, tool: { itemType: 42, expectedTicks: 10 } });

test("a search reports each terminal calculation once, under the id the run announced it with", async () => {
  const cases = [
    { goal: exactBlockGoal({ x: 2, y: 63, z: 0 }), searchLimits: undefined, kind: "complete" },
    { goal: exactBlockGoal({ x: 5, y: 63, z: 5 }), searchLimits: EARLY_COMMIT, kind: "partial" },
    { goal: exactBlockGoal({ x: 2, y: 40, z: 0 }), searchLimits: undefined, kind: "failed" },
    { goal: exactBlockGoal({ x: 2, y: 40, z: 0 }), searchLimits: EARLY_COMMIT, kind: "failed" },
  ] as const;
  for (const c of cases) {
    const events: NavigationEvent[] = [];
    const settled: NavigationSearchSettled[] = [];
    const navigator = createNavigator({ world: flatWorld(), bot: new FakeNavigationBot(), telemetry: onEvent((event) => events.push(event)) });
    await settle(navigator, {
      goal: c.goal,
      policy: walking(),
      ...(c.searchLimits && { searchLimits: c.searchLimits }),
      onSearchSettled: (search) => settled.push(search),
    });
    const finished = events.flatMap((event) => {
      if (event.kind !== "search_finished") return [];
      const kind = TERMINAL_KIND[event.result as keyof typeof TERMINAL_KIND];
      return kind === undefined ? [] : [{ searchId: event.searchId, kind }];
    });
    assert.deepEqual(settled.map((search) => ({ searchId: search.searchId, kind: search.kind })), finished, c.kind);
    assert.ok(settled.some((search) => search.kind === c.kind), `${c.kind} reached`);
  }
});

test("a search that finds no route reports the block identities it refused as unharvestable, once each", async () => {
  const refused = new Set<string>();
  const settled: NavigationSearchSettled[] = [];
  const navigator = createNavigator({ world: flatWorld(), bot: new FakeNavigationBot() });
  const policy = createMovementPolicy({
    priceBreak: (_block, x, y, z) => {
      refused.add(`${x},${y},${z}`);
      return REFUSED_UNHARVESTABLE;
    },
  });
  const outcome = await settle(navigator, { goal: exactBlockGoal({ x: 2, y: 40, z: 0 }), policy, onSearchSettled: (search) => settled.push(search) });
  assert.equal(outcome.kind, "failed");
  assert.ok(refused.size > 0, "the search priced digs the policy refused");
  assert.equal(settled.length, 1, JSON.stringify(settled.map((search) => search.kind)));
  assert.deepEqual([...(settled[0]?.unharvestable ?? [])], [[1, refused.size]]);
});

/** Flat ground crossed by two walls with their gaps at opposite ends, so the way over takes several searches. */
function staggeredWallsWorld() {
  const world = flatWorld();
  for (let z = -5; z <= 5; z++) for (const y of [63, 64]) {
    if (z <= 3) world.load({ x: 1, y, z }, { stateId: 2 });
    if (z >= -3) world.load({ x: 3, y, z }, { stateId: 2 });
  }
  return world;
}

test("each search of a run reports only the refusals its own pricing made, plan-ahead searches included", async () => {
  // One search slices at a time here, so the search last announced is the one pricing. Each answers with its own
  // ordinal as the block identity, so a count leaking from another search shows under a foreign identity.
  const searches: { searchId: string; reason: string; cells: Set<string> }[] = [];
  const reported: { reason: string; counted: [number, number][]; own: [number, number][] }[] = [];
  const navigator = createNavigator({ world: staggeredWallsWorld(), bot: new FakeNavigationBot(), telemetry: onEvent((event) => {
    if (event.kind === "search_started") searches.push({ searchId: event.searchId, reason: event.reason, cells: new Set() });
  }) });
  const policy = createMovementPolicy({
    allowSprinting: false,
    priceBreak: (_block, x, y, z) => {
      searches.at(-1)!.cells.add(`${x},${y},${z}`);
      return { ...REFUSED_UNHARVESTABLE, decision: { ...REFUSED_UNHARVESTABLE.decision, blockType: searches.length } };
    },
  });
  const outcome = await settle(navigator, {
    goal: exactBlockGoal({ x: 5, y: 63, z: 5 }),
    policy,
    searchLimits: EARLY_COMMIT,
    onSearchSettled: ({ searchId, unharvestable }) => {
      const at = searches.findIndex((search) => search.searchId === searchId);
      const { reason, cells } = searches[at]!;
      reported.push({ reason, counted: [...unharvestable], own: [[at + 1, cells.size]] });
    },
  });
  assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
  assert.ok(reported.filter((search) => search.own[0]![1] > 0).length >= 2, JSON.stringify(reported));
  assert.ok(reported.some((search) => search.reason === "segment_continuation"), "a plan-ahead search reported");
  assert.deepEqual(reported.map((search) => search.counted), reported.map((search) => search.own), JSON.stringify(reported));
});

test("a search the caller cancels while it runs is not reported as a calculation", async () => {
  const settled: NavigationSearchSettled[] = [];
  const results: string[] = [];
  let started = 0;
  let cancelRun: ((reason: string) => void) | undefined;
  const navigator = createNavigator({ world: flatWorld(), bot: new FakeNavigationBot(), telemetry: onEvent((event) => {
    // The cancel lands once a search exists, so the test cannot pass on a run that never started one.
    if (event.kind === "search_started") {
      started += 1;
      cancelRun?.("stop");
    }
    if (event.kind === "search_finished") results.push(event.result);
  }) });
  const admission = navigator.startRun({ goal: exactBlockGoal({ x: 2, y: 63, z: 0 }), policy: walking(), onSearchSettled: (search) => settled.push(search) });
  if (admission.kind !== "started") assert.fail("busy");
  const handle = admission.handle;
  cancelRun = (reason) => handle.cancel(reason);
  assert.equal((await handle.outcome).kind, "stopped");
  assert.equal(started, 1, "the cancel landed on a search that had started");
  // A search the caller cancels emits no finish: nothing reports a calculation for it.
  assert.deepEqual(results, []);
  assert.deepEqual(settled, []);
});

/** Run to `goal`, and name the searches announced, their results, and the ids reported to the caller. */
async function searchesOf(navigation: {
  readonly goal: Goal;
  readonly world?: ReturnType<typeof flatWorld>;
  readonly bot?: FakeNavigationBot;
  readonly onFinished?: () => void;
}) {
  const started: string[] = [];
  const results: string[] = [];
  const reported: string[] = [];
  const navigator = createNavigator({ world: navigation.world ?? flatWorld(), bot: navigation.bot ?? new FakeNavigationBot(),
    telemetry: onEvent((event) => {
      if (event.kind === "search_started") started.push(event.searchId);
      if (event.kind !== "search_finished") return;
      results.push(event.result);
      navigation.onFinished?.();
    }) });
  const outcome = await settle(navigator, { goal: navigation.goal, policy: walking(), onSearchSettled: ({ searchId }) => reported.push(searchId) });
  return { outcome, started, results, reported };
}

test("a search whose start moved before the run judged it is not reported, and the search after it is", async () => {
  const bot = new FakeNavigationBot();
  let moved = false;
  const { outcome, started, results, reported } = await searchesOf({
    goal: exactBlockGoal({ x: 2, y: 63, z: 0 }),
    bot,
    // search_finished comes before the judge reads the body: a body moved by then is a start that changed.
    onFinished: () => {
      if (moved) return;
      moved = true;
      bot.current = observation(1, 63, 0);
    },
  });
  assert.equal(results[0], "complete", "the first search calculated a route before the body moved");
  assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
  assert.deepEqual(reported, [started[1]]);
});

test("a search that goes stale because the world closed its first step is not reported, and the search after it is", async () => {
  const world = flatWorld();
  const target = exactBlockGoal({ x: 2, y: 63, z: 0 });
  let closed = false;
  const goal: Goal = { resolve: (at) => {
    const resolved = target.resolve(at);
    if (resolved.kind !== "active") return resolved;
    return { ...resolved, isSatisfied: (node, view) => {
      const satisfied = resolved.isSatisfied(node, view);
      // The search found its arrival: the world closes the first step before the route is built back from it.
      if (satisfied && !closed) {
        closed = true;
        for (const y of [63, 64]) world.load({ x: 1, y, z: 0 }, { stateId: 3, traits: { safeToBreak: false } });
      }
      return satisfied;
    } };
  } };
  const { outcome, started, results, reported } = await searchesOf({ goal, world });
  assert.equal(results[0], "stale", JSON.stringify(results));
  assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
  assert.deepEqual(reported, [started[1]]);
});

/** Flat ground with a stone wall across the whole plain at x = 1, so the walk must break through it. */
function walledWorld() {
  const world = flatWorld();
  for (let z = -5; z <= 5; z++) for (const y of [63, 64])
    world.load({ x: 1, y, z }, { stateId: 2, collisionShapes: FULL_SHAPE, traits: { empty: false, safeToBreak: true } });
  return world;
}

/** The two ways a break gets confirmed: a route's own dig through a wall, and the ceiling over a held body, outside the route. */
const BREAK_PATHS = [
  { path: "route", world: walledWorld, policy: () => createMovementPolicy({ evaluateBreak: ALLOW_BREAK, priceBreak: ALLOW_BREAK }) },
  { path: "pin release", world: heldWorld, policy: () => createMovementPolicy({ evaluateBreak: ALLOW_BREAK }) },
] as const;

/** World ticks until a run gives up on digs the server never shows: two route digs of 100 ticks, one pin release of 300. */
const UNCONFIRMED_TICKS = { route: 200, "pin release": 300 } as const;

/** Walk past the obstacle at `rate` tps, noting when each break was reported, in fake milliseconds and world ticks from the start. */
async function breakingRun(world: ReturnType<typeof flatWorld>, policy: MovementPolicy, answer: BreakAnswer, rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const fake = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  const start = { ms: clock.now(), ticks: fake.bot.time.age };
  const since = () => ({ ms: clock.now() - start.ms, ticks: fake.bot.time.age - start.ticks });
  const reported: { cell: BlockPosition; ms: number; ticks: number }[] = [];
  const reportedBeforeAnswer: number[] = [];
  // A confirming answer shows with the server's next time packet, not with the dig.
  const bot = Object.assign(new HeldBot(world, answer, (show) => fake.bot.once("time", () => {
    reportedBeforeAnswer.push(reported.length);
    show();
  })), { worldAge: () => fake.bot.time.age });
  const admission = createNavigator({ world, bot }).startRun({ goal: exactBlockGoal({ x: 2, y: 63, z: 0 }), policy,
    onBreakConfirmed: (cell) => reported.push({ cell, ...since() }) });
  if (admission.kind !== "started") assert.fail("busy");
  const outcome = await clock.settle(admission.handle.outcome, 60_000);
  const attempted = bot.breaks.flatMap((operation) => (operation.kind === "break" ? [operation.position] : []));
  return { outcome, attempted, reported, reportedBeforeAnswer, ended: since() };
}

for (const rate of [20, 10]) test(`a confirmed break, on the route or releasing a held body, is reported once and only when the server shows it, at ${rate} tps`, async () => {
  for (const { path, world, policy } of BREAK_PATHS) {
    const run = await breakingRun(world(), policy(), "confirm", rate);
    assert.equal(run.outcome.kind, "completed", `${path}: ${JSON.stringify(run.outcome)}`);
    assert.ok(run.attempted.length >= 1, `${path}: a block was dug`);
    if (path === "pin release") assert.deepEqual(run.attempted, [LEAF]);
    assert.deepEqual(run.reported.map((report) => report.cell), run.attempted, path);
    assert.equal(run.reportedBeforeAnswer[0], 0, `${path}: nothing reported for a dig the server had not shown`);
    // The answer is 20 world ticks on, whatever the rate: 1 s at 20 tps, 2 s at 10 tps.
    assert.deepEqual({ ms: run.reported[0]?.ms, ticks: run.reported[0]?.ticks }, { ms: 20_000 / rate, ticks: 20 }, path);
  }
});

for (const rate of [20, 10]) test(`a break the server never shows, on the route or releasing a held body, reports no cell, at ${rate} tps`, async () => {
  for (const { path, world, policy } of BREAK_PATHS) {
    const run = await breakingRun(world(), policy(), "unconfirmed", rate);
    assert.equal(run.outcome.kind, "failed", `${path}: ${JSON.stringify(run.outcome)}`);
    assert.ok(run.attempted.length >= 1, `${path}: a block was dug`);
    assert.deepEqual(run.reported, [], path);
    // The run gave up on server ticks, so a slower server gets twice the time; the 50 ms is the effect's next poll.
    assert.deepEqual(run.ended, { ms: (UNCONFIRMED_TICKS[path] * 1_000) / rate + 50, ticks: UNCONFIRMED_TICKS[path] }, path);
  }
});

// A refused dig and a pin the run may not dig are answered without reading the server, so the rate changes nothing: one rate.
test("a refused break and a pin the run may not dig report no cell", async () => {
  for (const { path, world, policy } of BREAK_PATHS) {
    const run = await breakingRun(world(), policy(), "refuse", 20);
    assert.equal(run.outcome.kind, "failed", `${path}: ${JSON.stringify(run.outcome)}`);
    assert.ok(run.attempted.length >= 1, `${path}: a block was dug`);
    assert.deepEqual(run.reported, [], path);
  }
  const barred = await breakingRun(heldWorld(), createMovementPolicy({ allowDigging: false }), "confirm", 20);
  assert.equal(barred.outcome.kind, "failed", JSON.stringify(barred.outcome));
  assert.deepEqual(barred.attempted, []);
  assert.deepEqual(barred.reported, []);
});
