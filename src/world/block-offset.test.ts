import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import {
  blocksWithPlacedShapes,
  collisionShapesAt,
  horizontalOffset,
  offsetBlocks,
  offsetMaxOf,
  shiftedShapes,
  vanillaPositionSeed,
  type OffsetRegistry,
} from "./block-offset.js";

const require = createRequire(import.meta.url);
const minecraftData = require("minecraft-data") as (version: string) => OffsetRegistry & {
  readonly blocksByStateId: Record<number, { readonly name: string }>;
};

const rounded = (box: readonly number[]) => box.map((n) => Number(n.toFixed(3)));
const nibble = (n: number): number => (Math.fround(n / 15) - 0.5) * 0.5;
// Vanilla computes the nibble in floats; `horizontalOffset` in doubles (the recorded measurements are): under 3e-9 m apart.
const close = (actual: number, expected: number, epsilon = 1e-8): void =>
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} vs ${expected}`);

test("physics reads a bamboo's box moved to its own world cell, and the shared data box stays as the registry has it", () => {
  const near = new Vec3(1451, 76, 290);
  const far = new Vec3(1458, 76, 292);
  const { bot } = createFakeBot({ cells: { "1451,76,290": "bamboo", "1458,76,292": "bamboo" } });
  const dataBox = [[0.15625, 0, 0.15625, 0.34375, 1, 0.34375]];
  const read = collisionShapesAt(bot);
  const block = bot.blockAt(near)!;

  const shifted = read(block);

  assert.notEqual(shifted, block);
  assert.deepEqual(rounded(shifted.shapes[0]!), [0.223, 0, 0.39, 0.41, 1, 0.577]);
  // The far cell's offset is (-0.083, 0.017): the data box moves by that plus the origin's 0.25 on each axis.
  assert.deepEqual(rounded(read(bot.blockAt(far)!).shapes[0]!), [0.323, 0, 0.423, 0.51, 1, 0.61]);
  // The copy is still the block physics asked about: same class, cell, name and state.
  assert.equal(Object.getPrototypeOf(shifted), Object.getPrototypeOf(block));
  assert.deepEqual([shifted.name, shifted.type, shifted.stateId, shifted.position], [block.name, block.type, block.stateId, near]);
  assert.deepEqual(shifted.getProperties(), block.getProperties());
  assert.deepEqual(block.shapes, dataBox);
  assert.deepEqual(bot.blockAt(near)!.shapes, dataBox);
});

test("physics gets the very block object for a block with no measured offset", () => {
  const { bot } = createFakeBot({ cells: { "1451,76,290": "stone", "1451,77,290": "oak_door" } });
  const read = collisionShapesAt(bot);
  for (const cell of [new Vec3(1451, 76, 290), new Vec3(1451, 77, 290), new Vec3(1451, 78, 290)]) {
    const block = bot.blockAt(cell)!;
    assert.equal(read(block), block, block.name);
  }
});

test("physics does not move a bamboo whose box the runtime's world wrapper already placed", () => {
  const { bot } = createFakeBot({ cells: { "1451,76,290": "bamboo" } });
  const block = bot.blockAt(new Vec3(1451, 76, 290))!;
  blocksWithPlacedShapes.add(block);
  try {
    assert.equal(collisionShapesAt(bot)(block), block);
  } finally {
    blocksWithPlacedShapes.delete(block);
  }
});

test("horizontal offsets preserve Java's overflowing x product and signed seed", () => {
  for (const [x, z, want] of [
    [0, 0, [-0.25, -0.25]],
    [1451, 290, [-0.183, -0.017]],
    [1458, 292, [-0.083, 0.017]],
    [-1462, -1190, [-0.083, -0.117]],
    // Outside game coordinates: within the world border the plain-* mutant is equivalent
    // on the hash's low bits. This numeric witness also exposes its lost integer precision.
    [3_000_000_001, 0, [-0.217, -0.15]],
  ] as const) {
    const offset = horizontalOffset(x, z, 0.25);
    assert.deepEqual([Number(offset.x.toFixed(3)), Number(offset.z.toFixed(3))], want, `${x},${z}`);
  }
});

test("each offset axis clamps to the block's measured maximum", () => {
  assert.deepEqual(horizontalOffset(4, -1, 0.125), { x: 0.125, z: 0.125 });
  assert.deepEqual(horizontalOffset(0, 0, 0.125), { x: -0.125, z: -0.125 });
  assert.deepEqual(horizontalOffset(0, 0, 0), { x: 0, z: 0 });
});

test("the pinned measured table is packaged and excludes unchanged blocks", () => {
  const registry = { version: { minecraftVersion: "1.21.4" } };
  assert.equal(offsetMaxOf(registry, "bamboo"), 0.25);
  assert.equal(offsetMaxOf(registry, "pointed_dripstone"), 0.125);
  assert.equal(offsetMaxOf(registry, "oak_door"), null);
});

test("shifting the data box subtracts its origin offset without mutating shared shapes", () => {
  const shapes = [[0.15625, 0, 0.15625, 0.34375, 1, 0.34375]];
  const before = structuredClone(shapes);
  const shifted = shiftedShapes(shapes, 1451, 290, 0.25);
  assert.deepEqual(shifted[0]!.map((n) => Number(n.toFixed(3))), [0.223, 0, 0.39, 0.41, 1, 0.577]);
  assert.deepEqual(shapes, before);
  assert.notEqual(shifted, shapes);
  assert.notEqual(shifted[0], shapes[0]);
  assert.deepEqual(shiftedShapes(shapes, 0, 0, 0.25), shapes);
});

test("an unsupported version has no offsets and warns once for the process", () => {
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  try {
    const registry = { version: { minecraftVersion: "unmeasured-test-version" } };
    assert.equal(offsetMaxOf(registry, "bamboo"), null);
    assert.equal(offsetMaxOf(registry, "stone"), null);
    assert.equal(offsetMaxOf({ version: { minecraftVersion: "another-unmeasured-version" } }, "bamboo"), null);
    assert.equal(offsetMaxOf({ version: {} }, "bamboo"), null);
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = warn;
  }
});

test("the position seed of the origin is zero and depends on y", () => {
  assert.equal(vanillaPositionSeed(0, 0, 0), 0n);
  assert.notEqual(vanillaPositionSeed(191, 78, 292), vanillaPositionSeed(191, 0, 292));
});

test("bamboo offsets match vanilla's XZ function (Java arithmetic)", () => {
  const rows: readonly (readonly [number, number, number, number])[] = [
    [0, 0, -0.25, -0.25],
    [191, 292, nibble(14), nibble(12)],
    [191, 292, 0.216667, 0.15],
    [188, 292, 0.15, -0.05],
    [194, 292, 0.05, -0.183333],
    [191, 289, -0.116667, 0.183333],
    [191, 295, 0.25, -0.116667],
    [-1, -1, -0.083333, -0.083333],
    [-700, -700, -0.05, 0.083333],
    [-697, -700, 0.25, 0.116667],
    [-700, -697, -0.05, 0.25],
    [1000, 5, 0.183333, -0.05],
  ];
  for (const [x, z, dx, dz] of rows) {
    const offset = horizontalOffset(x, z, 0.25);
    assert.ok(Math.abs(offset.x - dx) < 1e-6, `bamboo ${x},${z} x ${offset.x} vs ${dx}`);
    assert.ok(Math.abs(offset.z - dz) < 1e-6, `bamboo ${x},${z} z ${offset.z} vs ${dz}`);
  }
});

test("pointed dripstone offsets clamp to its smaller maximum on both signs", () => {
  const rows: readonly (readonly [number, number, number, number])[] = [
    [0, 0, -0.125, -0.125],
    [191, 292, 0.125, 0.125],
    [-694, -700, -0.116667, -0.016667],
    [-700, -694, -0.016667, 0.125],
    [-691, -700, -0.016667, -0.125],
    [1000, 5, 0.125, -0.05],
  ];
  for (const [x, z, dx, dz] of rows) {
    const offset = horizontalOffset(x, z, 0.125);
    assert.ok(Math.abs(offset.x - dx) < 1e-6, `dripstone ${x},${z} x ${offset.x} vs ${dx}`);
    assert.ok(Math.abs(offset.z - dz) < 1e-6, `dripstone ${x},${z} z ${offset.z} vs ${dz}`);
  }
});

test("every nibble value is reached on both axes and the result stays within the maximum", () => {
  const seenX = new Set<number>();
  const seenZ = new Set<number>();
  for (let x = -32; x < 32; x += 1) {
    for (let z = -32; z < 32; z += 1) {
      const offset = horizontalOffset(x, z, 0.25);
      assert.ok(Math.abs(offset.x) <= 0.25 && Math.abs(offset.z) <= 0.25);
      seenX.add(Math.round((offset.x / 0.5 + 0.5) * 15));
      seenZ.add(Math.round((offset.z / 0.5 + 0.5) * 15));
    }
  }
  assert.equal(seenX.size, 16);
  assert.equal(seenZ.size, 16);
});

const VERSIONS = ["1.20.4", "1.21.1", "1.21.4", "1.21.5", "1.21.8", "1.21.11"] as const;

test("the game data names exactly bamboo and pointed dripstone as offset blocks in every version", () => {
  for (const version of VERSIONS) {
    const found = Object.fromEntries(offsetBlocks(minecraftData(version)));
    assert.deepEqual(found, { bamboo: 0.25, pointed_dripstone: 0.125 }, `${version}: found ${Object.keys(found).join(", ")}`);
  }
});

test("the table derived from the game data agrees with the measured table of 1.21.4", () => {
  const derived = offsetBlocks(minecraftData("1.21.4"));
  const registry = { version: { minecraftVersion: "1.21.4" } };
  for (const [name, max] of derived) assert.equal(offsetMaxOf(registry, name), max, name);
});

const fakeRegistry = (blocks: Record<string, number | number[]>, shapes: Record<string, number[][]>): OffsetRegistry => ({
  blockCollisionShapes: { blocks, shapes },
});

test("a block with one state shifted on x only is not an offset block", () => {
  const registry = fakeRegistry({ odd: 1 }, { 1: [[0.1, 0, 0.3, 0.4, 1, 0.7]] });
  assert.equal(offsetBlocks(registry).size, 0);
});

test("a block whose states are shifted by different amounts is not an offset block", () => {
  const registry = fakeRegistry(
    { odd: [1, 2] },
    { 1: [[0.15625, 0, 0.15625, 0.34375, 1, 0.34375]], 2: [[0.3125, 0, 0.3125, 0.5, 1, 0.5]] },
  );
  assert.equal(offsetBlocks(registry).size, 0);
});

test("a block with only empty states is not an offset block", () => {
  assert.equal(offsetBlocks(fakeRegistry({ air: 0 }, { 0: [] })).size, 0);
});

test("a registry without collision data gives an empty map, the same one each time", () => {
  const registry: OffsetRegistry = {};
  assert.equal(offsetBlocks(registry).size, 0);
  assert.equal(offsetBlocks(registry), offsetBlocks(registry));
});

test("the same registry object gives the same map object", () => {
  const registry = minecraftData("1.21.4");
  assert.equal(offsetBlocks(registry), offsetBlocks(registry));
});

test("placing bamboo's data box at Ayla's cell gives the server's box and leaves the input alone", () => {
  const data = [[0.15625, 0, 0.15625, 0.34375, 1, 0.34375]];
  const copy = structuredClone(data);
  const placed = shiftedShapes(data, 191, 292, 0.25);
  const expected = [0.15625 + 0.25 + nibble(14), 0, 0.15625 + 0.25 + nibble(12), 0.34375 + 0.25 + nibble(14), 1, 0.34375 + 0.25 + nibble(12)];
  placed[0]!.forEach((value, index) => close(value, expected[index]!));
  assert.ok(Math.abs(placed[0]![0]! - 0.622917) < 1e-6 && Math.abs(placed[0]![2]! - 0.55625) < 1e-6);
  assert.deepEqual(data, copy);
  assert.notEqual(placed[0], data[0]);
});

test("every pointed dripstone state moves by the same clamped offset at -700,-694", () => {
  const registry = minecraftData("1.21.4");
  const collision = registry.blockCollisionShapes!;
  const ids = collision.blocks["pointed_dripstone"];
  const shapeIds = new Set(Array.isArray(ids) ? ids : [ids!]);
  assert.equal(shapeIds.size > 0, true);
  let boxes = 0;
  for (const id of shapeIds) {
    const data = collision.shapes[id]!;
    const placed = shiftedShapes(data, -700, -694, 0.125);
    data.forEach((box, index) => {
      boxes += 1;
      close(placed[index]![0]! - box[0]!, 0.125 - 0.016667, 1e-5);
      close(placed[index]![2]! - box[2]!, 0.125 + 0.125);
    });
  }
  assert.ok(boxes > 0);
});
