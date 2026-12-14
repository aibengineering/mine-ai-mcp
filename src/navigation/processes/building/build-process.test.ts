import { MemoryWorld as GoalTestWorld } from "../../world/memory-world.js";
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { packKey } from "../../index.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import { setCarriedCount } from "../../../test-support/carried-counts.js";
import { createFakeClock } from "../../../test-support/fake-bot/index.js";
import { build, BuildProgress, BuildTargeting, enclosesBot, holdsCell, keptWith, type BuildCell, type BuildRequest, type BuildResult } from "./build-process.js";
import { observation } from "../../../test-support/navigation.js";

const goalTestWorld = new GoalTestWorld();

function cells(list: [number, number, number][], blockName = "cobblestone"): BuildCell[] {
  return list.map(([x, y, z]) => ({ position: { x, y, z }, blockName }));
}

function kinds(result: BuildResult): string[] {
  return result.cells.map(({ state }) => state.kind);
}

/** The shell of a 3×3×3 hollow box whose interior is the bot's own cell column. */
function hollowBox(): [number, number, number][] {
  const shell: [number, number, number][] = [];
  for (let x = 0; x <= 2; x += 1)
    for (let y = 64; y <= 66; y += 1)
      for (let z = 0; z <= 2; z += 1) if (!(x === 1 && z === 1 && y <= 65)) shell.push([x, y, z]);
  return shell;
}

test("places supported cells lowest first from where it stands, and the top row only once its supports exist", async () => {
  const { bot, physics, placements, routes } = structureWorld();
  // A 2-wide, 3-tall pillar pair with a lintel: the lintel needs the pillars first.
  const structure = cells([
    [2, 66, 0],
    [3, 66, 0],
    [2, 64, 0],
    [2, 65, 0],
    [3, 64, 0],
    [3, 65, 0],
  ]);
  const result = await build(bot, { ...physics, cells: structure, removeWrongBlocks: false });

  assert.equal(result.status, "complete");
  assert.deepEqual(placements.slice(0, 2).sort(), ["2,64,0", "3,64,0"]);
  assert.deepEqual(placements.slice(-2).sort(), ["2,66,0", "3,66,0"]);
  assert.deepEqual(routes, [], "everything was within reach");
  assert.equal(result.placed, 6);
});

test("reach, not distance, decides which cells are walked to", async () => {
  for (const row of [
    {
      name: "a cell exactly a reach away is placed where the bot stands, as a route would report it already reached",
      cell: [4, 64, 0] as [number, number, number],
      world: {},
      routes: 0,
    },
    {
      name: "a cell not loaded yet is walked to, and placed once it is",
      cell: [30, 64, 0] as [number, number, number],
      world: { loadedRadius: 8 },
      routes: 1,
    },
  ]) {
    const { bot, physics, routes, placements } = structureWorld(row.world);
    const result = await build(bot, { ...physics, cells: cells([row.cell]), removeWrongBlocks: false });
    assert.equal(result.status, "complete", row.name);
    assert.equal(routes.length, row.routes, row.name);
    assert.deepEqual(placements, [row.cell.join(",")], row.name);
  }
});

