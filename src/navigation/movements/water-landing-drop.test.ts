import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { loadNamedBlock } from "../../test-support/layered-world.js";
import { MemoryWorld } from "../world/memory-world.js";
import { createMovementCatalogue } from "./catalogue.js";
import { createMovementPolicy } from "./policy.js";
import { WELL_FED, planningStart } from "../../test-support/navigation.js";

const SOLID = { stateId: 1 } as const;
const AIR = { stateId: 0 } as const;
const WATER = {
  stateId: 10,
  collisionShapes: [],
  traits: { empty: true, liquid: "water" as const, liquidSource: true, safeToBreak: false },
};

const FLOWING_WATER = { ...WATER, traits: { ...WATER.traits, liquidSource: false } };

/**
 * A pillar top at `top` with a pool east of it: `depth` water blocks over a stone floor at y 0, air above.
 * `water` is the block the pool is made of (source water by default).
 */
function pillarOverPool(top: number, depth: number, water: typeof WATER = WATER): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -2; x <= 3; x += 1)
    for (let z = -2; z <= 2; z += 1)
      for (let y = 0; y <= top + 3; y += 1) {
        const pillar = x === 0 && z === 0 && y <= top - 1;
        const pool = x >= 1 && y >= 1 && y <= depth;
        world.load({ x, y, z }, y === 0 || pillar ? SOLID : pool ? water : AIR);
      }
  return world;
}

function dropsEast(
  world: MemoryWorld,
  top: number,
  reach: { maximumBucketDrop?: number } = {},
): Array<{ y: number; kind: string }> {
  return createMovementCatalogue()
    .generate(
      planningStart({ x: 0, y: top, z: 0 }),
      { world, policy: createMovementPolicy({ allowDigging: false, allowPlacing: false, ...reach }), player: WELL_FED },
      { submergedAtEyes: false, onGround: true, aquaAffinity: false, effects: {} },
    )
    .toArray()
    .filter((m) => m.to.x === 1 && m.to.z === 0 && (m.step.kind === "drop" || m.step.kind === "bucket_drop"))
    .map((m) => ({ y: m.to.y, kind: m.step.kind }));
}

test("unarmed landing steps match the serialized pre-change fixtures", () => {
  // Captured at a15eacd1: ordinary dry, bucket, and deep source-water landings.
  const fixtures = [
    [4, 0, 0, '{"id":"0,4,0>1,1,0:drop:overlay:0","kind":"drop","from":{"x":0,"y":4,"z":0},"to":{"x":1,"y":1,"z":0},"validArrivals":[{"x":1,"y":1,"z":0},{"x":2,"y":1,"z":0}],"preconditions":[{"position":{"x":1,"y":4,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":5,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":1,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":2,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":0,"z":0},"expected":{"description":"state 1"}}],"operations":[{"kind":"move","movement":"drop","target":{"x":1.5,"y":1,"z":0.5}}],"effects":[],"cost":{"expectedTicks":6,"breakPenalty":0,"placementPenalty":0,"hazardPenalty":3,"total":9}}'],
    [7, 0, 80, '{"id":"0,7,0>1,1,0:bucket_drop:overlay:0","kind":"bucket_drop","from":{"x":0,"y":7,"z":0},"to":{"x":1,"y":1,"z":0},"validArrivals":[{"x":1,"y":1,"z":0},{"x":2,"y":1,"z":0}],"preconditions":[{"position":{"x":1,"y":7,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":8,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":1,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":2,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":0,"z":0},"expected":{"description":"state 1"}}],"operations":[{"kind":"move","movement":"bucket_drop","target":{"x":1.5,"y":1,"z":0.5}}],"effects":[],"cost":{"expectedTicks":46,"breakPenalty":0,"placementPenalty":0,"hazardPenalty":46,"total":92}}'],
    [30, 3, 0, '{"id":"0,30,0>1,3,0:drop:overlay:0","kind":"drop","from":{"x":0,"y":30,"z":0},"to":{"x":1,"y":3,"z":0},"validArrivals":[{"x":1,"y":3,"z":0}],"preconditions":[{"position":{"x":1,"y":30,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":31,"z":0},"expected":{"description":"state 0"}},{"position":{"x":1,"y":3,"z":0},"expected":{"description":"state 10"}},{"position":{"x":1,"y":4,"z":0},"expected":{"description":"state 0"}}],"operations":[{"kind":"move","movement":"drop","target":{"x":1.5,"y":3,"z":0.5}}],"effects":[],"cost":{"expectedTicks":6,"breakPenalty":0,"placementPenalty":0,"hazardPenalty":54,"total":60}}'],
  ] as const;
  for (const [top, depth, maximumBucketDrop, expected] of fixtures) {
    const world = pillarOverPool(top, depth);
    const rows = createMovementCatalogue().generate(planningStart({ x: 0, y: top, z: 0 }), {
      world, player: WELL_FED, policy: createMovementPolicy({ allowDigging: false, allowPlacing: false, maximumBucketDrop }),
    }, { submergedAtEyes: false, onGround: true, aquaAffinity: false, effects: {} }).toArray();
    assert.equal(JSON.stringify(rows.find((m) => m.to.x === 1 && m.to.z === 0)?.step), expected);
  }
});

