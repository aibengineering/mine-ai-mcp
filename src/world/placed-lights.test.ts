import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, listenersAddedSince, type FakeHarness } from "../test-support/fake-bot/index.js";
import { combineBlockLight, lightAt } from "./light.js";
import { placedLightAt, placedLightsNear, placedLightsOf, watchPlacedLights } from "./placed-lights.js";

// A torch placed after the chunk was sent counts as light (plan 2026-12-11-l5-death-trips-a2 Task 2b): the server sends no light for it
// (contract check `light-in-cells`: 0 packets in 300 ticks), so the client keeps the chunk's value, and the bot lists the cells whose block update
// brought a block that gives light (registry `emitLight`, no name). Torch 14, lava 15 and stone 0 are the registry's (minecraft-data 1.21.4).

const TORCH = new Vec3(5, -60, 0);
const TORCH_EMIT = 14;

function scene(options: { loadedColumns?: readonly (readonly [number, number])[] } = {}): FakeHarness {
  const harness = createFakeBot({ groundY: -61, position: new Vec3(0.5, -60, 0.5), ...options });
  watchPlacedLights(harness.bot);
  return harness;
}

const placed = (harness: FakeHarness, cell: Vec3) => placedLightAt(placedLightsOf(harness.bot), cell.x, cell.y, cell.z);

test("a torch placed at runtime gives 14 at its cell and 11 three cells along, none past its reach", () => {
  const harness = scene();
  assert.equal(harness.bot.registry.blocksByName.torch!.emitLight, TORCH_EMIT, "the registry's number, no name table of ours");
  harness.world.setCell(TORCH, "torch");
  assert.equal(placed(harness, TORCH), 14);
  assert.equal(placed(harness, TORCH.offset(1, 1, 1)), 11, "three steps (dx + dy + dz): walls are ignored");
  assert.equal(placed(harness, TORCH.offset(0, 0, -13)), 1);
  assert.equal(placed(harness, TORCH.offset(0, 0, -14)), 0, "light 0 at 14 steps");
  assert.equal(placed(harness, TORCH.offset(0, 0, 15)), 0, "never below 0");
});

test("lightAt reads the larger of the chunk's block light and the placed torch's, and the sky layer is untouched", () => {
  const harness = scene();
  const before = lightAt(harness.bot, TORCH.offset(0, 0, 3));
  harness.world.setCell(TORCH, "torch");
  const after = lightAt(harness.bot, TORCH.offset(0, 0, 3));
  assert.equal(after.block, 11);
  assert.equal(after.sky, before.sky);
  assert.equal(lightAt(harness.bot, TORCH).block, 14);
});

test("a torch that is broken again is gone at once", () => {
  const harness = scene();
  harness.world.setCell(TORCH, "torch");
  harness.world.setCell(TORCH, "air");
  assert.equal(placed(harness, TORCH), 0);
  assert.deepEqual(placedLightsOf(harness.bot), []);
});

test("a column sent again drops the torches of that column only, and an unloaded column does too", () => {
  const harness = scene({ loadedColumns: [[0, 0], [1, 0]] });
  const far = new Vec3(20, -60, 0);
  harness.world.setCell(TORCH, "torch");
  harness.world.setCell(far, "torch");
  harness.bot.emit("chunkColumnLoad", new Vec3(0, 0, 0));
  assert.equal(placed(harness, TORCH), 0, "the new chunk holds the light itself");
  assert.equal(placed(harness, far), 14, "another column's torch stays");
  harness.bot.emit("chunkColumnUnload", new Vec3(16, 0, 0));
  assert.equal(placed(harness, far), 0, "an unloaded column's torch is forgotten");
});

test("a lava cell that appears counts, a stone does not, and a torch the chunk already held is not listed", () => {
  const harness = createFakeBot({ groundY: -61, position: new Vec3(0.5, -60, 0.5), cells: { "9,-60,0": "torch" } });
  watchPlacedLights(harness.bot);
  harness.world.setCell(new Vec3(5, -60, 0), "lava");
  harness.world.setCell(new Vec3(6, -60, 0), "stone");
  harness.world.resend(new Vec3(9, -60, 0));
  assert.deepEqual(placedLightsOf(harness.bot).map(({ x, emit }) => [x, emit]), [[5, 15]], "lava 15; stone gives none; the old torch's own update is no new light");
});