test("walks to cells out of reach under one goal that moves on as cells are placed, protecting the cells already right", async () => {
  const { bot, physics, routes, protectedSets, placements } = structureWorld();
  const result = await build(bot, {
    ...physics,
    cells: cells([
      [10, 64, 0],
      [20, 64, 0],
    ]),
    removeWrongBlocks: false,
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(placements, ["10,64,0", "20,64,0"]);
  assert.equal(routes.length, 2, "one route, two legs: the goal revised itself after the first placement");
  assert.match(routes[0]!, /10,64,0/);
  assert.match(routes[1]!, /^any\(near:20,64,0:4\)$/, "the second leg names only the cell still wrong");
  assert.equal(protectedSets.length, 1, "one policy for the run, over a live set");
  assert.ok(protectedSets[0]!.has(packKey(10, 64, 0)) && protectedSets[0]!.has(packKey(20, 64, 0)));
});

test("a sealed box is finished from outside: the bot walks out before the last block", async () => {
  const feet = new Vec3(1, 64, 1);
  const { bot, physics, routes } = structureWorld({ feet });
  const shell = hollowBox();
  const result = await build(bot, { ...physics, cells: cells(shell), removeWrongBlocks: false });

  assert.equal(result.status, "complete");
  assert.equal(result.placed, shell.length);
  assert.ok(routes.length >= 1, "the bot had to leave the box");
  const finalFeet = bot.entity.position.floored();
  assert.ok(finalFeet.x < 0 || finalFeet.x > 2 || finalFeet.z < 0 || finalFeet.z > 2, `ended outside, at ${finalFeet}`);
});

test("enclosesBot reads a roofed box as sealed and a doorway as open", () => {
  const { bot, put } = structureWorld({ feet: new Vec3(1, 64, 1) });
  const filled = new Set(hollowBox().map(([x, y, z]) => packKey(x, y, z)));
  const bounds = { min: new Vec3(0, 64, 0), max: new Vec3(2, 66, 2) };
  assert.equal(enclosesBot(bot, new Vec3(1, 64, 1), filled, bounds), true);
  filled.delete(packKey(0, 64, 1));
  filled.delete(packKey(0, 65, 1));
  assert.equal(enclosesBot(bot, new Vec3(1, 64, 1), filled, bounds), false);
  put(new Vec3(-1, 64, 1), "stone");
  put(new Vec3(-1, 65, 1), "stone");
  assert.equal(enclosesBot(bot, new Vec3(1, 64, 1), filled, bounds), true, "a wall beyond the doorway seals it again");
});

/**
 * A cell the run cannot place is named by its own state rather than by a
 * whole-run reason, and the run gives up on it instead of passing over it
 * forever.
 *
 * The unsupported row is the live portal call of 3 September: the two
 * top-middle cells of a frame whose corners were missing, so nothing was beside
 * or below them to place against. The audit said "2 cells still wrong" in 0 ms.
 */
test("a cell that cannot be placed is reported by its own state, and the run stops without spinning", async () => {
  const refusal = "the server did not update the block";
  const refuse: BuildRequest["place"] = async () => ({ kind: "failed", error: refusal });
  const pair: [number, number, number][] = [
    [2, 64, 0],
    [3, 64, 0],
  ];
  const lintel: [number, number, number][] = [
    [2, 67, 0],
    [3, 67, 0],
  ];
  for (const row of [
    {
      name: "not carried",
      world: { carried: { cobblestone: 1 } },
      cells: cells(pair),
      place: null,
      kinds: ["correct", "not_carried"],
      placed: 1,
      stateReason: null,
    },
    {
      name: "nothing to place against",
      world: {},
      cells: cells(lintel, "obsidian"),
      place: null,
      kinds: ["unsupported", "unsupported"],
      placed: 0,
      stateReason: null,
    },
    {
      name: "the server refuses the placement",
      world: {},
      cells: cells(pair),
      place: refuse,
      kinds: ["refused", "refused"],
      placed: 0,
      stateReason: refusal,
    },
  ]) {
    const { bot, physics, placements } = structureWorld(row.world);
    const result = await build(bot, {
      ...physics,
      ...(row.place && { place: row.place }),
      cells: row.cells,
      removeWrongBlocks: false,
    });
    assert.equal(result.status, "stopped", row.name);
    assert.equal(result.reason, null, `${row.name}: the cell states say why`);
    assert.deepEqual(kinds(result), row.kinds, row.name);
    assert.equal(result.placed, row.placed, row.name);
    assert.equal(placements.length, row.placed, row.name);
    assert.ok(result.passes <= 4, `${row.name}: passes ${result.passes}`);
    if (row.stateReason !== null)
      assert.equal((result.cells[0]!.state as { reason: string }).reason, row.stateReason, row.name);
  }
});

/**
 * The live shelter call of 3 September: the upper wall cells held leaves, the
 * request left wrong blocks alone, and the audit said only "4 cells still
 * wrong". The state has to name the block so the next request can ask to dig it.
 */
test("a wrong block is reported by name when left, and dug first when asked", async () => {
  const { bot, put, physics } = structureWorld();
  put(new Vec3(2, 64, 0), "oak_leaves");
  const left = await build(bot, { ...physics, cells: cells([[2, 64, 0]]), removeWrongBlocks: false });
  assert.equal(left.status, "stopped");
  assert.deepEqual(left.cells[0]!.state, { kind: "blocked", holds: "oak_leaves" });

  const replaced = await build(bot, { ...physics, cells: cells([[2, 64, 0]]), removeWrongBlocks: true });
  assert.equal(replaced.status, "complete");
  assert.equal(replaced.dug, 1);
  assert.equal(replaced.placed, 1);
});

/**
 * The live house of 30 September: its door was hung with whatever yaw the bot
 * had, sideways in the wall, and its open panel lay across the doorway.
 */
test("an oriented block is placed looking its way, and the same block facing elsewhere is wrong", async () => {
  const { bot, put, physics, looks } = structureWorld({ carried: { oak_door: 2 } });
  const door: BuildCell = { position: { x: 2, y: 64, z: 0 }, blockName: "oak_door", facing: "south" };
  const placed = await build(bot, { ...physics, cells: [door], removeWrongBlocks: false });
  assert.equal(placed.status, "complete");
  assert.deepEqual(looks, ["south"]);

  put(new Vec3(2, 64, 0), "oak_door", { facing: "east" });
  const left = await build(bot, { ...physics, cells: [door], removeWrongBlocks: false });
  assert.deepEqual(left.cells[0]!.state, { kind: "blocked", holds: "oak_door facing east" });
  const rehung = await build(bot, { ...physics, cells: [door], removeWrongBlocks: true });
  assert.equal(rehung.status, "complete");
  assert.deepEqual(looks, ["south", "south"]);
});

test("a hidden wrong block is approached from a visible stance instead of permanently refused", async () => {
  const { bot, put, physics, routes } = structureWorld({ feet: new Vec3(3, 64, 0) });
  put(new Vec3(2, 64, 0), "oak_leaves");
  const result = await build(bot, {
    ...physics,
    canSeeDig: (_target, standing) => standing.x < 1,
    breakInPlace: async (request) => {
      assert.ok(bot.entity.position.x < 1, "never attempt the hidden dig");
      return physics.breakInPlace(request);
    },
    route: async (request) => {
      const goal = request.goal.resolve(observation());
      assert.equal(goal.kind, "active");
      if (goal.kind === "active") {
        assert.equal(
          goal.isSatisfied({ feet: { x: 3, y: 64, z: 0 }, remainingScaffolds: 0, overlayId: "" }, goalTestWorld),
          false,
        );
        assert.equal(
          goal.isSatisfied({ feet: { x: 0, y: 64, z: 0 }, remainingScaffolds: 0, overlayId: "" }, goalTestWorld),
          true,
        );
      }
      return physics.route(request);
    },
    cells: cells([[2, 64, 0]]),
    removeWrongBlocks: true,
  });
  assert.equal(result.status, "complete");
  assert.equal(result.dug, 1);
  assert.equal(result.placed, 1);
  assert.equal(routes.length, 1);
});

/**
 * The live house of 30 September: the bot stood off the centre of its cell, the
 * dig was visible from that centre but not from where it stood, so the route
 * arrived without moving and the in-reach work saw nothing, twice, and stopped.
 */
test("the bot's own cell is judged from where it stands, not from the cell's centre", async () => {
  const { bot, put, physics } = structureWorld({ feet: new Vec3(3, 64, 0) });
  put(new Vec3(2, 64, 0), "oak_leaves");
  bot.entity.position = new Vec3(3.1, 64, 0.5);
  const fromCentreOnly = (_target: unknown, standing: { x: number }) => standing.x >= 3.4 || standing.x < 1;
  const result = await build(bot, {
    ...physics,
    canSeeDig: fromCentreOnly,
    route: async (request) => {
      const goal = request.goal.resolve({ ...observation(3, 64, 0), position: { x: 3.1, y: 64, z: 0.5 } });
      assert.equal(goal.kind, "active");
      if (goal.kind === "active") {
        assert.equal(
          goal.isSatisfied({ feet: { x: 3, y: 64, z: 0 }, remainingScaffolds: 0, overlayId: "" }, goalTestWorld),
          false,
          "the start cell cannot see the dig from where the bot stands",
        );
      }
      return physics.route(request);
    },
    cells: cells([[2, 64, 0]]),
    removeWrongBlocks: true,
  });
  assert.equal(result.status, "complete");
  assert.equal(result.dug, 1);
});

/**
 * The live portal of 3 September had cobblestone scaffolded up through its
 * interior, which a portal cannot be lit through. A cell asked to be air is
 * dug whether or not wrong blocks may be removed elsewhere, and it is never
 * counted as short of anything.
 */
test("a cell asked to be air is dug clear without being asked to remove wrong blocks", async () => {
  const { bot, put, physics } = structureWorld();
  put(new Vec3(2, 64, 0), "cobblestone");
  put(new Vec3(3, 64, 0), "cobblestone");
  const result = await build(bot, {
    ...physics,
    cells: [...cells([[2, 64, 0]], "air"), ...cells([[3, 64, 0]])],
    removeWrongBlocks: false,
  });
  assert.equal(result.status, "complete");
  assert.equal(result.dug, 1);
  assert.equal(result.placed, 0);
  assert.equal(bot.blockAt(new Vec3(2, 64, 0))!.name, "air");
});

test("a route that cannot reach a cell refuses that cell and carries on with the rest", async () => {
  const { bot, physics, placements } = structureWorld();
  let stopped = false;
  const result = await build(bot, {
    ...physics,
    route: async (options) => {
      if (!stopped) {
        stopped = true;
        return { status: "stopped", reason: "no path; closest node was 5,64,0", elapsedMs: 0 };
      }
      return physics.route(options);
    },
    cells: cells([
      [10, 64, 0],
      [12, 64, 0],
    ]),
    removeWrongBlocks: false,
  });
  assert.equal(result.status, "stopped");
  assert.equal(result.reason, null);
  assert.equal(placements.length, 1, "the other cell was still built");
  assert.ok(kinds(result).includes("refused"));
  assert.ok(kinds(result).includes("correct"));
});

test("keptWith reads both sets live", () => {
  const live = new Set([1]);
  const kept = new Set([2]);
  const protectedCells = keptWith(live, kept);
  assert.equal(protectedCells.has(1), true);
  assert.equal(protectedCells.has(2), true);
  assert.equal(protectedCells.has(3), false);
  live.add(3);
  assert.equal(protectedCells.has(3), true);
  kept.delete(2);
  assert.equal(protectedCells.has(2), false);
});

test("work legs use routeMovements, digs and the outside leg keep movements", async () => {
  const { bot, put, physics, routeCalls, breakPolicies } = structureWorld();
  put(new Vec3(8, 64, 0), "stone");
  const digPolicy = physics.movements(new Set());
  const routePolicy = physics.movements(new Set());
  const policies = { movements: () => digPolicy, routeMovements: () => routePolicy };
  const work = {
    ...physics,
    ...policies,
    cells: [...cells([[8, 64, 0]], "air"), ...cells([[8, 64, 2]])],
    removeWrongBlocks: false,
  };
  const result = await build(bot, work);
  assert.equal(result.status, "complete");
  assert.equal(result.dug, 1);
  assert.equal(result.placed, 1);
  assert.equal(routeCalls.length, 1);
  assert.equal(routeCalls[0]!.isWorkRoute, true);
  assert.equal(routeCalls[0]!.movements, routePolicy, "the work route uses its own policy");
  assert.equal(breakPolicies.length, 1);
  assert.equal(breakPolicies[0], digPolicy, "the dig uses movements after arrival");

  const exit = structureWorld({ feet: new Vec3(1, 64, 1) });
  const sealed = await build(exit.bot, { ...exit.physics, ...policies, cells: cells(hollowBox()), removeWrongBlocks: false });
  assert.equal(sealed.status, "complete");
  const outside = exit.routeCalls.filter(({ isWorkRoute }) => !isWorkRoute);
  assert.ok(outside.length > 0);
  for (const call of outside) assert.equal(call.movements, digPolicy, "the outside route uses movements");
});

test("a stamped refusal is tried again after its observation changes and the cell is placed", async () => {
  let failed = false;
  const { bot, put, physics, placements, routes, calculationFailures } = structureWorld({
    failCalculation: (revision) => {
      if (failed || !revision.includes("8,64,0")) return false;
      failed = true;
      return true;
    },
  });
  put(new Vec3(9, 65, 0), "stone");
  let reads = 0;
  const result = await build(bot, {
    ...physics,
    cells: cells([[8, 64, 0], [8, 65, 0]]),
    removeWrongBlocks: false,
    routeObservation: () => {
      reads += 1;
      return bot.entity.position.x < 1 ? "a" : "b";
    },
  });
  assert.deepEqual(calculationFailures, [routes[0]]);
  assert.match(calculationFailures[0]!, /8,64,0/);
  assert.equal(routes[1], "any(near:8,65,0:4)", "the next search omits the refused cell until the bot moves");
  assert.equal(result.status, "complete");
  assert.equal(result.placed, 2);
  assert.deepEqual(kinds(result), ["correct", "correct"]);
  assert.deepEqual(placements, ["8,64,0", "8,65,0"]);
  assert.ok(reads <= result.passes + calculationFailures.length, `read the observation ${reads} times in ${result.passes} passes`);
});

const NO_PATH_AT_START = "no path found after 1 ms compute; visited 1 nodes, generated 1; closest node was 0,64,0";
const REFUSAL_EXPIRY = "tried again when the clouds near the build, its cells or the bot's feet change";
const STAMPED_REFUSAL = `${NO_PATH_AT_START}; ${REFUSAL_EXPIRY}`;

test("a search that finishes after the observation changed does not refuse a reopened cell", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  let stamp = "a";
  let searches = 0;
  const { bot, physics, placements, calculationFailures } = structureWorld({
    clock,
    failCalculation: async () => {
      searches += 1;
      if (searches === 1) return true;
      if (searches !== 2) return false;
      stamp = "b";
      // The live target snapshot has expired by the time this in-flight search answers.
      await clock.advance(250);
      return true;
    },
  });
  const result = await build(bot, {
    ...physics,
    cells: cells([[8, 64, 0], [8, 64, 2]]),
    removeWrongBlocks: false,
    routeObservation: () => stamp,
  });
  assert.deepEqual(calculationFailures, [
    "any(near:8,64,0:4|near:8,64,2:4)",
    "any(near:8,64,2:4)",
  ]);
  assert.deepEqual(placements, ["8,64,0", "8,64,2"], "the revised goal reconsidered the cell absent from the failed search");
  assert.equal(result.status, "complete");
});

test("route refusals hold for an unchanged observation and for the run by default", async () => {
  for (const stamped of [false, true]) {
    const { bot, physics, calculationFailures } = structureWorld({ failCalculation: () => true });
    const progress = new BuildProgress();
    const result = await build(bot, {
      ...physics,
      cells: cells([[8, 64, 0], [8, 64, 2]]),
      removeWrongBlocks: false,
      ...(stamped && { routeObservation: () => "a" }),
    }, false, progress);
    assert.equal(result.status, "stopped");
    assert.equal(result.reason, null);
    assert.equal(progress.refused.size, 2, "one refusal per target");
    assert.equal(calculationFailures.length, 2, "the refusal prevents a second search for either target");
    assert.ok(result.passes <= 4, `passes: ${result.passes}`);
    const reason = stamped ? STAMPED_REFUSAL : NO_PATH_AT_START;
    assert.deepEqual(result.cells.map(({ state }) => state), [
      { kind: "refused", cause: "route", reason },
      { kind: "refused", cause: "route", reason },
    ]);
  }
});

test("a changing observation that keeps failing reaches the idle stop", async () => {
  let revision = 0;
  let blocked = true;
  const { bot, physics, calculationFailures } = structureWorld({ failCalculation: () => blocked });
  const progress = new BuildProgress();
  const request: BuildRequest = {
    ...physics,
    cells: cells([[8, 64, 0], [8, 64, 2]]),
    removeWrongBlocks: false,
    routeObservation: () => String(revision),
    route: async (options) => {
      const result = await physics.route(options);
      revision += 1;
      return result;
    },
  };
  const result = await build(bot, request, false, progress);
  assert.equal(result.status, "stopped");
  assert.equal(result.reason, `2 passes changed nothing; last work route refusal: ${STAMPED_REFUSAL}`);
  assert.equal(progress.refused.size, 2);
  assert.ok(calculationFailures.length > progress.refused.size, "reconsidered cells failed again");
  assert.ok(calculationFailures.length <= 5, `calculation failures: ${calculationFailures.length}`);

  blocked = false;
  revision += 1;
  const resumed = await build(bot, request, false, progress);
  assert.equal(resumed.status, "complete");
  assert.equal(resumed.placed, 2);
});

test("an unloaded target with a route that always stops ends bounded", async () => {
  for (const stamped of [false, true]) {
    const { bot, physics } = structureWorld({ loadedRadius: 4 });
    const progress = new BuildProgress();
    let reads = 0;
    const routeObservation = () => {
      reads += 1;
      return "a";
    };
    const result = await build(bot, {
      ...physics,
      cells: cells([[8, 64, 0]]),
      removeWrongBlocks: false,
      route: async () => ({ status: "stopped", reason: NO_PATH_AT_START, elapsedMs: 0 }),
      ...(stamped && { routeObservation }),
    }, false, progress);
    assert.equal(result.status, "stopped");
    assert.equal(result.reason, stamped
      ? `2 passes changed nothing; last work route refusal: ${STAMPED_REFUSAL}`
      : "2 passes changed nothing; last route stopped");
    assert.deepEqual(kinds(result), ["unloaded"]);
    assert.equal(progress.refused.size, 1);
    assert.ok(result.passes <= 4, `passes: ${result.passes}`);
    assert.equal(reads > 0, stamped);
  }
});

test("a cell asking for block states holds only a block in those states: facing, half (or a slab's type) and axis", () => {
  const { bot, put } = structureWorld();
  const block = (name: string, properties: Record<string, unknown>) => {
    put(new Vec3(0, 64, 0), name, properties);
    return bot.blockAt(new Vec3(0, 64, 0))!;
  };
  const at = { x: 0, y: 64, z: 0 };
  const stairs: BuildCell = { position: at, blockName: "spruce_stairs", facing: "north", half: "bottom" };
  assert.equal(holdsCell(block("spruce_stairs", { facing: "north", half: "bottom", shape: "outer_left" }), stairs), true, "shape is not asked");
  assert.equal(holdsCell(block("spruce_stairs", { facing: "north", half: "top" }), stairs), false);
  assert.equal(holdsCell(block("spruce_stairs", { facing: "east", half: "bottom" }), stairs), false);
  const slab: BuildCell = { position: at, blockName: "spruce_slab", half: "top" };
  assert.equal(holdsCell(block("spruce_slab", { type: "top" }), slab), true);
  assert.equal(holdsCell(block("spruce_slab", { type: "bottom" }), slab), false);
  assert.equal(holdsCell(block("spruce_slab", { type: "double" }), slab), false);
  const beam: BuildCell = { position: at, blockName: "oak_log", axis: "x" };
  assert.equal(holdsCell(block("oak_log", { axis: "x" }), beam), true);
  assert.equal(holdsCell(block("oak_log", { axis: "y" }), beam), false);
  assert.equal(holdsCell(block("oak_log", { axis: "y" }), { position: at, blockName: "oak_log" }), true, "no state asked, any state");
});

test("a cell asking a state waits for a support that gives it: a beam beside its pillar, a top slab under or beside a block, never on the floor", async () => {
  const { bot, put, physics } = structureWorld({ carried: { oak_log: 4, spruce_slab: 4, spruce_stairs: 4 } });
  // Side neighbours for the top halves: nothing above them, only the floor below.
  put(new Vec3(6, 64, 3), "stone");
  put(new Vec3(6, 64, 6), "stone");
  const structure: BuildCell[] = [
    { position: { x: 3, y: 64, z: 0 }, blockName: "oak_log", axis: "x" },
    { position: { x: 2, y: 64, z: 0 }, blockName: "oak_log", axis: "y" },
    { position: { x: 5, y: 64, z: 3 }, blockName: "spruce_slab", half: "top" },
    { position: { x: 5, y: 64, z: 6 }, blockName: "spruce_stairs", facing: "north", half: "top" },
    { position: { x: 5, y: 65, z: 9 }, blockName: "spruce_slab", half: "bottom" },
  ];
  put(new Vec3(5, 64, 9), "stone");
  const result = await build(bot, { ...physics, cells: structure, removeWrongBlocks: false });
  assert.equal(result.status, "complete");
  const states = (x: number, y: number, z = 0) => bot.blockAt(new Vec3(x, y, z))!.getProperties();
  assert.deepEqual(states(2, 64), { axis: "y" });
  assert.deepEqual(states(3, 64), { axis: "x" }, "placed against the pillar, not the floor");
  // A placed block is one state id (contract check `state-id-agrees`): the states given on top of its default, so a
  // slab put with its type reads dry and stairs read their default shape.
  assert.deepEqual(states(5, 64, 3), { type: "top", waterlogged: false });
  assert.deepEqual(states(5, 64, 6), { facing: "north", half: "top", shape: "straight", waterlogged: false });
  assert.deepEqual(states(5, 65, 9), { type: "bottom", waterlogged: false });
});

/**
 * Live 2026-10-03: Ayla stood on her farm's farmland (y 75.94) and leveling filled its water cell beside her. The
 * floored position put her feet in the farmland block itself, every pass read the cell as sealing her in, and the
 * step-out route, already satisfied, returned at once: the loop spun on promises without ever yielding, and the
 * runtime was stopped as unresponsive after 5 s. Twice.
 */
test("standing on farmland, the feet are the cell above it: filling the water cell beside it seals nothing", async () => {
  const { bot, put, physics } = structureWorld({ feet: new Vec3(1, 64, 0), carried: { dirt: 4 } });
  for (let x = 0; x <= 2; x += 1) for (let z = -1; z <= 1; z += 1) put(new Vec3(x, 64, z), "farmland");
  put(new Vec3(0, 64, 0), "water", { level: 0 });
  Object.assign(bot.entity, { position: new Vec3(1.5, 64.9375, 0.5), onGround: true });
  const result = await build(bot, { ...physics, cells: cells([[0, 64, 0]], "dirt"), removeWrongBlocks: true });
  assert.equal(result.status, "complete");
  assert.equal(result.placed, 1);
});

test("a step out of the structure that does not move the bot ends the run instead of spinning", async () => {
  const feet = new Vec3(1, 64, 1);
  const { bot, physics } = structureWorld({ feet });
  let exits = 0;
  // A route that reports arrival without moving, as one does whose goal is already met.
  const stuck = {
    ...physics,
    route: async (request: Parameters<typeof physics.route>[0]) => {
      if (request.onArrival === undefined) {
        exits += 1;
        return { status: "completed" as const, elapsedMs: 0 };
      }
      return physics.route(request);
    },
  };
  const result = await build(bot, { ...stuck, cells: cells(hollowBox()), removeWrongBlocks: false });
  assert.equal(result.status, "stopped");
  assert.match(result.reason ?? "", /could not step out of the structure/u);
  assert.ok(exits <= 3, `asked to step out ${exits} times`);
});

// Live 2026-10-11 (Theo): the routes of a house build pillared up in a ring round it with dirt and never took it down;
// the ring shut him in. The routes now report what they place, and a complete build takes those blocks down.
function scaffoldedWorld(scaffold: [number, number, number][], breakFails: string[] = [], reportOnly: [number, number, number][] = []) {
  const world = structureWorld();
  const broken: string[] = [];
  const route = world.physics.route;
  let placedScaffold = false;
  const physics = {
    ...world.physics,
    route: async (options: Parameters<typeof route>[0]) => {
      if (!placedScaffold) {
        placedScaffold = true;
        for (const [x, y, z] of reportOnly) options.onPlacement?.({ position: { x, y, z }, stateId: 10 });
        for (const [x, y, z] of scaffold) {
          world.harness.world.setCell(new Vec3(x, y, z), 10); // state id 10: dirt, as the route's placement reports it
          options.onPlacement?.({ position: { x, y, z }, stateId: 10 });
        }
      }
      return route(options);
    },
    breakInPlace: async (options: Parameters<typeof world.physics.breakInPlace>[0]) => {
      const at = `${options.position.x},${options.position.y},${options.position.z}`;
      if (breakFails.includes(at)) return { status: "failed", reason: "unreachable" } as never;
      broken.push(at);
      return world.physics.breakInPlace(options);
    },
  };
  return { ...world, physics, broken };
}

test("a complete build takes the scaffold its routes placed down, highest first", async () => {
  const { bot, physics, broken, blocks } = scaffoldedWorld([[9, 65, 2], [9, 67, 2], [9, 66, 2]]);
  const result = await build(bot, { ...physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false });
  assert.equal(result.status, "complete");
  assert.deepEqual(result.scaffold, { placed: 3, removed: 3, left: [] });
  assert.deepEqual(broken, ["9,67,2", "9,66,2", "9,65,2"]);
  assert.equal(blocks.get("9,66,2")!.name, "air");
});

test("a scaffold block that is also a cell of the structure is kept", async () => {
  const { bot, physics, blocks } = scaffoldedWorld([], [], [[10, 64, 0]]);
  const result = await build(bot, { ...physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false });
  assert.equal(result.status, "complete");
  assert.deepEqual(result.scaffold, { placed: 1, removed: 0, left: [] });
  assert.notEqual(blocks.get("10,64,0")!.name, "air");
});

test("scaffold that cannot be reached is reported and the build is still complete", async () => {
  const { bot, physics } = scaffoldedWorld([[9, 66, 2], [9, 67, 2]], ["9,67,2"]);
  const result = await build(bot, { ...physics, cells: cells([[10, 64, 0]]), removeWrongBlocks: false });
  assert.equal(result.status, "complete");
  assert.deepEqual(result.scaffold, { placed: 2, removed: 1, left: [{ x: 9, y: 67, z: 2 }] });
});

test("a refused cell carries the cause: placement, entity, policy or route", async () => {
  const one = cells([[2, 64, 0]]);
  for (const row of [
    { kind: "place", cause: "placement", reason: "the server did not update the block" },
    { kind: "place", cause: "entity", reason: "a cow stands in the cell" },
    { kind: "dig", cause: "policy", reason: "The dig was refused." },
    { kind: "dig", cause: "support", reason: "The dig was refused." },
  ] as const) {
    const { bot, put, physics } = structureWorld();
    const progress = new BuildProgress();
    const isDig = row.kind === "dig";
    if (isDig) put(new Vec3(2, 64, 0), "crafting_table");
    const request: BuildRequest = {
      ...physics,
      cells: one,
      removeWrongBlocks: isDig,
      ...(row.kind === "dig" ? {
        breakInPlace: async () => ({ status: "failed", reason: row.reason, cause: row.cause }),
      } : {
        place: async () => ({
          kind: "failed", error: row.reason, ...(row.cause === "entity" && { cause: row.cause }),
        }),
      }),
    };
    const cause = row.cause === "support" ? "placement" : row.cause;
    const reason = isDig ? `crafting_table there could not be cleared: ${row.reason}` : row.reason;
    const expected = { kind: "refused", cause, reason };
    const result = await build(bot, { ...request, routeObservation: () => "a" }, false, progress);
    assert.deepEqual(result.cells[0]?.state, expected);
    const resumed = await build(bot, { ...request, ...physics, routeObservation: () => "b" }, false, progress);
    assert.deepEqual(resumed.cells[0]?.state, expected);
  }

  const routeWorld = structureWorld();
  let stopped = false;
  const route = await build(routeWorld.bot, {
    ...routeWorld.physics,
    route: async (options) => {
      if (stopped) return routeWorld.physics.route(options);
      stopped = true;
      return { status: "stopped", reason: "no path; closest node was 5,64,0", elapsedMs: 0 };
    },
    cells: cells([[10, 64, 0]]),
    removeWrongBlocks: false,
  });
  assert.deepEqual(route.cells[0]?.state, {
    kind: "refused", cause: "route", reason: "no path; closest node was 5,64,0",
  });
});

test("a dig that came out just before the abort threw is counted in the progress the next attempt reports", async () => {
  const { bot, physics, put } = structureWorld();
  put(new Vec3(2, 64, 0), "dirt");
  const progress = new BuildProgress();
  const cut = new AbortController();
  const cutting = {
    ...physics,
    breakInPlace: async (options: Parameters<typeof physics.breakInPlace>[0]) => {
      await physics.breakInPlace(options);
      cut.abort(new Error("[HUNGER] reflex"));
      throw cut.signal.reason;
    },
  };
  await assert.rejects(build(bot, { ...cutting, cells: cells([[2, 64, 0]]), removeWrongBlocks: true, signal: cut.signal }, false, progress), /HUNGER/);
  assert.equal(progress.dug, 1);
  const resumed = await build(bot, { ...physics, cells: cells([[2, 64, 0]]), removeWrongBlocks: true }, false, progress);
  assert.equal(resumed.status, "complete");
  assert.equal(resumed.dug, 1, "the resumed attempt reports the whole request's dig, once");
});

/** A break answered `broken` that changes nothing, as for a liquid (stall of run 54); ends a spin at its 1,000th call. */
function unchangingBreak() {
  const state = { calls: 0 };
  const breakInPlace: BuildRequest["breakInPlace"] = async () => {
    state.calls += 1;
    if (state.calls >= 1_000) throw new Error("spin");
    return { status: "broken" };
  };
  return { state, breakInPlace };
}

for (const [row, holds] of [
  ["an air cell holding water is refused once and the build returns", "water"],
  ["an air cell holding a light block the dig leaves in place is refused once and the build returns", "light"],
] as const) {
  test(`${row}; the same build again after that refusal returns with the same refusal`, async () => {
    const { bot, put, physics } = structureWorld();
    put(new Vec3(2, 64, 0), holds);
    const { state, breakInPlace } = unchangingBreak();
    const request: BuildRequest = { ...physics, breakInPlace, cells: cells([[2, 64, 0]], "air"), removeWrongBlocks: true };
    const result = await build(bot, request);
    assert.equal(state.calls, 1);
    assert.equal(result.dug, 0);
    assert.deepEqual(result.cells[0]!.state, {
      kind: "refused", cause: "placement", reason: `${holds} there could not be cleared: the dig left it in place`,
    });
    const again = await build(bot, request);
    assert.equal(state.calls, 2);
    assert.equal(again.status, "stopped");
    assert.deepEqual(again.cells, result.cells);
  });
}

test("a dig whose block changed is credited, a change of state only included", async () => {
  const { bot, put, physics } = structureWorld();
  put(new Vec3(2, 64, 0), "snow", { layers: 3 });
  let calls = 0;
  const result = await build(bot, {
    ...physics,
    cells: cells([[2, 64, 0]], "air"),
    removeWrongBlocks: true,
    // A stand-in (unverified in game): pins the state-id half; the in-place break answers `broken` on any state change.
    breakInPlace: async (request) => {
      calls += 1;
      if (calls > 1) return physics.breakInPlace(request);
      put(new Vec3(2, 64, 0), "snow", { layers: 2 });
      return { status: "broken" };
    },
  });
  assert.equal(result.status, "complete");
  assert.equal(result.dug, 2);
});

test("an abort after only the block's state changed counts no dig", async () => {
  const { bot, put, physics } = structureWorld();
  put(new Vec3(2, 64, 0), "snow", { layers: 3 });
  const progress = new BuildProgress();
  const cut = new AbortController();
  await assert.rejects(build(bot, {
    ...physics,
    cells: cells([[2, 64, 0]], "air"),
    removeWrongBlocks: true,
    signal: cut.signal,
    // A stand-in (unverified in game): the block is still there, in another state, when the reflex cuts in.
    breakInPlace: async () => {
      put(new Vec3(2, 64, 0), "snow", { layers: 2 });
      cut.abort(new Error("[HUNGER] reflex"));
      throw cut.signal.reason;
    },
  }, false, progress), /HUNGER/);
  assert.equal(progress.dug, 0);
});

test("refused cells admitted again that fail again do not end the build before a fresh cell is worked", async () => {
  const { bot, put, physics } = structureWorld();
  const stale: [number, number, number][] = [[2, 64, 0], [2, 64, 1], [2, 64, -1], [3, 64, 0]];
  const all: [number, number, number][] = [...stale, [2, 65, 0]];
  for (const [x, y, z] of all) put(new Vec3(x, y, z), "dirt");
  const progress = new BuildProgress();
  for (const [x, y, z] of stale) progress.refused.set(packKey(x, y, z), { reason: "no path", cause: "route", stamp: "a" });
  const result = await build(bot, {
    ...physics,
    cells: cells(all, "air"),
    removeWrongBlocks: true,
    routeObservation: () => "b",
    breakInPlace: async (request) =>
      request.position.y === 64 ? { status: "failed", reason: "no" } : physics.breakInPlace(request),
  }, false, progress);
  assert.equal(result.dug, 1);
});

/** Fifty cells holding dirt, every one within reach of a bot at `0,64,0`. */
function fiftyDirtCells(put: ReturnType<typeof structureWorld>["put"]): BuildCell[] {
  const list: [number, number, number][] = [[1, 66, 0], [-1, 66, 0]];
  for (let x = -2; x <= 2; x += 1)
    for (let z = -2; z <= 2; z += 1) if (x !== 0 || z !== 0) list.push([x, 64, z], [x, 65, z]);
  for (const [x, y, z] of list) put(new Vec3(x, y, z), "dirt");
  return cells(list, "air");
}

test("fifty at-once digs take turns", async () => {
  const { bot, put, physics, routes } = structureWorld();
  let at = 0;
  let turns = 0;
  const result = await build(bot, {
    ...physics,
    cells: fiftyDirtCells(put),
    removeWrongBlocks: true,
    turnYield: { now: () => (at += 1), turn: async () => void (turns += 1) },
  });
  assert.equal(result.status, "complete");
  assert.equal(result.dug, 50);
  assert.deepEqual(routes, [], "all in reach: one in-reach loop did the work");
  assert.ok(turns >= 6, `turns: ${turns}`);
});

test("a cell refused again ends the in-reach loop, and the cell left is still worked", async () => {
  const { bot, put, physics, routeCalls } = structureWorld();
  put(new Vec3(2, 64, 0), "dirt");
  put(new Vec3(3, 64, 0), "dirt");
  const progress = new BuildProgress();
  progress.refused.set(packKey(2, 64, 0), { reason: "no path", cause: "route", stamp: "a" });
  const tried: number[] = [];
  const result = await build(bot, {
    ...physics,
    cells: cells([[2, 64, 0], [3, 64, 0]], "air"),
    removeWrongBlocks: true,
    // A new observation admits the refused cell again; its dig then fails and refuses it under the same key.
    routeObservation: () => "b",
    breakInPlace: async (request) => {
      tried.push(request.position.x);
      return request.position.x === 2 ? { status: "failed", reason: "no" } : physics.breakInPlace(request);
    },
  }, false, progress);
  assert.deepEqual(tried, [2, 3]);
  assert.equal(routeCalls.length, 1, "the loop ended on the iteration that changed nothing; a route took up the rest");
  assert.equal(result.status, "stopped");
  assert.equal(result.dug, 1);
  assert.deepEqual(result.cells[0]!.state, { kind: "refused", cause: "placement", reason: "dirt there could not be cleared: no" });
});

/** Three dirt cells in reach, each dig 10 ms on the yield's clock, so a turn is due before the second one. */
function cutDuringTurn(cut: AbortController) {
  const world = structureWorld();
  const list: [number, number, number][] = [[2, 64, 0], [3, 64, 0], [2, 64, 1]];
  for (const [x, y, z] of list) world.put(new Vec3(x, y, z), "dirt");
  const digs = { count: 0 };
  let at = 0;
  const request: BuildRequest = {
    ...world.physics,
    cells: cells(list, "air"),
    removeWrongBlocks: true,
    turnYield: { now: () => at, turn: async () => cut.abort(new Error("[HUNGER] reflex")) },
    breakInPlace: async (options) => {
      digs.count += 1;
      at += 10;
      return world.physics.breakInPlace(options);
    },
  };
  return { ...world, request, digs };
}

test("a cancel during a turn throws the abort and keeps the credit; the next attempt digs the rest", async () => {
  const cut = new AbortController();
  const { bot, request, digs } = cutDuringTurn(cut);
  const progress = new BuildProgress();
  await assert.rejects(build(bot, { ...request, signal: cut.signal }, false, progress), /HUNGER/);
  assert.equal(digs.count, 1);
  assert.equal(progress.dug, 1);
  const resumed = await build(bot, request, false, progress);
  assert.equal(resumed.status, "complete");
  assert.equal(resumed.dug, 3);
});

test("a policy stop during a turn stops the build before the next dig", async () => {
  const stop = new AbortController();
  const { bot, request, digs } = cutDuringTurn(stop);
  const result = await build(bot, { ...request, stopSignal: stop.signal });
  assert.equal(result.status, "stopped");
  assert.match(result.reason ?? "", /HUNGER/);
  assert.equal(result.dug, 1);
  assert.equal(digs.count, 1);
});

test("a block no longer carried after a turn is not placed", async () => {
  const { bot, harness, physics } = structureWorld({ carried: { cobblestone: 2 } });
  let at = 0;
  const result = await build(bot, {
    ...physics,
    cells: cells([[2, 64, 0], [3, 64, 0]]),
    removeWrongBlocks: false,
    // The inventory changes while the event loop has its turn, as a death or a drop would change it.
    turnYield: {
      now: () => at,
      turn: async () => setCarriedCount(harness.inventory, bot.registry, bot.registry.itemsByName.cobblestone!.id, 0),
    },
    place: async (placement) => {
      at += 10;
      return physics.place(placement);
    },
  });
  assert.equal(result.status, "stopped");
  assert.equal(result.placed, 1);
  assert.deepEqual(kinds(result), ["correct", "not_carried"]);
});

// Plan 2026-10-27-p1-monotonic-clock T4: the 250 ms cache of cell states is a window, so it counts monotonic time.
test("the cell-state cache is refreshed 1 s later though the wall clock stepped back 0.8 s, and held for 100 ms though it stepped forward 1.2 s", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, harness } = structureWorld({ clock });
  using _timers = clock.install();
  const targeting = new BuildTargeting(bot, { ...({} as BuildRequest), cells: cells([[2, 64, 0]]), removeWrongBlocks: false });
  const kindOfCell = () => targeting.states().get(packKey(2, 64, 0))?.kind;
  assert.notEqual(kindOfCell(), "correct");
  harness.world.setCell(new Vec3(2, 64, 0), "cobblestone");
  await clock.advance(1_000);
  clock.stepWallClock(-800);
  assert.equal(kindOfCell(), "correct", "a second of clock passed: the cache is stale");
  harness.world.setCell(new Vec3(2, 64, 0), "air");
  await clock.advance(100);
  clock.stepWallClock(1_200);
  assert.equal(kindOfCell(), "correct", "100 ms of clock: the cache still holds");
});
