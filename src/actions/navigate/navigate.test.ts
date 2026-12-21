import { MemoryWorld as GoalTestWorld } from "../../navigation/world/memory-world.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationRuntime } from "../../navigation/index.js";
import type { Bot } from "mineflayer";
import { createMovements, createNavigationRuntime, reportNavigationDig, type NavigationResult } from "../../navigation/index.js";
import { createMovementPolicy } from "../../navigation/movements/policy.js";
import { preferredScaffoldItem } from "../../navigation/mineflayer/movement-policy.js";
import { DEFAULT_SCAFFOLD_BLOCKS } from "../../survival/policy/contract.js";
import { ActionRunner } from "../../session/action-runner.js";
import { parseNavigateRequest } from "./contract.js";
import { createNavigateAction, formatNavigateResult, navigate, toolLossObserverOf, type NavigateDependencies } from "./navigate.js";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeBotOptions, type FakeCell } from "../../test-support/fake-bot/index.js";

const goalTestWorld = new GoalTestWorld();

/** Every cell of the box from `from` to `to` (corners included) holding `block`. */
function cellsIn(from: readonly [number, number, number], to: readonly [number, number, number], block: FakeCell): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = from[0]; x <= to[0]; x++) for (let y = from[1]; y <= to[1]; y++) for (let z = from[2]; z <= to[2]; z++) cells[`${x},${y},${z}`] = block;
  return cells;
}

interface Scene {
  readonly cells?: Record<string, FakeCell>;
  /** Item name to count; 4 dirt and 11 cobblestone when neither this nor `slots` is given. */
  readonly carried?: Record<string, number>;
  readonly slots?: FakeBotOptions["slots"];
  readonly clock?: FakeBotOptions["clock"];
  readonly server?: FakeBotOptions["server"];
}

/** A bot at (0.5, 64, 0.5) on flat ground whose standing cells are at `groundY`: stone below, air from there up. */
function flatGroundBot(groundY = 64, scene: Scene = {}) {
  const harness = createFakeBot({
    groundY: groundY - 1,
    cells: scene.cells,
    carried: scene.carried ?? (scene.slots === undefined ? { dirt: 4, cobblestone: 11 } : undefined),
    slots: scene.slots,
    clock: scene.clock,
    server: scene.server,
  });
  /** Lower the count of `name` carried to `count`, as a route that placed some leaves it. */
  const useUntil = (name: string, count: number) => {
    const type = harness.bot.registry.itemsByName[name]!.id;
    harness.inventory.toss(type, harness.inventory.count(type, null) - count);
  };
  return { ...harness, useUntil };
}

function dependencies(
  run: NavigateDependencies["navigate"],
  movementOptions: unknown[] = [],
): NavigateDependencies {
  return {
    createMovements: ((_bot: Bot, options: unknown) => {
      movementOptions.push(options);
      return { name: "standard" };
    }) as unknown as typeof createMovements,
    navigate: run,
  };
}

const fakeNavigation = { cancel: () => undefined, onEvent: () => () => {} } as unknown as NavigationRuntime;

test("a 150-second reflex suspension does not trip a resumed navigate", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  const { bot } = flatGroundBot(64, { clock });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ signal }) => {
    if (++calls === 1) {
      started();
      await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
      return { status: "stopped", reason: "reflex", elapsedMs: 1 };
    }
    bot.entity.position.set(40.5, 64, 0.5);
    return { status: "completed", elapsedMs: 1 };
  }));
  const runner = new ActionRunner();
  const pending = runner.run(action, { x: 40, y: 64, z: 0, range: 0 });
  await entered;
  runner.claim("hunger_reflex", "ate bread", async () => {
    await clock.sleep(150_000);
    return { value: null, continuation: { kind: "resume" as const } };
  });
  const output = await clock.settle(pending, 152_000, 1000);
  assert.equal(output.result.status, "succeeded");
});

test("a climb-out leg and the onward route have separate windows", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  const { bot } = flatGroundBot(64, { clock });
  bot.entity.position.set(0.5, 40, 0.5);
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    await clock.sleep(100_000);
    calls++;
    if (calls === 1) return { status: "stopped", reason: "stalled", elapsedMs: 100_000 };
    if (calls === 2) bot.entity.position.set(0.5, 64, 0.5);
    else bot.entity.position.set(30.5, 64, 0.5);
    return { status: "completed", elapsedMs: 100_000 };
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 30, y: 64, z: 0, dig: true, range: 0 }), 305_000, 1000);
  assert.equal(output.result.status, "succeeded");
  assert.equal(calls, 3);
});

/** Dependencies whose movement policy prices every break with the diamond pickaxe. */
function toolLossDeps(bot: Bot, run: NavigateDependencies["navigate"]): NavigateDependencies {
  return { navigate: run, createMovements: (() => createMovementPolicy({
    priceBreak: () => ({ decision: { kind: "allowed" },
      tool: { itemType: bot.registry.itemsByName.diamond_pickaxe!.id, expectedTicks: 1 } }),
  })) as never };
}

test("dig navigation goes on when its best pickaxe tier is lost and reports it; the next navigate owns no old claim", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, inventory } = flatGroundBot(64, { clock, slots: { 36: { name: "diamond_pickaxe" }, 9: { name: "stone_pickaxe" } } });
  inventory.slots[36]!.durabilityUsed = 1560;
  const botAdded = listenersAddedSince(bot);
  const inventoryAdded = listenersAddedSince(bot.inventory);
  let stopped = false;
  let calls = 0;
  const run: NavigateDependencies["navigate"] = async ({ stopSignal, onToolSelected }) => {
    if (++calls === 1) {
      onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
      inventory.tossStack(inventory.slots[36]!);
    }
    await clock.sleep(1);
    stopped = stopSignal?.aborted === true;
    bot.entity.position.set(calls === 1 ? 10.5 : 12.5, 64, 0.5);
    return { status: "completed", elapsedMs: 1 };
  };
  const action = createNavigateAction(bot, fakeNavigation, toolLossDeps(bot, run));
  const runner = new ActionRunner();
  const output = await clock.settle(runner.run(action, { x: 10, y: 64, z: 0, dig: true }), 100);
  assert.equal(stopped, false);
  assert.equal(output.result.status, "succeeded");
  assert.ok("navigation" in output.result);
  assert.deepEqual(output.result.navigation.toolsLost, [{ item: "diamond_pickaxe", class: "pickaxe", remaining: "stone_pickaxe" }]);
  assert.match(formatNavigateResult(output.result), /Tool lost on the way: diamond_pickaxe \(pickaxe; stone_pickaxe remains\)/);
  assert.doesNotThrow(() => action.outputSchema.parse(output));
  assert.equal(botAdded("heldItemChanged"), 0);
  assert.equal(inventoryAdded("updateSlot"), 0);
  assert.equal(runner.status().activeAction, null);
  const next = await clock.settle(runner.run(action, { x: 12, y: 64, z: 0 }), 100);
  assert.equal(next.result.status, "succeeded");
  assert.ok("navigation" in next.result);
  assert.equal(next.result.navigation.toolsLost, undefined);
  assert.equal(runner.status().activeAction, null);
});

test("two losses in one walk report both with what remains at settlement", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, inventory } = flatGroundBot(64, { clock, slots: { 36: { name: "diamond_pickaxe" }, 9: { name: "stone_pickaxe" } } });
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ onToolSelected }) => {
    onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
    inventory.tossStack(inventory.slots[36]!);
    await clock.sleep(1);
    inventory.tossStack(inventory.slots[9]!);
    await clock.sleep(1);
    bot.entity.position.set(10.5, 64, 0.5);
    return { status: "completed", elapsedMs: 2 };
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 10, y: 64, z: 0 }), 100);
  assert.equal(output.result.status, "succeeded");
  assert.ok("navigation" in output.result);
  assert.deepEqual(output.result.navigation.toolsLost, [
    { item: "diamond_pickaxe", class: "pickaxe", remaining: null },
    { item: "stone_pickaxe", class: "pickaxe", remaining: null },
  ]);
  assert.match(formatNavigateResult(output.result), /stone_pickaxe \(pickaxe; no pickaxe remains\)/);
  assert.doesNotThrow(() => action.outputSchema.parse(output));
});

