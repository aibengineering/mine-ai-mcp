// A mining run under the route guard: what its routes and work report, the boundaries that end it, and what outlives it.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { AnchorTravel } from "../../../session/anchor-travel.js";
import { createFakeBot, createFakeClock, type FakeHarness } from "../../../test-support/fake-bot/index.js";
import { harvestToolsOf } from "../../../world/block-kind.js";
import type { NavigateOptions, NavigationResult } from "../../index.js";
import { MemoryWorld } from "../../world/memory-world.js";
import { mine, type MineRequest } from "./mine-process.js";
import { MineRouteGuard } from "./mine-route-guard.js";
import { MineTargeting } from "./mine-targeting.js";

/** Clock one run may use, ms. */
const RUN_BOUND_MS = 60_000;
/** The qualified backstop and the stopped-clock bound as literals, so a changed constant turns the deadline cases red. */
const BACKSTOP_MS = 80_000;
const STOPPED_MS = 20_000;

const FEET = new Vec3(0.5, 64, 0.5);
/** The dirt target a route walks at: eight blocks east, in the open. */
const TARGET = "8,64,0";

type Leg = (route: Route) => Promise<NavigationResult> | NavigationResult;

/** What a scripted route does with the options mining drove it with. */
interface Route {
  readonly options: NavigateOptions;
  /** Report `count` failed searches, each of which met three stone cells no carried tool harvests. */
  charge(count: number): void;
  /** The route admission's answer at a commit or step boundary. */
  boundary(): string | null;
}

interface SceneOptions {
  readonly server?: 20 | 10 | "stopped";
  /** Cells of dirt, the block the requests mine. */
  readonly targets?: readonly string[];
}

function scene(options: SceneOptions = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const rate = options.server ?? 20;
  const cells = Object.fromEntries((options.targets ?? [TARGET]).map((cell) => [cell, "dirt"]));
  const harness: FakeHarness = createFakeBot({ clock, cells, groundY: null, position: FEET.clone(),
    server: { ticksPerSecond: rate === "stopped" ? 20 : rate } });
  if (rate === "stopped") harness.server.stop();
  harness.bot.entity.onGround = true;
  const { bot } = harness;
  const guard = new MineRouteGuard(bot, new AnchorTravel());
  const timersBefore = clock.pendingGlobalTimers();
  let searches = 0;
  let scanClock = 0;
  const stone = bot.registry.blocksByName.stone!.id;
  const driven: NavigateOptions[] = [];
  const routeOf = (navigation: NavigateOptions): Route => ({
    options: navigation,
    charge(count) {
      for (let index = 0; index < count; index += 1) {
        searches += 1;
        navigation.onSearchSettled?.({ searchId: `run:search:${searches}`, kind: "failed", unharvestable: new Map([[stone, 3]]) });
      }
    },
    boundary: () => navigation.routeAdmission?.()?.check({ start: bot.entity.position.floored(), steps: [] }, new MemoryWorld()) ?? null,
  });
  const request = (legs: readonly Leg[], overrides: Partial<MineRequest> = {}): MineRequest => {
    let next = 0;
    return {
      routeGuard: guard,
      matches: (block) => block.name === "dirt",
      canMine: () => ({ kind: "mineable", routeMayBreak: true }),
      matchingStateIds: new Set([bot.registry.blocksByName.dirt!.defaultState!]),
      collects: () => true,
      isSatisfied: () => false,
      observedInventoryGain: () => 0,
      movements: {} as MineRequest["movements"],
      castSearchRadius: 64,
      explore: false,
      maximumBreaks: 4,
      // Each look at the targets is a refresh interval after the last: the scan always reads the world again.
      now: () => (scanClock += 1_000),
      route: async (navigation) => {
        driven.push(navigation);
        const leg = legs[next++];
        assert.ok(leg, "mining asked for a route the scene does not script");
        return leg(routeOf(navigation));
      },
      breakInPlace: async () => ({ status: "broken" }),
      placeInto: async () => ({ kind: "failed", error: "the fake bot places nothing" }),
      cast: null,
      ...overrides,
    };
  };
  return {
    ...harness, clock, guard, driven, routeOf,
    request,
    /** Run mining over the scripted routes on the scene's clock. */
    run: (legs: readonly Leg[], overrides: Partial<MineRequest> = {}) =>
      clock.settle(mine(bot, request(legs, overrides)), RUN_BOUND_MS),
    /** The same run with the clock left to the test or to the scripted route itself. */
    start: (legs: readonly Leg[], overrides: Partial<MineRequest> = {}) => mine(bot, request(legs, overrides)),
    /** Timers held beyond those of the scene itself. */
    heldTimers: () => clock.pendingGlobalTimers() - timersBefore,
    [Symbol.dispose]() {
      guard.dispose();
      timers[Symbol.dispose]();
    },
  };
}

