/**
 * `open_floor` (plan 2026-12-11-l5-death-trips-a2 Task 1): a walk with `near_y` and no `y` ends on the open floor of its
 * column, never on a cave floor of it. Every case sends column (3, 0); the floors of a column are the standable feet
 * cells `surfaceAt` lists, a cave floor is a feet cell the cave reader (`world/cave.ts`) calls a cave.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import type { Goal } from "../../navigation/index.js";
import { MemoryWorld } from "../../navigation/world/memory-world.js";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { BOTTOM_SLAB, houseDoorColumn, houseRegionAround, houseRoomColumn, oakDoor } from "../../test-support/house-column.js";
import { caveReader } from "../../world/cave.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { parseNavigateRequest } from "./contract.js";
import { createNavigateAction, type NavigateDependencies } from "./navigate.js";
import { openFloorDestination } from "./open-floor.js";
import { surfaceAt } from "./target-ground.js";
import type { NavigationRuntime } from "../../navigation/index.js";

const world = new MemoryWorld();
const fakeNavigation = { cancel: () => undefined, onEvent: () => () => {} } as unknown as NavigationRuntime;

type Cells = Record<string, FakeCell>;

function cellsIn(from: readonly [number, number, number], to: readonly [number, number, number], block: FakeCell): Cells {
  const cells: Cells = {};
  for (let x = from[0]; x <= to[0]; x++) for (let y = from[1]; y <= to[1]; y++) for (let z = from[2]; z <= to[2]; z++) cells[`${x},${y},${z}`] = block;
  return cells;
}

/** Two dry air cells at (x, y) and (x, y + 1): a pocket in the solid ground, whose floor is the stone at y - 1. */
function pocket(x: number, y: number, z = 0): Cells {
  return { [`${x},${y},${z}`]: "air", [`${x},${y + 1},${z}`]: "air" };
}

/** Flat solid ground up to `groundTop`; the standing cells are at `groundTop + 1`. */
function bot(groundTop: number, cells: Cells = {}) {
  return createFakeBot({ groundY: groundTop, cells });
}

interface Walk {
  readonly targetY: number | null | undefined;
  readonly targetXz: readonly [number, number] | null;
  /** The action's own verdict: "succeeded" only when the end is within range of the destination. */
  readonly status: string;
  readonly error: string;
  readonly satisfied: ((x: number, y: number, z: number) => boolean) | null;
}

/**
 * Runs `navigate` on column (3, 0) (or the `x`, `z` given) with a route that stands still, or that ends the bot on the
 * cell `moveTo` (the end state of a walk), and reads the destination the goal resolved to.
 */
async function walk(harness: { bot: Bot }, input: Record<string, unknown>, moveTo?: readonly [number, number, number]): Promise<Walk> {
  let satisfied: Walk["satisfied"] = null;
  let invalid = "";
  const run: NavigateDependencies["navigate"] = async ({ goal }: { goal: Goal }) => {
    const resolved = goal.resolve(undefined as never);
    if (resolved.kind === "invalid") invalid = resolved.observation;
    else satisfied = (x, y, z) => resolved.isSatisfied({ feet: { x, y, z }, remainingScaffolds: 0, overlayId: "" }, world);
    if (moveTo !== undefined) {
      harness.bot.entity.position.set(moveTo[0] + 0.5, moveTo[1], moveTo[2] + 0.5);
      harness.bot.entity.onGround = true;
    }
    return { status: "completed", elapsedMs: 1 };
  };
  const dependencies = { createMovements: (() => ({ name: "standard" })) as unknown as NavigateDependencies["createMovements"], navigate: run };
  const output = await new ActionRunner().run(createNavigateAction(harness.bot, fakeNavigation, dependencies), { x: 3, z: 0, ...input });
  const navigation = "navigation" in output.result ? output.result.navigation : null;
  return {
    targetY: navigation?.target.y,
    targetXz: navigation === null ? null : [navigation.target.x, navigation.target.z],
    error: invalid || (output.result.status === "failed" ? output.result.error ?? "" : ""),
    satisfied,
    status: output.result.status,
  };
}

