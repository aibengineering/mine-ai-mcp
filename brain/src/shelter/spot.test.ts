import assert from "node:assert/strict";
import test from "node:test";
import { areaKey, type BlockArea, type BlockKind, type Position, type ProtectedArea } from "../runtime-client.ts";
import { SEARCH_RADIUS, coverOver, describeNoSpot, entryOf, isInHole, pocketCells, roofBlock, shelterBox, shelterSpots, spotCells, type BedDirection, type ShelterSpot, type SpotReason } from "./spot.ts";

const solid = (hardness: number | null, extra: Partial<BlockKind> = {}): BlockKind =>
  ({ tool: null, solid: true, fullCube: true, harvest: null, hardness, fluid: false, known: true, tags: [], ...extra });
const open = (extra: Partial<BlockKind> = {}): BlockKind => ({ tool: null, solid: false, harvest: null, hardness: 0, fluid: false, known: true, tags: [], ...extra });

// Hardness values are the registry's for dirt (0.5) and stone (1.5); grass is given dirt's so the arithmetic of the
// cost tests reads: 3 cells of 0.5 by hand (factor 1.5) = 2.25 s.
const KINDS: Record<string, BlockKind> = {
  air: open(),
  short_grass: open(),
  water: open({ fluid: true }),
  seagrass: open({ fluid: true }),
  unloaded: open({ known: false, hardness: null }),
  grass_block: solid(0.5, { tool: "shovel" }),
  dirt: solid(0.5, { tool: "shovel" }),
  stone: solid(1.5, { tool: "pickaxe", harvest: ["wooden_pickaxe"] }),
  obsidian: solid(50, { tool: "pickaxe", harvest: ["diamond_pickaxe"] }),
  bedrock: solid(null),
  oak_planks: solid(2, { tags: ["planks"] }),
  oak_leaves: solid(0.2, { fullCube: false, tags: ["leaves"] }),
  oak_slab: solid(2, { fullCube: false }),
  sand: falling(0.5),
};

/** A full solid cube that falls when unsupported (sand). */
function falling(hardness: number): BlockKind {
  return { ...solid(hardness), falls: true };
}

const DIRECTIONS: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
/** Cells `name` at `y` in each of the given `x z` offsets from the origin column. */
const cellsAt = (offsets: readonly (readonly [number, number])[], y: number, name: string): Record<string, string> =>
  Object.fromEntries(offsets.map(([x, z]) => [areaKey(x, y, z), name]));

const FROM = { x: 0.5, y: 64, z: 0.5 };
const COLUMNS = 169;

/** Flat ground: grass at y 63, dirt to 60, stone under; air above. `change` edits single cells. */
function ground(change: Record<string, string> = {}): BlockArea {
  const blocks = new Map<string, string>();
  const box = shelterBox({ x: 0, y: 64, z: 0 });
  for (let x = box.min.x - 4; x <= box.max.x + 4; x += 1) {
    for (let y = box.min.y; y <= box.max.y; y += 1) {
      for (let z = box.min.z - 4; z <= box.max.z + 4; z += 1) {
        blocks.set(areaKey(x, y, z), y > 63 ? "air" : y === 63 ? "grass_block" : y >= 60 ? "dirt" : "stone");
      }
    }
  }
  for (const [key, name] of Object.entries(change)) blocks.set(key, name);
  return { blocks, kinds: KINDS };
}

/** `name` in every cell of the column `x z` from `y0` to `y1`, as a `change` for {@link ground}. */
function column(x: number, z: number, y0: number, y1: number, name: string): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let y = y0; y <= y1; y += 1) cells[areaKey(x, y, z)] = name;
  return cells;
}

/** `name` over the square of columns within `reach` of the origin, y0..y1. */
function square(reach: number, y0: number, y1: number, name: string): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let x = -reach; x <= reach; x += 1) for (let z = -reach; z <= reach; z += 1) Object.assign(cells, column(x, z, y0, y1, name));
  return cells;
}

/**
 * Protected boxes over every column of the search but the origin, from y 63 up: those columns fail `protected`, so the
 * origin is the only candidate (the search keeps 3 spots, and a costlier origin would be cut). The origin's bed pocket
 * (y 61 and 62) stays outside the boxes.
 */
