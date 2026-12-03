// A build's cells that ask for block states the click or the neighbours decide, against the fake server's answers.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { beginBuildStructure, buildStructure } from "../../../actions/build-structure/build-structure.js";
import { parseBuildStructureRequest } from "../../../actions/build-structure/contract.js";
import { blockUpdateEventOf, createFakeBot, createFakeClock, type FakeCell } from "../../../test-support/fake-bot/index.js";
import { listenerCounts } from "../../../test-support/fake-bot/listener-counts.js";
import { packKey } from "../../index.js";
import { placeBlock } from "../../../world/placement.js";
import { forcedHinge } from "../../../world/door-hinge.js";
import { faceFits, hingeClick } from "./build-cell.js";
import { build, BuildProgress, BuildTargeting, type BuildCell, type BuildRequest } from "./build-process.js";

/** Where the tested cell is: on the stone floor, two east of the bot. Facing south, its left is east and its right west. */
const AT = new Vec3(2, 64, 0);
const EAST = "3,64,0";
const WEST = "1,64,0";

/** The stone two high on both sides of `AT`: a doorway, where only the click decides the hinge. */
const DOORWAY: Record<string, FakeCell> = { "3,64,0": "stone", "3,65,0": "stone", "1,64,0": "stone", "1,65,0": "stone" };
/** A standing log left of a south-facing door and a fence right of it: the log alone counts, so the server gives left. */
const LOG_AND_FENCE: Record<string, FakeCell> = { [EAST]: "oak_log", [WEST]: "oak_fence" };
const FORCED_LEFT = "lasting while the blocks beside it stay: they set its hinge left; ask hinge left, or place the door before them; if this call was still building the other side of the doorway, send the same structure again";

/** A south-facing oak door at `AT` asking this hinge. */
function doorCell(hinge?: "left" | "right"): BuildCell {
  return { position: { x: AT.x, y: AT.y, z: AT.z }, blockName: "oak_door", facing: "south", ...(hinge !== undefined && { hinge }) };
}

/** A bot on the stone floor whose placements go to the fake server through the real `placeBlock`; every cell is in reach. */
function serverWorld(cells: Record<string, FakeCell>, ticksPerSecond = 20, carriedItems: Record<string, number> = { oak_door: 2, stone: 4 }) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({
    clock,
    server: { ticksPerSecond },
    position: new Vec3(0.5, 64, 0.5),
    cells,
    carried: carriedItems,
  });
  const physics = {
    canSeeDig: () => true,
    movements: () => ({}) as never,
    route: async () => ({ status: "stopped" as const, reason: "nothing to walk to in this test", elapsedMs: 0 }),
    breakInPlace: async () => {
      throw new Error("these tests dig nothing");
    },
    place: (placement) => placeBlock(harness.bot, placement),
  } satisfies Pick<BuildRequest, "movements" | "route" | "breakInPlace" | "canSeeDig" | "place">;
  /** Run one build of these structure cells to its end. */
  const run = async (structure: readonly BuildCell[], overrides: Partial<BuildRequest> = {}, progress = new BuildProgress()) => {
    using _timers = clock.install();
    return await clock.settle(build(harness.bot, { ...physics, cells: structure, removeWrongBlocks: false, ...overrides }, false, progress), 60_000);
  };
  /** The clicks written, as the server read them. */
  const clicks = () =>
    harness.server.packets
      .filter((packet) => packet.name === "block_place")
      .map((packet) => packet.data as { direction: number; cursorX: number; cursorY: number; cursorZ: number });
  const carried = (name: string) => harness.bot.inventory.items().filter((item) => item.name === name).reduce((sum, item) => sum + item.count, 0);
  const hingeAt = (cell: Vec3) => harness.world.blockAt(cell)?.getProperties().hinge;
  return { ...harness, clock, physics, run, clicks, carried, hingeAt };
}