test("the contract takes open_floor as a boolean (its default, false, is in navigate.test.ts)", () => {
  assert.equal(parseNavigateRequest({ x: 1, z: 2, near_y: 70, open_floor: true }).openFloor, true);
  assert.throws(() => parseNavigateRequest({ x: 1, z: 2, open_floor: "yes" }));
});

test("a cave floor at 66 under the surface at 120: with open_floor the walk ends on 120 whatever near_y is", async () => {
  for (const nearY of [70, 66, 30]) {
    const { targetY } = await walk(bot(119, pocket(3, 66)), { near_y: nearY, open_floor: true });
    assert.equal(targetY, 120, `near_y ${nearY}`);
  }
});

test("without open_floor the floor nearest near_y is taken as before, cave floor included", async () => {
  assert.equal((await walk(bot(119, pocket(3, 66)), { near_y: 70 })).targetY, 66);
  assert.equal((await walk(bot(119, pocket(3, 66)), { near_y: 66 })).targetY, 66);
});

test("every floor a cave: the floor nearest near_y, as without the field", async () => {
  const sealed = (harness = bot(119, { ...pocket(3, 66), ...pocket(3, 90), "3,319,0": "stone" })) => harness;
  assert.equal((await walk(sealed(), { near_y: 100, open_floor: true })).targetY, 90);
  assert.equal((await walk(sealed(), { near_y: 70, open_floor: true })).targetY, 66);
  assert.equal((await walk(sealed(), { near_y: 100 })).targetY, 90);
});

test("a canopy over the ground, or a single floor, is no cave: the floor nearest near_y, as without the field", async () => {
  const canopy = () => bot(63, cellsIn([-8, 70, -8], [12, 70, 8], "oak_leaves"));
  for (const nearY of [63, 71]) {
    const without = (await walk(canopy(), { near_y: nearY })).targetY;
    assert.equal((await walk(canopy(), { near_y: nearY, open_floor: true })).targetY, without, `near_y ${nearY}`);
  }
  assert.equal((await walk(canopy(), { near_y: 63, open_floor: true })).targetY, 64);
  for (const openFloor of [true, false]) assert.equal((await walk(bot(63), { near_y: 10, open_floor: openFloor })).targetY, 64, "a single floor");
});

test("with open_floor and no near_y an ambiguous column still asks for a height", async () => {
  const { error, targetY } = await walk(bot(119, pocket(3, 66)), { open_floor: true });
  assert.match(error, /NAVIGATION_HEIGHT_REQUIRED/);
  assert.equal(targetY, null);
});

test("a house ground floor under a roof 6 above, inside a region: the floor; outside one: the roof (accepted, O5)", async () => {
  const house = () => bot(63, cellsIn([-8, 70, -8], [12, 70, 8], "stone"));
  const outside = house();
  assert.equal((await walk(outside, { near_y: 64, open_floor: true })).targetY, 71, "no region: the roof");
  const inside = house();
  setProtectedRegionsProvider(inside.bot, () => [
    { regionId: 1, dimension: "overworld", min: { x: -8, y: 64, z: -8 }, max: { x: 12, y: 70, z: 8 }, owner: "Tom", label: "house", heldBy: "TestBot", peer: false },
  ]);
  assert.equal((await walk(inside, { near_y: 64, open_floor: true })).targetY, 64, "inside a region: the floor");
});

test("ground under an overhang five above: the top", async () => {
  assert.equal((await walk(bot(63, { "3,70,0": "stone" }), { near_y: 64, open_floor: true })).targetY, 71);
  assert.equal((await walk(bot(63, { "3,70,0": "stone" }), { near_y: 64 })).targetY, 64);
});

test("the Nether keeps its floor: a bedrock roof is no surface there", async () => {
  const nether = bot(69, cellsIn([-8, 127, -8], [12, 127, 8], "bedrock"));
  nether.bot.game.dimension = "the_nether";
  assert.equal((await walk(nether, { near_y: 70, open_floor: true })).targetY, 70);
});

