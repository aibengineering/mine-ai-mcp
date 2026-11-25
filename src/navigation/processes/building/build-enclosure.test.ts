/** The room fill behind `enclosesBot` and the sign claims: which cells a closed room holds, and why a fill stops. */
import test from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import type { FakeCell } from "../../../test-support/fake-bot/fake-world.js";
import { enclosesBot, floodRoom, keyOf } from "./build-enclosure.js";

/** A hollow stone shell from `min` to `max` (walls, roof; the ground at y 0 is the floor), minus `holes`. */
function shell(min: Vec3, max: Vec3, holes: readonly string[] = []): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = min.x; x <= max.x; x++) for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) {
    const onFace = x === min.x || x === max.x || y === max.y || z === min.z || z === max.z;
    if (onFace) cells[`${x},${y},${z}`] = "stone";
  }
  for (const hole of holes) cells[hole] = "air";
  return cells;
}

const bounds = { min: new Vec3(-16, -16, -16), max: new Vec3(16, 16, 16) };
// The shell's inside: x -1..1, y 1..3, z 1..3, 27 cells.
const shellMin = new Vec3(-2, 1, 0);
const shellMax = new Vec3(2, 4, 4);
const harness = (cells: Record<string, FakeCell>) => createFakeBot({ position: new Vec3(10, 1, 10), groundY: 0, cells }).bot;

test("floodRoom returns the enclosed box", () => {
  const bot = harness(shell(shellMin, shellMax));
  assert.deepEqual(floodRoom(bot, new Vec3(0, 1, 2), bounds, 4096), { kind: "enclosed", cells: 27, min: new Vec3(-1, 1, 1), max: new Vec3(1, 3, 3) });
});

test("floodRoom: a room of exactly maxCells is enclosed, one cell fewer allowed is too big", () => {
  const bot = harness(shell(shellMin, shellMax));
  assert.equal(floodRoom(bot, new Vec3(0, 1, 2), bounds, 27).kind, "enclosed");
  assert.equal(floodRoom(bot, new Vec3(0, 1, 2), bounds, 26).kind, "too_big");
});

test("floodRoom open through a doorway", () => {
  const bot = harness(shell(shellMin, shellMax, ["0,1,0", "0,2,0"]));
  assert.deepEqual(floodRoom(bot, new Vec3(0, 1, 2), bounds, 100_000), { kind: "open" });
});

test("floodRoom: a wall the caller names closes the doorway", () => {
  const bot = harness(shell(shellMin, shellMax, ["0,1,0", "0,2,0"]));
  const doorway = (cell: Vec3) => cell.x === 0 && cell.z === 0 && (cell.y === 1 || cell.y === 2);
  assert.equal(floodRoom(bot, new Vec3(0, 1, 2), bounds, 4096, doorway).kind, "enclosed");
});

/** The shell with only chunk column (0, 0) loaded: its west half (x < 0) unloaded, as the game sends whole columns. */
const halfLoaded = (cells: Record<string, FakeCell>) => createFakeBot({ position: new Vec3(10, 1, 10), groundY: 0, cells, loadedColumns: [[0, 0]] }).bot;

test("floodRoom unloaded", () => {
  assert.deepEqual(floodRoom(halfLoaded(shell(shellMin, shellMax)), new Vec3(0, 1, 2), bounds, 4096), { kind: "unloaded" });
});

test("enclosesBot: an unloaded cell is no seal, a solid or filled feet cell is one", () => {
  const box = { min: shellMin, max: shellMax };
  assert.equal(enclosesBot(harness(shell(shellMin, shellMax)), new Vec3(0, 1, 2), new Set(), box), true, "the loaded shell seals");
  assert.equal(enclosesBot(halfLoaded(shell(shellMin, shellMax)), new Vec3(0, 1, 2), new Set(), box), false);
  assert.equal(enclosesBot(harness({ ...shell(shellMin, shellMax, ["0,1,0", "0,2,0"]), "0,1,2": "chest" }), new Vec3(0, 1, 2), new Set(), box), true, "feet in a chest");
  assert.equal(enclosesBot(harness(shell(shellMin, shellMax, ["0,1,0", "0,2,0"])), new Vec3(0, 1, 2), new Set([keyOf(new Vec3(0, 1, 2))]), box), true, "feet in a planned block");
  assert.equal(enclosesBot(harness(shell(shellMin, shellMax, ["0,1,0", "0,2,0"])), new Vec3(0, 1, 2), new Set(), box), false, "the doorway open");
});

test("floodRoom blocked start", () => {
  const bot = harness({ ...shell(shellMin, shellMax), "0,1,2": "chest" });
  assert.deepEqual(floodRoom(bot, new Vec3(0, 1, 2), bounds, 4096), { kind: "blocked" });
  assert.deepEqual(floodRoom(bot, new Vec3(0, 2, 2), bounds, 4096, (cell) => cell.equals(new Vec3(0, 2, 2))), { kind: "blocked" });
});