const completed: NavigationResult = { status: "completed", elapsedMs: 0 };
/** What navigation answers a route its admission refused. */
const refused: NavigationResult = { status: "stopped", reason: "route_refused", elapsedMs: 0, routeRefused: true, routeFailed: true };

/** A route that spends the attempt's four searches and is refused at its next boundary. */
const spendsEverySearch: Leg = (route) => {
  route.charge(4);
  assert.notEqual(route.boundary(), null, "the fourth unproductive search refuses the next boundary");
  return refused;
};

/** A route that ends once the guard (or anyone) stops it. */
function untilStopped(route: Route): Promise<NavigationResult> {
  return new Promise((resolve) => {
    const stop = route.options.stopSignal!;
    const settle = () => resolve({ status: "stopped", reason: String(stop.reason), elapsedMs: 0 });
    if (stop.aborted) settle();
    else stop.addEventListener("abort", settle, { once: true });
  });
}

for (const rate of [20, 10] as const) {
  test(`the fourth unproductive search refuses the next boundary and mining settles unreachable with what the searches met, at ${rate} tps`, async () => {
    using s = scene({ server: rate });
    const result = await s.run([(route) => {
      route.charge(3);
      assert.equal(route.boundary(), null, "three searches leave the route running");
      route.charge(1);
      assert.notEqual(route.boundary(), null);
      return refused;
    }]);
    const tools = harvestToolsOf(s.bot, "stone");
    assert.equal(result.status, "unreachable");
    assert.deepEqual(result.routingRefusal, { unproductiveSearches: 4, limit: 4, walked: 0 });
    assert.deepEqual(result.sealed, [{
      blocks: [{ name: "stone", cause: "unharvestable", toolClass: "pickaxe", tools, faceCount: 12 }],
      toolClass: "pickaxe", tools,
    }]);
    assert.equal(s.driven.length, 1, "no further route is asked for");
    assert.equal(s.heldTimers(), 0);
  });
}

/** Each way a run gets somewhere, applied after three searches. */
const PROGRESS: readonly { readonly name: string; readonly make: (s: ReturnType<typeof scene>, route: Route, gain: () => void) => unknown }[] = [
  { name: "a confirmed break", make: (_s, route) => route.options.onBreakConfirmed?.({ x: 3, y: 64, z: 3 }) },
  { name: "an inventory gain", make: (_s, _route, gain) => gain() },
  { name: "a complete search", make: (_s, route) => route.options.onSearchSettled?.({ searchId: "run:search:complete", kind: "complete", unharvestable: new Map() }) },
  { name: "an arrival", make: (s, route) => route.options.onArrival?.({ goalRevision: "r", node: {} as never,
    observation: { position: s.bot.entity.position } as never, signal: new AbortController().signal }) },
  { name: "a nearer approach", make: (s) => { s.bot.entity.position = new Vec3(3.5, 64, 0.5); } },
];

for (const rate of [20, 10] as const) for (const source of PROGRESS) {
  test(`${source.name} after three searches starts the count again, at ${rate} tps`, async () => {
    using s = scene({ server: rate });
    let gained = 0;
    const result = await s.run([async (route) => {
      route.charge(3);
      await source.make(s, route, () => { gained += 1; });
      assert.equal(route.boundary(), null);
      route.charge(3);
      assert.equal(route.boundary(), null, "three fresh searches are not four");
      route.charge(1);
      assert.notEqual(route.boundary(), null);
      return refused;
    }], { observedInventoryGain: () => gained });
    assert.equal(result.routingRefusal?.unproductiveSearches, 4);
  });
}