test("the last pickaxe gone, a crawl ends as NAVIGATION_SLOW with the loss", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, inventory } = flatGroundBot(64, { clock, slots: { 36: { name: "diamond_pickaxe" } } });
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ onToolSelected, stopSignal }) => {
    onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
    inventory.tossStack(inventory.slots[36]!);
    const movement = setInterval(() => { bot.entity.position.x += 1; }, 60_000);
    try {
      await new Promise<void>((resolve) => stopSignal!.addEventListener("abort", () => resolve(), { once: true }));
      return { status: "stopped", reason: "stopped", elapsedMs: clock.now() };
    } finally { clearInterval(movement); }
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 40, y: 64, z: 0 }), 122_000, 1000);
  assert.equal(output.result.status, "failed");
  assert.match("error" in output.result ? output.result.error : "", /^\[NAVIGATION_SLOW\]/);
  assert.ok("navigation" in output.result);
  assert.ok(output.result.navigation.digs);
  assert.deepEqual(output.result.navigation.toolsLost, [{ item: "diamond_pickaxe", class: "pickaxe", remaining: null }]);
});

test("a near target reached after the last pickaxe loss succeeds by hand", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, inventory } = flatGroundBot(64, { clock, slots: { 36: { name: "diamond_pickaxe" } } });
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ onToolSelected }) => {
    onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
    inventory.tossStack(inventory.slots[36]!);
    await clock.sleep(1);
    bot.entity.position.set(1.5, 64, 0.5);
    return { status: "completed", elapsedMs: 1 };
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 1, y: 64, z: 0, range: 0 }), 100);
  assert.equal(output.result.status, "succeeded");
  assert.ok("navigation" in output.result);
  assert.deepEqual(output.result.navigation.toolsLost, [{ item: "diamond_pickaxe", class: "pickaxe", remaining: null }]);
});

test("a loss in a climb leg that fails is still reported with the original route failure", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, inventory } = flatGroundBot(64, { clock, slots: { 36: { name: "diamond_pickaxe" } } });
  bot.entity.position.set(0.5, 40, 0.5);
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ onToolSelected }) => {
    if (++calls === 2) {
      onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
      inventory.tossStack(inventory.slots[36]!);
    }
    await clock.sleep(1);
    return { status: "stopped", reason: calls === 1 ? "original route stalled" : "climb failed", elapsedMs: 1 };
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 30, y: 64, z: 0 }), 100);
  assert.equal(calls, 2);
  assert.equal(output.result.status, "failed");
  assert.match("error" in output.result ? output.result.error : "", /original route stalled/);
  assert.ok("navigation" in output.result);
  assert.deepEqual(output.result.navigation.toolsLost, [{ item: "diamond_pickaxe", class: "pickaxe", remaining: null }]);
});

test("the swim to land records a selected tool loss before the onward walk", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, inventory } = wideSeaBot(-30, 9, { clock, slots: { 36: { name: "diamond_pickaxe" } } });
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ onToolSelected }) => {
    if (++calls === 1) {
      onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
      inventory.tossStack(inventory.slots[36]!);
    }
    await clock.sleep(1);
    bot.entity.position.set(calls === 1 ? 10.5 : 12.5, 64, 0.5);
    bot.entity.onGround = true;
    return { status: "completed", elapsedMs: 1 };
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 12, y: 64, z: 0 }), 100);
  assert.equal(output.result.status, "succeeded");
  assert.equal(calls, 2);
  assert.ok("navigation" in output.result);
  assert.deepEqual(output.result.navigation.toolsLost, [{ item: "diamond_pickaxe", class: "pickaxe", remaining: null }]);
});

for (const cancel of ["caller", "active", "request"] as const) {
  test(`a ${cancel} cancel after a loss stays a cancel and releases the observer`, async () => {
    const { bot, inventory } = flatGroundBot(64, { slots: { 36: { name: "diamond_pickaxe" } } });
    const botAdded = listenersAddedSince(bot);
    const inventoryAdded = listenersAddedSince(bot.inventory);
    const controller = new AbortController();
    const runner = new ActionRunner();
    let stoppedBeforeCancel = false;
    const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ signal, stopSignal, onToolSelected }) => {
      onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
      inventory.tossStack(inventory.slots[36]!);
      await Promise.resolve();
      stoppedBeforeCancel = stopSignal?.aborted === true;
      if (cancel === "caller") controller.abort("stop after loss");
      else if (cancel === "active") runner.cancelActive("stop after loss");
      else runner.cancelRequest(runner.request()!.id, "stop after loss");
      signal!.throwIfAborted();
      return { status: "completed", elapsedMs: 0 };
    }));
    const output = await runner.run(action, { x: 10, y: 64, z: 0 }, controller.signal);
    assert.equal(stoppedBeforeCancel, false, "the loss must leave the route running until the requested cancel");
    assert.equal(output.result.status, "cancelled");
    assert.equal("kind" in output.result ? output.result.kind : null, "runtime_failure");
    assert.equal("navigation" in output.result, false);
    assert.equal(botAdded("heldItemChanged"), 0);
    assert.equal(inventoryAdded("updateSlot"), 0);
    assert.equal(runner.status().activeAction, null);
  });
}

/** The leg's navigation evidence after an engine that takes `legMs` of the installed clock, steps the wall clock by `wallStepMs` mid-leg, then throws. */
async function faultAcrossWallStep(legMs: number, wallStepMs: number) {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  // Live the two clocks read unrelated values (uptime vs epoch): a start taken on the wrong one cannot pass.
  clock.stepWallClock(5_000);
  const { bot } = flatGroundBot(64, { clock });
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    await clock.sleep(legMs / 2);
    clock.stepWallClock(wallStepMs);
    await clock.sleep(legMs / 2);
    throw new Error("engine fault");
  }));
  const output = await clock.settle(new ActionRunner().run(action, { x: 10, y: 64, z: 0 }), legMs + 1_000);
  // `server/mcp.ts:124` parses the output; the runner never does, so a negative elapsedMs shows only here.
  assert.doesNotThrow(() => action.outputSchema.parse(output));
  assert.equal(output.result.status, "failed");
  assert.match("error" in output.result ? output.result.error : "", /engine fault/);
  return "navigation" in output.result ? output.result.navigation.elapsedMs : null;
}

test("an engine fault retains the fault and elapsed leg time across wall steps in either direction", async () => {
  for (const [legMs, wallStepMs] of [[200, -800], [3_000, 1_200]] as const)
    assert.equal(await faultAcrossWallStep(legMs, wallStepMs), legMs);
});

test("a tool lost in a 3 s leg reports elapsedMs 3000 across a 0.8 s wall step back, and the output parses", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  clock.stepWallClock(5_000);
  const { bot, inventory } = flatGroundBot(64, { clock, slots: { 36: { name: "diamond_pickaxe" }, 9: { name: "stone_pickaxe" } } });
  inventory.slots[36]!.durabilityUsed = 1560;
  const run: NavigateDependencies["navigate"] = async ({ onToolSelected }) => {
    onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
    await clock.sleep(1_500);
    clock.stepWallClock(-800);
    await clock.sleep(1_500);
    inventory.tossStack(inventory.slots[36]!);
    await Promise.resolve();
    bot.entity.position.set(10.5, 64, 0.5);
    return { status: "completed", elapsedMs: 3_000 };
  };
  const action = createNavigateAction(bot, fakeNavigation, toolLossDeps(bot, run));
  const output = await clock.settle(new ActionRunner().run(action, { x: 10, y: 64, z: 0, dig: true }), 5_000);
  assert.doesNotThrow(() => action.outputSchema.parse(output));
  assert.equal(output.result.status, "succeeded");
  assert.equal("navigation" in output.result ? output.result.navigation.elapsedMs : null, 3_000);
});

test("a midwater arrival records current completion without claiming grounded footing", async () => {
  const { bot } = flatGroundBot(59, { cells: cellsIn([-8, 59, -8], [12, 63, 8], "water") });
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    bot.entity.position.set(3.5, 61.2, 0.5);
    bot.entity.onGround = false;
    return { status: "completed", elapsedMs: 1 };
  }));
  const output = await new ActionRunner().run(action, { x: 3, y: 61, z: 0, range: 0 });
  assert.equal(output.result.status, "succeeded");
  assert.equal(output.request?.evidence?.completion.observed, true);
});

test("navigate publishes its objective: the remaining distance and a tolerance of max(1, range), null after a dimension change", async () => {
  for (const [range, tolerance] of [[0, 1], [1, 1], [3, 3]] as const) {
    const { bot } = flatGroundBot();
    const runner = new ActionRunner();
    const seen: unknown[] = [];
    const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
      bot.entity.position.set(4.5, 64, 0.5);
      seen.push(runner.request()?.evidence?.objective);
      bot.game.dimension = "the_nether";
      seen.push(runner.request()?.evidence?.objective);
      return { status: "stopped", reason: "stopped", elapsedMs: 1 };
    }));
    await runner.run(action, { x: 10, y: 64, z: 0, range });
    const remaining = Math.hypot(10 - 4.5, 0 - 0.5); // the body at (4.5, 64, 0.5), the target (10, 64, 0)
    assert.deepEqual(seen, [{ remaining, tolerance }, null], `range ${range}`);
  }
});