function aloneAtOrigin(): ProtectedArea[] {
  const areas: ProtectedArea[] = [];
  for (let x = -SEARCH_RADIUS; x <= SEARCH_RADIUS; x += 1) {
    for (let z = -SEARCH_RADIUS; z <= SEARCH_RADIUS; z += 1) {
      if (x !== 0 || z !== 0) areas.push({ regionId: areas.length + 1, label: "column", owner: "test", min: { x, y: 63, z }, max: { x, y: 70, z } });
    }
  }
  return areas;
}

const at = (spot: ShelterSpot | undefined) => [spot?.x, spot?.z];
const near = (actual: number | undefined, expected: number) => assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test("entryOf stands on the first solid cell for zero through three open cells", () => {
  for (const dug of [0, 1, 2, 3]) {
    const spot: ShelterSpot = { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug, cost: 0 };
    assert.deepEqual(entryOf(spot), { x: 0, y: 64 - dug, z: 0 });
  }
});

test("a column open three cells under a two-block cap has its entry on solid ground", () => {
  const area = ground({ ...column(1, 0, 61, 63, "air"), ...column(1, 0, 64, 65, "dirt"), [areaKey(1, 59, 0)]: "dirt" });
  const spot = shelterSpots(area, FROM, []).spots.find((candidate) => candidate.x === 1 && candidate.z === 0)!;
  assert.deepEqual([spot.y, spot.dug, spot.support, spot.face], [62, 1, { x: 2, y: 61, z: 0 }, "west"]);
  assert.deepEqual(entryOf(spot), { x: 1, y: 61, z: 0 });
  assert.equal(area.blocks.get(areaKey(1, 60, 0)), "dirt");
});

test("on flat ground the hole is dug where she stands: three cells of hand-dug soil, roofed against the ground beside it", () => {
  const search = shelterSpots(ground(), FROM, []);
  const [best] = search.spots;
  assert.deepEqual({ ...best, cost: undefined }, { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug: 0, cost: undefined });
  near(best?.cost, 2.25);
  assert.equal(search.spots.length, 3, "at most MAX_CANDIDATES");
  assert.equal(search.columns, COLUMNS);
});

test("fluid beside the roof or in a dug cell skips the column as open_walls", () => {
  for (const row of [
    { label: "water beside the roof cell", cell: areaKey(1, 63, 0), block: "water" },
    { label: "seagrass in a dug cell", cell: areaKey(0, 62, 0), block: "seagrass" },
  ]) {
    const search = shelterSpots(ground({ [row.cell]: row.block }), FROM, []);
    assert.notDeepEqual(at(search.spots[0]), [0, 0], row.label);
    assert.ok(search.reasons.open_walls >= 1, row.label);
  }
});

test("bedrock in a dug cell (hardness null) is too_hard and the next column is chosen", () => {
  const search = shelterSpots(ground({ [areaKey(0, 62, 0)]: "bedrock" }), FROM, []);
  assert.notDeepEqual(at(search.spots[0]), [0, 0]);
  assert.equal(search.reasons.too_hard, 1);
});

test("an obsidian column is over MAX_DIG_SECONDS (3 x 250 s) and a dirt column 5 away is chosen", () => {
  const search = shelterSpots(ground(square(4, 61, 63, "obsidian")), FROM, []);
  const [best] = search.spots;
  assert.equal(Math.max(Math.abs(best?.x ?? 0), Math.abs(best?.z ?? 0)), 5);
  assert.equal(search.reasons.too_hard, 81);
});

test("dirt 3 away (3/4.3 s walk + 2.25 s dig) beats stone 0 away (22.5 s dig)", () => {
  const search = shelterSpots(ground(square(2, 61, 63, "stone")), FROM, []);
  const [best] = search.spots;
  assert.equal(Math.hypot(best?.x ?? 0, best?.z ?? 0), 3);
  near(best?.cost, 3 / 4.3 + 2.25);
});