test("a door in a doorway takes the hinge its cell asks, as the server answers it", async () => {
  for (const ticksPerSecond of [20, 10]) {
    for (const hinge of ["right", "left"] as const) {
      const world = serverWorld(DOORWAY, ticksPerSecond);
      const result = await world.run([doorCell(hinge)]);
      assert.equal(result.status, "complete", `${ticksPerSecond} tps, ${hinge}: ${JSON.stringify(result.cells)}`);
      assert.deepEqual([world.hingeAt(AT), world.hingeAt(AT.offset(0, 1, 0))], [hinge, hinge], `${ticksPerSecond} tps, ${hinge}: both halves`);
    }
  }
});

test("a south-facing door is clicked on the floor's top face: on the west side for hinge right, at the centre with no hinge", async () => {
  for (const [hinge, cursorX] of [["right", 0.25], [undefined, 0.5]] as const) {
    const world = serverWorld({});
    const result = await world.run([doorCell(hinge)]);
    assert.equal(result.status, "complete", `hinge ${hinge}`);
    assert.deepEqual(world.clicks().map((click) => [click.direction, click.cursorX, click.cursorY, click.cursorZ]), [[1, cursorX, 1, 0.5]], `hinge ${hinge}`);
  }
});

test("a door asking a hinge is placed from the floor only: with a block beside it and none under it, nothing fits", async () => {
  // The top of the block under fits; a side face (y 0) and the underside of the block above (y -1) do not.
  assert.deepEqual([1, 0, -1].map((y) => faceFits({ x: 0, y, z: 0 }, { hinge: "left" })), [true, false, false]);
  // One block up: air under the cell, stone beside it. Only the hinge rule keeps the side face out.
  const world = serverWorld({ "3,65,0": "stone" });
  const result = await world.run([{ ...doorCell("right"), position: { x: AT.x, y: 65, z: AT.z } }]);
  assert.deepEqual(result.cells.map(({ state }) => state.kind), ["unsupported"]);
  assert.deepEqual(world.clicks(), []);
});

test("a door whose neighbours set the other hinge is refused before any click, and the door stays carried; the hinge they set is placed", async () => {
  const world = serverWorld(LOG_AND_FENCE);
  const result = await world.run([doorCell("right")]);
  assert.deepEqual(result.cells.map(({ state }) => state), [{ kind: "refused", cause: "placement", reason: FORCED_LEFT }]);
  assert.equal(world.carried("oak_door"), 2);
  assert.deepEqual(world.clicks(), []);

  const agreed = await world.run([doorCell("left")]);
  assert.equal(agreed.status, "complete", JSON.stringify(agreed.cells));
  assert.equal(world.hingeAt(AT), "left");
});

/** A dig that takes the block away, as the game does; `dug` keeps what was dug. */
function diggingIn(world: ReturnType<typeof serverWorld>) {
  const dug: string[] = [];
  const breakInPlace: BuildRequest["breakInPlace"] = async ({ position }) => {
    const at = new Vec3(position.x, position.y, position.z);
    dug.push(`${world.world.blockAt(at)!.name} ${at.x},${at.y},${at.z}`);
    world.world.setCell(at, "air");
    return { status: "broken" };
  };
  return { dug, breakInPlace };
}

test("a block this call digs out does not refuse the door beside it; one it cannot dig does", async () => {
  const cleared: BuildCell = { position: { x: 3, y: 64, z: 0 }, blockName: "air" };
  const world = serverWorld({ [EAST]: "stone" });
  const { dug, breakInPlace } = diggingIn(world);
  const result = await world.run([cleared, doorCell("right")], { breakInPlace });
  assert.equal(result.status, "complete", JSON.stringify(result.cells));
  assert.deepEqual(dug, ["stone 3,64,0"]);
  assert.equal(world.hingeAt(AT), "right");

  const kept = serverWorld({ [EAST]: "stone" });
  const stopped = await kept.run([cleared, doorCell("right")], {
    breakInPlace: async () => ({ status: "failed", reason: "the stone stays", cause: "policy" }) as Awaited<ReturnType<BuildRequest["breakInPlace"]>>,
  });
  assert.deepEqual(stopped.cells.map(({ state }) => state.kind), ["refused", "refused"]);
  assert.deepEqual(stopped.cells[1]!.state, { kind: "refused", cause: "placement", reason: FORCED_LEFT });
  assert.deepEqual(kept.clicks(), []);
});

