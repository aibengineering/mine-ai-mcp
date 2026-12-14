import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, type FakeEntitySpec } from "../test-support/fake-bot/index.js";
import { deathHostilesNow, hostilesAround, readDeathContext, readDeathPlace } from "./death-context.js";

/** A mob standing `dx` blocks east of the feet, at the feet's height. */
const mob = (name: string, dx: number, y: number, feetX = 0.5): FakeEntitySpec => ({ name, position: { x: feetX + dx, y, z: 0.5 } });

test("readDeathPlace in a cave: depth, and hostiles within 16 blocks by species", () => {
  const { bot } = createFakeBot({
    position: { x: 0.5, y: 31, z: 0.5 },
    groundY: 29,
    cells: { "0,59,0": "stone" },
    entities: {
      2: mob("zombie", 3, 31),
      3: mob("zombie", 15.9, 31),
      4: mob("skeleton", 7, 31),
      5: mob("creeper", 16.1, 31),
    },
  });
  assert.deepEqual(readDeathPlace(bot), {
    inCave: true,
    surfaceY: 59,
    hostiles: [{ name: "zombie", count: 2, nearest: 3 }, { name: "skeleton", count: 1, nearest: 7 }],
  });
});

test("readDeathPlace counts a hostile exactly 16 blocks away", () => {
  const { bot } = createFakeBot({ position: { x: 0.5, y: 64, z: 0.5 }, groundY: 63, entities: { 2: mob("creeper", 16, 64) } });
  assert.deepEqual(readDeathPlace(bot).hostiles, [{ name: "creeper", count: 1, nearest: 16 }]);
});

test("readDeathPlace in the open: the grass surface, no hostile", () => {
  const { bot } = createFakeBot({ position: { x: 0.5, y: 64, z: 0.5 }, groundY: 63 });
  assert.deepEqual(readDeathPlace(bot), { inCave: false, surfaceY: 63, hostiles: [] });
});

test("readDeathPlace keeps four species: the most numerous first, then the nearest", () => {
  const { bot } = createFakeBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    groundY: 63,
    entities: {
      2: mob("zombie", 2, 64), 3: mob("zombie", 3, 64), 4: mob("zombie", 4, 64),
      5: mob("skeleton", 5, 64), 6: mob("creeper", 6, 64), 7: mob("spider", 7, 64), 8: mob("witch", 10, 64),
    },
  });
  assert.deepEqual(readDeathPlace(bot).hostiles, [
    { name: "zombie", count: 3, nearest: 2 },
    { name: "skeleton", count: 1, nearest: 5 },
    { name: "creeper", count: 1, nearest: 6 },
    { name: "spider", count: 1, nearest: 7 },
  ]);
});

test("hostilesAround counts only the mobs of that place, not the bot's neighbourhood", () => {
  const { bot } = createFakeBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    groundY: 63,
    entities: { 2: mob("zombie", 5, 64, 120.5), 3: mob("zombie", 9, 64) },
  });
  assert.deepEqual(hostilesAround(bot, { x: 120.5, y: 64, z: 0.5 }, 16), [{ name: "zombie", count: 1, nearest: 5 }]);
});

test("a failing place read keeps every other field of the death context", () => {
  const { bot } = createFakeBot({ groundY: 63 });
  const context = readDeathContext(bot, null, () => {
    throw new Error("place read failed");
  });
  assert.equal("place" in context, false);
  assert.equal(context.food, 20);
  assert.equal(context.held, null);
  assert.equal(context.lastAlive, null);
});

test("hostilesNow reads the chunk of a negative position by floor: a point in chunk -1 is loaded, one in chunk -2 is not", () => {
  const { bot } = createFakeBot({ position: { x: 0.5, y: 64, z: 0.5 }, groundY: 63, loadedColumns: [[-1, 0]], entities: { 2: mob("zombie", 1, 64, -0.5) } });
  const hostilesNow = deathHostilesNow(bot, "overworld");
  assert.deepEqual(hostilesNow("overworld", { x: -0.5, y: 64, z: 0.5 }), [{ name: "zombie", count: 1, nearest: 1 }]);
  assert.equal(hostilesNow("overworld", { x: -16.5, y: 64, z: 0.5 }), null);
});

test("hostilesNow is null for a column not loaded, and for a death in another dimension", () => {
  const { bot } = createFakeBot({ position: { x: 0.5, y: 64, z: 0.5 }, groundY: 63, loadedColumns: [[0, 0]], entities: { 2: mob("zombie", 3, 64) } });
  const hostilesNow = deathHostilesNow(bot, "overworld");
  assert.deepEqual(hostilesNow("overworld", { x: 0.5, y: 64, z: 0.5 }), [{ name: "zombie", count: 1, nearest: 3 }]);
  assert.equal(hostilesNow("overworld", { x: 40.5, y: 64, z: 0.5 }), null);
  assert.equal(hostilesNow("the_nether", { x: 0.5, y: 64, z: 0.5 }), null);
});

test("hostilesNow takes minecraft:overworld as the overworld", () => {
  const { bot } = createFakeBot({ position: { x: 0.5, y: 64, z: 0.5 }, groundY: 63, loadedColumns: [[0, 0]], entities: { 2: mob("zombie", 3, 64) } });
  assert.deepEqual(deathHostilesNow(bot, "minecraft:overworld")("overworld", { x: 0.5, y: 64, z: 0.5 }), [{ name: "zombie", count: 1, nearest: 3 }]);
  assert.deepEqual(deathHostilesNow(bot, "overworld")("minecraft:overworld", { x: 0.5, y: 64, z: 0.5 }), [{ name: "zombie", count: 1, nearest: 3 }]);
});