// The arrival test reads the feet cell (`navigationFeet`, an integer cell): a cell 1 block off is no arrival at range 0,
// and a cell at distance sqrt(10) is none at range 3.
const GOAL_CASES = [
  { range: 0, at: [10.5, 64, 0.5], onGround: true, dimension: "overworld", goalMet: true },
  { range: 0, at: [9.5, 64, 0.5], onGround: true, dimension: "overworld", goalMet: false },
  { range: 3, at: [7.5, 64, 0.5], onGround: true, dimension: "overworld", goalMet: true },
  { range: 3, at: [7.5, 64, 1.5], onGround: true, dimension: "overworld", goalMet: false },
  { range: 3, at: [10.5, 64.6, 0.5], onGround: false, dimension: "overworld", goalMet: false },
  { range: 3, at: [10.5, 64, 0.5], onGround: true, dimension: "the_nether", goalMet: false },
] as const;

for (const ticksPerSecond of [20, 10]) {
  test(`navigate publishes goalMet as its own arrival test at each case (${ticksPerSecond} tps)`, async () => {
    for (const goal of GOAL_CASES) {
      const clock = createFakeClock({ mode: "mocked" });
      using _installed = clock.install();
      const { bot } = flatGroundBot(64, { clock, server: { ticksPerSecond } });
      const runner = new ActionRunner();
      let evidence: { goalMet?: boolean; completion: { observed: boolean } } | undefined;
      const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
        const [x, y, z] = goal.at;
        bot.entity.position.set(x, y, z);
        bot.entity.onGround = goal.onGround;
        bot.game.dimension = goal.dimension;
        evidence = runner.request()?.evidence ?? undefined;
        return { status: "stopped", reason: "stopped", elapsedMs: 1 };
      }));
      await clock.settle(runner.run(action, { x: 10, y: 64, z: 0, range: goal.range }), 2_000);
      assert.equal(evidence?.goalMet, goal.goalMet, JSON.stringify(goal));
      assert.equal(evidence?.goalMet, evidence?.completion.observed, JSON.stringify(goal));
    }
  });
}

test("resumed navigation retains the request origin and stocks and sums only route elapsed time", async () => {
  const { bot, useUntil } = flatGroundBot();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let attempts = 0;
  const action = createNavigateAction(
    bot,
    fakeNavigation,
    dependencies(async ({ signal }) => {
      attempts++;
      if (attempts === 1) {
        bot.entity.position.set(2.5, 64, 0.5);
        useUntil("cobblestone", 8);
        entered();
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        return { status: "stopped", reason: "reflex", elapsedMs: 100 };
      }
      bot.entity.position.set(4.5, 64, 0.5);
      useUntil("cobblestone", 6);
      return { status: "completed", elapsedMs: 200 };
    }),
  );
  const runner = new ActionRunner();
  const pending = runner.run(action, { x: 4, y: 64, z: 0, range: 0 });
  await started;
  runner.claim("hunger_reflex", "ate bread", async () => ({ value: null, continuation: { kind: "resume" as const } }));
  const output = await pending;
  assert.equal(output.result.status, "succeeded");
  if (!("navigation" in output.result)) throw new Error("expected navigation evidence");
  assert.deepEqual(output.result.navigation.start, { x: 0.5, y: 64, z: 0.5 });
  assert.equal(output.result.navigation.elapsedMs, 300);
  assert.deepEqual(
    output.result.navigation.scaffolding.find((stock) => stock.item === "cobblestone"),
    {
      item: "cobblestone",
      inventoryBefore: 11,
      inventoryAfter: 6,
      consumed: 5,
    },
  );
});

test("a soul-sand destination is supported and its fractional physical height satisfies the exact node receipt", async () => {
  const { bot } = flatGroundBot(64, { cells: cellsIn([-8, 63, -8], [12, 63, 8], "soul_sand") });
  const run: NavigateDependencies["navigate"] = async () => {
    bot.entity.position.set(3.5, 63.875, 0.5);
    bot.entity.onGround = true;
    return { status: "completed", elapsedMs: 1 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: 3, y: 64, z: 0, range: 0 },
  );
  assert.equal(output.result.status, "succeeded");
  if (!("navigation" in output.result)) throw new Error("expected navigation evidence");
  assert.equal(output.result.navigation.remainingDistance, 0);
  assert.equal(output.result.navigation.end.y, 63.875);
});

test("surface navigation cannot succeed on a cave floor 122 blocks below the target", async () => {
  const { bot } = flatGroundBot(71);
  bot.entity.position.set(-120, -55, 30);
  const run: NavigateDependencies["navigate"] = async ({ goal }) => {
    const resolved = goal.resolve(undefined as never);
    assert.equal(resolved.kind, "active");
    if (resolved.kind === "active") {
      assert.equal(
        resolved.isSatisfied({ feet: { x: -114, y: -51, z: 8 }, remainingScaffolds: 0, overlayId: "" }, goalTestWorld),
        false,
      );
    }
    bot.entity.position.set(-113.42, -51, 9.49);
    return { status: "completed", elapsedMs: 1 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: -114, z: 8 },
  );
  assert.equal(output.result.status, "failed");
  if (!("navigation" in output.result)) throw new Error("expected navigation evidence");
  assert.equal(output.result.navigation.target.y, 71);
  assert.ok(output.result.navigation.remainingDistance !== null && output.result.navigation.remainingDistance >= 122);
});

test("omitted height refuses a canopy, overhang, or Nether roof instead of choosing its top", async () => {
  for (const roof of ["oak_leaves", "stone", "bedrock"]) {
    const { bot } = flatGroundBot(64, { cells: cellsIn([-8, 70, -8], [12, 70, 8], roof) });
    if (roof === "bedrock") bot.game.dimension = "the_nether";
    const run: NavigateDependencies["navigate"] = async ({ goal }) => {
      const resolved = goal.resolve(undefined as never);
      assert.equal(resolved.kind, "invalid");
      if (resolved.kind !== "invalid") throw new Error("Expected height refusal");
      assert.match(resolved.observation, /NAVIGATION_HEIGHT_REQUIRED.*71, 64/);
      return { status: "stopped", reason: resolved.observation, elapsedMs: 0 };
    };
    const output = await new ActionRunner().run(
      createNavigateAction(bot, fakeNavigation, dependencies(run)),
      { x: 3, z: 0 },
    );
    assert.equal(output.result.status, "failed");
    assert.match(output.result.error ?? "", /Supply y/);
  }
});

test("with near_y, a column under a canopy resolves to the floor nearest that height in one call", async () => {
  // Live 2026-10-07: each explore leg under trees was refused, then asked again with y (two calls, one shown failed).
  const { bot } = flatGroundBot(64, { cells: cellsIn([-8, 70, -8], [12, 70, 8], "oak_leaves") });
  const run: NavigateDependencies["navigate"] = async ({ goal }) => {
    const resolved = goal.resolve(undefined as never);
    assert.equal(resolved.kind, "active");
    bot.entity.position.set(3.5, 64, 0.5);
    return { status: "completed", elapsedMs: 1 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: 3, z: 0, near_y: 63 },
  );
  assert.equal(output.result.status, "succeeded", "error" in output.result ? output.result.error : "");
  if (!("navigation" in output.result)) throw new Error("expected navigation evidence");
  assert.equal(output.result.navigation.target.y, 64);
});

test("parses one absolute destination and defaults its reached range", () => {
  assert.deepEqual(parseNavigateRequest({ x: 12, y: 65, z: -4 }), {
    x: 12,
    y: 65,
    z: -4,
    nearY: null,
    openFloor: false,
    range: 1,
    scaffold: true,
    dig: true,
    build: false,
    keepItems: [],
    reserveItems: new Map(),
  });
  assert.deepEqual(parseNavigateRequest({ x: 12, z: -4, scaffold: false, dig: false }), {
    x: 12,
    y: null,
    z: -4,
    nearY: null,
    openFloor: false,
    range: 1,
    scaffold: false,
    dig: false,
    build: false,
    keepItems: [],
    reserveItems: new Map(),
  });
  for (const input of [
    {},
    { x: 1, y: 2 },
    { x: 1.5, y: 2, z: 3 },
    { x: 1, y: 2, z: 3, range: -1 },
    { x: 1, y: 2, z: 3, mode: "safe" },
    { x: 1, y: 2, z: 3, dig: "false" },
    { x: 1, y: 2, z: 3, combat: "off" },
  ]) {
    assert.throws(() => parseNavigateRequest(input));
  }
});

