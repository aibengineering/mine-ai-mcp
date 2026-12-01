import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { structureWorld } from "../../test-support/structure-world.js";
import { packKey } from "../../navigation/index.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { beginBuildStructure, buildStructure } from "./build-structure.js";
import { parseBuildStructureRequest } from "./contract.js";
import { ownKeepRegion, regionKeep } from "./keep-region.js";

/** The house box of the plan: x 3..6, y 64..67, z -1..1, this bot's own. */
const house = (overrides: Partial<ProtectedRegion> = {}): ProtectedRegion => ({
  regionId: 7, dimension: "overworld", min: { x: 3, y: 64, z: -1 }, max: { x: 6, y: 67, z: 1 },
  owner: "TestBot", label: "house", heldBy: "TestBot", peer: false, ...overrides,
});
const none = { has: () => false };
const keysOf = (cells: [number, number, number][]) => new Set(cells.map(([x, y, z]) => packKey(x, y, z)));

test("the region keeps every cell of its box but the call's own cells and its scaffold", () => {
  const box = house();
  const kept = regionKeep(box, none, none);
  assert.equal(kept.has(packKey(4, 65, 0)), true, "inside, not own, not scaffold");
  for (const x of [3, 6]) for (const y of [64, 67]) for (const z of [-1, 1]) {
    assert.equal(kept.has(packKey(x, y, z)), true, `corner ${x},${y},${z}`);
  }
  // One step outside each face.
  for (const [x, y, z] of [[2, 65, 0], [7, 65, 0], [4, 63, 0], [4, 68, 0], [4, 65, -2], [4, 65, 2]] as const) {
    assert.equal(kept.has(packKey(x, y, z)), false, `outside ${x},${y},${z}`);
  }
  assert.equal(regionKeep(box, keysOf([[4, 65, 0]]), none).has(packKey(4, 65, 0)), false, "an own cell is the call's to work");
  assert.equal(regionKeep(box, none, keysOf([[4, 65, 0]])).has(packKey(4, 65, 0)), false, "scaffold stays diggable");
});

test("only this bot's own region of this dimension with that id is the box to keep", () => {
  assert.deepEqual(ownKeepRegion([house()], 7, "overworld", "TestBot"), house());
  assert.equal(ownKeepRegion([house({ peer: true })], 7, "overworld", "TestBot"), null);
  assert.equal(ownKeepRegion([house({ owner: "Tom" })], 7, "overworld", "TestBot"), null);
  assert.equal(ownKeepRegion([house({ dimension: "the_nether" })], 7, "overworld", "TestBot"), null);
  assert.equal(ownKeepRegion([house()], 8, "overworld", "TestBot"), null);
  assert.deepEqual(ownKeepRegion([house({ owner: "testbot" })], 7, "overworld", "TestBot"), house({ owner: "testbot" }));
});

test("keep_region must be a positive whole id", () => {
  const blocks = [{ x: 10, y: 64, z: 0, block_name: "cobblestone" }];
  assert.throws(() => parseBuildStructureRequest({ blocks, keep_region: 0 }));
  assert.throws(() => parseBuildStructureRequest({ blocks, keep_region: 1.5 }));
  assert.equal(parseBuildStructureRequest({ blocks, keep_region: 1 }).keepRegion, 1);
  assert.equal(parseBuildStructureRequest({ blocks }).keepRegion, undefined);
});

test("a keep_region the bot has no such region for is refused before any block, and the same cells without it build", async () => {
  const { bot, physics, placements } = structureWorld();
  setProtectedRegionsProvider(bot, () => [house()]);
  const blocks = [{ x: 10, y: 64, z: 0, block_name: "cobblestone" }];
  const refused = await buildStructure(bot, parseBuildStructureRequest({ blocks, keep_region: 8 }), {}, physics);
  assert.deepEqual(refused, {
    status: "failed",
    error: "[BUILD_KEEP_REGION] There is no protected region #8 of this bot in this dimension; protect the site first or leave keep_region out.",
    structure: null,
  });
  assert.deepEqual(placements, [], "no block placed");

  const next = await buildStructure(bot, parseBuildStructureRequest({ blocks }), {}, physics);
  assert.equal(next.status, "succeeded");
});

test("a state the block lacks is refused as unknown state, ahead of a missing keep_region", async () => {
  const { bot, physics, placements } = structureWorld();
  setProtectedRegionsProvider(bot, () => [house()]);
  const blocks = [{ x: 10, y: 64, z: 0, block_name: "spruce_stairs", half: "double" }];
  const refused = await buildStructure(bot, parseBuildStructureRequest({ blocks, keep_region: 8 }), {}, physics);
  assert.deepEqual(refused, { status: "failed", error: "[BUILD_UNKNOWN_STATE] spruce_stairs has no half double.", structure: null });
  assert.deepEqual(placements, [], "no block placed");
});