test("an open hole 3 deep with solid walls is a candidate with no dig cost: dug 3, cost is its walk", () => {
  const search = shelterSpots(ground(column(2, 0, 61, 63, "air")), FROM, []);
  const [best] = search.spots;
  assert.deepEqual([best?.x, best?.y, best?.z, best?.dug], [2, 64, 0, 3]);
  near(best?.cost, 2 / 4.3);
});

test("an unloaded cell (kind known false) is unknown_cells, never an existing hole nor solid ground", () => {
  const search = shelterSpots(ground(column(0, 0, 61, 63, "unloaded")), FROM, []);
  assert.ok(!search.spots.some((spot) => spot.x === 0 && spot.z === 0));
  assert.ok(search.reasons.unknown_cells >= 1);
});

test("a column 6 away is found, a column 7 away is not searched", () => {
  const sea = square(10, 58, 63, "water");
  const island = (centre: number) => { for (let x = centre - 1; x <= centre + 1; x += 1) for (let z = -1; z <= 1; z += 1) Object.assign(sea, column(x, z, 58, 63, "dirt")); };
  island(6);
  const six = shelterSpots(ground(sea), FROM, []);
  assert.deepEqual(six.spots.map(({ x, z }) => [x, z]), [[6, 0]]);
  for (let x = 5; x <= 7; x += 1) for (let z = -1; z <= 1; z += 1) Object.assign(sea, column(x, z, 58, 63, "water"));
  island(7);
  assert.deepEqual(shelterSpots(ground(sea), FROM, []).spots, []);
});

test("a slope: the reason is read at the best height (feet open only at fy+1, a cave under): open_floor, not no_room", () => {
  const search = shelterSpots(ground({ ...column(0, 0, 64, 64, "dirt"), [areaKey(0, 61, 0)]: "air" }), FROM, []);
  assert.ok(search.reasons.open_floor >= 1);
  assert.equal(search.reasons.no_room, 0);
});

test("a column with no open feet and head cell at any of the four heights is no_room", () => {
  const search = shelterSpots(ground(column(0, 0, 62, 67, "stone")), FROM, []);
  assert.equal(search.reasons.no_room, 1);
});

test("a column whose standing cells are unloaded is unknown_cells, not no_room: nothing was seen to be solid", () => {
  const search = shelterSpots(ground(column(0, 0, 62, 67, "unloaded")), FROM, []);
  assert.ok(search.reasons.unknown_cells >= 1);
  assert.equal(search.reasons.no_room, 0);
});

test("open air beside the roof cell is no wall: the roof goes against another solid neighbour; none solid is no_support", () => {
  const oneSide = shelterSpots(ground({ [areaKey(1, 63, 0)]: "air" }), FROM, []);
  assert.deepEqual(oneSide.spots[0] && [oneSide.spots[0].x, oneSide.spots[0].z, oneSide.spots[0].support, oneSide.spots[0].face], [0, 0, { x: -1, y: 63, z: 0 }, "east"]);
  const noSide = shelterSpots(ground({ [areaKey(1, 63, 0)]: "air", [areaKey(-1, 63, 0)]: "air", [areaKey(0, 63, 1)]: "air", [areaKey(0, 63, -1)]: "air" }), FROM, []);
  assert.ok(!noSide.spots.some((spot) => spot.x === 0 && spot.z === 0));
  assert.equal(noSide.reasons.no_support, 1);
});

test("an occupant in the best column makes it occupied and the next one is chosen", () => {
  const search = shelterSpots(ground(), FROM, [], [{ x: 0.5, y: 64, z: 0.5 }]);
  assert.notDeepEqual(at(search.spots[0]), [0, 0]);
  assert.equal(search.reasons.occupied, 1);
});

test("a cave under the hole or a protected area move the hole aside", () => {
  const cave = shelterSpots(ground({ [areaKey(0, 60, 0)]: "air" }), FROM, []);
  assert.notDeepEqual(at(cave.spots[0]), [0, 0]);
  assert.ok(cave.reasons.open_floor >= 1);
  const house: ProtectedArea = { regionId: 1, label: "house", owner: "Ayla", min: { x: -1, y: 60, z: -1 }, max: { x: 1, y: 70, z: 1 } };
  const walled = shelterSpots(ground(), FROM, [house]);
  assert.ok(walled.spots.every((spot) => Math.abs(spot.x) > 1 || Math.abs(spot.z) > 1));
  assert.equal(walled.reasons.protected, 9);
});

