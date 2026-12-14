// Caller costs rank mining targets without refusing the last available target.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { weighTargets } from "./target-weighing.js";

test("weighTargets keeps near-equal choices, passes over expensive ones, and leaves ties stable", () => {
  const feet = new Vec3(0.5, 64.5, 0.5);
  const blocks = [1, 10, 14, 15, -10].map((x) => ({ position: new Vec3(x, 64, 0) }));
  const result = weighTargets(blocks, feet, (position) => position.x === 1 ? 64 : 0);
  assert.deepEqual(result.kept, [blocks[1], blocks[4], blocks[2]]);
  assert.deepEqual(result.passedOver, [blocks[3], blocks[0]]);
  assert.equal(result.unread, 0);
});

test("weighTargets never empties a costed set and defers null costs unless all are unread", () => {
  const blocks = [1, 5].map((x) => ({ position: new Vec3(x, 64, 0) }));
  const feet = new Vec3(0.5, 64.5, 0.5);
  for (const costs of [[null, 64], [null, null], [64, 64]] as const) {
    const result = weighTargets(blocks, feet, (position) => costs[position.x === 1 ? 0 : 1]);
    assert.deepEqual(result.kept, costs[1] === 64 && costs[0] === null ? [blocks[1]] : blocks);
    assert.deepEqual(result.passedOver, []);
    assert.deepEqual(result.refused, []);
    assert.equal(result.unread, costs.filter((cost) => cost === null).length);
  }
  assert.deepEqual(weighTargets([], feet, () => 0), { kept: [], passedOver: [], unread: 0, refused: [] });
});

test("admission refuses before weighing: a refused block is never weighed, kept, passed over or counted unread", () => {
  const feet = new Vec3(0.5, 64.5, 0.5);
  const cases = [
    // Refused by distance (20 is past 16); its cost of 64 never decides anything.
    { xs: [5, 20, 8], cost: (x: number) => (x === 8 ? 0 : 64), admits: (_position: { x: number }, distance: number) => distance <= 16, kept: [8], passedOver: [5], refused: [20], unread: 0 },
    // Refused by position; its null cost is not counted unread.
    { xs: [20, 30], cost: (x: number) => (x === 20 ? 64 : null), admits: (position: { x: number }) => position.x !== 20, kept: [30], passedOver: [], refused: [20], unread: 1 },
    // Every block refused: nothing kept, nothing passed over.
    { xs: [1, 2, 3], cost: () => 0, admits: () => false, kept: [], passedOver: [], refused: [1, 2, 3], unread: 0 },
  ];
  for (const c of cases) {
    const blocks = c.xs.map((x) => ({ position: new Vec3(x, 64, 0) }));
    const pick = (xs: readonly number[]) => blocks.filter((block) => xs.includes(block.position.x));
    const result = weighTargets(blocks, feet, (position) => c.cost(position.x), c.admits);
    assert.deepEqual(result.kept, pick(c.kept), `kept for ${c.xs}`);
    assert.deepEqual(result.passedOver, pick(c.passedOver), `passedOver for ${c.xs}`);
    assert.deepEqual(result.refused, pick(c.refused), `refused for ${c.xs}`);
    assert.equal(result.unread, c.unread, `unread for ${c.xs}`);
  }
});