test("two standing doors asked each other's hinge are both refused and neither is dug: neither waits for the other", async () => {
  // South-facing: the door at AT stands right of the door east of it, each with the hinge a pair gets.
  const half = (part: "lower" | "upper", hinge: "left" | "right") => ({ name: "oak_door", properties: { half: part, facing: "south", hinge, open: false, powered: false } });
  const world = serverWorld({ "2,64,0": half("lower", "right"), "2,65,0": half("upper", "right"), "3,64,0": half("lower", "left"), "3,65,0": half("upper", "left") });
  const { dug, breakInPlace } = diggingIn(world);
  const east: BuildCell = { ...doorCell("right"), position: { x: 3, y: 64, z: 0 } };
  const result = await world.run([doorCell("left"), east], { removeWrongBlocks: true, breakInPlace });
  assert.deepEqual(result.cells.map(({ state }) => state.kind), ["refused", "refused"]);
  assert.deepEqual(dug, []);
});

test("the refusal lasts the run, once, even when the forcing block goes; the next run places the door", async () => {
  const world = serverWorld(LOG_AND_FENCE);
  const wall: BuildCell = { position: { x: 0, y: 64, z: 2 }, blockName: "stone" };
  const progress = new BuildProgress();
  const result = await world.run([doorCell("right"), wall], {
    // The log goes while the run is still working: the next look at the world finds nothing forcing the door.
    place: async (placement) => {
      const placed = await placeBlock(world.bot, placement);
      world.world.setCell(new Vec3(3, 64, 0), "air");
      return placed;
    },
  }, progress);
  assert.deepEqual(result.cells.map(({ state }) => state.kind), ["refused", "correct"]);
  assert.equal(progress.refused.size, 1);
  assert.equal(world.clicks().length, 1, "the wall's click only");

  const next = await world.run([doorCell("right"), wall]);
  assert.equal(next.status, "complete");
  assert.equal(world.hingeAt(AT), "right");
});

test("a neighbour put up after the look gives the server's other hinge: the door is refused once, never clicked again", async () => {
  const world = serverWorld({});
  const result = await world.run([doorCell("right")], {
    // Another bot's block lands on the door's left between the look and the click.
    place: (placement) => {
      world.world.setCell(new Vec3(3, 64, 0), "stone");
      return placeBlock(world.bot, placement);
    },
  });
  assert.equal(world.hingeAt(AT), "left");
  assert.equal(result.status, "stopped");
  assert.deepEqual(result.cells.map(({ state }) => state.kind), ["refused"]);
  assert.equal(world.clicks().length, 1);

  // The next calls on the door left standing: left alone it is named; asked to be replaced it is not dug, the stone still stands.
  const left = await world.run([doorCell("right")]);
  assert.deepEqual(left.cells.map(({ state }) => state), [{ kind: "blocked", holds: "oak_door facing south hinge left" }]);
  const { dug, breakInPlace } = diggingIn(world);
  const replaced = await world.run([doorCell("right")], { removeWrongBlocks: true, breakInPlace });
  assert.deepEqual(replaced.cells.map(({ state }) => state), [{ kind: "refused", cause: "placement", reason: FORCED_LEFT }]);
  assert.deepEqual(dug, []);
});

test("a hinge asked of a block with no hinge state is free: it is placed against any face, whatever stands beside it", async () => {
  const world = serverWorld({ "3,65,0": "stone", "1,65,0": "oak_log" });
  const result = await world.run([{ position: { x: AT.x, y: 65, z: AT.z }, blockName: "stone", facing: "south", hinge: "right" }]);
  assert.equal(result.status, "complete", JSON.stringify(result.cells));
  assert.equal(world.world.blockAt(new Vec3(AT.x, 65, AT.z))?.name, "stone");
});