test("no hole anywhere near on open water, and the reasons say water", () => {
  const search = shelterSpots(ground(square(10, 58, 63, "water")), FROM, []);
  assert.deepEqual(search.spots, []);
  assert.equal(search.reasons.open_walls, COLUMNS);
});

test("describeNoSpot lists the counts largest first with their words", () => {
  const reasons: Record<SpotReason, number> = { open_walls: 80, open_floor: 41, too_hard: 30, unknown_cells: 12, protected: 6, occupied: 0, no_support: 0, no_room: 0, no_bed_room: 0 };
  assert.equal(SEARCH_RADIUS, 6);
  assert.equal(COLUMNS, (2 * SEARCH_RADIUS + 1) ** 2);
  assert.equal(
    describeNoSpot({ spots: [], reasons, columns: COLUMNS }),
    `no ground near here to dig a closed hole in (of 169 columns up to ${SEARCH_RADIUS} blocks along each axis: 80 water or open walls, 41 cave or open floor, 30 too hard or unbreakable, 12 unknown cells, 6 protected): go_to another patch of dry, solid ground and dig_shelter there`,
  );
  assert.equal(
    describeNoSpot({ spots: [], reasons: { ...reasons, open_walls: 0, open_floor: 0, too_hard: 0, unknown_cells: 0, protected: 0, no_bed_room: 5 }, columns: COLUMNS }),
    `no ground near here to dig a closed hole in (of 169 columns up to ${SEARCH_RADIUS} blocks along each axis: 5 no room for a bed beside the hole): go_to another patch of dry, solid ground and dig_shelter there`,
  );
  assert.equal(
    describeNoSpot({ spots: [], reasons, columns: COLUMNS }, "sleep"),
    `no ground near here to dig a closed hole in (of 169 columns up to ${SEARCH_RADIUS} blocks along each axis: 80 water or open walls, 41 cave or open floor, 30 too hard or unbreakable, 12 unknown cells, 6 protected): go_to another patch of dry, solid ground and call sleep there`,
  );
});

/** A column that fails two rules counts the earlier one: the earlier rule holds every column, the later one only the origin. */
test("columnRule order: the earlier of each adjacent pair wins in a column that fails both", () => {
  const everyColumn = { regionId: 1, label: "all", owner: "test", min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 70, z: 10 } };
  const originColumn = { regionId: 2, label: "origin", owner: "test", min: { x: 0, y: 63, z: 0 }, max: { x: 0, y: 70, z: 0 } };
  const everyCellOfTheOrigin = [{ x: 0.5, y: 64, z: 0.5 }];
  const cases: [string, Record<string, string>, ProtectedArea[], Position[], SpotReason, SpotReason][] = [
    ["unknown cells before open walls", { ...square(8, 61, 63, "unloaded"), [areaKey(0, 62, 0)]: "water" }, [], [], "unknown_cells", "open_walls"],
    ["open floor before hardness", { ...square(10, 60, 60, "air"), ...column(0, 0, 61, 63, "obsidian") }, [], [], "open_floor", "too_hard"],
    ["hardness before protection", square(8, 61, 63, "obsidian"), [originColumn], [], "too_hard", "protected"],
    ["protection before occupancy", {}, [everyColumn], everyCellOfTheOrigin, "protected", "occupied"],
  ];
  for (const [label, change, areas, occupants, earlier, later] of cases) {
    const { reasons } = shelterSpots(ground(change), FROM, areas, occupants);
    assert.equal(reasons[later], 0, `${label}: ${later} counted`);
    assert.ok(reasons[earlier] >= 1, `${label}: ${earlier} not counted`);
  }
});

const BED_EAST = { dx: 1, dz: 0 };

test("a bed search keeps the column of the spec D4 drawing with the pocket east: bed {dx:1,dz:0}, cost of seven digs", () => {
  const search = shelterSpots(ground(), FROM, [], [], { bed: true });
  const [best] = search.spots;
  assert.deepEqual([best?.x, best?.z, best?.bed], [0, 0, BED_EAST]);
  near(best?.cost, 2.25 + 4 * 0.75);
});