/** Sea over two cave floors at x 3, z 0; the lake runs `west` blocks west and `east` blocks east of x 3, 8 blocks either way in z. */
function sea(east: number, west: number, extra: Cells = {}) {
  return bot(119, {
    ...cellsIn([3 - west, 115, -8], [3 + east, 120, 8], "water"),
    ...pocket(3, 66),
    ...pocket(3, 90),
    ...extra,
  });
}

test("sea over two cave floors with land 6 blocks away: the walk goes to the land", async () => {
  const lake = sea(5, 20);
  assert.equal(surfaceAt(lake.bot, 3, 0)?.kind, "ambiguous", "premise: the column reads ambiguous");
  const { targetY, targetXz } = await walk(lake, { near_y: 100, open_floor: true });
  assert.equal(targetY, 120);
  assert.deepEqual(targetXz, [9, 0], "the nearest land: 6 blocks east, not the land 21 blocks west");
});

test("sea over two cave floors and no land within the shore search: today's floor is kept", async () => {
  const { targetY, targetXz } = await walk(sea(30, 30), { near_y: 70, open_floor: true });
  assert.equal(targetY, 66);
  assert.deepEqual(targetXz, [3, 0]);
});

test("the shore search reads each land column on its own budget: a starved column is not taken as open", () => {
  // Land at x 4..7 is capped at the top of the world and has a pocket at 66: two floors, both caves, 250 reads to prove it.
  // One 300-read budget for the whole ring search would run dry at the second such column and read "unknown" as open.
  const capped: Cells = {};
  for (let x = 4; x <= 7; x++) for (let z = -8; z <= 8; z++) Object.assign(capped, pocket(x, 66, z), { [`${x},319,${z}`]: "stone" });
  const lake = sea(0, 20, capped);
  const column = surfaceAt(lake.bot, 3, 0);
  if (column?.kind !== "ambiguous") throw new Error("premise: the sea column reads ambiguous");
  const land = openFloorDestination(lake.bot, { x: 3, z: 0, nearY: 100 }, column, caveReader(lake.bot, { readsPerScan: 300 }));
  assert.deepEqual(land, { x: 8, y: 120, z: 0 });
});

test("next action: from a cave the walk ends on the open floor, and a second walk to another column finishes in its bound", async () => {
  const harness = bot(119, pocket(3, 66));
  harness.bot.entity.position.set(3.5, 66, 0.5);
  const first = await walk(harness, { near_y: 66, open_floor: true }, [3, 120, 0]);
  assert.equal(first.targetY, 120);
  assert.equal(first.status, "succeeded");
  const second = await walk(harness, { x: 10, near_y: 120, open_floor: true }, [10, 120, 0]);
  assert.equal(second.targetY, 120);
  assert.equal(second.status, "succeeded");
});

// Rows: the column, the call, the destination y, then each cell asked (x y z) and whether it is an arrival.
const arrivalRows = [
  { name: "a cave cell 8 below within range 12 is no arrival; the open floor beside and the destination are", cells: pocket(4, 112), call: { near_y: 120, range: 12, open_floor: true }, y: 120, cases: [[4, 112, 0, false], [4, 120, 0, true], [3, 120, 0, true]] },
  { name: "without the field the cave cell counts, as today", cells: pocket(4, 112), call: { near_y: 120, range: 12 }, y: 120, cases: [[4, 112, 0, true]] },
  { name: "in a column that is all cave the destination cell counts, a cave cell beside it does not", cells: { ...pocket(3, 90), ...pocket(4, 90), "3,319,0": "stone" } as Cells, call: { near_y: 90, range: 5, open_floor: true }, y: 90, cases: [[3, 90, 0, true], [4, 90, 0, false]] },
] as const;