test("uses standard movements without an arbitrary route timeout and verifies the final position", async () => {
  const { bot, useUntil } = flatGroundBot();
  const run: NavigateDependencies["navigate"] = async (options): Promise<NavigationResult> => {
    assert.equal("timeoutMs" in options, false);
    assert.equal(Reflect.get(options.movements, "name"), "standard");
    useUntil("cobblestone", 0);
    bot.entity.position.set(9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 31_000 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    {
      x: 10,
      y: 64,
      z: 0,
      range: 1,
    },
  );

  assert.equal(output.result.status, "succeeded");
  assert.equal("navigation" in output.result ? output.result.navigation.elapsedMs : null, 31_000);
  assert.equal("navigation" in output.result ? output.result.navigation.remainingDistance : null, 1);
  assert.equal("navigation" in output.result ? output.result.navigation.digs.count : null, 0);
  assert.deepEqual("navigation" in output.result ? output.result.navigation.scaffolding : null, [
    { item: "dirt", inventoryBefore: 4, inventoryAfter: 4, consumed: 0 },
    { item: "cobblestone", inventoryBefore: 11, inventoryAfter: 0, consumed: 11 },
    { item: "cobbled_deepslate", inventoryBefore: 0, inventoryAfter: 0, consumed: 0 },
    { item: "netherrack", inventoryBefore: 0, inventoryAfter: 0, consumed: 0 },
    { item: "basalt", inventoryBefore: 0, inventoryAfter: 0, consumed: 0 },
    { item: "end_stone", inventoryBefore: 0, inventoryAfter: 0, consumed: 0 },
  ]);
});

test("digs are on every result: the blocks the route broke, how many by hand", async () => {
  const { bot } = flatGroundBot();
  const run: NavigateDependencies["navigate"] = async (): Promise<NavigationResult> => {
    reportNavigationDig(bot, { block: "stone", toolType: null, ms: 4000 });
    reportNavigationDig(bot, { block: "dirt", toolType: bot.registry.itemsByName.stone_shovel!.id, ms: 500 });
    bot.entity.position.set(9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5000 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: 10, y: 64, z: 0, range: 1 },
  );
  assert.equal(output.result.status, "succeeded");
  const digs = "navigation" in output.result ? output.result.navigation.digs : null;
  assert.equal(digs?.count, 2);
  assert.equal(digs?.byHand, 1);
  assert.equal(digs?.ms, 4500);
});

test("uses the same feet-block distance as Pathfinder when verifying completion", async () => {
  const { bot } = flatGroundBot(-59);
  const run: NavigateDependencies["navigate"] = async (): Promise<NavigationResult> => {
    // This is the real regression: entity-centre distance is 2.55, while the
    // final Pathfinder node (2, -59, 8) validly satisfies GoalNear range 2.
    bot.entity.position.set(2.5, -59, 8.5);
    return { status: "completed", elapsedMs: 100 };
  };

  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    {
      x: 0,
      y: -59,
      z: 8,
      range: 2,
    },
  );

  assert.equal(output.result.status, "succeeded");
  assert.equal("navigation" in output.result ? output.result.navigation.remainingDistance : null, 2);
  assert.equal("navigation" in output.result ? output.result.navigation.end.x : null, 2.5);
});

test("reports a Pathfinder stop with the observed partial route", async () => {
  const { bot } = flatGroundBot();
  const run: NavigateDependencies["navigate"] = async (routeBot) => {
    bot.entity.position.set(4, 64, 0);
    return { status: "stopped", reason: "No path to the goal", elapsedMs: 200 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    {
      x: 10,
      y: 64,
      z: 0,
    },
  );

  assert.equal(output.result.status, "failed");
  assert.match("error" in output.result ? output.result.error : "", /NAVIGATION_STOPPED.*No path/);
  assert.equal("navigation" in output.result ? output.result.navigation.end.x : null, 4);
});

test("an unexpected dimension change on an ordinary route still fails without a cross-world distance", async () => {
  const { bot } = flatGroundBot();
  const run: NavigateDependencies["navigate"] = async () => {
    bot.game.dimension = "the_end";
    bot.entity.position.set(100.5, 49, 0.5);
    return { status: "stopped", reason: "dimension changed to the_end", elapsedMs: 20 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: 10, y: 64, z: 0 },
  );
  assert.equal(output.result.status, "failed");
  assert.ok("navigation" in output.result);
  assert.equal(output.result.navigation.remainingDistance, null);
  assert.match(output.result.error, /NAVIGATION_DIMENSION_CHANGED/);
  assert.match(formatNavigateResult(output.result), /distance to the source-world target does not apply/);
});

test("navigation evidence reports missing dig tool families", async () => {
  for (const [slots, expected] of [
    [{ 36: { name: "wooden_pickaxe" } }, ["shovel", "axe"]],
    [{}, ["shovel", "pickaxe", "axe"]],
  ] as const) {
    const { bot } = flatGroundBot(64, { slots });
    const output = await new ActionRunner().run(
      createNavigateAction(bot, fakeNavigation, dependencies(async () => ({ status: "stopped", reason: "no path", elapsedMs: 1 }))),
      { x: 10, y: 64, z: 0, dig: true },
    );
    assert.ok("navigation" in output.result);
    assert.deepEqual(output.result.navigation.missingDigTools, expected);
  }
});

test("formats the observed route rather than only its status", () => {
  const markdown = formatNavigateResult({
    status: "succeeded",
    navigation: {
      startDimension: "overworld",
      endDimension: "overworld",
      target: { x: 10, y: 64, z: 0 },
      range: 1,
      start: { x: 0.5, y: 64, z: 0.5 },
      end: { x: 9.5, y: 64, z: 0.5 },
      remainingDistance: Math.sqrt(0.5),
      elapsedMs: 31_000,
      missingDigTools: ["shovel"],
      digs: { count: 0, ms: 0, byHand: 0, byHandMs: 0, byHandBlocks: [], fasterWith: [] },
      bucketDrops: { count: 0, waterRecovered: 0 },
      scaffolding: [
        { item: "dirt", inventoryBefore: 4, inventoryAfter: 4, consumed: 0 },
        { item: "cobblestone", inventoryBefore: 11, inventoryAfter: 0, consumed: 11 },
      ],
    },
  });

  assert.match(markdown, /0\.71 blocks/);
  assert.match(markdown, /31000 ms/);
  assert.match(markdown, /cobblestone: 11 → 0 \(used 11\)/);
  assert.match(markdown, /\*\*Warning:\*\* Missing shovel\. Navigation may be slow and inefficient\./);
});

test("omitting y resolves the surface height and measures arrival in three dimensions", async () => {
  const { bot } = flatGroundBot(71);
  let goalName = "";
  const run: NavigateDependencies["navigate"] = async (options): Promise<NavigationResult> => {
    goalName =
      options.goal.resolve(undefined as never).kind === "active"
        ? (options.goal.resolve(undefined as never) as { revision: string }).revision
        : "invalid";
    bot.entity.position.set(10.5, 71, 0.5);
    return { status: "completed", elapsedMs: 5 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: 10, z: 0 },
  );

  assert.match(goalName, /^near:/);
  assert.equal(output.result.status, "succeeded");
  if (!("navigation" in output.result)) throw new Error("expected navigation evidence");
  assert.equal(output.result.navigation.target.y, 71);
  assert.equal(output.result.navigation.remainingDistance, 0);
});

test("dig=false and scaffold=false reach the movement policy", async () => {
  const { bot } = flatGroundBot();
  const movementOptions: unknown[] = [];
  const run: NavigateDependencies["navigate"] = async (): Promise<NavigationResult> => {
    bot.entity.position.set(10.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  };
  await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run, movementOptions)),
    { x: 10, y: 64, z: 0, scaffold: false, dig: false },
  );

  assert.deepEqual(movementOptions, [{ scaffolding: false, allowDigging: false }]);
});

test("refuses a mid-air target instead of building up to it, and names the ground", async () => {
  const { bot } = flatGroundBot();
  let navigated = false;
  const run: NavigateDependencies["navigate"] = async (): Promise<NavigationResult> => {
    navigated = true;
    return { status: "completed", elapsedMs: 5 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: 120, y: 99, z: -36, range: 2 },
  );

  assert.equal(navigated, false);
  assert.equal(output.result.status, "failed");
  assert.match(output.result.error ?? "", /NAVIGATION_TARGET_UNSUPPORTED/);
  assert.match(output.result.error ?? "", /ground in that column is at y=64/);
  assert.match(output.result.error ?? "", /the standable cell there is 120, 64, -36/);
  assert.match(output.result.error ?? "", /Choose an observed supported height/);
  assert.match(output.result.error ?? "", /build: true/);
});