test("a bed search answers no_bed_room when each direction fails one cell from a passing case", () => {
  const cases: [string, Record<string, string>][] = [
    // the far end wall of each pocket is air (the pocket's far pair has no wall beyond it)
    ["far end wall air", Object.fromEntries(DIRECTIONS.map(([dx, dz]) => [areaKey(3 * dx, 62, 3 * dz), "air"]))],
    // a side wall of each pocket is air: the corners beside the pocket cells at both pocket heights
    ["side wall air", { ...cellsAt([[1, 1], [1, -1], [-1, 1], [-1, -1]], 61, "air"), ...cellsAt([[1, 1], [1, -1], [-1, 1], [-1, -1]], 62, "air") }],
    // the ceiling over the far pocket cell is air
    ["ceiling over far cell air", Object.fromEntries(DIRECTIONS.map(([dx, dz]) => [areaKey(2 * dx, 63, 2 * dz), "air"]))],
    // the ceiling over the near pocket cell is sand: it falls, so the pocket would fall in
    ["ceiling over near cell falls", Object.fromEntries(DIRECTIONS.map(([dx, dz]) => [areaKey(dx, 63, dz), "sand"]))],
    // the floor under the near pocket cell is a slab, not a full cube
    ["floor under near cell a slab", Object.fromEntries(DIRECTIONS.map(([dx, dz]) => [areaKey(dx, 60, dz), "oak_slab"]))],
    // the far pair's side walls at both heights are air (the outer cells beside the far pocket cells)
    ["far side wall air", Object.fromEntries(DIRECTIONS.flatMap(([dx, dz]) => [1, -1].flatMap((side) => [61, 62].map((y): [string, string] => [areaKey(2 * dx + side * dz, y, 2 * dz + side * dx), "air"]))))],
    ["end wall at the floor row air", Object.fromEntries(DIRECTIONS.map(([dx, dz]) => [areaKey(3 * dx, 61, 3 * dz), "air"]))],
    ["floor under far cell air", Object.fromEntries(DIRECTIONS.map(([dx, dz]) => [areaKey(2 * dx, 60, 2 * dz), "air"]))],
  ];
  for (const [label, change] of cases) {
    const search = shelterSpots(ground(change), FROM, [], [], { bed: true });
    assert.ok(!search.spots.some((spot) => spot.x === 0 && spot.z === 0), label);
    assert.ok(search.reasons.no_bed_room >= 1, label);
  }
});

test("a column no direction passes counts its shaft's reason, else no_bed_room: one protected pocket and three end walls air is no_bed_room", () => {
  // aloneAtOrigin protects the other columns; the air end walls fail their own columns' shafts (open_floor), so the origin's count is exact
  const endWallsAir = Object.fromEntries([[-3, 0], [0, 3], [0, -3]].map(([x, z]) => [areaKey(x, 62, z), "air"]));
  const eastPocket: ProtectedArea = { regionId: 1000, label: "pocket", owner: "test", min: { x: 1, y: 61, z: 0 }, max: { x: 1, y: 61, z: 0 } };
  const cases: [string, Record<string, string>, ProtectedArea[], SpotReason][] = [
    ["east pocket protected, the other three end walls air", endWallsAir, [eastPocket], "no_bed_room"],
    ["a cave under the hole, east pocket protected: the shaft's own reason", { [areaKey(0, 60, 0)]: "air" }, [eastPocket], "open_floor"],
  ];
  for (const [label, change, areas, reason] of cases) {
    const search = shelterSpots(ground(change), FROM, [...aloneAtOrigin(), ...areas], [], { bed: true });
    assert.equal(search.spots.some((spot) => spot.x === 0 && spot.z === 0), false, label);
    assert.equal(search.reasons[reason], 1, label);
  }
});