test("hingeClick clicks the side of the floor the hinge goes on: clockwise of the facing for right, the other way for left", () => {
  const clicks = (["north", "east", "south", "west"] as const).flatMap((facing) =>
    (["right", "left"] as const).map((hinge) => {
      const { x, y, z } = hingeClick(facing, hinge);
      return `${facing} ${hinge} ${x} ${y} ${z}`;
    }),
  );
  assert.deepEqual(clicks, [
    "north right 0.75 1 0.5", "north left 0.25 1 0.5",
    "east right 0.5 1 0.75", "east left 0.5 1 0.25",
    "south right 0.25 1 0.5", "south left 0.75 1 0.5",
    "west right 0.5 1 0.25", "west left 0.5 1 0.75",
  ]);
});

/** The hinge the blocks around `AT` force on an oak door facing `facing` there. */
function forcedBy(cells: Record<string, FakeCell>, facing: "north" | "east" | "south" | "west" = "south") {
  const { bot } = serverWorld(cells);
  return forcedHinge(bot, { position: { x: AT.x, y: AT.y, z: AT.z }, facing });
}

/** Both halves of an oak door standing at `x` beside `AT`. */
function doorAt(x: number): Record<string, FakeCell> {
  const half = (part: "lower" | "upper") => ({ name: "oak_door", properties: { half: part, facing: "south", hinge: "left", open: false, powered: false } });
  return { [`${x},64,0`]: half("lower"), [`${x},65,0`]: half("upper") };
}

// Contract check `door-hinge-and-use` V1: the rows the 1.21.4 server was measured on, for a south-facing door.
test("forcedHinge: nothing and a doorway leave the click; full blocks on one side, or a door there, set the hinge", () => {
  const stoneOn = (x: number): Record<string, FakeCell> => ({ [`${x},64,0`]: "stone", [`${x},65,0`]: "stone" });
  const rows: [string, Record<string, FakeCell>, "left" | "right" | null][] = [
    ["no neighbour", {}, null],
    ["doorway", DOORWAY, null],
    ["stone left only", stoneOn(3), "left"],
    ["stone right only", stoneOn(1), "right"],
    ["log left, fence right", LOG_AND_FENCE, "left"],
    ["fence left, log right", { [EAST]: "oak_fence", [WEST]: "oak_log" }, "right"],
    ["door left", doorAt(3), "right"],
    ["door right", doorAt(1), "left"],
    // The rest follows from the same count (spec V1), unmeasured: each height counts, and a door agrees with a wall across.
    ["one stone on the upper left", { "3,65,0": "stone" }, "left"],
    ["one upper stone left against two right", { "3,65,0": "stone", ...stoneOn(1) }, "right"],
    ["a door left and stone right", { ...doorAt(3), ...stoneOn(1) }, "right"],
    ["a door on both sides", { ...doorAt(3), ...doorAt(1) }, null],
    ["a door's upper half alone is no door", { "3,64,0": { name: "oak_door", properties: { half: "upper", facing: "south", hinge: "left", open: false, powered: false } } }, null],
    ["stairs, a slab and a fence count for nothing", { [EAST]: "oak_stairs", "3,65,0": "oak_slab", [WEST]: "oak_fence" }, null],
  ];
  for (const [label, cells, hinge] of rows) assert.equal(forcedBy(cells), hinge, label);
});

test("forcedHinge: left is counter-clockwise of the facing, for every facing", () => {
  // The cell on the door's left, as the offset from `AT`: east for south, north for east, west for north, south for west.
  const leftOf = { south: [1, 0], east: [0, -1], north: [-1, 0], west: [0, 1] } as const;
  for (const facing of ["north", "east", "south", "west"] as const) {
    const [x, z] = leftOf[facing];
    assert.equal(forcedBy({ [`${AT.x + x},64,${AT.z + z}`]: "stone" }, facing), "left", `${facing}: stone on the left`);
    assert.equal(forcedBy({ [`${AT.x - x},64,${AT.z - z}`]: "stone" }, facing), "right", `${facing}: stone on the right`);
  }
});