for (const { name, cells, call, y, cases } of arrivalRows) test(`arrival: ${name}`, async () => {
  const { targetY, satisfied } = await walk(bot(119, cells), call);
  assert.equal(targetY, y);
  for (const [x, cellY, z, arrived] of cases) assert.equal(satisfied!(x, cellY, z), arrived, `cell ${x} ${cellY} ${z}`);
});

// The live house (plan 2026-12-11-l5-home-record-a1 Task 10): footing 103, the door's feet 104, a bottom slab ridge at 109, five above.
const NO_STANDABLE = "No standable surface was observed in the destination column.";
const openDoor = oakDoor(true);
const doorColumn = (extra: Cells = {}) => ({ ...houseDoorColumn(3, 0, 103, { body: openDoor[0], head: openDoor[1], ridge: BOTTOM_SLAB }), ...extra });
/** The house as a bot's own: a region over it, so the cave rule does not set its door floor aside. */
function ownHouse(cells: Cells) {
  const harness = bot(103, cells);
  setProtectedRegionsProvider(harness.bot, () => houseRegionAround(103));
  return harness;
}

for (const [name, cells] of [["a door column", doorColumn()], ["a column inside the house", houseRoomColumn(3, 0, 103, BOTTOM_SLAB)]] as const) {
  test(`${name} under a bottom slab ridge: the floor, whatever near_y is, with or without a cave pocket under it`, async () => {
    for (const nearY of [104, 10, 300]) {
      assert.equal((await walk(ownHouse(cells), { near_y: nearY, open_floor: true })).targetY, 104, `near_y ${nearY}`);
      assert.equal((await walk(ownHouse(cells), { near_y: nearY })).targetY, 104, `near_y ${nearY} without open_floor`);
    }
    assert.equal((await walk(ownHouse({ ...cells, ...pocket(3, 60) }), { near_y: 104, open_floor: true })).targetY, 104, "a cave pocket under it is set aside");
  });
}

test("a house floor under its ridge outside every region is a cave: refused with the old text, never walked into", async () => {
  const outside = () => bot(103, doorColumn());
  assert.equal(caveReader(outside().bot).inCave({ x: 3, y: 104, z: 0 }), true, "premise: the cave rule calls the door cell a cave outside a region");
  for (const openFloor of [true, false]) {
    const refused = await walk(outside(), { near_y: 104, open_floor: openFloor });
    assert.equal(refused.targetY, null, `open_floor ${openFloor}`);
    assert.equal(refused.error, NO_STANDABLE, `open_floor ${openFloor}`);
  }
});

test("a fence post over a cave pocket, near_y far above: still refused, with or without open_floor and near_y", async () => {
  const post = () => bot(119, { ...pocket(3, 66), "3,120,0": "oak_fence" });
  assert.equal(caveReader(post().bot).inCave({ x: 3, y: 66, z: 0 }), true, "premise: surface 120 is above the 5 of cave.ts");
  for (const input of [{ near_y: 72, open_floor: true }, { near_y: 72 }, { near_y: 300, open_floor: true }, { open_floor: true }, {}]) {
    const walked = await walk(post(), input);
    assert.equal(walked.error, NO_STANDABLE, JSON.stringify(input));
    assert.equal(walked.error.includes("[NAVIGATION_HEIGHT_REQUIRED]"), false, "no cave floor is listed");
  }
});

test("outside the overworld the one floor under an unstandable top is the floor, with no cave rule; no near_y asks for a height", async () => {
  const end = () => { const harness = bot(103, doorColumn()); harness.bot.game.dimension = "the_end"; return harness; };
  assert.equal((await walk(end(), { near_y: 104 })).targetY, 104, "outside a region: the overworld would call it a cave");
  assert.equal((await walk(end(), { near_y: 300, open_floor: true })).targetY, 104);
  assert.match((await walk(end(), {})).error, /NAVIGATION_HEIGHT_REQUIRED.*feet heights: 104\./u);
});

