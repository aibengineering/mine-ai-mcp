// Admission-region geometry, ordinary-water guards and the breadth-first compute bound.
import assert from "node:assert/strict";
import test from "node:test";
import { createMovementPolicy } from "../movements/policy.js";
import { MemoryWorld } from "../world/memory-world.js";
import { waterOccupancy } from "../world/water.js";
import { packKey } from "../world/world.js";
import { pouredColumn } from "./fixtures/poured-column.js";
import { startWaterRegion, startsDiving } from "./start-water.js";

const POLICY = createMovementPolicy({ allowPlacing: false });

test("the poured column region contains its unavailable side and falling cells only", () => {
  const world = pouredColumn();
  const region = startWaterRegion(world, POLICY, { x: 0, y: 67, z: 0 });
  for (const [x, y, z] of [
    [-1,67,0], [1,67,0], [0,67,-1], [0,67,1], [0,66,0], [0,65,0],
    [-1,66,0], [1,66,0], [0,66,-1], [0,66,1], [-1,65,0], [1,65,0], [0,65,-1], [0,65,1],
  ] as const) assert.ok(region.has(packKey(x, y, z)), `missing ${x},${y},${z}`);
  assert.ok(!region.has(packKey(0, 67, 0)), "the source is an ordinary surface node");
  for (let x = -5; x <= 6; x++)
    for (let y = 55; y <= 72; y++)
      for (let z = -6; z <= 6; z++)
        if (waterOccupancy(world.blockAt.bind(world), x, y, z) !== "unavailable")
          assert.ok(!region.has(packKey(x, y, z)), `ordinary water ${x},${y},${z}`);
});

/** A 3x3 free water column, bounded by unloaded cells; no invented physical movement. */
function column(depth: number, source = false): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -1; x <= 1; x++)
    for (let z = -1; z <= 1; z++)
      for (let y = 0; y <= depth; y++)
        world.load({ x, y, z }, y === depth ? { stateId: 0 } : {
          stateId: source ? 2 : 10,
          traits: { empty: true, liquid: "water", liquidSource: source, safeToBreak: false },
        });
  return world;
}

test("an open still pool has no region at its surface or floor", () => {
  const world = column(4, true);
  for (let x = -1; x <= 1; x++)
    for (let z = -1; z <= 1; z++) world.load({ x, y: -1, z }, { stateId: 1 });
  for (const y of [0, 3]) assert.equal(startWaterRegion(world, POLICY, { x: 0, y, z: 0 }).size, 0);
});

test("dry roots, unloaded roots and disabled swimming have no region", () => {
  const world = pouredColumn();
  assert.equal(startWaterRegion(world, POLICY, { x: 6, y: 67, z: 0 }).size, 0);
  assert.equal(startWaterRegion(world, POLICY, { x: 100, y: 67, z: 0 }).size, 0);
  assert.equal(startWaterRegion(world, createMovementPolicy({ allowSwimming: false }), { x: 0, y: 67, z: 0 }).size, 0);
});

test("a search is a dive only when its policy carries a dive admission and its start cell is water", () => {
  // The dive session puts the admission on every request once the air is known (`diving.ts`), a dry walk included.
  const pool = column(4, true);
  const diving = createMovementPolicy({ allowPlacing: false, dive: { origin: { x: 0, y: 1, z: 0 }, airTicks: 300 } });
  assert.equal(startsDiving(pool, diving, { x: 0, y: 1, z: 0 }), true, "admission, start in water");
  assert.equal(startsDiving(pool, POLICY, { x: 0, y: 1, z: 0 }), false, "no admission: a walk that happens to start in water");
  assert.equal(startsDiving(pool, diving, { x: 0, y: 4, z: 0 }), false, "admission, start on dry ground (the cell above the water)");
  assert.equal(startsDiving(pool, diving, { x: 9, y: 1, z: 9 }), false, "admission, start cell unloaded");
});

test("504 unavailable cells fit, 513 stop at 512 nearest first", () => {
  assert.equal(startWaterRegion(column(56), POLICY, { x: 0, y: 55, z: 0 }).size, 504);
  const region = startWaterRegion(column(57), POLICY, { x: 0, y: 56, z: 0 });
  assert.equal(region.size, 512);
  assert.ok(region.has(packKey(0, 56, 0)), "retain the root before remote cells");
  assert.ok(region.has(packKey(0, 55, 0)), "retain the nearest cells before remote cells");
  for (let x = -1; x <= 1; x++)
    for (let z = -1; z <= 1; z++)
      for (let y = 0; y <= 56; y++)
        if (Math.abs(x) + 56 - y + Math.abs(z) <= 57)
          assert.ok(region.has(packKey(x, y, z)), `near cell ${x},${y},${z} displaced by a farther cell`);
});