// Double slabs. Contract check `slab-merge` (1.21.4): a second slab merges from a neighbour's face into the cell.

/** A spruce slab cell at `AT` asked double. */
const DOUBLE: BuildCell = { position: { x: AT.x, y: AT.y, z: AT.z }, blockName: "spruce_slab", half: "double" };
const AT_KEY = "2,64,0";
const singleSlab = (type: "top" | "bottom", name = "spruce_slab"): FakeCell => ({ name, properties: { type, waterlogged: false } });
const typeAt = (world: ReturnType<typeof serverWorld>) => world.world.blockAt(AT)?.getProperties().type;

/** The real `placeBlock`, noting how many server ticks passed between the cell's first change and the placement's end. */
function timedPlace(world: ReturnType<typeof serverWorld>, ticksAfterAnswer: number[]): BuildRequest["place"] {
  return async (placement) => {
    let answeredAt: number | undefined;
    const heard = () => void (answeredAt ??= world.server.gameTime);
    const event = blockUpdateEventOf(AT) as "blockUpdate:(x, y, z)";
    world.bot.on(event, heard);
    try {
      const placed = await placeBlock(world.bot, placement);
      ticksAfterAnswer.push(world.server.gameTime - answeredAt!);
      return placed;
    } finally {
      world.bot.off(event, heard);
    }
  };
}

/** One `build_structure` call of these cells, in the MCP input's spelling. */
async function callBuild(world: ReturnType<typeof serverWorld>, block: Record<string, unknown>, place?: BuildRequest["place"]) {
  using _timers = world.clock.install();
  const physics = { ...world.physics, ...(place && { place }) };
  const result = await world.clock.settle(buildStructure(world.bot, parseBuildStructureRequest({ blocks: [{ x: AT.x, y: AT.y, z: AT.z, ...block }] }), {}, physics), 60_000);
  return result.structure!;
}

test("an empty double slab cell takes two slabs, each click ending as the server answers it, at 20 and 10 tps", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const world = serverWorld({}, ticksPerSecond, { spruce_slab: 2 });
    const ticksAfterAnswer: number[] = [];
    const result = await world.run([DOUBLE], { place: timedPlace(world, ticksAfterAnswer) });
    assert.equal(result.status, "complete", `${ticksPerSecond} tps: ${JSON.stringify(result.cells)}`);
    assert.deepEqual([result.placed, typeAt(world), world.clicks().length], [2, "double", 2], `${ticksPerSecond} tps`);
    assert.ok(ticksAfterAnswer.length === 2 && ticksAfterAnswer.every((ticks) => ticks <= 2), `${ticksPerSecond} tps: ${ticksAfterAnswer}`);
  }
});

test("missing counts the slabs a double cell still takes: two when empty, one over a single slab; a block with no halves counts one", async () => {
  const slab = { block_name: "spruce_slab", half: "double" };

  const one = serverWorld({}, 20, { spruce_slab: 1 });
  const short = await callBuild(one, slab);
  assert.deepEqual(short.missing, [{ block: "spruce_slab", count: 1 }]);
  assert.deepEqual([short.placed, typeAt(one), short.left.map((group) => group.reason)], [1, "bottom", ["block_not_carried"]]);

  assert.deepEqual((await callBuild(serverWorld({}, 20, { stone: 1 }), slab)).missing, [{ block: "spruce_slab", count: 2 }]);
  assert.deepEqual((await callBuild(serverWorld({ [AT_KEY]: singleSlab("bottom") }, 20, { stone: 1 }), slab)).missing, [{ block: "spruce_slab", count: 1 }]);
  // `double` is free on a block with no halves, as the audit reads it: one block, not two.
  assert.deepEqual((await callBuild(serverWorld({}, 20, { dirt: 1 }), { ...slab, block_name: "stone" })).missing, [{ block: "stone", count: 1 }]);
});