test("an unloaded cell reads null as today, even within a torch's reach", () => {
  const harness = scene({ loadedColumns: [[0, 0]] });
  harness.world.setCell(new Vec3(15, -60, 0), "torch");
  assert.deepEqual(lightAt(harness.bot, new Vec3(17, -60, 0)), { sky: null, block: null });
  assert.equal(lightAt(harness.bot, new Vec3(16 - 1, -60, 0)).block, 14);
});

test("the list is empty after a respawn into another dimension, and kept after a respawn in the same one", () => {
  const harness = scene();
  Reflect.set(harness.bot.game, "dimension", "overworld");
  harness.bot.emit("login");
  harness.world.setCell(TORCH, "torch");
  harness.bot.emit("respawn");
  assert.equal(placed(harness, TORCH), 14, "a respawn in the same dimension sends no chunk: the torch is still lit");
  Reflect.set(harness.bot.game, "dimension", "the_nether");
  harness.bot.emit("respawn");
  assert.deepEqual(placedLightsOf(harness.bot), []);
});

test("a bot with no tracker reads the chunk's light only, and watching twice or ending the bot leaves no listener", () => {
  const plain = createFakeBot({ groundY: -61, position: new Vec3(0.5, -60, 0.5) });
  plain.world.setCell(TORCH, "torch");
  assert.deepEqual(placedLightsOf(plain.bot), []);
  const harness = createFakeBot({ groundY: -61, position: new Vec3(0.5, -60, 0.5) });
  const added = listenersAddedSince(harness.bot);
  watchPlacedLights(harness.bot);
  watchPlacedLights(harness.bot);
  harness.world.setCell(TORCH, "torch");
  assert.equal(placed(harness, TORCH), 14);
  harness.bot.emit("end", "test over");
  for (const event of ["blockUpdate", "chunkColumnLoad", "chunkColumnUnload", "login", "respawn", "end"] as const) assert.equal(added(event), 0, `${event} listener removed`);
  assert.deepEqual(placedLightsOf(harness.bot), []);
});

test("the lights that can reach a box of cells are those whose emitLight exceeds their distance to it, on each side of the bound", () => {
  const torch = { x: 20, y: -60, z: 0, emit: 14 };
  const near = (min: readonly [number, number, number], max: readonly [number, number, number]) => placedLightsNear([torch], min, max).length;
  // The torch is at x 20, y -60, z 0; light 14 at its cell, 1 at 13 steps, 0 at 14.
  assert.equal(near([0, -64, 0], [16, -49, 15]), 1, "a box 4 steps away along x");
  assert.equal(near([0, -64, 0], [7, -49, 15]), 1, "13 steps from the box's nearest cell: light 1 there");
  assert.equal(near([0, -64, 0], [6, -49, 15]), 0, "14 steps: light 0 at its nearest cell, no cell is reached");
  assert.equal(near([21, -64, 0], [30, -49, 15]), 1, "the torch's own x inside or beside the span adds nothing for that axis");
  assert.equal(near([0, -47, 0], [31, -33, 15]), 1, "13 steps above the torch (y -47) on one axis, 0 on the others");
  assert.equal(near([0, -46, 0], [31, -33, 15]), 0, "14 steps above it");
  assert.equal(near([0, -64, 26], [31, -49, 31]), 0, "z: 26 steps, and the other axes add to it, never subtract");
  assert.deepEqual(placedLightsNear([], [0, 0, 0], [15, 15, 15]), [], "an empty list stays empty");
});

test("the larger of the chunk's value and the placed torch's: null stays null only when nothing is placed", () => {
  // The rule on its own: the shared fake's blocks carry their own measured block light (never the column's sections), so a chunk value beside a placed torch cannot be set up through `lightAt` there.
  assert.equal(combineBlockLight(null, 0), null, "no data, no torch");
  assert.equal(combineBlockLight(null, 5), 5, "no data, but a torch is lit for sure");
  assert.equal(combineBlockLight(0, 0), 0);
  assert.equal(combineBlockLight(0, 5), 5);
  assert.equal(combineBlockLight(5, 5), 5);
  assert.equal(combineBlockLight(6, 5), 6, "the chunk's own light is larger");
  assert.equal(combineBlockLight(4, 5), 5);
});