test("a nearby unsupported explicit height is refused without substituting the ground in its receipt", async () => {
  const { bot } = flatGroundBot(62);
  bot.entity.position.set(29.5, 62, -46.5);
  let navigated = false;
  const output = await new ActionRunner().run(
    createNavigateAction(
      bot,
      fakeNavigation,
      dependencies(async () => {
        navigated = true;
        return { status: "completed", elapsedMs: 5 };
      }),
    ),
    { x: 29, y: 63, z: -47, range: 0, dig: true, scaffold: true },
  );
  assert.equal(navigated, false);
  assert.equal(output.result.status, "failed");
  assert.match(output.result.error ?? "", /NAVIGATION_TARGET_UNSUPPORTED/);
  assert.match(output.result.error ?? "", /ground in that column is at y=62/);
  if (!("navigation" in output.result)) throw new Error("expected navigation evidence");
  assert.deepEqual(output.result.navigation.target, { x: 29, y: 63, z: -47 });
  assert.equal(output.result.navigation.remainingDistance, 1);
  assert.match(formatNavigateResult(output.result), /Target: `29, 63, -47`/);
});

test("build: true accepts a mid-air target on purpose and routes to it", async () => {
  const { bot } = flatGroundBot();
  let navigated = false;
  const run: NavigateDependencies["navigate"] = async (): Promise<NavigationResult> => {
    navigated = true;
    bot.entity.position.set(120.5, 99, -35.5);
    return { status: "completed", elapsedMs: 5 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: 120, y: 99, z: -36, range: 2, build: true },
  );

  assert.equal(navigated, true);
  assert.equal(output.result.status, "succeeded");
});

test("a supported target inside solid terrain is left to excavation policy", async () => {
  const { bot } = flatGroundBot();
  let navigated = false;
  const run: NavigateDependencies["navigate"] = async () => {
    navigated = true;
    bot.entity.position.set(0.5, 60, 0.5);
    return { status: "completed", elapsedMs: 5 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: 0, y: 60, z: 0, range: 0 },
  );
  assert.equal(navigated, true);
  assert.equal(output.result.status, "succeeded");
});

test("a target on a ledge within range is a place the bot can be", async () => {
  const { bot } = flatGroundBot(64, { cells: { "120,96,-36": "dirt" } });
  const run: NavigateDependencies["navigate"] = async (): Promise<NavigationResult> => {
    bot.entity.position.set(120.5, 97, -35.5);
    return { status: "completed", elapsedMs: 5 };
  };
  const output = await new ActionRunner().run(
    createNavigateAction(bot, fakeNavigation, dependencies(run)),
    { x: 120, y: 98, z: -36, range: 2 },
  );

  assert.equal(output.result.status, "succeeded");
});

test("a route stopped at the shore of deep open water, with no boat carried, says the way crosses it", async () => {
  // Sea from x 10 to 40 (water y 50 to 63, its surface at 63); stone up to 63 elsewhere.
  const { bot } = flatGroundBot(64, { cells: seaCells(10, 40) });
  const action = createNavigateAction(
    bot,
    fakeNavigation,
    dependencies(async () => {
      bot.entity.position.set(9.5, 64, 0.5);
      return { status: "stopped", reason: "no path found", elapsedMs: 5 };
    }),
  );
  const output = await new ActionRunner().run(action, { x: 60, y: 64, z: 0 });
  assert.equal(output.result.status, "failed");
  assert.match(
    "error" in output.result ? String(output.result.error) : "",
    /^\[NAVIGATION_DEEP_WATER\] The way to 60, 0 crosses deep open water from about 10, 0 \(31\+ blocks of it seen\); no boat is carried/u,
  );
});

test("a refused route at the shore of deep water keeps the caller's refusal, not the deep-water text", async () => {
  const { bot } = flatGroundBot(64, { cells: seaCells(10, 40) });
  const refusal = "[COVER_ROUTE_REFUSED] choose a covered target";
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    bot.entity.position.set(9.5, 64, 0.5);
    return { status: "stopped", reason: `route_refused: ${refusal}`, elapsedMs: 5, routeFailed: true, routeRefused: true };
  }));
  const output = await new ActionRunner().run(action, { x: 60, y: 64, z: 0 });
  assert.equal(output.result.status, "failed");
  const error = "error" in output.result ? String(output.result.error) : "";
  assert.ok(error.includes(refusal), error);
  assert.doesNotMatch(error, /NAVIGATION_DEEP_WATER/u);
});

test("a route with no path is planned once more with the common block the bot carries when the policy list holds none", async () => {
  const { bot, useUntil } = flatGroundBot(64, { carried: { stone: 80 } });
  const movementOptions: unknown[] = [];
  const hurtingRetries: unknown[] = [];
  let readAtFirstEnd: unknown;
  let attempts = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async (options) => {
    hurtingRetries.push(options.hurtingDropRetry);
    attempts++;
    if (attempts === 1) {
      readAtFirstEnd = (options.hurtingDropRetry as () => boolean)();
      return { status: "stopped", reason: "no path found", elapsedMs: 1, calculationFailed: true };
    }
    bot.entity.position.set(5.5, 64, 0.5);
    useUntil("stone", 74);
    return { status: "completed", elapsedMs: 1 };
  }, movementOptions));
  const output = await new ActionRunner().run(action, { x: 5, y: 64, z: 0, range: 1 });
  assert.equal(output.result.status, "succeeded");
  assert.deepEqual(movementOptions.map((options) => (options as { scaffoldFallback?: boolean }).scaffoldFallback), [undefined, true]);
  assert.equal(typeof hurtingRetries[0], "function");
  assert.equal(readAtFirstEnd, false, "try the carried bridge stock before spending health");
  assert.equal(hurtingRetries[1], undefined);
  assert.match(formatNavigateResult(output.result as never), /stone: 80 → 74 \(used 6\)/);
});

/** The retry opt-out the first attempt's route reads once it has spent the preferred stock it carried (the first search's end). */
async function retryOptOutAfterPreferredSpent(carried: Record<string, number>) {
  const preferred = DEFAULT_SCAFFOLD_BLOCKS[0]!;
  const { bot, useUntil } = flatGroundBot(64, { carried: { ...carried, [preferred]: 3 } });
  assert.notEqual(preferredScaffoldItem(bot), null);
  const reads: unknown[] = [];
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async (options) => {
    useUntil(preferred, 0);
    const option = options.hurtingDropRetry;
    reads.push(typeof option === "function" ? option() : option);
    return { status: "stopped", reason: "no path found", elapsedMs: 1, calculationFailed: true };
  }));
  await new ActionRunner().run(action, { x: 5, y: 64, z: 0, range: 1 });
  return reads[0];
}

test("a hurting retry opt-out spent preferred stock refuses the retry only while common stock is carried", async () => {
  assert.equal(await retryOptOutAfterPreferredSpent({ stone: 40 }), false);
  assert.equal(await retryOptOutAfterPreferredSpent({}), true);
});

test("a route with no path is not replanned with a fallback when the policy list already holds a scaffold block", async () => {
  const { bot } = flatGroundBot(64, { carried: { dirt: 4, stone: 80 } });
  const movementOptions: unknown[] = [];
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => (
    { status: "stopped", reason: "no path found", elapsedMs: 1, calculationFailed: true }
  ), movementOptions));
  await new ActionRunner().run(action, { x: 5, y: 64, z: 0, range: 1 });
  assert.equal(movementOptions.length, 1);
});

/** A navigate whose first attempt finds no path; `afterReplan` moves the bot and spends stock when a second attempt runs. */
async function noPathThenReplan(carried: Record<string, number>, keepItems: string[] | undefined, afterReplan: (scene: ReturnType<typeof flatGroundBot>) => void) {
  const scene = flatGroundBot(64, { carried });
  const movementOptions: unknown[] = [];
  let attempts = 0;
  const action = createNavigateAction(scene.bot, fakeNavigation, dependencies(async () => {
    attempts++;
    if (attempts === 1) return { status: "stopped", reason: "no path found", elapsedMs: 1, calculationFailed: true };
    scene.bot.entity.position.set(5.5, 64, 0.5);
    afterReplan(scene);
    return { status: "completed", elapsedMs: 1 };
  }, movementOptions));
  const output = await new ActionRunner().run(action, { x: 5, y: 64, z: 0, range: 1, ...(keepItems && { keep_items: keepItems }) });
  return { output, movementOptions, attempts };
}

test("keep_items: the fallback scaffold skips a kept item and bridges with the next block carried", async () => {
  // Dirt is the only policy block carried and it is kept, so the policy finds none; stone is not kept.
  const { output, movementOptions, attempts } = await noPathThenReplan({ dirt: 10, oak_planks: 5 }, ["dirt"], ({ useUntil }) => useUntil("oak_planks", 2));
  assert.equal(output.result.status, "succeeded");
  assert.equal(attempts, 2);
  assert.deepEqual(movementOptions.map((options) => (options as { scaffoldFallback?: boolean }).scaffoldFallback), [undefined, true]);
  const text = formatNavigateResult(output.result as never);
  assert.match(text, /oak_planks: 5 → 2 \(used 3\)/);
  assert.match(text, /dirt: 10 → 10/);
});