test("a refused cell whose block stands as asked but for a state is not counted as missing; a refused single slab still lacks one", async () => {
  // The door lands with the other hinge (a block put up between the look and the click) and is refused where it stands.
  const door = serverWorld({}, 20, { oak_door: 1 });
  const hung = await callBuild(door, { block_name: "oak_door", facing: "south", hinge: "right" }, (placement) => {
    door.world.setCell(new Vec3(3, 64, 0), "stone");
    return placeBlock(door.bot, placement);
  });
  assert.deepEqual([hung.left.map((group) => group.reason), hung.missing], [["refused"], []]);

  // The merge fails and the slab is gone from the hand: the cell holds the block, yet one slab is still to come.
  const world = serverWorld({ [AT_KEY]: singleSlab("bottom") }, 20, { spruce_slab: 1 });
  const refused = await callBuild(world, { block_name: "spruce_slab", half: "double" }, async (placement) => {
    world.inventory.updateSlot(placement.item.slot, null as never);
    return { kind: "failed", error: "the server kept the single slab" };
  });
  assert.deepEqual([refused.left.map((group) => group.reason), refused.missing], [["refused"], [{ block: "spruce_slab", count: 1 }]]);
});

test("a single slab already in a double cell is merged, never dug, under remove_wrong_blocks: a bottom one and a top one", async () => {
  for (const type of ["bottom", "top"] as const) {
    const world = serverWorld({ [AT_KEY]: singleSlab(type) }, 20, { spruce_slab: 1 });
    const { dug, breakInPlace } = diggingIn(world);
    const result = await world.run([DOUBLE], { removeWrongBlocks: true, breakInPlace });
    assert.equal(result.status, "complete", `${type}: ${JSON.stringify(result.cells)}`);
    assert.deepEqual([dug, result.dug, result.placed, world.clicks().length, typeAt(world)], [[], 0, 1, 1, "double"], type);
  }
});

test("a block with no halves asked double has its placement checked for its other states", async () => {
  // Stopgap, unmeasured: the fake puts a furnace in its default state, facing north, whatever the look (no contract check
  // of that facing yet). Only the mismatch matters here: asked south, the placement did not give the cell what it asks.
  const world = serverWorld({}, 20, { furnace: 1 });
  const result = await world.run([{ position: { x: AT.x, y: AT.y, z: AT.z }, blockName: "furnace", facing: "south", half: "double" }]);
  assert.deepEqual([world.clicks().length, result.placed, result.cells.map(({ state }) => state.kind)], [1, 0, ["refused"]]);
});

test("a double cell beside or over a single slab of its block puts nothing into that neighbour", async () => {
  const a: BuildCell = { ...DOUBLE, position: { x: AT.x, y: 65, z: AT.z } };
  const b = (type: "top" | "bottom"): BuildCell => ({ position: { x: 3, y: 65, z: AT.z }, blockName: "spruce_slab", half: type });
  // Air under both cells: the only support of the double cell is the single slab east of it.
  for (const side of ["top", "bottom"] as const) {
    const starts: Record<string, FakeCell>[] = [{}, { "2,65,0": singleSlab("bottom") }];
    for (const start of starts) {
      const world = serverWorld({ ...start, "3,65,0": singleSlab(side) }, 20, { spruce_slab: 2 });
      const result = await world.run([a, b(side)]);
      const label = `${side} neighbour, ${JSON.stringify(start)}`;
      assert.equal(result.status, "complete", `${label}: ${JSON.stringify(result.cells)}`);
      assert.deepEqual([3, AT.x].map((x) => world.world.blockAt(new Vec3(x, 65, 0))?.getProperties().type), [side, "double"], label);
    }
  }
  // Under it a bottom slab, over it a top slab: their facing sides are open and would take the slab. Neither is a support.
  for (const [y, type] of [[64, "bottom"], [66, "top"]] as const) {
    const world = serverWorld({ [`2,${y},0`]: singleSlab(type) }, 20, { spruce_slab: 2 });
    const result = await world.run([a]);
    assert.deepEqual([result.cells.map(({ state }) => state.kind), world.clicks()], [["unsupported"], []], `${type} slab at y ${y}`);
  }
});