test("a 25-block fall into three-deep water is planned, landing in the water", () => {
  assert.deepEqual(dropsEast(pillarOverPool(30, 3), 30), [{ y: 3, kind: "drop" }]);
  const refusals: Array<{ landing: { x: number; z: number } }> = [];
  const movements = createMovementCatalogue().generate(planningStart({ x: 0, y: 30, z: 0 }), {
    world: pillarOverPool(30, 3), player: WELL_FED,
    policy: createMovementPolicy({ allowDigging: false, allowPlacing: false, hurtingDrop: { budget: 2, rule: { safe: 3, multiplier: 1 } } }),
    refusedDrop: (drop) => refusals.push(drop),
  }, { submergedAtEyes: false, onGround: true, aquaAffinity: false, effects: {} }).toArray();
  const water = movements.find((movement) => movement.to.x === 1 && movement.to.y === 3 && movement.to.z === 0);
  assert.equal(water?.step.hurtingDrop, undefined);
  assert.equal(water?.step.cost.hazardPenalty, 54);
  assert.equal(refusals.some((drop) => drop.landing.x === 1 && drop.landing.z === 0), false);
});

test("a fall into one-deep water is refused", () => {
  assert.deepEqual(dropsEast(pillarOverPool(30, 1), 30), []);
});

test("a dry fall of five is still refused", () => {
  assert.deepEqual(dropsEast(pillarOverPool(6, 0), 6), []);
});

// A fall past maximumDrop only cancels its damage in source water: flowing water is not a block the fall lands in
// (spec 2026-11-07-p4-06b D6, cause 6).
test("a fall past maximumDrop into flowing water is not offered", () => {
  assert.deepEqual(dropsEast(pillarOverPool(30, 2, FLOWING_WATER), 30), []);
});

test("a fall past maximumDrop into 2 cells of source water is offered", () => {
  assert.deepEqual(dropsEast(pillarOverPool(12, 2), 12), [{ y: 2, kind: "drop" }]);
});

// The same rule inside the dry-reach loop, which a bucket reach (maximumBucketDrop) lengthens past maximumDrop (3):
// 10 up is a fall of 8, so the flowing landing is refused and, as a liquid, is no bucket landing either.
test("with a bucket reach, a fall past maximumDrop into flowing water is not offered, into source water it is", () => {
  const reach = { maximumBucketDrop: 80 };
  assert.deepEqual(dropsEast(pillarOverPool(10, 2, FLOWING_WATER), 10, reach), []);
  assert.deepEqual(dropsEast(pillarOverPool(10, 2), 10, reach), [{ y: 2, kind: "drop" }]);
});

test("a drop within the dry reach into 2-deep flowing water is still offered", () => {
  assert.deepEqual(dropsEast(pillarOverPool(4, 2, FLOWING_WATER), 4), [{ y: 2, kind: "drop" }]);
});

const { bot: registryBot } = createFakeBot();

/** As {@link pillarOverPool}, the pool filled with kelp: kelp plant cells topped by a kelp cell, on the stone floor. */
function pillarOverKelpPool(top: number, depth: number): MemoryWorld {
  const world = pillarOverPool(top, 0);
  for (let x = 1; x <= 3; x += 1)
    for (let z = -2; z <= 2; z += 1)
      for (let y = 1; y <= depth; y += 1) loadNamedBlock(world, registryBot, { x, y, z }, y === depth ? "kelp" : "kelp_plant");
  return world;
}

test("a perch over a kelp-filled pool plans a water landing in the kelp, not a fall to the seabed", () => {
  assert.deepEqual(dropsEast(pillarOverKelpPool(30, 3), 30), [{ y: 3, kind: "drop" }]);
});
