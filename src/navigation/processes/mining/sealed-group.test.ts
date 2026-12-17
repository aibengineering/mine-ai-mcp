/** Sealed admission uses real registry blocks and the collection movement policy. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import { cellKey } from "../../../utils/index.js";
import { harvestToolsOf, toolClassOf } from "../../../world/block-kind.js";
import { liveBlockReader } from "../../mineflayer/world.js";
import { createMovements } from "../../runtime.js";
import type { WorldView } from "../../world/world.js";
import { SEALED_GROUP_LIMIT, sealedGroup, type Seal } from "./sealed-group.js";

const start = new Vec3(2, 64, 2);
const faces = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0),
  new Vec3(0, -1, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

/** A matching group with a closed stone boundary, including the corners of its cells. */
function enclosedCells(positions: readonly Vec3[], wall = "stone"): Record<string, string> {
  const cells: Record<string, string> = {};
  for (const position of positions) {
    for (let x = -1; x <= 1; x += 1) {
      for (let y = -1; y <= 1; y += 1) {
        for (let z = -1; z <= 1; z += 1) cells[cellKey(position.offset(x, y, z))] = wall;
      }
    }
  }
  for (const position of positions) cells[cellKey(position)] = "gravel";
  return cells;
}

/** Count world observations without replacing the fake's game answers. */
function sealedScene(cells = enclosedCells([start]), carried: Readonly<Record<string, number>> = { iron_sword: 1 }, matchName = "gravel") {
  const scene = createFakeBot({ version: "1.21.4", groundY: null, cells, carried });
  const read = liveBlockReader(scene.bot);
  let reads = 0;
  let matchesRead = 0;
  const world: WorldView = { blockAt: (x, y, z) => { reads += 1; return read(x, y, z); }, revision: 0, subscribe: () => () => {} };
  const movements = createMovements(scene.bot, { requireHarvestTool: true });
  const cache = new Map<string, Seal | null>();
  const scan = (position = start) => sealedGroup(scene.bot, movements, world, position, (block) => {
    matchesRead += 1;
    return block.name === matchName;
  }, cache);
  return { ...scene, movements, world, cache, scan, reads: () => reads + matchesRead };
}

test("gravel in a stone cube with only a sword records the missing harvest tool", () => {
  const scene = sealedScene();
  const tools = harvestToolsOf(scene.bot, "stone");
  assert.ok(tools.length > 0);
  assert.deepEqual(scene.scan(), {
    blocks: [{ name: "stone", cause: "unharvestable", toolClass: toolClassOf(scene.bot, "stone"), tools, faceCount: 6 }],
    toolClass: "pickaxe", tools,
  });
});

for (const face of ["pickaxe", "air", "dirt", "void"] as const) {
  test(`a ${face} face or carried tool prevents a seal`, () => {
    const cells = enclosedCells([start]);
    if (face !== "pickaxe") cells[cellKey(start.plus(faces[0]!))] = face;
    const scene = sealedScene(cells, face === "pickaxe" ? { iron_sword: 1, wooden_pickaxe: 1 } : { iron_sword: 1 });
    assert.equal(scene.scan(), null, face);
    assert.equal(scene.cache.get(cellKey(start)), null, face);
  });
}

test("every cell of an open or sealed group is cached and a cache hit reads no block", () => {
  for (const open of [false, true]) {
    const second = start.offset(1, 0, 0);
    const cells = enclosedCells([start, second]);
    if (open) cells[cellKey(start.offset(-1, 0, 0))] = "air";
    const scene = sealedScene(cells);
    const seal = scene.scan();
    if (open) assert.equal(seal, null);
    else assert.ok(seal);
    assert.ok(scene.cache.has(cellKey(second)));
    assert.equal(scene.cache.get(cellKey(second)), seal);
    const reads = scene.reads();
    assert.equal(scene.scan(second), seal);
    assert.equal(scene.reads(), reads);
  }
});