test("a double cell left with one slab is not read as complete by the progress observation", async () => {
  const world = serverWorld({}, 20, { spruce_slab: 1 });
  using _timers = world.clock.install();
  let read!: Parameters<Parameters<typeof beginBuildStructure>[3] & {}>[0];
  const request = parseBuildStructureRequest({ blocks: [{ x: AT.x, y: AT.y, z: AT.z, block_name: "spruce_slab", half: "double" }] });
  const run = beginBuildStructure(world.bot, request, world.physics, (observation) => void (read = observation));
  await world.clock.settle(run({}), 60_000);
  assert.equal(typeAt(world), "bottom");
  const { checkpoint, completion } = read();
  assert.deepEqual([checkpoint, completion.kind === "current" && completion.observed], [{ phase: "building", correct: 0, requested: 1, remaining: 1, placed: 1 }, false]);
});

test("another slab in a double cell holds another block", async () => {
  const world = serverWorld({ [AT_KEY]: singleSlab("bottom", "oak_slab") }, 20, { spruce_slab: 2 });
  const result = await world.run([DOUBLE]);
  assert.deepEqual(result.cells.map(({ state }) => state), [{ kind: "blocked", holds: "oak_slab bottom" }]);
  assert.deepEqual(world.clicks(), []);
});

test("a double cell whose merge is refused is not clicked again in the run; the other cells are built", async () => {
  const world = serverWorld({ [AT_KEY]: singleSlab("bottom") }, 20, { spruce_slab: 2, stone: 1 });
  let merges = 0;
  const wall: BuildCell = { position: { x: 0, y: 64, z: 2 }, blockName: "stone" };
  const result = await world.run([DOUBLE, wall], {
    place: (placement) => {
      if (placement.item.name !== "spruce_slab") return placeBlock(world.bot, placement);
      merges += 1;
      return Promise.resolve({ kind: "failed" as const, error: "the server kept the single slab" });
    },
  });
  assert.equal(merges, 1);
  assert.deepEqual(result.cells.map(({ state }) => state.kind), ["refused", "correct"]);
});

test("a bot standing on the single slab is in the cell: it steps out before the merge", () => {
  const world = serverWorld({ [AT_KEY]: singleSlab("bottom") }, 20, { spruce_slab: 1 });
  world.bot.entity.position = new Vec3(AT.x + 0.5, AT.y + 0.5, AT.z + 0.5);
  const targeting = new BuildTargeting(world.bot, { ...world.physics, cells: [DOUBLE], removeWrongBlocks: false });
  assert.equal(targeting.stateOf(DOUBLE).kind, "occupied");
});

test("the route keeps a single slab that waits for its second, not one of another block", () => {
  const world = serverWorld({ [AT_KEY]: singleSlab("bottom"), "4,64,0": singleSlab("bottom", "oak_slab") }, 20, { spruce_slab: 1 });
  const other: BuildCell = { ...DOUBLE, position: { x: 4, y: 64, z: 0 } };
  const targeting = new BuildTargeting(world.bot, { ...world.physics, cells: [DOUBLE, other], removeWrongBlocks: true });
  targeting.refresh();
  assert.deepEqual([targeting.protectedCells.has(packKey(2, 64, 0)), targeting.protectedCells.has(packKey(4, 64, 0))], [true, false]);
});

/** A placement during which the build is cancelled at one moment. */
type CancelledPlace = (world: ReturnType<typeof serverWorld>, cancel: () => void) => BuildRequest["place"];

const cancelBeforeSend: CancelledPlace = (world, cancel) => (placement) => {
  cancel();
  return placeBlock(world.bot, placement);
};