test("a pocket cell holding water drops the column (open_walls); an unloaded one counts unknown_cells", () => {
  const water = shelterSpots(ground({ [areaKey(1, 61, 0)]: "water" }), FROM, [], [], { bed: true });
  assert.ok(!water.spots.some((spot) => spot.x === 0 && spot.z === 0));
  assert.ok(water.reasons.open_walls >= 1);
  const unloaded = shelterSpots(ground(cellsAt([[2, 0], [-2, 0], [0, 2], [0, -2]], 61, "unloaded")), FROM, [], [], { bed: true });
  assert.ok(!unloaded.spots.some((spot) => spot.x === 0 && spot.z === 0));
  assert.ok(unloaded.reasons.unknown_cells >= 1);
});

test("a pocket cell inside a protected area drops east; the next direction (west) is taken", () => {
  const pocket: ProtectedArea = { regionId: 2, label: "pocket", owner: "Ayla", min: { x: 1, y: 61, z: 0 }, max: { x: 1, y: 61, z: 0 } };
  const search = shelterSpots(ground(), FROM, [pocket], [], { bed: true });
  const [best] = search.spots;
  assert.deepEqual([best?.x, best?.z, best?.bed], [0, 0, { dx: -1, dz: 0 }]);
});

test("without bed, a column whose pocket would fail is still kept, the result equal to today's", () => {
  const change = Object.fromEntries(DIRECTIONS.map(([dx, dz]) => [areaKey(3 * dx, 62, 3 * dz), "air"]));
  const search = shelterSpots(ground(change), FROM, []);
  const [best] = search.spots;
  assert.deepEqual({ ...best, cost: undefined }, { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug: 0, cost: undefined });
  near(best?.cost, 2.25);
  assert.equal(best?.bed, undefined);
});

test("pocketCells lists the four cells in dig order for each direction; none without bed", () => {
  const spot: ShelterSpot = { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug: 0, cost: 0 };
  assert.deepEqual(pocketCells(spot), []);
  const table: readonly [BedDirection, Position[]][] = [
    [{ dx: 1, dz: 0 }, [{ x: 1, y: 61, z: 0 }, { x: 1, y: 62, z: 0 }, { x: 2, y: 61, z: 0 }, { x: 2, y: 62, z: 0 }]],
    [{ dx: -1, dz: 0 }, [{ x: -1, y: 61, z: 0 }, { x: -1, y: 62, z: 0 }, { x: -2, y: 61, z: 0 }, { x: -2, y: 62, z: 0 }]],
    [{ dx: 0, dz: 1 }, [{ x: 0, y: 61, z: 1 }, { x: 0, y: 62, z: 1 }, { x: 0, y: 61, z: 2 }, { x: 0, y: 62, z: 2 }]],
    [{ dx: 0, dz: -1 }, [{ x: 0, y: 61, z: -1 }, { x: 0, y: 62, z: -1 }, { x: 0, y: 61, z: -2 }, { x: 0, y: 62, z: -2 }]],
  ];
  for (const [bed, cells] of table) assert.deepEqual(pocketCells({ ...spot, bed }), cells, `bed ${bed.dx},${bed.dz}`);
});

test("spotCells adds the pocket cells and their horizontal neighbours once: 27 cells with the east bed", () => {
  const spot: ShelterSpot = { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug: 0, cost: 0, bed: BED_EAST };
  const cells = spotCells(spot);
  assert.equal(cells.length, 27);
  assert.equal(new Set(cells.map(({ x, y, z }) => areaKey(x, y, z))).size, 27);
  assert.ok(cells.some(({ x, y, z }) => x === 3 && y === 61 && z === 0), "the far end wall beyond the far pair");
});

test("isInHole is true on a feet-level pocket cell of the bed, false on its head level, its floor and without bed", () => {
  const spot: ShelterSpot = { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug: 0, cost: 0, bed: BED_EAST };
  assert.equal(isInHole({ x: 1.5, y: 61, z: 0.5 }, spot), true);
  assert.equal(isInHole({ x: 2.5, y: 61, z: 0.5 }, spot), true);
  assert.equal(isInHole({ x: 1.5, y: 62, z: 0.5 }, spot), false);
  assert.equal(isInHole({ x: 1.5, y: 60, z: 0.5 }, spot), false);
  assert.equal(isInHole({ x: 1.5, y: 61, z: 0.5 }, { ...spot, bed: undefined }), false);
});