test("1024 matching cells can be sealed while a 1025-cell group remains unknown", () => {
  const positions = Array.from({ length: 1024 }, (_, i) => new Vec3(i % 16, 64 + Math.floor(i / 128), Math.floor(i / 16) % 8));
  assert.equal(SEALED_GROUP_LIMIT, positions.length);
  for (const extra of [false, true]) {
    const group = extra ? [...positions, new Vec3(16, 64, 0)] : positions;
    const scene = sealedScene(enclosedCells(group));
    const before = performance.now();
    const seal = scene.scan(positions[0]!);
    const elapsed = performance.now() - before;
    if (extra) assert.equal(seal, null);
    else {
      assert.ok(seal);
      assert.equal(scene.cache.size, 1024);
      for (const position of positions) assert.equal(scene.cache.get(cellKey(position)), seal);
      console.log(`sealed group 1024 cells: ${scene.reads()} block reads, ${elapsed.toFixed(2)} ms`);
    }
  }
});

test("bedrock refusals name the policy cause without claiming a missing tool", () => {
  for (const mixed of [false, true]) {
    const cells = enclosedCells([start], "bedrock");
    if (mixed) cells[cellKey(start.plus(faces[0]!))] = "stone";
    const scene = sealedScene(cells);
    const position = start.plus(faces[1]!);
    const observation = scene.world.blockAt(position.x, position.y, position.z);
    const decision = scene.movements.evaluateBreak(observation, position, scene.world).decision;
    assert.equal(decision.kind, "prohibited");
    if (decision.kind !== "prohibited") throw new Error("Bedrock must be prohibited");
    const seal = scene.scan();
    assert.ok(seal);
    assert.deepEqual(seal.blocks[0], { name: "bedrock", cause: decision.reason, toolClass: null, tools: [], faceCount: mixed ? 5 : 6 });
    assert.equal(seal.blocks.length, mixed ? 2 : 1);
    assert.equal(seal.toolClass, mixed ? "pickaxe" : null);
    assert.deepEqual(seal.tools, mixed ? harvestToolsOf(scene.bot, "stone") : []);
  }
});

test("the top-level harvest list belongs to the block met on most outer faces", () => {
  const cells = enclosedCells([start]);
  for (const face of faces.slice(0, 4)) cells[cellKey(start.plus(face))] = "iron_ore";
  const scene = sealedScene(cells);
  const seal = scene.scan();
  assert.ok(seal);
  assert.deepEqual(seal.blocks.map((block) => block.name), ["iron_ore", "stone"]);
  assert.deepEqual(seal.blocks.map((block) => block.faceCount), [4, 2]);
  assert.deepEqual(seal.tools, harvestToolsOf(scene.bot, "iron_ore"));
  assert.notDeepEqual(seal.tools, harvestToolsOf(scene.bot, "stone"));
});

test("a candidate of a group past the limit reuses the one flood's cache, not a new flood", () => {
  // A straight line of 1030 gravel cells: the flood from its end caches the first 1025 cells (offsets 0-1024).
  const line = Array.from({ length: 1030 }, (_, i) => start.offset(i, 0, 0));
  const scene = sealedScene(enclosedCells(line));
  assert.equal(scene.scan(line[0]!), null);
  const floodReads = scene.reads();
  assert.equal(scene.cache.get(cellKey(line[1024]!)), null);
  assert.equal(scene.cache.has(cellKey(line[1025]!)), false);
  const beforeAdjacent = scene.reads();
  assert.equal(scene.scan(line[1025]!), null);
  // Its start match, the +x neighbour's read and match, then the cached -x neighbour answers: no flood.
  assert.ok(scene.reads() - beforeAdjacent <= 3, `adjacent candidate read ${scene.reads() - beforeAdjacent}`);
  const beforeOuter = scene.reads();
  assert.equal(scene.scan(line[1027]!), null);
  assert.ok(scene.reads() - beforeOuter < floodReads / 10, `outer candidate read ${scene.reads() - beforeOuter} of ${floodReads}`);
});

test("1024 nearest candidates of a solid 24-cube cost under two floods", () => {
  const cells: Record<string, string> = {};
  const solid: Vec3[] = [];
  for (let x = 0; x < 24; x += 1) for (let y = 0; y < 24; y += 1) for (let z = 0; z < 24; z += 1) {
    const position = start.offset(x, y, z);
    cells[cellKey(position)] = "stone";
    solid.push(position);
  }
  const center = start.offset(12, 12, 12);
  const candidates = solid.sort((a, b) => a.distanceSquared(center) - b.distanceSquared(center)).slice(0, 1024);
  const scene = sealedScene(cells, { iron_sword: 1 }, "stone");
  for (const candidate of candidates) assert.equal(scene.scan(candidate), null);
  assert.ok(scene.reads() < 2 * 3327, `1024 candidates read ${scene.reads()} blocks`);
});