test("a farther stance, or a nearer candidate dropping out, is no progress", async () => {
  for (const change of ["walked away", "nearer target gone"] as const) {
    using s = scene({ targets: ["4,64,0", TARGET] });
    const result = await s.start([async (route) => {
      route.charge(3);
      if (change === "walked away") s.bot.entity.position = new Vec3(-3.5, 64, 0.5);
      else s.world.setCell(new Vec3(4, 64, 0), "air");
      route.options.goal.resolve({ position: s.bot.entity.position, entities: new Map() } as never);
      assert.equal(route.boundary(), null);
      route.charge(1);
      assert.notEqual(route.boundary(), null, change);
      return refused;
    }]);
    assert.equal(result.routingRefusal?.unproductiveSearches, 4, change);
  }
});

for (const swing of ["broken", "failed"] as const) {
  test(`a dig in reach the server ${swing === "broken" ? "confirms starts the count again" : "refuses gives no credit"}`, async () => {
    using s = scene({ targets: ["1,64,0", TARGET] });
    s.bot.entity.onGround = false;
    let secondBoundary: string | null = null;
    await s.run([
      (route) => {
        route.charge(3);
        s.bot.entity.onGround = true;
        // A changed target set: the route's end gives up no target.
        s.world.setCell(new Vec3(9, 64, 0), "dirt");
        return completed;
      },
      (route) => {
        route.charge(1);
        secondBoundary = route.boundary();
        if (secondBoundary !== null) return refused;
        route.charge(3);
        assert.notEqual(route.boundary(), null);
        return refused;
      },
    ], {
      canMine: (block) => ({ kind: "mineable", routeMayBreak: block.position.x !== 1 }),
      breakInPlace: async () => {
        if (swing === "failed") return { status: "failed", reason: "the server refused the dig", cause: "stance" };
        s.world.setCell(new Vec3(1, 64, 0), "air");
        return { status: "broken" };
      },
    });
    assert.equal(secondBoundary === null, swing === "broken");
  });
}

test("a failed calculation that reaches the count ends the route and gives up no target", async () => {
  using s = scene();
  const result = await s.run([async (route) => {
    route.charge(4);
    const answer = await route.options.onCalculationFailure?.({
      failure: { kind: "no_path", search: { queued: 0, visited: 1, farthestVisited: 0, generated: 1, slices: 1, computeMs: 1 },
        closest: { position: { x: 2, y: 64, z: 0 }, heuristic: 6, routeCost: 0, basis: "best_heuristic_search_node" } },
      observation: { position: s.bot.entity.position } as never, signal: new AbortController().signal,
    });
    assert.deepEqual(answer, { kind: "completed" });
    return completed;
  }]);
  assert.equal(result.routingRefusal?.unproductiveSearches, 4);
  assert.doesNotMatch(result.reason ?? "", /no path found/u);
});

test("a gain that lands between the refusal and its settlement keeps mining and gives up no target", async () => {
  using s = scene();
  let gained = 0;
  const result = await s.run([
    (route) => {
      route.charge(4);
      assert.notEqual(route.boundary(), null);
      gained = 1;
      return refused;
    },
    (route) => {
      assert.equal(route.boundary(), null);
      return spendsEverySearch(route);
    },
  ], { observedInventoryGain: () => gained });
  assert.equal(s.driven.length, 2);
  assert.equal(result.routingRefusal?.unproductiveSearches, 4, "the one target is still there to walk at");
});

test("a boundary with the eyes under water is admitted, so a swim back to air is never refused", async () => {
  using s = scene();
  await s.run([(route) => {
    route.charge(4);
    for (const y of [64, 65]) s.world.setCell(new Vec3(0, y, 0), "water");
    assert.equal(route.boundary(), null);
    for (const y of [64, 65]) s.world.setCell(new Vec3(0, y, 0), "air");
    assert.notEqual(route.boundary(), null);
    assert.equal(route.boundary(), null, "the refused route is asked again only by what navigation owes the body");
    return refused;
  }]);
});

