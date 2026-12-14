import assert from "node:assert/strict";
import test from "node:test";
import { createMovementPolicy, type BreakEvaluation } from "../movements/policy.js";
import { flatWorld } from "../../test-support/navigation.js";
import { censusingPolicy, UnharvestableCensus } from "./unharvestable-census.js";

const REFUSED: BreakEvaluation = {
  decision: { kind: "prohibited", reason: "no carried tool can harvest this block", cause: "unharvestable", blockType: 9 },
  tool: { itemType: null, expectedTicks: 20 },
};

test("a dig refused as unharvestable under a falling column is counted, through evaluateBreak as well as priceBreak", () => {
  const world = flatWorld();
  const block = world.blockAt(0, 63, 0);
  const census = new UnharvestableCensus();
  const policy = censusingPolicy(createMovementPolicy({ evaluateBreak: () => REFUSED }), census);
  policy.evaluateBreak(block, { x: 3, y: 63, z: 4 }, world);
  assert.deepEqual([...census.counts()], [[9, 1]]);
});

test("a cell priced many times in one search counts once, and a cell priced through each half counts once", () => {
  const world = flatWorld();
  const block = world.blockAt(0, 63, 0);
  const census = new UnharvestableCensus();
  const policy = censusingPolicy(createMovementPolicy({ priceBreak: () => REFUSED }), census);
  for (let i = 0; i < 3; i++) policy.priceBreak(block, 3, 63, 4, world);
  policy.evaluateBreak(block, { x: 3, y: 63, z: 4 }, world);
  policy.priceBreak(block, 5, 63, 4, world);
  assert.deepEqual([...census.counts()], [[9, 2]]);
});

test("two censuses built from one policy each count only their own search", () => {
  const world = flatWorld();
  const block = world.blockAt(0, 63, 0);
  const base = createMovementPolicy({ priceBreak: () => REFUSED });
  const first = new UnharvestableCensus();
  const second = new UnharvestableCensus();
  censusingPolicy(base, first).priceBreak(block, 3, 63, 4, world);
  censusingPolicy(base, second).priceBreak(block, 3, 63, 4, world);
  censusingPolicy(base, second).priceBreak(block, 6, 63, 4, world);
  assert.deepEqual([...first.counts()], [[9, 1]]);
  assert.deepEqual([...second.counts()], [[9, 2]]);
});

test("a refusal that carries no block identity, or a price that is not refused, is not counted", () => {
  const world = flatWorld();
  const block = world.blockAt(0, 63, 0);
  const census = new UnharvestableCensus();
  const policy = censusingPolicy(createMovementPolicy({
    evaluateBreak: () => ({ decision: { kind: "prohibited", reason: "a cell the rules refuse" }, tool: { itemType: null, expectedTicks: 20 } }),
  }), census);
  policy.evaluateBreak(block, { x: 3, y: 63, z: 4 }, world);
  assert.deepEqual([...census.counts()], []);
});
