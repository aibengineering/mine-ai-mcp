/** Which sign claims what: the door beside it, the room behind the door, else an area around the sign. */
import test from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import type { FakeCell } from "../test-support/fake-bot/fake-world.js";
import type { SignReading } from "../actions/read-signs/index.js";
import { claimOfSign, doorBeside, type ClaimSettings } from "./sign-claim.js";

const settings: ClaimSettings = { radius: 4, scanSide: 16, scanCells: 4096 };

function door(x: number, y: number, z: number, facing = "north", open = false): Record<string, FakeCell> {
  const half = (value: string) => ({ name: "oak_door", properties: { facing, half: value, open, hinge: "left", powered: false } });
  return { [`${x},${y},${z}`]: half("lower"), [`${x},${y + 1},${z}`]: half("upper") };
}

/** Oak planks from `min` to `max`: walls and roof (the stone ground at y 0 is the floor); `holes` left as air. */
function planksBox(min: [number, number, number], max: [number, number, number], holes: readonly string[] = []): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = min[0]; x <= max[0]; x++) for (let y = min[1]; y <= max[1]; y++) for (let z = min[2]; z <= max[2]; z++) {
    if (x === min[0] || x === max[0] || y === max[1] || z === min[2] || z === max[2]) cells[`${x},${y},${z}`] = "oak_planks";
  }
  for (const hole of holes) delete cells[hole];
  return cells;
}

/** The 5x4x5 house of the plan: planks x -2..2, y 1..4, z 0..4 on stone, its door in the north wall at (0,1,0). */
const house = (extra: Record<string, FakeCell> = {}, holes: readonly string[] = []) => ({ ...planksBox([-2, 1, 0], [2, 4, 4], holes), ...door(0, 1, 0), ...extra });
const world = (cells: Record<string, FakeCell>) => createFakeBot({ position: new Vec3(10, 1, -10), groundY: 0, cells }).bot;
const reading = (x: number, y: number, z: number, front: string[] = ["Tom", "keep out", "", ""], known = true): SignReading =>
  ({ position: { x, y, z }, block: "oak_sign", known, front, back: ["", "", "", ""] });
const houseClaim = { owner: "Tom", kind: "structure", pending: false, min: { x: -2, y: 0, z: 0 }, max: { x: 2, y: 4, z: 4 }, door: { x: 0, y: 1, z: 0 } };

test("a sign beside a door claims the room behind it", () => {
  assert.deepEqual(claimOfSign(world(house()), reading(1, 1, -1), settings), houseClaim);
});

test("a sign over the door claims it too", () => {
  assert.deepEqual(claimOfSign(world(house()), reading(0, 3, -1), settings), houseClaim);
});

test("a sign two blocks from the door is no claim", () => {
  const bot = world(house());
  assert.notEqual(claimOfSign(bot, reading(1, 2, -1), settings), null, "one block from the door's top is a claim");
  assert.equal(claimOfSign(bot, reading(2, 1, -1), settings), null);
  assert.equal(claimOfSign(bot, reading(1, 1, -2), settings), null, "two blocks in front of the door");
  assert.equal(claimOfSign(bot, reading(0, 4, -1), settings), null, "two above the door's top");
  assert.equal(claimOfSign(bot, reading(1, 0, -1), settings), null, "one below the door's foot");
  assert.equal(claimOfSign(bot, reading(1, -1, -1), settings), null, "two below the door's foot");
});

test("doorBeside gives the nearest door's lower cell", () => {
  const bot = world({ ...door(0, 1, 0), ...door(-2, 1, 0) });
  assert.deepEqual(doorBeside(bot, { x: 0, y: 3, z: -1 }), new Vec3(0, 1, 0));
  assert.deepEqual(doorBeside(bot, { x: -3, y: 2, z: -1 }), new Vec3(-2, 1, 0));
  const stacked = world({ ...door(0, 1, 0), ...door(1, 3, 0) });
  assert.deepEqual(doorBeside(stacked, { x: 1, y: 2, z: -1 }), new Vec3(0, 1, 0), "same distance: the lower door wins");
});