test("searches made while exploring, with no target to walk at, are not counted", async () => {
  using s = scene({ targets: [] });
  const result = await s.start([async (route) => {
    route.charge(6);
    assert.equal(route.boundary(), null);
    s.world.setCell(new Vec3(8, 64, 0), "dirt");
    route.options.goal.resolve({ position: s.bot.entity.position, entities: new Map() } as never);
    assert.equal(route.boundary(), null, "the searches before the target was found are not held against it");
    return spendsEverySearch(route);
  }], { explore: true });
  assert.deepEqual(result.sealed?.[0]?.blocks.map((block) => block.faceCount), [12]);
});

test("a route stopped for any reason other than the guard, with the searches spent, settles the refusal once", async () => {
  using s = scene();
  const result = await s.run([(route) => {
    route.charge(4);
    return { status: "stopped", reason: "cancelled", elapsedMs: 0 };
  }]);
  assert.equal(result.routingRefusal?.unproductiveSearches, 4);
  assert.equal(s.driven.length, 1);
  assert.equal(s.heldTimers(), 0);
});

test("a policy stop beside a pending refusal ends the run stopped, with no refusal", async () => {
  using s = scene();
  const policy = new AbortController();
  const result = await s.run([(route) => {
    route.charge(4);
    policy.abort("a tool the run needs was lost");
    return { status: "stopped", reason: "a tool the run needs was lost", elapsedMs: 0 };
  }], { stopSignal: policy.signal });
  assert.equal(result.status, "stopped");
  assert.equal(result.routingRefusal, undefined);
  assert.equal(s.driven.length, 1);
  assert.equal(s.heldTimers(), 0);
});

test("searches that met nothing unharvestable never end a route, however long", async () => {
  using s = scene();
  const result = await s.start([async (route) => {
    for (let index = 0; index < 6; index += 1)
      route.options.onSearchSettled?.({ searchId: `run:unarmed:${index}`, kind: "failed", unharvestable: new Map() });
    await s.clock.advance(2 * BACKSTOP_MS, 1_000);
    assert.equal(route.boundary(), null);
    assert.equal(route.options.stopSignal?.aborted, false);
    return spendsEverySearch(route);
  }]);
  assert.equal(result.routingRefusal?.unproductiveSearches, 4);
});

test("cast water to recover is no target the guard counts searches against", () => {
  using s = scene();
  const targeting = new MineTargeting(s.bot, s.request([]));
  targeting.refresh();
  assert.equal(targeting.routesToTargets, true);
  targeting.recoverWater(new Vec3(3, 64, 0));
  assert.equal(targeting.routesToTargets, false);
});

for (const rate of [20, 10] as const) {
  test(`past the backstop a moving server's route is ended at its next boundary, not from the timer, at ${rate} tps`, async () => {
    using s = scene({ server: rate });
    const start = s.bot.time.age;
    const result = await s.start([async (route) => {
      route.charge(1);
      assert.equal(route.boundary(), null);
      await s.clock.advance(BACKSTOP_MS + 2 * STOPPED_MS, 500);
      assert.equal(route.options.stopSignal?.aborted, false);
      assert.ok(s.bot.time.age - start >= (BACKSTOP_MS / 1_000) * rate, "the world went on");
      assert.notEqual(route.boundary(), null);
      return refused;
    }]);
    assert.deepEqual(result.routingRefusal, { unproductiveSearches: 1, limit: 4, walked: 0 });
    assert.equal(s.heldTimers(), 0);
  });

  test(`a server that stops after the backstop ends the waiting route within the stopped-clock bound, once, at ${rate} tps`, async () => {
    using s = scene({ server: rate });
    const running = mine(s.bot, s.request([(route) => {
      route.charge(1);
      return untilStopped(route);
    }]));
    await s.clock.advance(BACKSTOP_MS + 10_000, 100);
    s.server.stop();
    const age = s.bot.time.age;
    // The age last moved at most one time packet (20 ticks) before the stop.
    await s.clock.advance(STOPPED_MS - 20_000 / rate - 500, 100);
    assert.equal(s.driven[0]!.stopSignal?.aborted, false);
    const result = await s.clock.settle(running, 20_000 / rate + 2_000);
    assert.equal(s.bot.time.age, age);
    assert.deepEqual(result.routingRefusal, { unproductiveSearches: 1, limit: 4, walked: 0 });
    assert.equal(s.driven.length, 1);
    assert.equal(s.heldTimers(), 0);
  });
}

