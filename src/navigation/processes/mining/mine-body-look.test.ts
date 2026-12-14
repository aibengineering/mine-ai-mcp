/**
 * A body in a lava closure cell refuses its target, and the miner looks at that cell once more where it would end short
 * (LC4): real navigation, real digs and real placements on the shared fake, the body a pig the server spawns and removes.
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import {
  AGE_HEARD_MS,
  createBodyCells,
  FEWEST_LOOK_TICKS,
  idleNow,
  keyOf,
  LEAVES_AFTER_TICKS,
  MOST_LOOK_TICKS,
  NO_WAIT_TICKS,
  passingPig,
} from "../../../test-support/body-cell-pigs.js";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { carriedSolidBlocks, placeSolidBlockInto } from "../../../world/placement.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../../world/world-age.js";
import { installNativeDigClock } from "../../mineflayer/native-dig-clock.js";
import { createMovements, createNavigationRuntime } from "../../runtime.js";
import { mine, type MineRequest, type MineResult, type MineTarget } from "./mine-process.js";
import { MineTargeting } from "./mine-targeting.js";

const RATES = [20, 10] as const;
const FEET = new Vec3(0.5, 64, 0.5);
/** The target east of the bot, and the lava source on its south face: the cell a seal must close. */
const A = new Vec3(1, 64, 0);
const A_LAVA = new Vec3(1, 64, 1);
/** The lava source on A's north face, in the scenes with two. */
const A_NORTH_LAVA = new Vec3(1, 64, -1);
/** A second target west of the bot with no liquid beside it. */
const B = new Vec3(-1, 64, 0);
const ORE = "iron_ore";
/** Clock one run may take in a test: two stall bounds, two drop loiters and room. */
const RUN_BOUND_MS = 90_000;

/** The shared fake with a stone target beside lava, a real navigation runtime and the bodies the server holds. */
async function scene(ticksPerSecond: number, lava: readonly Vec3[] = [A_LAVA], feet: Vec3 = FEET) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({
    position: feet,
    carried: { cobblestone: 8, diamond_pickaxe: 1 },
    // Ore, not the fake's stone ground: a scan taken from farther off must still hold the target.
    cells: Object.fromEntries([[keyOf(A), ORE], ...lava.map((cell) => [keyOf(cell), "lava"])]),
    clock,
    server: { ticksPerSecond },
  });
  const { bot } = harness;
  // The production dig clock: a break returns on the server's removal, which the fake server then sends.
  installNativeDigClock(bot);
  const timers = clock.install();
  const navigation = createNavigationRuntime(bot);
  await clock.advance(AGE_HEARD_MS);

  const bodies = createBodyCells(harness);
  const placeInto: MineRequest["placeInto"] = async (placementBot, position, options) => {
    const cell = new Vec3(position.x, position.y, position.z);
    return bodies.record(cell, () => placeSolidBlockInto(placementBot, cell, carriedSolidBlocks(placementBot)[0] ?? null, options));
  };
  /** A run that mines the ore until every cell of `wanted` is air. */
  const request = (wanted: readonly Vec3[] = [A], extra: Partial<MineRequest> = {}): MineRequest => ({
    matches: (block) => block.name === ORE,
    // A stands beside lava, so it is broken in place after a seal; B likewise stays on the spot.
    canMine: () => ({ kind: "mineable", routeMayBreak: false }),
    matchingStateIds: new Set([bot.registry.blocksByName[ORE]!.defaultState!]),
    collects: () => true,
    isSatisfied: () => wanted.every((cell) => bot.blockAt(cell)?.name === "air"),
    observedInventoryGain: () => 0,
    movements: createMovements(bot),
    castSearchRadius: 64,
    explore: false,
    maximumBreaks: 4,
    route: navigation.navigate,
    breakInPlace: navigation.breakBlockInPlace,
    placeInto,
    cast: null,
    ...extra,
  });
  const run = (asked: MineRequest = request()) => clock.settle(mine(bot, asked), RUN_BOUND_MS);
  return {
    ...harness, ...bodies, seals: bodies.attempts, clock, navigation, request, run,
    async [Symbol.asyncDispose]() {
      await navigation[Symbol.asyncDispose]();
      timers[Symbol.dispose]();
    },
  };
}

type Scene = Awaited<ReturnType<typeof scene>>;

const sealed = (world: Scene) => `${world.bot.blockAt(A)?.name} ${world.bot.blockAt(A_LAVA)?.name}`;
const said = (result: MineResult) => result.reason ?? "";