test("an empty first line is no claim", () => {
  assert.notEqual(claimOfSign(world(house()), reading(1, 1, -1, ["T", "", "", ""]), settings), null, "one character is an owner");
  assert.equal(claimOfSign(world(house()), reading(1, 1, -1, ["", "Tom", "", ""]), settings), null);
  assert.equal(claimOfSign(world(house()), reading(1, 1, -1, ["   ", "Tom", "", ""]), settings), null);
});

test("a blank reading is no claim", () => {
  assert.notEqual(claimOfSign(world(house()), reading(1, 1, -1, ["Tom", "", "", ""], true), settings), null, "the same lines known are a claim");
  assert.equal(claimOfSign(world(house()), reading(1, 1, -1, ["Tom", "", "", ""], false), settings), null);
});

test("the owner is line 1 as written, trimmed and cut to 45", () => {
  const bot = world(house());
  assert.equal(claimOfSign(bot, reading(1, 1, -1, ["  Tom's house  ", "", "", ""]), settings)?.owner, "Tom's house");
  assert.equal(claimOfSign(bot, reading(1, 1, -1, ["x".repeat(60), "", "", ""]), settings)?.owner, "x".repeat(45));
  assert.equal(claimOfSign(bot, reading(1, 1, -1, ["x".repeat(45), "", "", ""]), settings)?.owner, "x".repeat(45));
  assert.equal(claimOfSign(bot, reading(1, 1, -1, ["é".repeat(50), "", "", ""]), settings)?.owner, "é".repeat(45), "cut by characters");
});

test("a door in the open gives the radius area", () => {
  assert.deepEqual(claimOfSign(world(door(0, 1, 0)), reading(1, 1, -1), settings),
    { owner: "Tom", kind: "area", pending: false, min: { x: -3, y: -3, z: -5 }, max: { x: 5, y: 5, z: 3 }, door: { x: 0, y: 1, z: 0 } });
});

test("an open door still closes the room", () => {
  assert.deepEqual(claimOfSign(world({ ...house(), ...door(0, 1, 0, "north", true) }), reading(1, 1, -1), settings), houseClaim);
});

test("a roofless pen is an area", () => {
  const roof: string[] = [];
  for (let x = -1; x <= 1; x++) for (let z = 1; z <= 3; z++) roof.push(`${x},4,${z}`);
  assert.equal(claimOfSign(world(house({}, roof)), reading(1, 1, -1), settings)?.kind, "area");
});

test("an air window makes an area", () => {
  assert.equal(claimOfSign(world(house({}, ["2,2,2"])), reading(1, 1, -1), settings)?.kind, "area");
});

test("a door between two rooms claims the room away from the sign", () => {
  // A second, smaller room north of the house (x -1..1, y 1..3, z -3..-1 inside... walls x -2..2, z -4..0), the sign inside it.
  const front = planksBox([-2, 1, -4], [2, 4, 0]);
  const bot = world({ ...front, ...house() });
  assert.deepEqual(claimOfSign(bot, reading(1, 1, -1), settings), houseClaim, "the sign stands in the front room: the house behind the door is claimed");
  assert.deepEqual(claimOfSign(bot, reading(1, 1, 1), settings), { ...houseClaim, min: { x: -2, y: 0, z: -4 }, max: { x: 2, y: 4, z: 0 } }, "the sign inside the house: the front room is claimed");
});

test("a chest behind the door still claims the room", () => {
  assert.deepEqual(claimOfSign(world(house({ "0,1,1": "chest" })), reading(1, 1, -1), settings), houseClaim);
});

test("a room with a cellar is a structure", () => {
  const cellar: Record<string, FakeCell> = { "0,0,2": "air" };
  for (let x = -1; x <= 1; x++) for (let y = -2; y <= -1; y++) for (let z = 1; z <= 3; z++) cellar[`${x},${y},${z}`] = "air";
  assert.deepEqual(claimOfSign(world(house(cellar)), reading(1, 1, -1), settings), { ...houseClaim, min: { x: -2, y: -3, z: 0 } });
});

