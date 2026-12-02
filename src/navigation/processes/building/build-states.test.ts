// A build's cells that ask for block states the click or the neighbours decide, against the fake server's answers.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeCell } from "../../../test-support/fake-bot/index.js";
import { placeBlock } from "../../../world/placement.js";
import { forcedHinge } from "../../../world/door-hinge.js";
import { faceFits, hingeClick } from "./build-cell.js";
import { build, BuildProgress, type BuildCell, type BuildRequest } from "./build-process.js";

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
function serverWorld(cells: Record<string, FakeCell>, ticksPerSecond = 20) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({
    clock,
    server: { ticksPerSecond },
    position: new Vec3(0.5, 64, 0.5),
    cells,
    carried: { oak_door: 2, stone: 4 },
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