for (const tps of RATES) {
  test(`a body that leaves the lava closure cell after the refusal is looked at again: the face is sealed and the target broken (${tps} tps)`, async () => {
    await using world = await scene(tps);
    passingPig(world, A_LAVA);
    const nothingLeft = idleNow(world);
    const result = await world.run();
    assert.equal(result.status, "satisfied", said(result));
    assert.deepEqual(world.tried(), [`${keyOf(A_LAVA)} entity`, `${keyOf(A_LAVA)} placed`]);
    assert.equal(sealed(world), "air cobblestone");
    assert.deepEqual(result.broken, [A]);
    await nothingLeft();
  });

  test(`a body that stays gets one look of bounded length; once it leaves a new run seals the face (${tps} tps)`, async () => {
    await using world = await scene(tps);
    world.pigIn(A_LAVA);
    const gaveUp = await world.run();
    assert.equal(gaveUp.status, "unreachable");
    assert.match(said(gaveUp), /could not be closed: Placement cell \(1, 64, 1\) overlaps pig/);
    assert.equal(world.seals.length, 1);
    const waited = world.server.gameTime - world.seals[0]!.tick;
    assert.ok(waited >= FEWEST_LOOK_TICKS && waited <= MOST_LOOK_TICKS, `server ticks from the refusal to the end: ${waited}`);

    world.pigOut(A_LAVA);
    const next = await world.run();
    assert.equal(next.status, "satisfied", said(next));
    assert.equal(sealed(world), "air cobblestone");
  });

  test(`a body back on every retry with nothing broken earns one look, and the run ends (${tps} tps)`, async () => {
    await using world = await scene(tps);
    world.pigIn(A_LAVA);
    // It leaves after every refusal and is back for every retry: with no record of the look this never ends.
    world.hooks.after = () => world.afterTicks(LEAVES_AFTER_TICKS, () => world.pigOut(A_LAVA));
    world.hooks.before = (_cell, triedBefore) => { if (triedBefore > 0) world.pigIn(A_LAVA); };
    const result = await world.run();
    assert.equal(result.status, "unreachable");
    assert.equal(world.seals.length, 2);
  });

  test(`a second target broken since the last look earns the held cell a new one (${tps} tps)`, async () => {
    await using world = await scene(tps);
    world.pigIn(A_LAVA);
    world.hooks.before = (_cell, triedBefore) => { if (triedBefore === 1) world.pigIn(A_LAVA); };
    world.hooks.after = (_cell, result, triedBefore) => {
      if (result.kind !== "failed") return;
      // B appears while A's body is back: breaking it is the only work between the two looks.
      if (triedBefore === 1) world.world.setCell(B, ORE);
      world.afterTicks(LEAVES_AFTER_TICKS, () => world.pigOut(A_LAVA));
    };
    const result = await world.run(world.request([A, B]));
    assert.equal(result.status, "satisfied", said(result));
    assert.deepEqual(result.broken, [B, A]);
    assert.deepEqual(world.tried(), [`${keyOf(A_LAVA)} entity`, `${keyOf(A_LAVA)} entity`, `${keyOf(A_LAVA)} placed`]);
  });

  test(`a body on another face of the same target gets its own look with nothing broken between (${tps} tps)`, async () => {
    await using world = await scene(tps, [A_LAVA, A_NORTH_LAVA]);
    world.pigIn(A_LAVA);
    world.pigIn(A_NORTH_LAVA);
    world.hooks.after = (cell, result, triedBefore) => {
      if (result.kind === "failed" && triedBefore === 0) world.afterTicks(LEAVES_AFTER_TICKS, () => world.pigOut(cell));
    };
    const result = await world.run();
    assert.equal(result.status, "satisfied", said(result));
    assert.deepEqual(world.seals.map((seal) => seal.cause ?? seal.kind), ["entity", "placed", "entity", "placed"]);
  });

  test(`the bot's own body in the closure cell refuses the stance as before: another one seals it with no look (${tps} tps)`, async () => {
    // The body straddles x 0.6-1.2, z 0.6-1.2, into the lava cell, and still stands in the working cell west of A.
    await using world = await scene(tps, [A_LAVA], new Vec3(0.9, 64, 0.9));
    let refusedToRouteTicks = Number.NaN;
    const result = await world.run(world.request([A], {
      // The walk to the stance north of A.
      route: async ({ onArrival }) => {
        refusedToRouteTicks = world.server.gameTime - world.seals[0]!.tick;
        world.bot.entity.position = new Vec3(1.5, 64, -0.5);
        await onArrival?.({ goalRevision: "test", node: {} as never, observation: { position: world.bot.entity.position } as never, signal: new AbortController().signal });
        return { status: "completed", elapsedMs: 0 };
      },
    }));
    assert.equal(result.status, "satisfied", said(result));
    assert.deepEqual(world.tried(), [`${keyOf(A_LAVA)} entity`, `${keyOf(A_LAVA)} placed`]);
    assert.ok(refusedToRouteTicks <= NO_WAIT_TICKS, `server ticks from the refusal to the walk: ${refusedToRouteTicks}`);
  });

  for (const cause of [undefined, "policy"] as const) {
    test(`a seal refused for ${cause ?? "the server"} stays refused with no server tick waited, whatever body stands in it (${tps} tps)`, async () => {
      await using world = await scene(tps);
      world.pigIn(A_LAVA);
      let refusedAt = 0;
      let asked = 0;
      const result = await world.run(world.request([A], {
        placeInto: async () => {
          refusedAt = world.server.gameTime;
          asked += 1;
          return { kind: "failed", error: "refused", ...(cause && { cause }) };
        },
      }));
      assert.deepEqual([result.status, asked], ["unreachable", 1]);
      assert.ok(world.server.gameTime - refusedAt <= NO_WAIT_TICKS, `server ticks waited: ${world.server.gameTime - refusedAt}`);
    });
  }

  test(`a route that refuses the reopened target keeps it refused: the run ends with no further look (${tps} tps)`, async () => {
    await using world = await scene(tps);
    passingPig(world, A_LAVA);
    const afterRefusal = world.hooks.after!;
    const away = new Vec3(0.5, 64, -5.5);
    // The refused bot is knocked out of reach, so the reopened target needs a route, which fails.
    world.hooks.after = (cell, result, triedBefore) => {
      afterRefusal(cell, result, triedBefore);
      world.bot.entity.position = away.clone();
    };
    let routedAt = 0;
    const result = await world.run(world.request([A], {
      route: async () => {
        routedAt = world.server.gameTime;
        world.pigIn(A_LAVA);
        return { status: "stopped", reason: "no way round", elapsedMs: 0 };
      },
    }));
    assert.deepEqual([result.status, said(result), world.seals.length], ["unreachable", "no way round", 1]);
    assert.ok(routedAt > 0, "the reopened target was routed to");
    assert.ok(world.server.gameTime - routedAt <= NO_WAIT_TICKS, `server ticks waited after the route: ${world.server.gameTime - routedAt}`);
  });

  // A death or a reflex taking the body reaches the miner as this abort.
  test(`an abort during the look throws once, leaves nothing behind, and the next run seals and breaks (${tps} tps)`, async () => {
    await using world = await scene(tps);
    const controller = new AbortController();
    const reason = new Error("cut");
    world.pigIn(A_LAVA);
    world.hooks.after = (_cell, _result, triedBefore) => {
      if (triedBefore === 0) world.afterTicks(5, () => controller.abort(reason));
    };
    const nothingLeft = idleNow(world);
    await assert.rejects(world.run(world.request([A], { signal: controller.signal })), (error) => error === reason);
    assert.ok(world.server.gameTime - world.seals[0]!.tick < FEWEST_LOOK_TICKS, "the run ended during the look");
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await nothingLeft();

    world.pigOut(A_LAVA);
    const next = await world.run();
    assert.equal(next.status, "satisfied", said(next));
    assert.equal(sealed(world), "air cobblestone");
  });

  test(`a stop signal during the look ends the run stopped with its reason (${tps} tps)`, async () => {
    await using world = await scene(tps);
    const stop = new AbortController();
    world.pigIn(A_LAVA);
    world.hooks.after = () => world.afterTicks(5, () => stop.abort("the pickaxe broke"));
    const nothingLeft = idleNow(world);
    const result = await world.run(world.request([A], { stopSignal: stop.signal }));
    assert.deepEqual([result.status, result.reason, world.seals.length], ["stopped", "the pickaxe broke", 1]);
    assert.ok(world.server.gameTime - world.seals[0]!.tick < FEWEST_LOOK_TICKS);
    assert.equal(getEventListeners(stop.signal, "abort").length, 0);
    await nothingLeft();

    world.pigOut(A_LAVA);
    const next = await world.run();
    assert.equal(next.status, "satisfied", said(next));
  });

  // The last item arrives either during a look that frees nothing, or as the refused target leaves the target set,
  // before the run asks where it stands: then no look is waited for.
  for (const [when, mostTicks] of [["during a look that frees nothing", MOST_LOOK_TICKS], ["where the run would end", NO_WAIT_TICKS]] as const) {
    test(`a quantity met ${when} settles the run satisfied (${tps} tps)`, async () => {
      await using world = await scene(tps);
      let gained = false;
      world.pigIn(A_LAVA);
      const atTheEnd = mostTicks === NO_WAIT_TICKS;
      if (!atTheEnd) world.hooks.after = () => world.afterTicks(5, () => { gained = true; });
      const result = await world.run(world.request([A], {
        isSatisfied: () => gained,
        onTargets: (targets) => { if (atTheEnd && targets.length === 0) gained = true; },
      }));
      assert.deepEqual([result.status, world.seals.length], ["satisfied", 1], said(result));
      const waited = world.server.gameTime - world.seals[0]!.tick;
      assert.ok(waited <= mostTicks, `server ticks from the refusal to the end: ${waited}`);
    });
  }

  for (const [name, spoil] of [
    ["another refusal of the block", (targeting: MineTargeting, target: MineTarget) => targeting.blacklist(target, "no route")],
    ["cast water that stays lost", (targeting: MineTargeting) => targeting.blacklist({ kind: "water", position: B, excludedStances: new Set() })],
  ] as const) {
    test(`after ${name} a body-held block is not given back and no tick is waited (${tps} tps)`, async () => {
      await using world = await scene(tps);
      const targeting = new MineTargeting(world.bot, world.request());
      const [target] = targeting.targets();
      targeting.blacklist(target!, "the lava could not be closed", A_LAVA);
      spoil(targeting, target!);
      const askedAt = world.server.gameTime;
      assert.equal(await world.clock.settle(targeting.reopenBodyHeld({}), RUN_BOUND_MS), false);
      assert.ok(world.server.gameTime - askedAt <= NO_WAIT_TICKS);
      assert.equal(targeting.refresh().filter((candidate) => candidate.kind === "block").length, 0);
    });
  }

  test(`after a given-back block is broken the end reason no longer names its closure (${tps} tps)`, async () => {
    await using world = await scene(tps);
    world.world.setCell(B, ORE);
    passingPig(world, A_LAVA);
    const result = await world.run(world.request([A], {
      isSatisfied: () => false,
      collects: () => false,
      canMine: (block) => block.position.equals(B)
        ? { kind: "prohibited", reason: "B is protected" }
        : { kind: "mineable", routeMayBreak: false },
    }));
    assert.deepEqual([result.status, result.broken], ["unreachable", [A]], said(result));
    assert.equal(said(result), "1 loaded matching block(s) cannot be mined: B is protected");
  });

  test(`a given-back block takes its refusal with it: the run's reason is the last one that still holds (${tps} tps)`, async () => {
    await using world = await scene(tps);
    const targeting = new MineTargeting(world.bot, world.request());
    const blockAt = (position: Vec3): MineTarget => ({ kind: "block", position, routeMayBreak: false, excludedStances: new Set() });
    const reopen = () => world.clock.settle(targeting.reopenBodyHeld({}), RUN_BOUND_MS);
    world.pigIn(A_NORTH_LAVA);
    targeting.blacklist(blockAt(new Vec3(5, 64, 0)), "no route");
    targeting.blacklist(blockAt(A), "A's lava could not be closed", A_LAVA);
    targeting.blacklist(blockAt(B), "B's lava could not be closed", A_NORTH_LAVA);
    assert.deepEqual([await reopen(), targeting.lastReason], [true, "B's lava could not be closed"]);
    world.pigOut(A_NORTH_LAVA);
    assert.deepEqual([await reopen(), targeting.lastReason], [true, "no route"]);
  });

  test(`a server stopped during the look ends it on the stopped-clock bound, the target still refused (${tps} tps)`, async () => {
    await using world = await scene(tps);
    let stoppedAtMs = 0;
    world.pigIn(A_LAVA);
    world.hooks.after = () => {
      world.server.stop();
      stoppedAtMs = world.clock.now();
    };
    const nothingLeft = idleNow(world);
    const result = await world.run();
    assert.deepEqual([result.status, world.seals.length], ["unreachable", 1]);
    assert.match(said(result), /could not be closed/);
    const waited = world.clock.now() - stoppedAtMs;
    assert.ok(waited >= SERVER_CLOCK_STOPPED_MS && waited <= SERVER_CLOCK_STOPPED_MS + 1_000, `ms of stopped clock: ${waited}`);
    await nothingLeft();
  });

  test(`an exploring run looks at the held cell only once its exploration ends (${tps} tps)`, async () => {
    await using world = await scene(tps);
    passingPig(world, A_LAVA);
    let exploredAt = Number.NaN;
    const result = await world.run(world.request([A], {
      explore: true,
      route: async (options) => {
        exploredAt = world.server.gameTime;
        await options.onCalculationFailure?.({
          failure: {
            kind: "no_path",
            search: { queued: 0, visited: 1, farthestVisited: 0, generated: 1, slices: 1, computeMs: 1 },
            closest: { position: FEET, heuristic: 1, routeCost: 0, basis: "best_heuristic_search_node" },
          },
          observation: { position: world.bot.entity.position } as never,
          signal: new AbortController().signal,
        });
        return { status: "completed", elapsedMs: 0 };
      },
    }));
    assert.ok(exploredAt - world.seals[0]!.tick <= NO_WAIT_TICKS, `server ticks from the refusal to exploring: ${exploredAt - world.seals[0]!.tick}`);
    assert.equal(result.status, "satisfied", said(result));
    assert.equal(sealed(world), "air cobblestone");
  });
}
