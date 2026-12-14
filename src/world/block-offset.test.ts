import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { collisionShapesAt, horizontalOffset, offsetMaxOf, shiftedShapes } from "./block-offset.js";

const rounded = (box: readonly number[]) => box.map((n) => Number(n.toFixed(3)));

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