test("a bottom slab on open stone ground has no floor at all: the old refusal", async () => {
  for (const input of [{ near_y: 64, open_floor: true }, { near_y: 64 }, {}]) assert.equal((await walk(bot(63, { "3,64,0": BOTTOM_SLAB }), input)).error, NO_STANDABLE, JSON.stringify(input));
});

test("a house column with no near_y asks for a height and lists its one floor", async () => {
  const asked = await walk(ownHouse(doorColumn()), { open_floor: true });
  assert.match(asked.error, /NAVIGATION_HEIGHT_REQUIRED/u);
  assert.match(asked.error, /observed standable feet heights: 104\./u);
  assert.equal(asked.targetY, null);
  assert.match((await walk(ownHouse(doorColumn()), {})).error, /observed standable feet heights: 104\./u, "without open_floor too");
});

test("a house column with several floors keeps the old path: its cave floor is listed and near_y picks among them", async () => {
  const withCave = () => ownHouse(doorColumn(pocket(3, 60)));
  assert.match((await walk(withCave(), { open_floor: true })).error, /observed standable feet heights: 104, 60\./u);
  assert.equal((await walk(withCave(), { near_y: 61 })).targetY, 60, "without open_floor the nearest floor, cave floor included");
});

test("a carpeted column is a destination: the carpet's own cell", async () => {
  for (const openFloor of [true, false]) assert.equal((await walk(bot(63, { "3,64,0": "white_carpet" }), { near_y: 64, open_floor: openFloor })).targetY, 64, `open_floor ${openFloor}`);
});

// Task 11: a closed door the route opens is a floor of its column.
const closedDoor = oakDoor(false);
const closedDoorColumn = (ridge: FakeCell = BOTTOM_SLAB, extra: Cells = {}) => ({ ...houseDoorColumn(3, 0, 103, { body: closedDoor[0], head: closedDoor[1], ridge }), ...extra });
const STAIR_RIDGE: FakeCell = { name: "oak_stairs", properties: { half: "bottom", facing: "north", shape: "straight", waterlogged: false } };

test("a closed door under a slab ridge: the door cell, with no cave and with a cave pocket under it (Tom's and Sana's houses)", async () => {
  for (const nearY of [104, 10, 300]) assert.equal((await walk(bot(103, closedDoorColumn()), { near_y: nearY, open_floor: true })).targetY, 104, `no cave, near_y ${nearY}`);
  for (const [name, harness] of [["outside a region", () => bot(103, closedDoorColumn(BOTTOM_SLAB, pocket(3, 60)))], ["inside a region", () => ownHouse(closedDoorColumn(BOTTOM_SLAB, pocket(3, 60)))]] as const) {
    assert.equal((await walk(harness(), { near_y: 104, open_floor: true })).targetY, 104, `a cave pocket under it, ${name}: the cave floor is set aside`);
  }
});

for (const [ridgeName, ridge] of [["a stair", STAIR_RIDGE], ["a plank", "oak_planks"]] as const) {
  test(`a closed door under ${ridgeName} ridge: near_y at the door gives the door, near_y on the roof gives the roof`, async () => {
    const house = () => bot(103, closedDoorColumn(ridge));
    assert.equal((await walk(house(), { near_y: 104, open_floor: true })).targetY, 104, "old: the roof, 110");
    assert.equal((await walk(house(), { near_y: 111, open_floor: true })).targetY, 110, "a bot on the roof: the roof stays reachable");
    assert.match((await walk(house(), { open_floor: true })).error, /NAVIGATION_HEIGHT_REQUIRED.*feet heights: 110, 104\./u, "no near_y: both floors are offered");
  });
}

test("a bare closed door in the open: near_y at the ground gives the door cell; a closed fence gate the gate cell", async () => {
  const bare = () => bot(63, { "3,64,0": closedDoor[0], "3,65,0": closedDoor[1] });
  assert.equal((await walk(bare(), { near_y: 64, open_floor: true })).targetY, 64, "old: 66, on top of the door");
  assert.equal((await walk(bare(), { near_y: 64 })).targetY, 64, "without open_floor too");
  assert.equal((await walk(bot(63, { "3,64,0": { name: "oak_fence_gate", properties: { open: false, powered: false, in_wall: false } } }), { near_y: 64 })).targetY, 64);
});