/** The server stops as the click goes out: half a second later the placement, if still running, waits for its answer. */
const cancelInAnswerWait: CancelledPlace = (world, cancel) => (placement) => {
  let ended = false;
  const onSent = () => {
    world.server.stop();
    world.clock.after(500, () => void (ended || cancel()));
  };
  return placeBlock(world.bot, { ...placement, onSent }).finally(() => void (ended = true));
};

const cancelAfterLanding: CancelledPlace = (world, cancel) => async (placement) => {
  await placeBlock(world.bot, placement);
  cancel();
  throw new Error("cancelled");
};

test("a cancel during a double sends nothing more, leaves no timer or listener and counts only what landed; the next run finishes the cell", async () => {
  const single = { [AT_KEY]: singleSlab("bottom") };
  const moments: { label: string; start: Record<string, FakeCell>; tps: number; place: CancelledPlace; clicks: number; placed: number; clicksInAll: number }[] = [
    { label: "before the merge is sent", start: single, tps: 20, place: cancelBeforeSend, clicks: 0, placed: 0, clicksInAll: 1 },
    { label: "while the merge waits, 20 tps", start: single, tps: 20, place: cancelInAnswerWait, clicks: 1, placed: 0, clicksInAll: 1 },
    { label: "while the merge waits, 10 tps", start: single, tps: 10, place: cancelInAnswerWait, clicks: 1, placed: 0, clicksInAll: 1 },
    { label: "after the first slab landed", start: {}, tps: 20, place: cancelAfterLanding, clicks: 1, placed: 1, clicksInAll: 2 },
  ];
  for (const { label, start, tps, place, clicks, placed, clicksInAll } of moments) {
    const world = serverWorld(start, tps, { spruce_slab: 2 });
    const controller = new AbortController();
    const progress = new BuildProgress();
    const request = { ...world.physics, cells: [DOUBLE], removeWrongBlocks: false };
    using _timers = world.clock.install();
    const idle = [listenerCounts(world.bot), listenerCounts(world.bot._client)];
    const cancelled = build(world.bot, { ...request, signal: controller.signal, place: place(world, () => controller.abort(new Error("cancelled"))) }, false, progress);
    await assert.rejects(world.clock.settle(cancelled, 5_000), /cancelled/, label);
    assert.deepEqual([world.clock.pendingGlobalTimers(), progress.placed, typeAt(world) === "double"], [0, placed, false], label);
    // Once the server answered a click, the fake's window listeners are installed on its first slot change: not the build's.
    if (placed === 0) assert.deepEqual([listenerCounts(world.bot), listenerCounts(world.bot._client)], idle, `${label}: no listener left`);
    world.server.resume();
    await world.clock.advance(1_000);
    assert.equal(world.clicks().length, clicks, `${label}: nothing sent after the cancel`);

    const resumed = await world.clock.settle(build(world.bot, request, false, progress), 5_000);
    assert.deepEqual([resumed.status, typeAt(world), world.clicks().length], ["complete", "double", clicksInAll], label);
  }
});

test("a double cell takes every face into it; a top stair is still clicked high on a side face", async () => {
  const faces = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const;
  assert.deepEqual(faces.map(([x, y, z]) => faceFits({ x, y, z }, { half: "double" })), [true, true, true, true, true, true]);

  // Guard: one block up, stone beside it and none under, so only the side face fits.
  const world = serverWorld({ "3,65,0": "stone" }, 20, { spruce_stairs: 1 });
  const stairs: BuildCell = { position: { x: AT.x, y: 65, z: AT.z }, blockName: "spruce_stairs", half: "top" };
  const result = await world.run([stairs]);
  assert.equal(result.status, "complete", JSON.stringify(result.cells));
  assert.deepEqual(world.clicks().map((click) => [click.direction, click.cursorX, click.cursorY, click.cursorZ]), [[4, 0, 0.75, 0.5]]);
});
