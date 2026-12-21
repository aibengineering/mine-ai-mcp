// Tests of the light plan (plan 2026-12-11-l6-light-at-home Task 3): the zones of a home, their free spots, the lights already
// there and the greedy grid. Pure code: the reads come from the brain fake's world (`FakeRuntime`), its kinds from Task 1.
import assert from "node:assert/strict";
import test from "node:test";
import { planTemplate } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import type { BlockArea, BlockKind, Position, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { houseBox } from "../building/house-site.ts";
import { areaBoxes, boxCells, footprintOf, lightSpacing, planLight, roomBox, roomCells, zoneLights, zoneSpots } from "./light-plan.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position) => `${x},${y},${z}`;
const keysOf = (cells: readonly Position[]) => cells.map(keyOf).sort();

/** A small medieval house facing north, door at (0, 64, 0): floor row y 63 (x -1..1, z 1..3), room air y 64..66 (listed from `planHouse`, probe 2026-12-12). */
const DOOR = at(0, 64, 0);
const HOUSE = { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {} } as const;
const HOME: HomeRecord = { name: "your home", door: DOOR, facing: "north", dimension: "overworld", min: at(-4, 62, -2), max: at(4, 69, 6), house: HOUSE };

test("the home record of these tests is the box `build` protects", () => {
  const box = houseBox(planTemplate(templateFor("medieval-small")!, { door: DOOR, facing: "north" }).batches.flat());
  assert.deepEqual({ min: HOME.min, max: HOME.max }, box);
});

/** A read of the fake's world over a box, as the runtime's box read gives it: names, and per kind the game tags and `known`. */
async function readOf(world: Readonly<Record<string, string>>, min: Position, max: Position, hand: Readonly<Record<string, Partial<BlockKind>>> = {}): Promise<BlockArea> {
  const runtime = new FakeRuntime();
  for (const [key, name] of Object.entries(world)) runtime.world.set(key, name);
  const read = await runtime.blocksIn(min, max);
  return { blocks: read.blocks, kinds: Object.fromEntries(Object.entries(read.kinds).map(([name, kind]): [string, BlockKind] => [name, { ...kind, ...hand[name] }])) };
}

const own = (regionId: number, min: Position, max: Position, label = "farm plot", owner = "Xena"): ProtectedArea => ({ regionId, label, owner, min, max });

test("one spacing for both zones, from the light of the block placed, with no second parameter (owner O2)", () => {
  assert.equal(lightSpacing(14), 6, "a torch");
  assert.equal(lightSpacing(15), 7, "a lantern or glowstone");
  assert.equal(lightSpacing(3), 1, "the least light that still has a spacing");
  assert.equal(lightSpacing(2), 0, "too little light to space");
  assert.equal(lightSpacing.length, 1, "no zone, no override");
});

test("room cells are the 9 cells one above the floor of the home's plan, turned with its door; the doorstep and the walls are not among them", () => {
  const expected = [-1, 0, 1].flatMap((x) => [1, 2, 3].map((z) => keyOf(at(x, 64, z)))).sort();
  assert.deepEqual(keysOf(roomCells(HOME)), expected);
  assert.deepEqual(roomBox(HOME), { min: at(-1, 63, 1), max: at(1, 66, 3) }, "the floor row under the cells to the top of the room");
  // A door facing east has the room behind it, to the west.
  const east: HomeRecord = { ...HOME, facing: "east", house: { ...HOUSE, facing: "east" } };
  assert.deepEqual(keysOf(roomCells(east)), [-3, -2, -1].flatMap((x) => [-1, 0, 1].map((z) => keyOf(at(x, 64, z)))).sort());
});

test("the area of a plain home is its box grown by 8 on x and z, with the rows of the home box (inside door -6..+6)", () => {
  assert.deepEqual(areaBoxes(HOME, [], "Xena"), [{ min: at(-12, 62, -10), max: at(12, 69, 14) }]);
});

test("an own area comes within 16 blocks of the home box on x and on z (square distance), 17 does not", () => {
  const farm = (minX: number, minZ: number) => own(1, at(minX, 62, minZ), at(minX + 3, 64, minZ + 3));
  assert.deepEqual(areaBoxes(HOME, [farm(HOME.max.x + 16, 0)], "Xena")[1], { min: at(20, 62, 0), max: at(23, 64, 3) }, "16 away on x");
  assert.equal(areaBoxes(HOME, [farm(HOME.max.x + 17, 0)], "Xena").length, 1, "17 away on x");
  assert.deepEqual(areaBoxes(HOME, [farm(0, HOME.max.z + 16)], "Xena")[1], { min: at(0, 62, 22), max: at(3, 64, 23) }, "16 away on z, cut at the zone's edge");
  assert.equal(areaBoxes(HOME, [farm(0, HOME.max.z + 17)], "Xena").length, 1, "17 away on z");
  assert.equal(areaBoxes(HOME, [farm(HOME.max.x + 16, HOME.max.z + 16)], "Xena").length, 2, "16 away on both: the square distance");
  assert.deepEqual(areaBoxes(HOME, [farm(HOME.min.x - 19, 0)], "Xena")[1], { min: at(-23, 62, 0), max: at(-20, 64, 3) }, "16 west of the home box");
  assert.equal(areaBoxes(HOME, [farm(HOME.min.x - 20, 0)], "Xena").length, 1, "17 west");
});

test("another owner's box and a leveling margin are left out of the area", () => {
  const near = (regionId: number, label: string, owner: string) => own(regionId, at(6, 62, 0), at(9, 64, 3), label, owner);
  assert.equal(areaBoxes(HOME, [near(1, "farm plot", "Tom")], "Xena").length, 1, "Tom's");
  assert.equal(areaBoxes(HOME, [near(2, "leveling 7", "Xena")], "Xena").length, 1, "her own leveling margin");
  assert.equal(areaBoxes(HOME, [near(3, "farm plot", "Xena")], "Xena").length, 2, "her own plot");
});

test("the area is at most 48 blocks across on x and z, centred on the door: 48 stays, 49 is cut", () => {
  const wide = (minX: number, maxX: number) => own(1, at(minX, 62, 0), at(maxX, 64, 3));
  assert.deepEqual(areaBoxes(HOME, [wide(-24, 23)], "Xena")[1], { min: at(-24, 62, 0), max: at(23, 64, 3) }, "48 cells");
  assert.deepEqual(areaBoxes(HOME, [wide(-25, 23)], "Xena")[1], { min: at(-24, 62, 0), max: at(23, 64, 3) }, "49 cells, the west one cut");
  assert.deepEqual(areaBoxes(HOME, [wide(-24, 24)], "Xena")[1], { min: at(-24, 62, 0), max: at(23, 64, 3) }, "49 cells, the east one cut");
});

test("the area is cut to the 6 rows above and below the door: row door + 6 stays, door + 7 goes", () => {
  const tall = (minY: number, maxY: number) => own(1, at(6, minY, 0), at(9, maxY, 3));
  assert.deepEqual(areaBoxes(HOME, [tall(40, 90)], "Xena")[1], { min: at(6, 58, 0), max: at(9, 70, 3) }, "cut on both sides");
  assert.deepEqual(areaBoxes(HOME, [tall(70, 80)], "Xena")[1], { min: at(6, 70, 0), max: at(9, 70, 3) }, "door + 6");
  assert.equal(areaBoxes(HOME, [tall(71, 80)], "Xena").length, 1, "door + 7");
  assert.deepEqual(areaBoxes(HOME, [tall(50, 58)], "Xena")[1], { min: at(6, 58, 0), max: at(9, 58, 3) }, "door - 6");
  assert.equal(areaBoxes(HOME, [tall(50, 57)], "Xena").length, 1, "door - 7");
});

test("box cells list each cell of the boxes once, overlaps included", () => {
  const cells = boxCells([{ min: at(0, 64, 0), max: at(1, 64, 1) }, { min: at(1, 64, 1), max: at(2, 64, 1) }]);
  assert.deepEqual(keysOf(cells), ["0,64,0", "0,64,1", "1,64,0", "1,64,1", "2,64,1"]);
});

test("a spot of the area is a free cell on solid ground, and never a roof, a leaf top, someone else's box, a flower or an unread cell", async () => {
  const world = {
    "6,64,6": "short_grass", "7,64,7": "dandelion", "8,64,8": "unloaded", "9,65,9": "stone", "10,63,10": "oak_leaves", "11,63,12": "water", "12,63,12": "air",
    "0,68,2": "stone", "15,64,15": "seagrass",
  };
  const read = await readOf(world, at(-12, 62, -10), at(24, 70, 24), {
    // seagrass as the runtime's `kindOf` gives it on the 1.21.4 registry (probe of the task review, 2026-12-12): not solid, not a full cube,
    // `fluid` true (a water plant: `holdsWater`), tag `replaceable` (block-tags 1.21.4.json). The fake has no water plant.
    seagrass: { solid: false, fullCube: false, fluid: true, tags: ["replaceable"] },
  });
  const foreign = [own(9, at(13, 60, 9), at(15, 70, 11), "farm plot", "Tom")];
  const candidates = [
    at(5, 64, 2), at(4, 64, 2), at(0, 64, 2), at(0, 69, 2), at(0, 64, 7), at(0, 64, -3), at(0, 64, -2), at(4, 64, 6), at(5, 64, 6),
    at(10, 64, 10), at(12, 64, 10), at(13, 64, 10), at(15, 64, 10), at(16, 64, 10),
    at(6, 64, 6), at(7, 64, 7), at(8, 64, 8), at(9, 64, 9), at(11, 64, 12), at(12, 64, 12), at(15, 64, 15), at(60, 64, 60),
  ];
  const spots = zoneSpots(read, candidates, HOME, "area", foreign);
  assert.deepEqual(keysOf(spots), keysOf([
    at(5, 64, 2), at(0, 64, 7), at(0, 64, -3), at(5, 64, 6), at(12, 64, 10), at(16, 64, 10), at(6, 64, 6),
  ]));
  // Why the others went, in the order above: (4,64,2) (0,64,2) (0,69,2) (0,64,-2) (4,64,6) in the home's footprint columns (x -4..4, z -2..6);
  // (10,64,10) on a leaf top; (13..15,64,10) in Tom's box; (7,64,7) a dandelion (no replaceable tag); (8,64,8) unread (unloaded);
  // (9,64,9) under stone; (11,64,12) over water; (12,64,12) over a hole; (15,64,15) seagrass (replaceable, holds water); (60,64,60) outside the read.
});

test("the cell above the read's top row is not judged, so a spot on the top row stays", async () => {
  const read = await readOf({}, at(0, 62, 0), at(10, 64, 10));
  assert.deepEqual(zoneSpots(read, [at(8, 64, 8)], HOME, "area", []), [at(8, 64, 8)]);
});

test("a spot of the room is a free floor cell inside the walls: a chest or a placed torch takes its cell away, the footprint rule does not apply", async () => {
  const read = await readOf({ "-1,64,1": "chest", "0,64,2": "torch" }, roomBox(HOME).min, roomBox(HOME).max);
  const spots = zoneSpots(read, roomCells(HOME), HOME, "interior", []);
  assert.equal(spots.length, 7);
  assert.ok(!keysOf(spots).includes("-1,64,1") && !keysOf(spots).includes("0,64,2"));
});

test("lights: the interior counts only the lights inside the walls, the area every light but the ones inside the home's box", async () => {
  const read = await readOf({ "0,64,2": "torch", "6,64,2": "torch", "7,64,2": "brown_mushroom", "-1,66,3": "glowstone" }, at(-12, 62, -10), at(12, 69, 14));
  assert.deepEqual(zoneLights(read, HOME, "interior").map(({ at: where, emitLight }) => `${keyOf(where)}:${emitLight}`).sort(), ["-1,66,3:15", "0,64,2:14"]);
  assert.deepEqual(zoneLights(read, HOME, "area").map(({ at: where, emitLight }) => `${keyOf(where)}:${emitLight}`).sort(), ["6,64,2:14", "7,64,2:1"]);
});

/** A flat grid of spots at the door's height, `from`..`to` on x and z. */
const flat = (from: number, to: number): Position[] => Array.from({ length: to - from + 1 }, (_, i) => Array.from({ length: to - from + 1 }, (_, j) => at(from + i, 64, from + j))).flat();
const ZONE_13 = [{ min: at(0, 64, 0), max: at(12, 64, 12) }];

test("a torch grid on open ground: the points the first torches leave uncovered get a torch, the corners and the middle", () => {
  const plan = planLight(flat(0, 12), [], 6, 14, 64, ZONE_13);
  assert.deepEqual(plan.uncovered, [at(0, 64, 0), at(0, 64, 12), at(6, 64, 6), at(12, 64, 0), at(12, 64, 12)]);
  assert.deepEqual([plan.noSpot, plan.points], [0, 9]);
});

test("a light covers a point while its reach left over is at least the spacing: 7 blocks away does, 8 does not; a mushroom never does", () => {
  const row = [{ min: at(0, 64, 0), max: at(12, 64, 0) }];
  const spots = flat(0, 12).filter((spot) => spot.z === 0);
  assert.deepEqual(planLight(spots, [{ at: at(7, 64, 0), emitLight: 14 }], 6, 14, 64, row).uncovered, [], "7 + 6 <= 13: every point of the row is covered");
  assert.deepEqual(planLight(spots, [{ at: at(8, 64, 0), emitLight: 14 }], 6, 14, 64, row).uncovered, [at(0, 64, 0)], "8 + 6 > 13: the first point is not");
  assert.deepEqual(planLight(spots, [{ at: at(3, 68, 0), emitLight: 14 }], 6, 14, 64, [{ min: at(0, 64, 0), max: at(0, 64, 0) }]).uncovered, [], "3 across and 4 up is 7");
  assert.deepEqual(planLight(spots, [{ at: at(3, 69, 0), emitLight: 14 }], 6, 14, 64, [{ min: at(0, 64, 0), max: at(0, 64, 0) }]).uncovered, [at(0, 64, 0)], "3 across and 5 up is 8");
  assert.deepEqual(planLight(spots, [{ at: at(1, 64, 0), emitLight: 1 }], 6, 14, 64, [{ min: at(0, 64, 0), max: at(0, 64, 0) }]).uncovered, [at(0, 64, 0)], "a mushroom beside the point");
});

test("a point takes the nearest free cell within half a spacing, the one nearest the door's height first, then the lowest x, z", () => {
  const one = [{ min: at(0, 64, 0), max: at(0, 64, 0) }];
  const chosen = (spots: Position[]) => planLight(spots, [], 6, 14, 64, one);
  assert.deepEqual(chosen([at(3, 64, 0), at(2, 64, 2)]).uncovered, [at(2, 64, 2)], "2 across and 2 along is nearer than 3");
  assert.deepEqual(chosen([at(3, 64, 0)]).uncovered, [at(3, 64, 0)], "3 away is inside half a spacing");
  assert.deepEqual(chosen([at(4, 64, 0)]), { uncovered: [], noSpot: 1, points: 1 }, "4 away is not");
  assert.deepEqual(chosen([at(1, 70, 0), at(1, 64, 0)]).uncovered, [at(1, 64, 0)], "the same column: the cell at the door's height");
  assert.deepEqual(chosen([at(1, 64, 0), at(0, 64, 1)]).uncovered, [at(0, 64, 1)], "tie: the lowest x");
  assert.deepEqual(chosen([at(1, 64, 0), at(1, 64, 1)]).uncovered, [at(1, 64, 0)], "the nearer of two");
  assert.deepEqual(chosen([at(1, 63, 1), at(1, 65, 1)]).uncovered, [at(1, 63, 1)], "tie in everything: the lowest y");
});

test("a chest on the corner of the room moves the torch to the next free cell; a room all furnished has no spot and no hint", async () => {
  const { min, max } = roomBox(HOME);
  const furnished = (cells: readonly Position[]) => readOf(Object.fromEntries(cells.map((cell) => [keyOf(cell), "chest"])), min, max);
  const corner = zoneSpots(await furnished([at(-1, 64, 1)]), roomCells(HOME), HOME, "interior", []);
  assert.deepEqual(planLight(corner, [], 6, 14, 64, [roomBox(HOME)]), { uncovered: [at(-1, 64, 2)], noSpot: 0, points: 1 });
  const none = zoneSpots(await furnished(roomCells(HOME)), roomCells(HOME), HOME, "interior", []);
  assert.deepEqual(planLight(none, [], 6, 14, 64, [roomBox(HOME)]), { uncovered: [], noSpot: 1, points: 1 });
});

test("the area asks no light of the home's own footprint, and a replan after its torches are placed has nothing left (a resume)", async () => {
  // Review F1: the footprint has no spot by rule, so a grid point over it is no point of the area (else `noSpot` stays 1 for ever).
  const footprint = footprintOf(HOME);
  const read = await readOf({}, at(-12, 62, -10), at(12, 70, 14));
  for (const areas of [[], [own(1, HOME.min, HOME.max, "house")]]) {
    const boxes = areaBoxes(HOME, areas, "Xena");
    const spots = zoneSpots(read, boxCells(boxes), HOME, "area", []);
    const first = planLight(spots, [], 6, 14, 64, boxes, [footprint]);
    assert.equal(first.noSpot, 0, "no point is left without a place by rule");
    assert.ok(first.uncovered.length > 0);
    const placed = first.uncovered.map((spot) => ({ at: spot, emitLight: 14 }));
    assert.deepEqual(planLight(spots, placed, 6, 14, 64, boxes, [footprint]), { uncovered: [], noSpot: 0, points: first.points });
  }
});

test("a cell on the read's bottom row is no spot, as its block below was not read", async () => {
  assert.deepEqual(zoneSpots(await readOf({}, at(0, 64, 0), at(10, 64, 10)), [at(5, 64, 5)], HOME, "area", []), []);
  assert.deepEqual(zoneSpots(await readOf({}, at(0, 63, 0), at(10, 64, 10)), [at(5, 64, 5)], HOME, "area", []), [at(5, 64, 5)]);
});

test("a grid point belongs to the zone only where a box of it stands: the gap between two boxes has no points", () => {
  const far = [{ min: at(0, 64, 0), max: at(0, 64, 0) }, { min: at(12, 64, 0), max: at(12, 64, 0) }];
  const plan = planLight(flat(0, 12), [], 6, 14, 64, far);
  assert.deepEqual([plan.points, plan.noSpot], [2, 0]);
  assert.deepEqual(plan.uncovered, [at(0, 64, 0), at(12, 64, 0)]);
});

test("a spacing below one cell is a mistake of the caller, not an endless grid", () => {
  assert.throws(() => planLight([], [], 0, 14, 64, ZONE_13), /\[LIGHT_SPACING\]/u);
  assert.deepEqual(planLight(flat(0, 1), [], 1, 3, 64, [{ min: at(0, 64, 0), max: at(1, 64, 1) }]).points, 4, "spacing 1 is a cell each");
});