test("a closed iron door and a closed trapdoor keep their columns: no door floor", async () => {
  const iron = (half: "lower" | "upper"): FakeCell => ({ name: "iron_door", properties: { half, open: false, powered: false } });
  assert.equal((await walk(bot(63, { "3,64,0": iron("lower"), "3,65,0": iron("upper") }), { near_y: 64, open_floor: true })).targetY, 66, "on top of the iron door, as before");
  const trapdoor = { "3,64,0": { name: "oak_trapdoor", properties: { half: "bottom", open: false, powered: false, waterlogged: false } } } as const;
  assert.equal((await walk(bot(63, trapdoor), { near_y: 64, open_floor: true })).error, NO_STANDABLE, "refused, as before");
});

// Plan 2026-12-13-l6fix-home-checks Task 1: a range 1 walk to the column of a chest or bed of a house inside a protected region ends beside it, on the floor.
const HOUSE_REGION = { regionId: 1, dimension: "overworld", min: { x: 0, y: 64, z: -3 }, max: { x: 6, y: 67, z: 3 }, owner: "Tom", label: "house", heldBy: "TestBot", peer: false };

/** A room on the ground (top 63): plank walls x 0..6, z -3..3 from 64 to 66, air inside, a plank roof at 67, a chest at 3,64,0; the region over it unless `withRegion` is false. */
function houseWithChest(extra: Cells = {}, withRegion = true) {
  const harness = bot(63, {
    ...cellsIn([0, 64, -3], [6, 66, 3], "oak_planks"),
    ...cellsIn([1, 64, -2], [5, 66, 2], "air"),
    ...cellsIn([0, 67, -3], [6, 67, 3], "oak_planks"),
    "3,64,0": "chest",
    ...extra,
  });
  if (withRegion) setProtectedRegionsProvider(harness.bot, () => [HOUSE_REGION]);
  return harness;
}
const chestWalk = { open_floor: true, range: 1, near_y: 64 };

// Rows: the house (its extra cells, and whether a region covers it), the call, the destination y. Roof 68, floor 64.
const BESIDE_THE_CHEST = [
  { name: "near_y at the chest", extra: {}, call: {} },
  { name: "near_y 63, the walk from the ground outside (the one under)", extra: {}, call: { near_y: 63 } },
  { name: "near_y 65 (the one over), the chest is the cell under it", extra: {}, call: { near_y: 65 } },
  { name: "range 1.5, the top of the range window", extra: {}, call: { range: 1.5 } },
  { name: "a bed is a filled cell like a chest", extra: { "3,64,0": "red_bed" }, call: {} },
  { name: "the ambiguous branch: a cave pocket under the chest column", extra: pocket(3, 60), call: {} },
  { name: "the room limit: only the cell at destination y - 2 is free", extra: { "3,65,0": "oak_planks" }, call: {} },
] as const;
const KEEPS_THE_ROOF = [
  { name: "outside every region", withRegion: false, extra: {}, call: {} },
  { name: "range 0", extra: {}, call: { range: 0 } },
  { name: "range 2, over the range window", extra: {}, call: { range: 2 } },
  { name: "range 4", extra: {}, call: { range: 4 } },
  { name: "a wall column (no room under it)", extra: {}, call: { x: 0, z: 0 } },
  { name: "a chest walled in on four sides", extra: { "2,64,0": "oak_planks", "4,64,0": "oak_planks", "3,64,-1": "oak_planks", "3,64,1": "oak_planks" }, call: {} },
  { name: "a walk from the roof (near_y 68)", extra: {}, call: { near_y: 68 } },
  { name: "near_y 62, under the near_y window", extra: {}, call: { near_y: 62 } },
  { name: "near_y 66, over the near_y window", extra: {}, call: { near_y: 66 } },
  { name: "the room limit: no cell free up to destination y - 2", extra: { "3,65,0": "oak_planks", "3,66,0": "oak_planks" }, call: {} },
  // The door is the chest's only open side: arrival refuses a doorway, so a floor destination would have no cell to arrive in (review 2026-12-13 runtime S2).
  { name: "a closet: the door is the only open side", extra: { "4,64,0": "oak_planks", "3,64,-1": "oak_planks", "3,64,1": "oak_planks", "2,64,0": oakDoor(false)[0], "2,65,0": oakDoor(false)[1] }, call: {} },
] as const;