test("keep_items: with every carried block kept there is no fallback and the route stops", async () => {
  const { output, movementOptions, attempts } = await noPathThenReplan({ dirt: 10, oak_planks: 5 }, ["dirt", "oak_planks"], () => undefined);
  assert.equal(attempts, 1);
  assert.equal(movementOptions.length, 1);
  assert.equal(output.result.status, "failed");
  assert.match("error" in output.result ? output.result.error : "", /^\[NAVIGATION_STOPPED\] Pathfinder stopped: no path found\./);
});

test("keep_items: the movement policy never places a kept item, in the first attempt and in the fallback", async () => {
  const { movementOptions } = await noPathThenReplan({ dirt: 10, stone: 80 }, ["dirt", "cobblestone"], () => undefined);
  assert.equal(movementOptions.length, 2);
  for (const options of movementOptions) {
    assert.deepEqual((options as { protectedScaffoldNames?: string[] }).protectedScaffoldNames, ["dirt", "cobblestone"]);
  }
});

test("keep_items: the swim to land first builds its movements with the kept names too", async () => {
  const { bot } = wideSeaBot();
  const movementOptions: unknown[] = [];
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => (
    { status: "stopped", reason: "no path found", elapsedMs: 5 }
  ), movementOptions));
  await new ActionRunner().run(action, { x: -60, y: 64, z: 0, keep_items: ["dirt"] });
  assert.ok(movementOptions.length >= 2, "the swim to land and the asked route each build movements");
  for (const options of movementOptions) assert.deepEqual((options as { protectedScaffoldNames?: string[] }).protectedScaffoldNames, ["dirt"]);
});

test("keep_items: the contract accepts item ids, bounds the list and refuses anything else", () => {
  assert.deepEqual(parseNavigateRequest({ x: 1, y: 2, z: 3, keep_items: ["dirt", "oak_planks"] }).keepItems, ["dirt", "oak_planks"]);
  assert.deepEqual(parseNavigateRequest({ x: 1, y: 2, z: 3 }).keepItems, []);
  assert.doesNotThrow(() => parseNavigateRequest({ x: 1, y: 2, z: 3, keep_items: Array.from({ length: 64 }, () => "dirt") }));
  for (const keep_items of [Array.from({ length: 65 }, () => "dirt"), ["a".repeat(65)], ["Dirt"], ["minecraft:dirt"], [""], "dirt", [4]]) {
    assert.throws(() => parseNavigateRequest({ x: 1, y: 2, z: 3, keep_items }), /./u, JSON.stringify(keep_items));
  }
});

test("reserve_items: the contract takes counted items, bounds the list and the count, and the larger count of a repeat wins", () => {
  const parse = (reserve_items: unknown) => parseNavigateRequest({ x: 1, y: 2, z: 3, reserve_items });
  assert.deepEqual([...parseNavigateRequest({ x: 1, y: 2, z: 3 }).reserveItems], [], "absent: nothing reserved");
  assert.deepEqual([...parse([{ item: "dirt", count: 4 }, { item: "stone", count: 2304 }]).reserveItems], [["dirt", 4], ["stone", 2304]]);
  assert.deepEqual([...parse([{ item: "dirt", count: 4 }, { item: "dirt", count: 9 }, { item: "dirt", count: 2 }]).reserveItems], [["dirt", 9]]);
  assert.doesNotThrow(() => parse(Array.from({ length: 64 }, (_, index) => ({ item: `block_${index}`, count: 1 }))));
  const refused = [
    Array.from({ length: 65 }, (_, index) => ({ item: `block_${index}`, count: 1 })),
    [{ item: "dirt", count: 0 }],
    [{ item: "dirt", count: 2305 }],
    [{ item: "dirt", count: 1.5 }],
    [{ item: "Dirt", count: 1 }],
    [{ item: "a".repeat(65), count: 1 }],
    [{ item: "dirt", count: 1, extra: true }],
    [{ item: "dirt" }],
    "dirt",
  ];
  for (const reserve_items of refused) assert.throws(() => parse(reserve_items), /./u, JSON.stringify(reserve_items).slice(0, 80));
});

test("reserve_items: the movements get the counts, the fallback replan too; none sent, none set", async () => {
  const { movementOptions } = await noPathThenReplan({ dirt: 10, stone: 80 }, undefined, () => undefined);
  for (const options of movementOptions) assert.equal("reservedScaffoldCounts" in (options as object), false, "no reserve_items: as before");
  const scene = flatGroundBot(64, { carried: { dirt: 10, stone: 80 } });
  const reserved: unknown[] = [];
  let attempts = 0;
  const action = createNavigateAction(scene.bot, fakeNavigation, dependencies(async () => {
    attempts++;
    return attempts === 1 ? { status: "stopped", reason: "no path found", elapsedMs: 1, calculationFailed: true } : { status: "stopped", reason: "no path found", elapsedMs: 1 };
  }, reserved));
  await new ActionRunner().run(action, { x: 5, y: 64, z: 0, range: 1, reserve_items: [{ item: "dirt", count: 10 }] });
  assert.equal(reserved.length, 2, "the first attempt and the fallback replan");
  for (const options of reserved) assert.deepEqual([...((options as { reservedScaffoldCounts?: ReadonlyMap<string, number> }).reservedScaffoldCounts ?? [])], [["dirt", 10]]);
});

test("reserve_items: every carried block at its reserve leaves the fallback scaffold nothing: no replan", async () => {
  // Which block the fallback picks past a reserve is held by the movement-policy unit test; here the action's wiring.
  const scene = flatGroundBot(64, { carried: { oak_planks: 40 } });
  const options: unknown[] = [];
  const action = createNavigateAction(scene.bot, fakeNavigation, dependencies(async () => (
    { status: "stopped", reason: "no path found", elapsedMs: 1, calculationFailed: true }
  ), options));
  const output = await new ActionRunner().run(action, { x: 5, y: 64, z: 0, range: 1, reserve_items: [{ item: "oak_planks", count: 40 }] });
  assert.equal(options.length, 1, "every carried block is at its reserve: no fallback replan");
  assert.equal(output.result.status, "failed");
});

test("reserve_items: an item both kept and reserved is never placed: the name wins", async () => {
  const { movementOptions } = await noPathThenReplan({ dirt: 10, stone: 80 }, ["dirt"], () => undefined);
  assert.equal(movementOptions.length, 2);
  const scene = flatGroundBot(64, { carried: { dirt: 10, oak_planks: 5 } });
  const options: unknown[] = [];
  const action = createNavigateAction(scene.bot, fakeNavigation, dependencies(async () => (
    { status: "stopped", reason: "no path found", elapsedMs: 1, calculationFailed: true }
  ), options));
  await new ActionRunner().run(action, { x: 5, y: 64, z: 0, range: 1, keep_items: ["dirt"], reserve_items: [{ item: "dirt", count: 1 }, { item: "oak_planks", count: 99 }] });
  assert.equal(options.length, 1, "dirt kept by name, planks reserved above their count: nothing left for the fallback");
});

/**
 * Water from y 50 to its surface at 63, from x `seaFrom` to `seaTo`, across the lane z -8 to 8 the routes here keep to.
 * The lane's side land (z ±9) lies just past the shore search (`SHORE_SEARCH_RADIUS` 8, `target-ground.ts`): widen it with that radius.
 */
function seaCells(seaFrom: number, seaTo: number, extra: Record<string, FakeCell> = {}): Record<string, FakeCell> {
  return { ...cellsIn([seaFrom, 50, -8], [seaTo, 63, 8], "water"), ...extra };
}

/** A wide sea (water y 50 to 63, surface 63) from x -30 to 9, land (stone up to 63) beyond it on both sides. */
function wideSeaBot(seaFrom = -30, seaTo = 9, scene: Scene = {}) {
  const harness = flatGroundBot(64, { ...scene, cells: seaCells(seaFrom, seaTo, scene.cells) });
  harness.bot.entity.position.set(0.5, 63, 0.5);
  return harness;
}

test("at sea with no boat the bot swims to the nearest land first, then the deep-water guard refuses the crossing", async () => {
  const { bot } = wideSeaBot();
  const goals: Array<{ x: number; z: number }> = [];
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ goal }) => {
    calls++;
    goals.push(goal as unknown as { x: number; z: number });
    if (calls === 1) {
      bot.entity.position.set(10.5, 64, 0.5);
      return { status: "completed", elapsedMs: 5 };
    }
    return { status: "stopped", reason: "no path found", elapsedMs: 5 };
  }));
  const output = await new ActionRunner().run(action, { x: -60, y: 64, z: 0 });
  assert.equal(calls, 2);
  assert.equal(output.result.status, "failed");
  const error = "error" in output.result ? String(output.result.error) : "";
  assert.match(error, /\[NAVIGATION_DEEP_WATER\]/u);
  assert.match(error, /swam to land at 10, 64, 0 first/u);
});

