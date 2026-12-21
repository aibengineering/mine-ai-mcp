/** The room fill behind `enclosesBot` and the sign claims: which cells a closed room holds, and why a fill stops. */
import test from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import type { FakeCell } from "../../../test-support/fake-bot/fake-world.js";
import { flatWorld, observation } from "../../../test-support/navigation.js";
import { structureWorld } from "../../../test-support/structure-world.js";
import type { PlanningNode } from "../../goals/goal.js";
import { enclosesBot, floodRoom, keyOf, stepOutGoal } from "./build-enclosure.js";
import type { BuildCell } from "./build-cell.js";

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

/** The way-out goal of a build whose owed cells are `owed`, its footprint `bounds`, at height `y`. */
const footprint = { min: new Vec3(0, 64, 0), max: new Vec3(2, 64, 2) };
const owedAt = (cells: readonly [number, number, number][]): BuildCell[] => cells.map(([x, y, z]) => ({ position: { x, y, z }, blockName: "cobblestone" }));
const footprintOwed = owedAt([[0, 64, 0], [1, 64, 0], [2, 64, 0], [0, 64, 1], [1, 64, 1], [2, 64, 1], [0, 64, 2], [1, 64, 2], [2, 64, 2]]);
const node = (x: number, y: number, z: number): PlanningNode => ({ feet: { x, y, z }, remainingScaffolds: 0, overlayId: "" });

function wayOut(bot: Bot, owed: readonly BuildCell[], bounds = footprint, y = 64, standing: readonly [number, number, number] = [0, 64, 0], obstructing = new Set<number>()) {
  const goal = stepOutGoal(bot, bounds, obstructing, owed, y).resolve(observation(...standing));
  if (goal.kind !== "active") throw new Error(goal.observation);
  return goal;
}

test("step out: a cell beside the footprint within two blocks of the height is a way out; the footprint, the cells inside and the height range's edges are checked", () => {
  const goal = wayOut(structureWorld().bot, []);
  const world = flatWorld();
  const cases: [number, number, number, boolean][] = [
    [-1, 64, 1, true], [3, 64, 1, true], [1, 64, -1, true], [1, 64, 3, true], // beside the footprint, at its height
    [0, 64, 1, false], [1, 64, 1, false], // the footprint and the cells inside
    [3, 66, 1, true], [3, 62, 1, true], // two blocks above and below
    [3, 67, 1, false], [3, 61, 1, false], // three blocks above and below
  ];
  for (const [x, y, z, want] of cases) assert.equal(goal.isSatisfied(node(x, y, z), world), want, `(${x}, ${y}, ${z})`);
});

test("step out: a carpet or a slab the bot stands on is no way out where every placement seals it in", () => {
  const world = structureWorld();
  world.put(new Vec3(10, 64, 1), "white_carpet");
  world.put(new Vec3(10, 64, 3), "oak_slab");
  assert.equal(wayOut(world.bot, footprintOwed, footprint, 64, [10, 64, 1]).isSatisfied(node(10, 64, 1), flatWorld()), false, "carpet the bot stands on");
  assert.equal(wayOut(world.bot, footprintOwed, footprint, 64, [10, 64, 3]).isSatisfied(node(10, 64, 3), flatWorld()), false, "slab the bot stands on");
  assert.equal(wayOut(world.bot, footprintOwed).isSatisfied(node(10, 64, 1), flatWorld()), true, "the same carpet, not under the bot: the route digs it");
});

test("step out: a solid cell beside the footprint that the route can dig is a way out", () => {
  const world = structureWorld();
  world.put(new Vec3(3, 64, 1), "dirt");
  assert.equal(wayOut(world.bot, []).isSatisfied(node(3, 64, 1), flatWorld()), true);
  const owedDirt: BuildCell[] = [{ position: { x: 3, y: 64, z: 1 }, blockName: "cobblestone" }];
  assert.equal(wayOut(world.bot, owedDirt).isSatisfied(node(3, 64, 1), flatWorld()), false, "owed: the structure places a block there, it is never dug away");
});

test("step out: a solid feet cell whose head is owed is no way out: the head is never dug either", () => {
  const world = structureWorld();
  world.put(new Vec3(3, 64, 1), "dirt");
  for (const [x, y, z] of [[4, 64, 1], [3, 64, 0], [3, 64, 2]] as const) world.put(new Vec3(x, y, z), "stone");
  const owedHead: BuildCell[] = [{ position: { x: 3, y: 65, z: 1 }, blockName: "cobblestone" }];
  const footprintSide = new Set([keyOf(new Vec3(2, 64, 1))]);
  assert.equal(wayOut(world.bot, owedHead, footprint, 64, [0, 64, 0], footprintSide).isSatisfied(node(3, 64, 1), flatWorld()), false, "the owed head closes the pocket once the feet are dug");
});

test("step out: a one-cell pocket closed by blocks already in the footprint is no way out, and a ladder owed beside it does not close it", () => {
  const world = structureWorld();
  for (const [x, y, z] of [[4, 64, 1], [3, 65, 1], [3, 64, 0], [3, 64, 2]] as const) world.put(new Vec3(x, y, z), "stone");
  const pocket = node(3, 64, 1);
  assert.equal(wayOut(world.bot, [], footprint, 64, [0, 64, 0], new Set([keyOf(new Vec3(2, 64, 1))])).isSatisfied(pocket, flatWorld()), false, "a placed block closes the pocket");
  const ladder: BuildCell[] = [{ position: { x: 2, y: 64, z: 1 }, blockName: "ladder" }];
  assert.equal(wayOut(world.bot, ladder).isSatisfied(pocket, flatWorld()), true, "an owed ladder does not close it");
});

test("step out: a bot in a closed 7x7 room around one owed cell is out one block beyond the footprint", () => {
  const world = structureWorld();
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) {
    const wall = Math.abs(x) === 4 || Math.abs(z) === 4;
    for (let y = 64; y <= 66; y++) if (wall) world.put(new Vec3(x, y, z), "stone");
    world.put(new Vec3(x, 67, z), "stone");
  }
  const goal = wayOut(world.bot, owedAt([[0, 64, 0]]), { min: new Vec3(0, 64, 0), max: new Vec3(0, 64, 0) });
  assert.equal(goal.isSatisfied(node(1, 64, 0), flatWorld()), true, "inside the room, one block beyond the footprint");
});

test("step out: a one-cell pocket beside the footprint is no way out while the owed cells close it, and is one when they do not", () => {
  const world = structureWorld();
  for (const [x, y, z] of [[4, 64, 1], [3, 65, 1], [3, 64, 0], [3, 64, 2]] as const) world.put(new Vec3(x, y, z), "stone");
  const pocket = node(3, 64, 1);
  assert.equal(wayOut(world.bot, footprintOwed).isSatisfied(pocket, flatWorld()), false, "the owed footprint closes the pocket");
  assert.equal(wayOut(world.bot, []).isSatisfied(pocket, flatWorld()), true, "the same pocket with nothing owed");
});

test("step out: the heuristic is the ticks to a way out, by axis, height and descent", () => {
  const goal = wayOut(structureWorld().bot, []);
  assert.equal(goal.heuristic(node(1, 64, 1)), 8, "two blocks in on x and z");
  assert.equal(goal.heuristic(node(2, 64, 1)), 4, "one block in");
  assert.equal(goal.heuristic(node(3, 64, 1)), 0, "outside");
  assert.equal(goal.heuristic(node(3, 67, 1)), 4.5, "a block above the height range, descending");
  assert.equal(goal.heuristic(node(3, 61, 1)), 8, "a block below the height range, climbing");
});