test("a cell in someone else's region is refused as before, ahead of the keep_region check", async () => {
  const { bot, physics, placements } = structureWorld();
  setProtectedRegionsProvider(bot, () => [house({ regionId: 3, owner: "Tom" })]);
  const request = parseBuildStructureRequest({ blocks: [{ x: 4, y: 64, z: 0, block_name: "cobblestone" }], keep_region: 3 });
  const refused = await buildStructure(bot, request, {}, physics);
  assert.equal(refused.status, "failed");
  assert.match(refused.status === "failed" ? refused.error : "", /^\[BUILD_PROTECTED_REGION\] 1 cell lies inside protected region #3/);
  assert.deepEqual(placements, []);
});

test("with its region named every route keeps what stands in the box, a leftover block too (C9), and without it only what it kept before", async () => {
  for (const keepRegion of [7, undefined]) {
    const { bot, physics, protectedSets, put } = structureWorld();
    setProtectedRegionsProvider(bot, () => [house()]);
    put(new Vec3(5, 64, 1), "dirt");
    const request = parseBuildStructureRequest({ blocks: [{ x: 10, y: 64, z: 0, block_name: "cobblestone" }], keep_region: keepRegion });
    assert.equal((await buildStructure(bot, request, {}, physics)).status, "succeeded");
    assert.ok(protectedSets.length > 0);
    const named = keepRegion !== undefined;
    for (const cells of protectedSets) {
      assert.equal(cells.has(packKey(4, 65, 0)), named, `inside the box, keep_region ${keepRegion}`);
      assert.equal(cells.has(packKey(5, 64, 1)), named, `the leftover dirt, keep_region ${keepRegion}`);
      assert.equal(cells.has(packKey(7, 65, 0)), false, `outside the box, keep_region ${keepRegion}`);
    }
  }
});

test("a cell the call asks for inside the box stays the call's to dig", async () => {
  const { bot, physics, protectedSets, put } = structureWorld();
  setProtectedRegionsProvider(bot, () => [house()]);
  put(new Vec3(4, 64, 0), "stone");
  const request = parseBuildStructureRequest({ blocks: [{ x: 4, y: 64, z: 0, block_name: "air" }], remove_wrong_blocks: true, keep_region: 7 });
  await buildStructure(bot, request, {}, physics);
  // The movements are the proof: the fake's in-place break ignores them, so the build's status proves nothing here.
  assert.ok(protectedSets.length > 0);
  assert.equal(protectedSets[0]!.has(packKey(4, 64, 0)), false);
});

test("scaffold inside the box stays diggable, an earlier attempt's and the takedown round's own pillar, while the rest of the box stays kept", async () => {
  const world = structureWorld();
  // Scaffold out of reach from where the build ends (beside 11,64,0), so the takedown round must route to it.
  setProtectedRegionsProvider(world.bot, () => [house({ max: { x: 21, y: 67, z: 2 } })]);
  const scaffold: [number, number, number][] = [[20, 65, 2], [20, 66, 2]];
  const pillar = { x: 19, y: 65, z: 1 };
  // The reflex that cut the first attempt.
  const first = new AbortController();
  const takedownSets: { has(key: number): boolean }[] = [];
  const placeAt = (options: { onPlacement?: (placed: { position: typeof pillar; stateId: number }) => void }, at: typeof pillar) => {
    world.put(new Vec3(at.x, at.y, at.z), "dirt");
    options.onPlacement?.({ position: at, stateId: world.harness.world.getBlockStateId(new Vec3(at.x, at.y, at.z)) });
  };
  let placed = false;
  let complete = false;
  let keptDuringRound: boolean | null = null;
  const run = beginBuildStructure(world.bot, parseBuildStructureRequest({
    blocks: [{ x: 10, y: 64, z: 0, block_name: "cobblestone" }, { x: 11, y: 64, z: 0, block_name: "cobblestone" }],
    keep_region: 7,
  }), {
    ...world.physics,
    route: async (options) => {
      if (!placed) {
        placed = true;
        for (const [x, y, z] of scaffold) placeAt(options, { x, y, z });
        first.abort(new Error("[FALL] reflex"));
      } else if (complete && keptDuringRound === null) {
        // The takedown round's own route pillars up inside the box to reach the scaffold.
        placeAt(options, pillar);
        keptDuringRound = takedownSets.at(-1)!.has(packKey(pillar.x, pillar.y, pillar.z));
      }
      return world.physics.route(options);
    },
    movements: (protectedCells) => {
      // The sets made once every request cell holds its block are the takedown rounds'.
      if (complete) takedownSets.push(protectedCells);
      return world.physics.movements(protectedCells);
    },
    place: async (placement) => {
      const result = await world.physics.place(placement);
      complete = ["10,64,0", "11,64,0"].every((at) => world.blocks.get(at)?.name === "cobblestone");
      return result;
    },
  }, () => {});
  await assert.rejects(run({ signal: first.signal }), /FALL/);
  const result = await run({ signal: new AbortController().signal });
  assert.equal(result.status, "succeeded");
  assert.equal(keptDuringRound, false, "the round's own pillar is diggable by the round's routes");
  assert.ok(takedownSets.length > 0, "the takedown round made its movements");
  for (const cells of takedownSets) {
    for (const [x, y, z] of scaffold) assert.equal(cells.has(packKey(x, y, z)), false, `scaffold ${x},${y},${z} diggable`);
    assert.equal(cells.has(packKey(5, 66, 0)), true, "the rest of the box stays kept");
  }
});