/** A kelp column in the sea at x, z, from the floor to the surface (run 16, Yuki: kelp beside her at sea). */
function kelpColumn(x: number, z: number): Record<string, FakeCell> {
  return { ...cellsIn([x, 50, z], [x, 62, z], "kelp_plant"), [`${x},63,${z}`]: "kelp" };
}

test("a kelp column beside a bot at sea is not land: the swim goes to the real shore", async () => {
  const { bot } = wideSeaBot(-30, 9, { cells: kelpColumn(1, 0) });
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    calls++;
    if (calls === 1) {
      bot.entity.position.set(10.5, 64, 0.5);
      return { status: "completed", elapsedMs: 5 };
    }
    return { status: "stopped", reason: "no path found", elapsedMs: 5 };
  }));
  const output = await new ActionRunner().run(action, { x: -60, y: 64, z: 0 });
  assert.match("error" in output.result ? String(output.result.error) : "", /swam to land at 10, 64, 0 first/u);
});

test("a target column topped by kelp resolves to the shore, not to the sea floor under the kelp", async () => {
  const { bot } = wideSeaBot(-30, 9, { cells: kelpColumn(3, 0) });
  bot.entity.position.set(20.5, 64, 0.5);
  let revision = "";
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async (options) => {
    const resolved = options.goal.resolve(undefined as never);
    revision = resolved.kind === "active" ? resolved.revision : resolved.observation;
    return { status: "completed", elapsedMs: 5 };
  }));
  await new ActionRunner().run(action, { x: 3, z: 0 });
  assert.match(revision, /^near:10,64,0/u);
});

test("a target on the top of a kelp column is admitted water, not a mid-air target", async () => {
  const { bot } = wideSeaBot(-30, 9, { cells: kelpColumn(3, 0) });
  bot.entity.position.set(20.5, 64, 0.5);
  let routes = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    routes++;
    return { status: "completed", elapsedMs: 5 };
  }));
  const output = await new ActionRunner().run(action, { x: 3, y: 63, z: 0, range: 0 });
  assert.doesNotMatch("error" in output.result ? String(output.result.error) : "", /NAVIGATION_TARGET_UNSUPPORTED/u);
  assert.equal(routes, 1);
});

test("from a seagrass shallow, the next navigate goes straight to dry land: no swim to land first", async () => {
  const { bot } = flatGroundBot(64, { cells: { "0,64,0": "seagrass" } });
  let routes = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    routes++;
    bot.entity.position.set(10.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  }));
  const output = await new ActionRunner().run(action, { x: 10, y: 64, z: 0 });
  assert.equal(output.result.status, "succeeded");
  assert.equal(routes, 1);
});

test("from a sandbar one deep in the sea, with no boat, the bot swims to the nearest land first (reef start, owner 2026-10-19)", async () => {
  const { bot } = wideSeaBot(-30, 9, { cells: cellsIn([0, 50, 0], [0, 62, 0], "stone") });
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    calls++;
    if (calls === 1) {
      bot.entity.position.set(10.5, 64, 0.5);
      return { status: "completed", elapsedMs: 5 };
    }
    return { status: "stopped", reason: "no path found", elapsedMs: 5 };
  }));
  const output = await new ActionRunner().run(action, { x: -60, y: 64, z: 0 });
  assert.equal(calls, 2);
  assert.match("error" in output.result ? String(output.result.error) : "", /swam to land at 10, 64, 0 first/u);
});

test("at sea with no land found by the land search the asked route runs next, with no swim budget (the leg is a search, W7)", async () => {
  const { bot } = wideSeaBot(-200, 200);
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    calls++;
    return { status: "stopped", reason: "no path found", calculationFailed: true, elapsedMs: 5 };
  }));
  const output = await new ActionRunner().run(action, { x: -300, y: 64, z: 0 });
  assert.equal(calls, 2, "the land search, then the asked route");
  assert.equal(output.result.status, "failed");
  assert.doesNotMatch("error" in output.result ? String(output.result.error) : "", /swam to land|swim to land first/u);
});

test("a land leg that fails on the way still tries the asked route, and the failure names both (backlog 50)", async () => {
  const { bot } = wideSeaBot();
  const revisions: string[] = [];
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ goal }) => {
    const resolved = goal.resolve(undefined as never);
    revisions.push(resolved.kind === "active" ? resolved.revision : "invalid");
    return revisions.length === 1
      ? { status: "stopped", reason: "the swim stalled at 3, 63, 0", routeFailed: true, elapsedMs: 5 }
      : { status: "stopped", reason: "no path found", elapsedMs: 5 };
  }));
  const output = await new ActionRunner().run(action, { x: -60, y: 64, z: 0 });
  assert.equal(revisions.length, 2);
  assert.equal(revisions[0], "dry-land");
  assert.match("error" in output.result ? String(output.result.error) : "", /the swim to land first stopped: the swim stalled at 3, 63, 0/u);
});

test("after a failed land leg, the next navigate from the sea searches for land again", async () => {
  const { bot } = wideSeaBot();
  const revisions: string[] = [];
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async ({ goal }) => {
    const resolved = goal.resolve(undefined as never);
    revisions.push(resolved.kind === "active" ? resolved.revision : "invalid");
    return { status: "stopped", reason: "the swim stalled", routeFailed: true, elapsedMs: 5 };
  }));
  await new ActionRunner().run(action, { x: -60, y: 64, z: 0 });
  await new ActionRunner().run(action, { x: -60, y: 64, z: 0 });
  assert.deepEqual(revisions.filter((revision) => revision === "dry-land").length, 2);
});

test("a cancel while a stopped route is judged ends the navigate with the cancel, not a stopped result (ACT-09)", async () => {
  const { bot } = flatGroundBot(64);
  const controller = new AbortController();
  const deps = dependencies(async () => {
    controller.abort(new Error("cancelled by the runner"));
    return { status: "stopped", reason: "cancelled", elapsedMs: 0 };
  });
  await assert.rejects(
    navigate(bot, parseNavigateRequest({ x: 10, y: 64, z: 0, dig: true }), { signal: controller.signal } as never, deps),
    /cancelled by the runner/,
  );
});

test("at sea with a boat carried the route is unchanged: no land leg", async () => {
  // The boat is put down, ridden and taken back on the shared fake's server (the crossing waits on the wall clock: a mocked one).
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = wideSeaBot(-30, 9, { carried: { oak_boat: 1 }, clock });
  const startedAtX: number[] = [];
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    startedAtX.push(bot.entity.position.x);
    return { status: "stopped", reason: "no path found", elapsedMs: 5 };
  }));
  await clock.settle(new ActionRunner().run(action, { x: -60, y: 64, z: 0 }), 120_000);
  assert.equal(startedAtX[0], 0.5, "the first leg starts where she is: no swim to land first");
  assert.ok(startedAtX.length > 1 && startedAtX.at(-1)! < -28, "the boat took her over the sea, and the planner went on from the far bank");
});

test("a bot on land is not sent to land first", async () => {
  const { bot } = wideSeaBot();
  bot.entity.position.set(20.5, 64, 0.5);
  let calls = 0;
  const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
    calls++;
    return { status: "stopped", reason: "no path found", elapsedMs: 5 };
  }));
  await new ActionRunner().run(action, { x: -60, y: 64, z: 0 });
  assert.equal(calls, 1);
});

/** A sea from x 0 to `seaTo` (water y 50 to 63), land either side; the bot on the west shore. */
function swimBot(seaTo = 60, scene: Scene = {}) {
  const { bot } = wideSeaBot(0, seaTo, scene);
  bot.entity.position.set(-5.5, 64, 0.5);
  return bot;
}

/** A walk that swims east `blocks` blocks from the bot's place, one block per move, until told to stop. */
function swimming(bot: Bot, blocks: number, seaTo = 60) {
  const walk = { stoppedAt: null as number | null };
  const navigate: NavigateDependencies["navigate"] = async ({ stopSignal }) => {
    for (let moved = 0; moved < blocks; moved++) {
      const x = bot.entity.position.x + 1;
      bot.entity.position.set(x, x > seaTo + 1 ? 64 : 63, 0.5);
      bot.emit("move", bot.entity.position);
      if (stopSignal?.aborted) {
        walk.stoppedAt = x;
        return { status: "stopped", reason: String(stopSignal.reason), elapsedMs: 5 };
      }
    }
    return { status: "completed", elapsedMs: 5 };
  };
  return { navigate, walk };
}