test("an occupant in a pocket column (near or far) makes that direction occupied: the origin's bed is not east", () => {
  for (const occupant of [{ x: 1.5, y: 64, z: 0.5 }, { x: 2.5, y: 64, z: 0.5 }]) {
    const origin = shelterSpots(ground(), FROM, [], [occupant], { bed: true }).spots.find((s) => s.x === 0 && s.z === 0);
    assert.ok(origin, `origin kept with an occupant at x ${occupant.x}`);
    assert.notDeepEqual(origin.bed, BED_EAST, `occupant at x ${occupant.x}`);
  }
});

test("a falling block in a far pocket cell drops east: the origin's bed is not east", () => {
  for (const y of [61, 62]) {
    const origin = shelterSpots(ground({ [areaKey(2, y, 0)]: "sand" }), FROM, aloneAtOrigin(), [], { bed: true }).spots.find((s) => s.x === 0 && s.z === 0);
    assert.ok(origin, `origin kept with sand at 2 ${y}`);
    assert.notDeepEqual(origin.bed, BED_EAST, `sand at 2 ${y}`);
  }
});

test("a falling block in a near pocket cell is a shaft wall too: no bed direction passes, the origin is no spot", () => {
  for (const y of [61, 62]) {
    const search = shelterSpots(ground({ [areaKey(1, y, 0)]: "sand" }), FROM, aloneAtOrigin(), [], { bed: true });
    assert.equal(search.spots.some((s) => s.x === 0 && s.z === 0), false, `sand at 1 ${y}`);
  }
});

test("a falling or non-full block in a pocket wall or a shaft wall drops it (part 2's gate reads full cubes that do not fall)", () => {
  const gravelWall = shelterSpots(ground({ [areaKey(1, 62, 1)]: "sand" }), FROM, [], [], { bed: true }).spots.find((s) => s.x === 0 && s.z === 0);
  assert.ok(gravelWall, "origin kept on the west pocket");
  assert.notDeepEqual(gravelWall.bed, BED_EAST, "sand in the east pocket's side wall");
  const slabCeiling = shelterSpots(ground({ [areaKey(2, 63, 0)]: "oak_slab" }), FROM, [], [], { bed: true }).spots.find((s) => s.x === 0 && s.z === 0);
  assert.ok(slabCeiling, "origin kept on the west pocket");
  assert.notDeepEqual(slabCeiling.bed, BED_EAST, "a slab over the far east pocket cell");
  const slabShaftWall = ground({ [areaKey(0, 62, 1)]: "oak_slab" });
  assert.equal(shelterSpots(slabShaftWall, FROM, [], [], { bed: true }).spots.some((s) => s.x === 0 && s.z === 0), false, "a slab in the shaft wall: no direction passes");
  assert.ok(shelterSpots(slabShaftWall, FROM, []).spots.some((s) => s.x === 0 && s.z === 0), "without bed the shaft wall rule is unchanged");
});

test("the dig bound counts the pocket: 3 dirt and 4 cells of hardness h by hand, 60 s kept at h 9.625, dropped at h 9.7", () => {
  for (const [h, kept] of [[9.625, true], [9.7, false]] as const) {
    const change = Object.fromEntries(DIRECTIONS.flatMap(([dx, dz]) => [1, 2].flatMap((k) => [61, 62].map((y): [string, string] => [areaKey(k * dx, y, k * dz), "rock"]))));
    const area: BlockArea = { ...ground(change), kinds: { ...KINDS, rock: solid(h) } };
    const origin = shelterSpots(area, FROM, aloneAtOrigin(), [], { bed: true }).spots.find((s) => s.x === 0 && s.z === 0);
    assert.equal(origin !== undefined, kept, `hardness ${h}`);
  }
});

test("the box read reaches SEARCH_RADIUS + 3 along each axis with a bed (the far end wall), SEARCH_RADIUS + 1 without", () => {
  const origin = { x: 0, y: 64, z: 0 };
  assert.equal(shelterBox(origin).max.x, SEARCH_RADIUS + 1);
  assert.equal(shelterBox(origin, { bed: true }).max.x, SEARCH_RADIUS + 3);
  assert.equal(shelterBox(origin, { bed: true }).min.z, -(SEARCH_RADIUS + 3));
});

