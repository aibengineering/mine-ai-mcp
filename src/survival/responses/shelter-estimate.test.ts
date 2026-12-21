// The shell estimate: the pure read of the hide's shell that the hostile reflex asks before it starts a hide (D1).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, type FakeCell } from "../../test-support/fake-bot/index.js";
import { SEALED_BOX } from "../../test-support/shelter-shell.js";
import { type ProtectedRegion, setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { shelterShell } from "./shelter-cells.js";
import { estimateShelter, type ShelterEstimate } from "./shelter-estimate.js";

const ON = { dig: true, place: true };
const STONE_CELL = new Vec3(0, 63, 0);

/** A bot standing at (0.5, 64, 0.5); the fake's default ground is stone at and below y 63. */
function botWith(options: { cells?: Record<string, FakeCell>; groundY?: number | null; carried?: Record<string, number>; position?: Vec3 } = {}) {
  return createFakeBot({ position: options.position ?? new Vec3(0.5, 64, 0.5), ...options }).bot;
}

/** The fields a case asserts; `digTicks` is checked where a case states it. */
function summary(estimate: ShelterEstimate) {
  const { path, capBlocks, shaftCells, closes, why } = estimate;
  return { path, capBlocks, shaftCells, closes, why };
}

/** One stone cell dug with an empty hand, in server ticks: `ceil(digTime / 50)`, the price the estimate charges. */
function handStoneTicks(bot: ReturnType<typeof botWith>): number {
  return Math.ceil(bot.digTime(bot.blockAt(STONE_CELL)!) / 50);
}

const STONE_DROPS_NOTHING = "no block to cap a shelter, and stone drops nothing without a pickaxe";

test("stone four layers under the feet, no items: a three-cell shaft that closes on nothing", () => {
  const bot = botWith();
  const estimate = estimateShelter(bot, ON);
  assert.deepEqual(summary(estimate), {
    path: "shaft", capBlocks: 0, shaftCells: 3, closes: false, why: STONE_DROPS_NOTHING,
  });
  assert.equal(estimate.digTicks, 3 * handStoneTicks(bot), "three cells, each ceil(hand digTime / 50)");
});

test("stone four layers with a wooden pickaxe and no blocks: the cobblestone drops cap the shaft", () => {
  const estimate = estimateShelter(botWith({ carried: { wooden_pickaxe: 1 } }), ON);
  assert.deepEqual(summary(estimate), { path: "shaft", capBlocks: 0, shaftCells: 3, closes: true, why: null });
});

// One and nine cobblestone are both under WALL_IN_BLOCKS: the shaft, closed, with those blocks as the cap.
for (const count of [1, 9]) {
  test(`${count} cobblestone under a hand-stone shaft: the shaft closes with them as the cap`, () => {
    assert.deepEqual(summary(estimateShelter(botWith({ carried: { cobblestone: count } }), ON)),
      { path: "shaft", capBlocks: count, shaftCells: 3, closes: true, why: null });
  });
}

test("ten cobblestone walls in: the ring, closed, with no shaft cells", () => {
  const estimate = estimateShelter(botWith({ carried: { cobblestone: 10 } }), ON);
  assert.deepEqual(summary(estimate), { path: "ring", capBlocks: 10, shaftCells: 0, closes: true, why: null });
  assert.equal(estimate.digTicks, null);
});

test("stone two layers over air: one shaft cell, the cap has no ground to rest on, the hide does not close", () => {
  const estimate = estimateShelter(botWith({ groundY: null, cells: { "0,63,0": "stone", "0,62,0": "stone" }, carried: { cobblestone: 5 } }), ON);
  assert.deepEqual(summary(estimate), {
    path: "shaft", capBlocks: 5, shaftCells: 1, closes: false, why: "the ground under the bot cannot be dug deep enough",
  });
});

test("stone three layers over air: two shaft cells, no solid side at the cap, the hide does not close", () => {
  const estimate = estimateShelter(botWith({ groundY: null, cells: { "0,63,0": "stone", "0,62,0": "stone", "0,61,0": "stone" }, carried: { cobblestone: 5 } }), ON);
  assert.deepEqual(summary(estimate), {
    path: "shaft", capBlocks: 5, shaftCells: 2, closes: false, why: "the ground under the bot cannot be dug deep enough",
  });
});

test("stone four layers over air: three shaft cells, the cap rests on the stone beside it, the hide closes", () => {
  // A stone top at y 63 around the column (the cap's sides), the shaft column under it down to y 60.
  const top = Object.fromEntries([[-1, 0], [0, -1], [0, 0], [0, 1], [1, 0]].map(([x, z]) => [`${x},63,${z}`, "stone" as FakeCell]));
  const column = Object.fromEntries([62, 61, 60].map((y) => [`0,${y},0`, "stone" as FakeCell]));
  const estimate = estimateShelter(botWith({ groundY: null, cells: { ...top, ...column }, carried: { cobblestone: 5 } }), ON);
  assert.deepEqual(summary(estimate), { path: "shaft", capBlocks: 5, shaftCells: 3, closes: true, why: null });
});

test("bedrock under the bot: no shaft cell, the ring with five blocks is too few for its ten cells", () => {
  const estimate = estimateShelter(botWith({ groundY: null, cells: { "0,63,0": "bedrock" }, carried: { cobblestone: 5 } }), ON);
  assert.deepEqual(summary(estimate), {
    path: "ring", capBlocks: 5, shaftCells: 0, closes: false, why: "too few blocks to wall in here (5 of 10)",
  });
  assert.equal(estimate.digTicks, null);
});

test("already enclosed by a closed cobblestone box: the enclosed path, closed, with no items", () => {
  const estimate = estimateShelter(botWith({ cells: SEALED_BOX }), ON);
  assert.deepEqual(summary(estimate), { path: "enclosed", capBlocks: 0, shaftCells: 0, closes: true, why: null });
});

test("dirt four deep and no items: the dirt drops cap the shaft", () => {
  const cells: Record<string, FakeCell> = { "0,63,0": "dirt", "0,62,0": "dirt", "0,61,0": "dirt", "0,60,0": "dirt" };
  assert.deepEqual(summary(estimateShelter(botWith({ cells }), ON)),
    { path: "shaft", capBlocks: 0, shaftCells: 3, closes: true, why: null });
});

test("the terrain's dig and place switches: no dig means no shaft, no place means no close, each with its reason", () => {
  assert.deepEqual(summary(estimateShelter(botWith({ carried: { cobblestone: 5 } }), { dig: false, place: true })),
    { path: "ring", capBlocks: 5, shaftCells: 0, closes: false, why: "too few blocks to wall in here (5 of 10)" });
  assert.deepEqual(summary(estimateShelter(botWith({ carried: { cobblestone: 16 } }), { dig: true, place: false })),
    { path: "ring", capBlocks: 16, shaftCells: 0, closes: false, why: "placing blocks is not permitted" });
});

test("a foreign protected region over the second shaft cell stops the shaft after one cell", () => {
  const bot = botWith({ carried: { cobblestone: 5 } });
  const region: ProtectedRegion = {
    regionId: 4, dimension: "overworld", owner: "Tom", label: "Tom's cellar", heldBy: "TestBot", peer: false,
    min: { x: -1, y: 58, z: -1 }, max: { x: 1, y: 62, z: 1 },
  };
  setProtectedRegionsProvider(bot, () => [region]);
  assert.deepEqual(summary(estimateShelter(bot, ON)), {
    path: "shaft", capBlocks: 5, shaftCells: 1, closes: false, why: "the ground under the bot cannot be dug deep enough",
  });
});

test("a foreign region over the third shaft cell fails the hide, even with a solid side at the cap", () => {
  // The construction fails the whole hide at the region (shelter-construction.ts foreignRegionShaftFailure): no cap, no ring.
  const bot = botWith({ cells: { "1,64,0": "stone" }, carried: { cobblestone: 5 } });
  setProtectedRegionsProvider(bot, () => [{
    regionId: 4, dimension: "overworld", owner: "Tom", label: "Tom's cellar", heldBy: "TestBot", peer: false,
    min: { x: -1, y: 58, z: -1 }, max: { x: 1, y: 61, z: 1 },
  }]);
  assert.deepEqual(summary(estimateShelter(bot, ON)), {
    path: "shaft", capBlocks: 5, shaftCells: 2, closes: false, why: "the ground under the bot cannot be dug deep enough",
  });
});

test("a foreign region over the first shaft cell fails the hide, even when the ring would close", () => {
  // Six of the ring's shell cells are stone, so five cobblestone would close the ring; the region at cell 1 stops the hide first.
  const shell = shelterShell(new Vec3(0, 64, 0)).slice(0, 6);
  const cells = Object.fromEntries(shell.map((cell) => [`${cell.x},${cell.y},${cell.z}`, "stone" as FakeCell]));
  const bot = botWith({ cells, carried: { cobblestone: 5 } });
  setProtectedRegionsProvider(bot, () => [{
    regionId: 5, dimension: "overworld", owner: "Tom", label: "Tom's cellar", heldBy: "TestBot", peer: false,
    min: { x: -1, y: 63, z: -1 }, max: { x: 1, y: 63, z: 1 },
  }]);
  assert.deepEqual(summary(estimateShelter(bot, ON)), {
    path: "shaft", capBlocks: 5, shaftCells: 0, closes: false, why: "the ground under the bot cannot be dug deep enough",
  });
});

test("a body in the air is priced grounded and dry, as on the stone floor", () => {
  const grounded = botWith();
  const airborne = botWith();
  airborne.entity.onGround = false;
  assert.equal(estimateShelter(airborne, ON).digTicks, estimateShelter(grounded, ON).digTicks);
});

test("the estimate is a read: the world and the inventory stay as they were", () => {
  const bot = botWith({ carried: { cobblestone: 5, wooden_pickaxe: 1 } });
  const snapshot = () => ({ stone: bot.blockAt(STONE_CELL)?.name, items: bot.inventory.items().map((item) => `${item.name}:${item.count}`) });
  const before = snapshot();
  estimateShelter(bot, ON);
  assert.deepEqual(snapshot(), before);
});

test("the estimate's cost: p95 of 1000 calls on the four-layer stone shaft, printed for the facts file", () => {
  const bot = botWith();
  const samples: number[] = [];
  for (let call = 0; call < 1000; call += 1) {
    const started = performance.now();
    estimateShelter(bot, ON);
    samples.push(performance.now() - started);
  }
  samples.sort((left, right) => left - right);
  const p95 = samples[Math.floor(samples.length * 0.95)]!;
  console.log(`shelter estimate p95 ${p95.toFixed(3)} ms over ${samples.length} calls`);
  assert.ok(Number.isFinite(p95));
});