test("a route swimming more than the swim budget through deep open water with no boat stops with the deep-water outcome", async () => {
  const bot = swimBot();
  const { navigate, walk } = swimming(bot, 40);
  const output = await new ActionRunner().run(createNavigateAction(bot, fakeNavigation, dependencies(navigate)), { x: 80, y: 64, z: 0 });
  assert.equal(output.result.status, "failed");
  const error = "error" in output.result ? String(output.result.error) : "";
  assert.match(error, /^\[NAVIGATION_DEEP_WATER\] The way to 80, 0 crosses deep open water from about \d+, 0 \(33\+ blocks of it seen\)/u);
  assert.ok(walk.stoppedAt !== null && walk.stoppedAt < 36, `stopped at ${walk.stoppedAt}`);
});

test("a swim of 20 blocks through deep water is within the budget", async () => {
  const bot = swimBot(19);
  const { navigate, walk } = swimming(bot, 26, 19);
  const output = await new ActionRunner().run(createNavigateAction(bot, fakeNavigation, dependencies(navigate)), { x: 20, y: 64, z: 0 });
  assert.equal(output.result.status, "succeeded", "error" in output.result ? String(output.result.error) : "");
  assert.equal(walk.stoppedAt, null);
});

test("the swim budget does not apply with a boat carried", async () => {
  const bot = swimBot(60, { carried: { oak_boat: 1 } });
  const { navigate, walk } = swimming(bot, 40);
  await new ActionRunner().run(createNavigateAction(bot, fakeNavigation, dependencies(navigate)), { x: 80, y: 64, z: 0 });
  assert.equal(walk.stoppedAt, null);
});

test("the swim to land and a swim with no land in reach are not stopped by the budget", async () => {
  // Land leg: land 40 blocks east; the leg's search swims there with no budget, and the asked route goes on from land.
  const near = wideSeaBot(-39, 39);
  near.bot.entity.position.set(0.5, 63, 0.5);
  const leg = swimming(near.bot, 40, 39);
  await new ActionRunner().run(createNavigateAction(near.bot, fakeNavigation, dependencies(leg.navigate)), { x: 80, y: 64, z: 0 });
  assert.equal(leg.walk.stoppedAt, null);
  // The open sea: the land search finds none, and the asked route swims free, as today.
  const open = wideSeaBot(-200, 200);
  const sea = swimming(open.bot, 40);
  let searched = false;
  const noLandThenSwim: NavigateDependencies["navigate"] = async (options) => {
    if (searched) return sea.navigate(options);
    searched = true;
    return { status: "stopped", reason: "no path found", calculationFailed: true, elapsedMs: 5 };
  };
  await new ActionRunner().run(createNavigateAction(open.bot, fakeNavigation, dependencies(noLandThenSwim)), { x: 210, y: 64, z: 0 });
  assert.equal(sea.walk.stoppedAt, null);
});

test("the legs of one navigate share one tool-loss observer, whose listeners go with the call (C14)", () => {
  const { bot } = flatGroundBot(64, { carried: {} });
  const lifetime = new AbortController();
  const listeners = () => bot.listenerCount("heldItemChanged");
  const first = toolLossObserverOf(bot, lifetime.signal);
  assert.equal(toolLossObserverOf(bot, lifetime.signal), first);
  assert.equal(toolLossObserverOf(bot, lifetime.signal), first);
  assert.equal(listeners(), 1, "three legs, one observer");
  lifetime.abort();
  assert.equal(listeners(), 0);
  assert.notEqual(toolLossObserverOf(bot, new AbortController().signal), first, "another call has its own");
});

/** A settled route out of a pocket whose evidence names the rules it used. */
function escapedResult(escapeRelaxed: readonly string[] | undefined): Parameters<typeof formatNavigateResult>[0] {
  return {
    status: "succeeded", navigation: {
      startDimension: "overworld", endDimension: "overworld", target: { x: 0, y: 55, z: 0 }, range: 1,
      start: { x: 0, y: 57, z: 0 }, end: { x: 0, y: 55, z: 0 }, remainingDistance: 0, elapsedMs: 10, scaffolding: [],
      bucketDrops: { count: 0, waterRecovered: 0 }, missingDigTools: [], escapeRelaxed,
    },
  } as unknown as Parameters<typeof formatNavigateResult>[0];
}

test("escape text names only confirmed digs and never invents a landing without its receipt", () => {
  for (const [rules, expected, absent] of [
    [["dig_straight_down", "dig_next_to_flowing_water"], /Dug down out of a pocket: your rule against digging straight down was set aside once and a dig next to flowing water was allowed/, /Dropped/],
    [["dig_straight_down"], /Dug down out of a pocket: your rule against digging straight down was set aside once\./, /flowing water/],
    [["dig_next_to_flowing_water"], /Dug out of a pocket beside flowing water: a dig that lets in flowing water was allowed once \(a water source and lava still refuse\)\./, /Dug down|digging straight down/],
    [undefined, null, /out of a pocket/],
    [["fall_damage"], null, /Dropped|Dug/],
  ] as const) {
    const text = formatNavigateResult(escapedResult(rules));
    if (expected) assert.match(text, expected);
    assert.doesNotMatch(text, absent);
  }
});

test("navigate reports confirmed hurting landings alongside digs and retains them after a later stop", async () => {
  for (const stopped of [false, true]) {
    const { bot } = flatGroundBot();
    const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => {
      bot.entity.position.set(5.5, 64, 0.5);
      const receipts = { escapeRelaxed: ["fall_damage", "dig_straight_down"], hurtingDrops: [{ blocks: 6, damage: 3 }], elapsedMs: 1 };
      return stopped ? { status: "stopped", reason: "later movement failed", ...receipts } : { status: "completed", ...receipts };
    }));
    const output = await new ActionRunner().run(action, { x: 5, y: 64, z: 0, range: 0 });
    assert.equal(output.result.status, stopped ? "failed" : "succeeded");
    const text = formatNavigateResult(output.result as never);
    assert.ok(text.includes("- Dropped 6 blocks out of a perch: about 3 health by the fall rule."), text);
    assert.match(text, /Dug down out of a pocket/);
    assert.doesNotMatch(text, /flowing water/);
  }
});

test("a refused drop uses its terminal health and danger line without inferring either from the budget", async () => {
  for (const [health, criticalHealth, blocks, damage, reason] of [
    [20, 8, 37, 34, "fatal: you have 20"], [10, 8, 6, 3, "your danger line is 8 and you have 10"],
    [18, 6, 37, 34, "fatal: you have 18"], [8, 8, 6, 3, "your danger line is 8 and you have 8"],
    [3, 8, 6, 3, "fatal: you have 3"],
  ] as const) {
    const { bot } = flatGroundBot();
    const action = createNavigateAction(bot, fakeNavigation, dependencies(async () => ({ status: "stopped", elapsedMs: 1,
      calculationFailed: true, reason: "no path found", health, criticalHealth,
      refusedDrop: { blocks, damage, landing: { x: 1, y: 64 - blocks, z: 0 }, into: "ground" } })));
    const output = await new ActionRunner().run(action, { x: 5, y: 64, z: 0, range: 0 });
    assert.equal(output.result.status, "failed");
    const text = formatNavigateResult(output.result as never);
    assert.ok(text.includes(`The nearest way down is a drop of ${blocks} blocks to 1 ${64 - blocks} 0, about ${damage} health (${reason}).`), text);
  }
});

test("a refusal reaches the navigate error", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = flatGroundBot(64, { clock });
  await using navigation = createNavigationRuntime(bot);
  navigation.setRouteAdmissionProvider(() => ({ check: () => "[COVER_ROUTE_REFUSED] the route crosses the shooter's sight" }));
  const output = await clock.settle(new ActionRunner().run(createNavigateAction(bot, navigation), { x: 10, y: 64, z: 0 }), 20_000);
  assert.equal(output.result.status, "failed");
  const error = "error" in output.result ? output.result.error : "";
  assert.match(error, /route_refused/);
  assert.match(error, /\[COVER_ROUTE_REFUSED\] the route crosses the shooter's sight/);
  assert.equal(bot.entity.position.x, 0.5, "the body did not move");
  // The next navigate request is admitted and runs: a refusal leaves no run behind.
  navigation.setRouteAdmissionProvider(null);
  const next = await clock.settle(new ActionRunner().run(createNavigateAction(bot, navigation), { x: 10, y: 64, z: 0 }), 20_000);
  assert.ok(!/busy|route_refused/i.test(JSON.stringify(next.result)), JSON.stringify(next.result));
  assert.equal(navigation.active, false);
});