test("the first passing bed direction wins, not the cheapest: stone in the far east cell keeps east over the cheaper west", () => {
  const origin = shelterSpots(ground({ [areaKey(2, 61, 0)]: "stone" }), FROM, aloneAtOrigin(), [], { bed: true }).spots.find((s) => s.x === 0 && s.z === 0);
  assert.deepEqual(origin?.bed, BED_EAST);
});

const STACKS = (...entries: [string, number, string[]?][]) => entries.map(([name, count, families]) => ({ name, count, families: families ?? [] }));
const ROOF_KINDS: Record<string, BlockKind> = {
  sand: solid(0.5), oak_slab: solid(2, { fullCube: false }), torch: open(), dirt: solid(0.5), cobblestone: solid(2),
};

test("the roof is the largest carried full solid block that does not fall: not sand, a slab or a torch", () => {
  const carried = STACKS(["sand", 30, ["falling_block"]], ["oak_slab", 20], ["torch", 10], ["dirt", 4]);
  assert.equal(roofBlock(carried, ROOF_KINDS), "dirt");
  assert.equal(roofBlock(STACKS(["cobblestone", 5], ["dirt", 9]), ROOF_KINDS), "dirt");
  assert.equal(roofBlock(STACKS(["cobblestone", 5], ["dirt", 9]), ROOF_KINDS, new Set(["dirt"])), "cobblestone");
  assert.equal(roofBlock(STACKS(["sand", 30, ["falling_block"]]), ROOF_KINDS), null);
  assert.equal(roofBlock(STACKS(["dirt", 5], ["cobblestone", 5]), ROOF_KINDS), "cobblestone", "equal stacks tie by name");
  assert.equal(roofBlock(STACKS(["stick", 64]), ROOF_KINDS), null, "a name the kinds do not know");
});

test("rock or a roof over her head is cover; open sky, leaves by tag or a block 25 up are not", () => {
  const over = { x: 0.5, y: 64, z: 0.5 };
  const cells = (names: Record<number, string>): BlockArea => ({ blocks: new Map(Object.entries(names).map(([y, name]) => [areaKey(0, Number(y), 0), name])), kinds: KINDS });
  assert.equal(coverOver(cells({ 66: "air", 70: "air" }), over), false);
  assert.equal(coverOver(cells({ 66: "air", 72: "oak_leaves" }), over), false);
  assert.equal(coverOver(cells({ 66: "air", 80: "oak_planks" }), over), true);
  assert.equal(coverOver(cells({ 95: "stone" }), over), false);
});

test("spotCells: the three dug cells and the four neighbours of each, 15 cells, none twice", () => {
  const spot: ShelterSpot = { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug: 0, cost: 0 };
  const cells = spotCells(spot);
  assert.equal(cells.length, 15);
  assert.equal(new Set(cells.map(({ x, y, z }) => areaKey(x, y, z))).size, 15);
  assert.deepEqual(cells.filter(({ x, z }) => x === 0 && z === 0).map(({ y }) => y), [63, 62, 61]);
  assert.ok(cells.some(({ x, y, z }) => x === 1 && y === 63 && z === 0), "the roof cell's support side");
  assert.ok(cells.every(({ y }) => y >= 61 && y <= 63), "no cell above the roof cell or under the floor");
});

test("isInHole: the column and the depth, not a neighbour column, not the surface", () => {
  const spot: ShelterSpot = { x: 0, y: 64, z: 0, support: { x: 1, y: 63, z: 0 }, face: "west", dug: 0, cost: 0 };
  assert.equal(isInHole({ x: 0.5, y: 61, z: 0.5 }, spot), true);
  assert.equal(isInHole({ x: 0.5, y: 63, z: 0.5 }, spot), true);
  assert.equal(isInHole({ x: 1.5, y: 61, z: 0.5 }, spot), false);
  assert.equal(isInHole({ x: 0.5, y: 64, z: 0.5 }, spot), false);
  assert.equal(isInHole({ x: 0.5, y: 70, z: 0.5 }, spot), false);
});
