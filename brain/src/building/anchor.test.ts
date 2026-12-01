import assert from "node:assert/strict";
import test from "node:test";
import { blueprintSchema, placeBlueprint, type Blueprint } from "./blueprint.ts";
import { planTemplate } from "./plan.ts";
import type { Template } from "./templates.ts";
import { validateBlueprint } from "./support.ts";

/** A door-less wall: a foundation row under a wall row, the declared anchor on the wall's first cell. */
const wall = {
  name: "w",
  size: { x: 3, y: 2, z: 1 },
  anchor: { x: 0, y: 1, z: 0 },
  cells: [
    ...[0, 1, 2].map((x) => ({ x, y: 0, z: 0, role: "foundation" })),
    ...[0, 1, 2].map((x) => ({ x, y: 1, z: 0, role: "wall" })),
  ],
} as Blueprint;
const palette = { foundation: "cobblestone", wall: "cobblestone" };
const cellsOf = (cells: ReturnType<typeof placeBlueprint>) => cells.map((cell) => ({ x: cell.x, y: cell.y, z: cell.z, role: cell.role }));

test("a declared anchor lands on the given cell, turned to each facing", () => {
  const at = (facing: "north" | "east" | "south" | "west") => placeBlueprint(wall, palette, { x: 10, y: 64, z: 5 }, facing);
  const xyz = (facing: "north" | "east" | "south" | "west") => at(facing).map((cell) => ({ x: cell.x, y: cell.y, z: cell.z }));
  assert.deepEqual(xyz("north"), [
    { x: 10, y: 63, z: 5 }, { x: 11, y: 63, z: 5 }, { x: 12, y: 63, z: 5 },
    { x: 10, y: 64, z: 5 }, { x: 11, y: 64, z: 5 }, { x: 12, y: 64, z: 5 },
  ]);
  assert.deepEqual(cellsOf(at("north")).map((cell) => cell.role), ["foundation", "foundation", "foundation", "wall", "wall", "wall"]);
  assert.deepEqual(xyz("east"), [
    { x: 10, y: 63, z: 5 }, { x: 10, y: 63, z: 6 }, { x: 10, y: 63, z: 7 },
    { x: 10, y: 64, z: 5 }, { x: 10, y: 64, z: 6 }, { x: 10, y: 64, z: 7 },
  ]);
  assert.deepEqual(xyz("south").map((cell) => [cell.x, cell.z]), [[10, 5], [9, 5], [8, 5], [10, 5], [9, 5], [8, 5]]);
  assert.deepEqual(xyz("west").map((cell) => [cell.x, cell.z]), [[10, 5], [10, 4], [10, 3], [10, 5], [10, 4], [10, 3]]);
});

test("a declared anchor wins over a door cell", () => {
  const withDoor = {
    ...wall,
    cells: wall.cells.map((cell) => (cell.x === 1 && cell.y === 1 ? { ...cell, role: "door" as const } : cell)),
  } as Blueprint;
  const placed = placeBlueprint(withDoor, { ...palette, door: "oak_door" }, { x: 10, y: 64, z: 5 }, "north");
  assert.deepEqual(placed.find((cell) => cell.role === "foundation" && cell.x === 10 && cell.y === 63), { x: 10, y: 63, z: 5, block: "cobblestone", role: "foundation" });
  assert.deepEqual(placed.find((cell) => cell.role === "door"), { x: 11, y: 64, z: 5, block: "oak_door", role: "door", facing: "south" });
});

test("the schema's anchor bounds, both sides", () => {
  const { anchor: _anchor, ...doorless } = wall;
  assert.equal(blueprintSchema.safeParse({ ...wall, anchor: { x: 2, y: 1, z: 0 } }).success, true);
  assert.equal(blueprintSchema.safeParse(doorless).success, false);
  for (const outside of [{ x: 3, y: 1, z: 0 }, { x: 0, y: 2, z: 0 }, { x: 0, y: 1, z: 1 }]) {
    const parsed = blueprintSchema.safeParse({ ...wall, anchor: outside });
    assert.equal(parsed.success, false);
    assert.ok(parsed.error?.issues.some((issue) => issue.message === "anchor is outside the blueprint bounds"), JSON.stringify(outside));
  }
  const noAnchor = blueprintSchema.safeParse(doorless);
  assert.ok(noAnchor.error?.issues.some((issue) => issue.message === "a blueprint has exactly one door cell (the lower half), not 0"));
});

/** The fixture made 4 layers high (foundation at 0, wall at 1-3), with declared stages `low` (to 1) and `high` (to 3). */
const tall: Template = {
  id: "tall-wall", structure: "wall", family: "test-land", name: "tall-wall", description: "d", kind: "tall-wall",
  blueprint: {
    name: "tall-wall",
    size: { x: 3, y: 4, z: 1 },
    anchor: { x: 0, y: 1, z: 0 },
    cells: [
      ...[0, 1, 2].map((x) => ({ x, y: 0, z: 0, role: "foundation" as const })),
      ...[1, 2, 3].flatMap((y) => [0, 1, 2].map((x) => ({ x, y, z: 0, role: "wall" as const }))),
    ],
  } as Blueprint,
  palette: palette,
  variants: {},
  stages: [{ name: "low", top: 1 }, { name: "high", top: 3 }],
};

test("a door-less template: declared stages split at its layers, with no door call and no sign", () => {
  const plan = planTemplate(tall, { door: { x: 0, y: 64, z: 0 }, facing: "north" });
  assert.deepEqual(plan.stages.map((stage) => stage.name), ["low", "high"]);
  const low = plan.stages[0]!;
  const high = plan.stages[1]!;
  const lowCells = plan.batches.slice(low.first, low.last + 1).flat();
  const highCells = plan.batches.slice(high.first, high.last + 1).flat();
  assert.ok(lowCells.every((cell) => cell.y <= 64), "low holds the layers 0-1");
  assert.ok(highCells.every((cell) => cell.y >= 65), "high holds the layers 2-3");
  assert.equal(lowCells.length + highCells.length, plan.cells.length);
  assert.ok(plan.batches.flat().every((cell) => cell.role !== "door"), "no door call");
  assert.equal(plan.sign, null);
  assert.equal(plan.roofTop.y, Math.max(...plan.cells.map((cell) => cell.y)) + 1);
});

test("validateBlueprint of the anchored wall is empty; a floating cell is named", () => {
  assert.deepEqual(validateBlueprint(wall, palette, {}), []);
  const floating = { ...wall, size: { ...wall.size, y: 4 }, cells: [...wall.cells, { x: 2, y: 3, z: 0, role: "wall" as const }] } as Blueprint;
  assert.deepEqual(validateBlueprint(floating, palette, {}), ["cell 2,3,0 (wall, cobblestone) rests on nothing placed before it."]);
});