test("a server stopped all along ends the waiting route one stopped-clock bound after the backstop", async () => {
  using s = scene({ server: "stopped" });
  const age = s.bot.time.age;
  const running = mine(s.bot, s.request([(route) => {
    route.charge(1);
    return untilStopped(route);
  }]));
  await s.clock.advance(BACKSTOP_MS + STOPPED_MS - 500, 100);
  assert.equal(s.driven[0]!.stopSignal?.aborted, false);
  const result = await s.clock.settle(running, 2_000);
  assert.equal(s.bot.time.age, age);
  assert.equal(result.routingRefusal?.unproductiveSearches, 1);
  assert.equal(s.heldTimers(), 0);
  await s.clock.advance(2 * BACKSTOP_MS, 1_000);
  assert.equal(s.driven.length, 1);
});

/** The ways a run ends without settling: the request or the active run cancelled, a reflex taking the body, a cleanup that throws. */
const INTERRUPTIONS = [
  { name: "a cancelled run", charged: 3 },
  { name: "a cancel while the refusal is pending", charged: 4 },
  { name: "a cancel after the backstop expired", charged: 1 },
  { name: "a route whose cleanup throws", charged: 3 },
] as const;

for (const interruption of INTERRUPTIONS) {
  test(`${interruption.name} leaves no deadline, and the next run of the attempt goes on from its count`, async () => {
    using s = scene();
    const cancel = new AbortController();
    const first = s.start([async (route) => {
      route.charge(interruption.charged);
      if (interruption.name === "a route whose cleanup throws") throw new Error("cleanup failed");
      if (interruption.name === "a cancel after the backstop expired") await s.clock.advance(BACKSTOP_MS, 1_000);
      cancel.abort(new Error("a reflex took the body"));
      throw cancel.signal.reason;
    }], { signal: cancel.signal });
    await assert.rejects(first, /cleanup failed|a reflex took the body/u);
    assert.equal(s.heldTimers(), 0);
    // The reflex carries the body off and gives it back: neither the time nor the walk is the attempt's.
    await s.clock.advance(2 * BACKSTOP_MS, 1_000);
    s.bot.entity.position = new Vec3(-60.5, 64, 0.5);
    const before = s.driven.length;
    const result = await s.run(interruption.charged === 4 ? [] : [(route) => {
      assert.equal(route.boundary(), null, "an interrupted count is not an expired one");
      route.charge(4 - interruption.charged);
      assert.notEqual(route.boundary(), null);
      return refused;
    }]);
    assert.deepEqual(result.routingRefusal, { unproductiveSearches: 4, limit: 4, walked: 0 });
    assert.equal(s.driven.length - before, interruption.charged === 4 ? 0 : 1);
    assert.equal(s.heldTimers(), 0);
  });
}

test("callbacks of a route that has ended change nothing", async () => {
  using s = scene({ targets: [TARGET, "9,64,0"] });
  let first: Route | undefined;
  const result = await s.run([
    (route) => {
      first = route;
      route.charge(3);
      return { status: "stopped", reason: "test stop", elapsedMs: 0 };
    },
    (route) => {
      first!.options.onBreakConfirmed?.({ x: 3, y: 64, z: 3 });
      first!.charge(2);
      assert.equal(route.boundary(), null);
      assert.equal(first!.boundary(), null);
      route.charge(1);
      assert.notEqual(route.boundary(), null);
      return refused;
    },
  ]);
  assert.deepEqual(result.sealed?.[0]?.blocks.map((block) => block.faceCount), [12]);
});

test("the refusal says how far the attempt walked", async () => {
  using s = scene();
  const result = await s.start([async (route) => {
    for (let step = 1; step <= 5; step += 1) {
      s.bot.entity.position = new Vec3(0.5 - step, 64, 0.5);
      await s.clock.advance(100);
    }
    return spendsEverySearch(route);
  }]);
  assert.equal(result.routingRefusal?.walked, 5);
});