for (const { name, extra, call } of BESIDE_THE_CHEST) test(`a walk to the home chest's column ends beside it, on the floor: ${name}`, async () => {
  assert.equal((await walk(houseWithChest(extra), { ...chestWalk, ...call })).targetY, 64);
});

for (const row of KEEPS_THE_ROOF) test(`a walk to the home chest's column keeps the old destination (the roof): ${row.name}`, async () => {
  assert.equal((await walk(houseWithChest(row.extra, !("withRegion" in row)), { ...chestWalk, ...row.call })).targetY, 68);
});

test("a stone face inside a region keeps its top", async () => {
  const harness = bot(63, cellsIn([2, 64, -2], [8, 70, 2], "stone"));
  setProtectedRegionsProvider(harness.bot, () => [{ ...HOUSE_REGION, min: { x: 0, y: 64, z: -4 }, max: { x: 10, y: 71, z: 4 } }]);
  assert.equal((await walk(harness, { ...chestWalk, x: 2 })).targetY, 71);
});

test("a chest beside a closed door: the doorway is no arrival", async () => {
  const door = oakDoor(false);
  const harness = houseWithChest({ "3,64,-3": door[0], "3,65,-3": door[1], "3,64,0": "air", "3,64,-2": "chest" });
  const { targetY, satisfied } = await walk(harness, { ...chestWalk, z: -2 });
  assert.equal(targetY, 64);
  assert.equal(satisfied!(3, 64, -3), false, "the doorway");
  assert.equal(satisfied!(2, 64, -2), true, "the floor beside the chest");
});

test("next action from the new end state: a second walk to the chest resolves to the floor again and is satisfied where the first ended", async () => {
  const harness = houseWithChest();
  assert.equal((await walk(harness, chestWalk, [2, 64, 0])).targetY, 64);
  const second = await walk(harness, chestWalk);
  assert.equal(second.targetY, 64);
  assert.equal(second.satisfied!(2, 64, 0), true);
});

test("two filled cells in one column, with a floor beside each: the one at near_y wins, near_y first", async () => {
  // A plank bench at 2,64,0 lifts the floor beside the upper chest to 65; the lower chest keeps its floor 64 at 4,64,0.
  const stacked = () => houseWithChest({ "3,65,0": "chest", "2,64,0": "oak_planks" });
  assert.equal((await walk(stacked(), { ...chestWalk, near_y: 64 })).targetY, 64);
  assert.equal((await walk(stacked(), { ...chestWalk, near_y: 65 })).targetY, 65);
});

test("a reader out of budget keeps every floor: the nearest to near_y", () => {
  const harness = bot(119, pocket(3, 66));
  const column = surfaceAt(harness.bot, 3, 0);
  if (column?.kind !== "ambiguous") throw new Error("premise: ambiguous column");
  const starved = caveReader(harness.bot, { readsPerScan: 4 });
  assert.equal(starved.inCave({ x: 3, y: 66, z: 0 }), null, "premise: the reader answers unknown");
  assert.deepEqual(openFloorDestination(harness.bot, { x: 3, z: 0, nearY: 70 }, column, starved), { x: 3, y: 66, z: 0 });
  assert.deepEqual(openFloorDestination(harness.bot, { x: 3, z: 0, nearY: 70 }, column, caveReader(harness.bot)), { x: 3, y: 120, z: 0 });
});