test("an unloaded cell in the fill gives a pending area", () => {
  // The chunks west of x 0 not sent: the house's west half is unloaded, as the game answers null per column.
  const bot = createFakeBot({ position: new Vec3(10, 1, -10), groundY: 0, cells: house(), loadedColumns: [[0, 0], [0, -1]] }).bot;
  assert.deepEqual(claimOfSign(bot, reading(1, 1, -1), settings),
    { owner: "Tom", kind: "area", pending: true, min: { x: -3, y: -3, z: -5 }, max: { x: 5, y: 5, z: 3 }, door: { x: 0, y: 1, z: 0 } });
});

test("a room past scanCells is an area", () => {
  assert.equal(claimOfSign(world(house()), reading(1, 1, -1), { ...settings, scanCells: 20 })?.kind, "area");
});

test("a sign as far from both rooms claims the smaller one", () => {
  // Two one-block-wide rooms on either side of the door; the sign's cell is in the door's wall plane, open to the east only.
  const rooms = (southEnd: number, northEnd: number) => world({ ...planksBox([-1, 1, 0], [1, 4, southEnd]), ...planksBox([-1, 1, northEnd], [1, 4, 0]), ...door(0, 1, 0), "1,1,0": "air" });
  const claim = (bot: ReturnType<typeof world>) => claimOfSign(bot, reading(1, 1, 0), settings);
  assert.deepEqual(claim(rooms(4, -3)), { ...houseClaim, min: { x: -1, y: 0, z: -3 }, max: { x: 1, y: 4, z: 0 } }, "the north room, 6 cells, is the smaller");
  assert.deepEqual(claim(rooms(3, -4)), { ...houseClaim, min: { x: -1, y: 0, z: 0 }, max: { x: 1, y: 4, z: 3 } }, "the south room, 6 cells, is the smaller");
});

test("a claim box is cut to 64 blocks a side, the door kept inside", () => {
  // A hall behind the door running along x, the door at x 0; scanSide 64 lets the fill reach either end.
  const hall = (west: number, east: number) => world({ ...planksBox([west, 1, 0], [east, 4, 2]), ...door(0, 1, 0) });
  const wide = { ...settings, scanSide: 64 };
  const box = (west: number, east: number) => ({ ...houseClaim, min: { x: west, y: 0, z: 0 }, max: { x: east, y: 4, z: 2 } });
  assert.deepEqual(claimOfSign(hall(-32, 31), reading(1, 1, -1), wide), box(-32, 31), "64 wide: kept whole");
  assert.deepEqual(claimOfSign(hall(-32, 32), reading(1, 1, -1), wide), box(-31, 32), "65 wide: cut to 64 around the door");
  assert.deepEqual(claimOfSign(hall(-62, 2), reading(1, 1, -1), wide), box(-61, 2), "the door near the east end: still 64 wide");
  assert.deepEqual(claimOfSign(hall(-2, 62), reading(1, 1, -1), wide), box(-2, 61), "the door near the west end");
});

test("a trapdoor beside the sign is no door", () => {
  const trapdoor: Record<string, FakeCell> = { "0,1,0": { name: "oak_trapdoor", properties: { facing: "north", half: "bottom", open: false, powered: false, waterlogged: false } } };
  assert.equal(claimOfSign(world({ ...planksBox([-2, 1, 0], [2, 4, 4], ["0,1,0", "0,2,0"]), ...trapdoor }), reading(1, 1, -1), settings), null);
  assert.equal(claimOfSign(world({ ...planksBox([-2, 1, 0], [2, 4, 4], ["0,1,0", "0,2,0"]), ...door(0, 1, 0) }), reading(1, 1, -1), settings)?.kind, "structure", "a door in the same cell is one");
});
