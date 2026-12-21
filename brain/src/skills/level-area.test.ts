// Tests of level_area over a zone bigger than one leveling tile: the tiles, one tile a step, the zone held while it works.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { levelTiles, type Zone } from "../building/terrain.ts";
import type { StepRecord } from "../mind.ts";
import { runStep } from "../skills.ts";
import { loopVerdict, type LoopState } from "../step-loop-rules.ts";
import { FakeRuntime } from "../testing.ts";
import { levelBlockers, levelZone, type LevelCounts } from "./level-zone.ts";
import { applyBuilds, builds, contextFor, levelingWorld, refusedBuild } from "./skill-fixtures.test.ts";

/** Radius 16 around Tom: x and z -16..16, four tiles (x -16..0 and 1..16, z the same); the bot stands in the tile x -16..0, z -16..0. */
const AROUND_TOM = stepSchema.parse({ skill: "level_area", around: "Tom", radius: 16 });

const levelingAreas = (runtime: FakeRuntime) => runtime.areas.filter((area) => area.label.startsWith("leveling "));
const detailOf = (result: { readonly status: string; readonly detail?: string }) => ("detail" in result ? result.detail : undefined);

test("levelTiles cuts a zone into near-equal tiles of at most 32 a side, z-major then x", () => {
  assert.deepEqual(levelTiles({ minX: 0, maxX: 31, minZ: 0, maxZ: 31 }), [{ minX: 0, maxX: 31, minZ: 0, maxZ: 31 }]);
  assert.deepEqual(levelTiles({ minX: 0, maxX: 32, minZ: 0, maxZ: 4 }), [{ minX: 0, maxX: 16, minZ: 0, maxZ: 4 }, { minX: 17, maxX: 32, minZ: 0, maxZ: 4 }]);
  assert.deepEqual(levelTiles({ minX: 0, maxX: 63, minZ: 0, maxZ: 63 }), [
    { minX: 0, maxX: 31, minZ: 0, maxZ: 31 },
    { minX: 32, maxX: 63, minZ: 0, maxZ: 31 },
    { minX: 0, maxX: 31, minZ: 32, maxZ: 63 },
    { minX: 32, maxX: 63, minZ: 32, maxZ: 63 },
  ]);
  assert.deepEqual(levelTiles({ minX: -5, maxX: 34, minZ: 7, maxZ: 7 }), [{ minX: -5, maxX: 14, minZ: 7, maxZ: 7 }, { minX: 15, maxX: 34, minZ: 7, maxZ: 7 }]);
});

test("level_area takes a zone up to 64 by 64 and refuses a wider one", async () => {
  const runtime = levelingWorld();
  const widest = await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 63, z2: 63, y: 64 }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(widest, { status: "done", detail: "the whole 64x64 (x 0..63, z 0..63) at y 64 zone is level" });
  // The width side is level-zone.test.ts's "65 by 4".
  const deeper = await runStep(stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2: 63, z2: 64, y: 64 }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(deeper, { status: "failed", detail: "the zone is 64 by 65: at most 64 by 64 at a time" });
});

test("level_area between markers 64 apart finds all four from inside the zone, never a strip between two of them", async () => {
  const runtime = levelingWorld();
  // She stands by one edge: the far corners are 66 away, past the old 48-block reach (review of T4, 2026-12-01).
  for (const [x, z] of [[-31, -5], [32, -5], [-31, 58], [32, 58]] as const) runtime.world.set(`${x},64,${z}`, "gold_block");
  runtime.world.set("0,64,30", "dirt");
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.match(detailOf(result) ?? "", /^leveled tile \d of 4 \(x -31\.\.0, z 27\.\.58\) of 64x64 \(x -31\.\.32, z -5\.\.58\) at y 64: dug 1, filled 0; /u);
});

test("level_area names a one-tile zone by its corners in its result", async () => {
  const runtime = levelingWorld();
  // A ground top of 72 puts the walking level at 73, where nothing needs moving.
  runtime.groundTop = 72;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 21.5, y: 73, z: -49.5 } };
  runtime.world.set("21,74,-50", "dirt");
  const oneTile = await runStep(stepSchema.parse({ skill: "level_area", x1: 20, z1: -50, x2: 22, z2: -49, y: 73 }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(oneTile, { status: "done", detail: "leveled 3x2 (x 20..22, z -50..-49) at y 73: dug 1, filled 0" });
});

test("level_area refuses markers that are not only the corners: five of the kind within reach, and no block moves", async () => {
  // Each row: five blocks of one kind within 91 of the bot (0.5, 64, 0.5), the five positions they list.
  const refusals = [
    { block: "gold_block", spots: [[5, 5], [10, -3], [-20, 8], [30, 30], [-40, -20]], listed: ["5 64 5", "10 64 -3", "-20 64 8", "30 64 30", "-40 64 -20"] },
    { block: "cobblestone", spots: [[-10, -10], [10, -10], [-10, 10], [10, 10], [30, 0]], listed: ["-10 64 -10", "10 64 -10", "-10 64 10", "10 64 10", "30 64 0"] },
    { block: "gold_block", spots: [[-31, -5], [32, -5], [-31, 58], [32, 58], [0, 30]], listed: ["-31 64 -5", "32 64 -5", "-31 64 58", "32 64 58", "0 64 30"] },
  ];
  for (const row of refusals) {
    const runtime = levelingWorld();
    for (const [x, z] of row.spots) runtime.world.set(`${x},64,${z}`, row.block);
    const result = await runStep(stepSchema.parse({ skill: "level_area", markers: row.block }), contextFor(runtime, { areas: [] }));
    assert.equal(result.status, "failed", row.block);
    assertMarkerRefusal(detailOf(result) ?? "", row.block, row.listed);
    assert.deepEqual(builds(runtime), [], `${row.block}: no block moves`);
  }
});

test("level_area with four gold corners and a fifth gold block beyond the reach still levels the zone", async () => {
  const runtime = levelingWorld();
  for (const [x, z] of [[-31, -5], [32, -5], [-31, 58], [32, 58], [100, 100]] as const) runtime.world.set(`${x},64,${z}`, "gold_block");
  runtime.world.set("0,64,30", "dirt");
  const result = await runStep(stepSchema.parse({ skill: "level_area", markers: "gold_block" }), contextFor(runtime, { areas: [] }));
  assert.match(detailOf(result) ?? "", /^leveled tile \d of 4 \(x -31\.\.0, z 27\.\.58\) of 64x64 \(x -31\.\.32, z -5\.\.58\) at y 64: dug 1, filled 0; /u);
});

test("level_area levels the nearest tile that moves blocks each step, and says so until the whole zone is level", async () => {
  const runtime = levelingWorld();
  runtime.world.set("-10,64,-10", "dirt");
  runtime.world.set("10,64,10", "dirt");
  const first = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled tile 1 of 4 (x -16..0, z -16..0) of 33x33 (x -16..16, z -16..16) at y 64: dug 1, filled 0; 1 of 4 tiles checked: the others may still need leveling: send the same level_area step again until it says the whole zone is level", goesOn: "tile -16,-16" });
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks), [{ x: -10, y: 64, z: -10, block_name: "air" }], "the nearest tile only");
  applyBuilds(runtime);
  const second = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(second, { status: "done", detail: "leveled tile 4 of 4 (x 1..16, z 1..16) of 33x33 (x -16..16, z -16..16) at y 64: dug 1, filled 0; the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level" });
  applyBuilds(runtime);
  // The new end state: the same step again finds nothing left to do.
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(runtime, { areas: [] })), { status: "done", detail: "the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level" });
  assert.deepEqual(levelingAreas(runtime), [], "the zone and every tile margin given back");
});

test("level_area refuses a zone another owner's area reaches into before any tile moves a block", async () => {
  const runtime = levelingWorld();
  runtime.world.set("-10,64,-10", "dirt");
  runtime.areas = [{ regionId: 9, label: "Steve's garden", owner: "Steve", min: { x: 12, y: 60, z: 12 }, max: { x: 16, y: 72, z: 16 } }];
  const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "failed", detail: "33x33 (x -16..16, z -16..16) at y 64 overlaps protected area #9 'Steve's garden' (owned by Steve): choose another zone clear of it" });
  const asked = await runStep(AROUND_TOM, contextFor(runtime, { areas: [], requester: "Tom" }));
  assert.deepEqual(asked, { status: "failed", detail: "33x33 (x -16..16, z -16..16) at y 64 overlaps protected area #9 'Steve's garden' (owned by Steve): choose another zone clear of it, or give the order up saying why: Tom hears your reason" }, "the asker is named when there is one (plan 2026-12-10-order-completion T5a)");
  assert.deepEqual(builds(runtime), []);
});

test("level_area between markers keeps the markers in every tile, nearest tile first", async () => {
  const runtime = levelingWorld();
  // A 40 x 10 zone x -39..0, z 0..9: tiles x -39..-20 and -19..0; the bot stands in the second one.
  for (const [x, z] of [[-39, 0], [0, 0], [-39, 9], [0, 9]] as const) runtime.world.set(`${x},64,${z}`, "gold_block");
  runtime.world.set("-30,64,5", "dirt");
  runtime.world.set("-10,64,5", "dirt");
  const markers = new Set(["-39,64,0", "0,64,0", "-39,64,9", "0,64,9"]);
  const step = stepSchema.parse({ skill: "level_area", markers: "gold_block" });
  const first = await runStep(step, contextFor(runtime, { areas: [] }));
  assert.match(detailOf(first) ?? "", /^leveled tile 1 of 2 \(x -19\.\.0, z 0\.\.9\) of 40x10 \(x -39\.\.0, z 0\.\.9\) at y 64: dug 1, filled 0; 1 of 2 tiles checked: /u);
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks), [{ x: -10, y: 64, z: 5, block_name: "air" }]);
  applyBuilds(runtime);
  const second = await runStep(step, contextFor(runtime, { areas: [] }));
  assert.deepEqual(second, { status: "done", detail: "leveled tile 2 of 2 (x -39..-20, z 0..9) of 40x10 (x -39..0, z 0..9) at y 64: dug 1, filled 0; the whole 40x10 (x -39..0, z 0..9) at y 64 zone is level" });
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks).filter((cell) => markers.has(`${cell.x},${cell.y},${cell.z}`)), [], "no marker cell is ever sent");
});

/** A marker refusal: the kind, the five positions it lists (any order), and the fixed hint. */
function assertMarkerRefusal(detail: string, block: string, listed: string[]): void {
  const head = `found more than 4 ${block} within 91 blocks, the nearest at `;
  const tail = `: markers must be the only blocks of their kind around the zone; if 4 of these are the corners, or the order gave corners, use "x1","z1","x2","z2" with "y"`;
  assert.ok(detail.startsWith(head) && detail.endsWith(tail), detail);
  assert.deepEqual(detail.slice(head.length, detail.length - tail.length).split(", ").sort(), [...listed].sort(), detail);
}

/** Dirt over the box of cells (inclusive), `layers` high from the level 64. */
function pileDirt(runtime: FakeRuntime, zone: Zone, layers: number): void {
  for (let x = zone.minX; x <= zone.maxX; x += 1) for (let z = zone.minZ; z <= zone.maxZ; z += 1) {
    for (let y = 64; y < 64 + layers; y += 1) runtime.world.set(`${x},${y},${z}`, "dirt");
  }
}

/** Tile 2 in distance order around Tom (x 1..16, z -16..0): 272 blocks above the level, 16 a row of z. */
function bigSecondTile(): FakeRuntime {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: 1, maxX: 16, minZ: -16, maxZ: 0 }, 1);
  return runtime;
}

const corners = (x2: number, z2: number) => stepSchema.parse({ skill: "level_area", x1: 0, z1: 0, x2, z2, y: 64 });

test("level_area levels a tile over the block budget in parts, one a step, until the whole zone is level", async () => {
  const runtime = bigSecondTile();
  const first = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled tile 2 of 4 (x 1..16, z -16..0) of 33x33 (x -16..16, z -16..16) at y 64, part x 1..16 z -16..-1: dug 256, filled 0; about 16 blocks left in this tile, 1 of 4 tiles level before it: send the same level_area step again until it says the whole zone is level", goesOn: "tile 1,-16 part 1,-16,16,-1" });
  assert.equal(builds(runtime).flatMap((call) => call.blocks).length, 256);
  assert.deepEqual(levelingAreas(runtime), []);
  applyBuilds(runtime);
  const second = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(second, { status: "done", detail: "leveled tile 2 of 4 (x 1..16, z -16..0) of 33x33 (x -16..16, z -16..16) at y 64: dug 16, filled 0; 2 of 4 tiles checked: the others may still need leveling: send the same level_area step again until it says the whole zone is level", goesOn: "tile 1,-16" });
  applyBuilds(runtime);
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(runtime, { areas: [] })), { status: "done", detail: "the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level" });
});

test("level_area levels one tile over the budget in parts: the blocks left, then done, then already level", async () => {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: 0, maxX: 9, minZ: 0, maxZ: 9 }, 3);
  const first = await runStep(corners(9, 9), contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled 10x10 (x 0..9, z 0..9) at y 64, part x 0..9 z 0..7: dug 240, filled 0; about 60 blocks left to move in it: send the same level_area step again to go on", goesOn: "part 0,0,9,7" });
  applyBuilds(runtime);
  assert.deepEqual(await runStep(corners(9, 9), contextFor(runtime, { areas: [] })), { status: "done", detail: "leveled 10x10 (x 0..9, z 0..9) at y 64: dug 60, filled 0" });
  applyBuilds(runtime);
  assert.deepEqual(await runStep(corners(9, 9), contextFor(runtime, { areas: [] })), { status: "done", detail: "10x10 (x 0..9, z 0..9) at y 64 is already level" });
});

/** Every cell of `refused` is turned down by the runtime when a build sends it, as a cell the bot may not dig is. */
function refuseCells(runtime: FakeRuntime, refused: ReadonlySet<string>): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    const cells = tool === "build_structure" ? (input.blocks as { x: number; y: number; z: number }[]) : [];
    const turned = cells.filter((cell) => refused.has(`${cell.x},${cell.y},${cell.z}`));
    if (turned.length > 0) runtime.failNext.build_structure = refusedBuild(turned.map((cell) => ({ x: cell.x, y: cell.y, z: cell.z, detail: "movement policy prohibits breaking this block" })));
    return submit(tool, input, ...rest);
  };
}

test("level_area with a cell it may not dig in a part goes on to ever new parts, never the same one again", async () => {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: 0, maxX: 9, minZ: 0, maxZ: 9 }, 9);
  const refused = new Set(["3,64,1"]);
  refuseCells(runtime, refused);
  const [steps, carried]: [StepRecord[], string[]] = [[], []];
  const state: LoopState = { steps, carried, failing: { skill: "", count: 0 } };
  for (let step = 0; step < 8; step += 1) {
    const result = await runStep(corners(9, 9), contextFor(runtime, { areas: [] }));
    assert.ok(result.status === "done");
    const record: StepRecord = { step: "level the zone", outcome: "done", detail: result.detail ?? "", ...(result.goesOn !== undefined && { goesOn: result.goesOn }) };
    steps.push(record);
    carried.push("shovel:1");
    assert.equal(loopVerdict(state, record, "level_area", { maxSameStepInARow: 3, maxSkillFailuresInARow: 6 }), null, `step ${step + 1} is no loop`);
    applyBuilds(runtime, refused);
    if (result.goesOn === undefined) break;
  }
  // The refused cell keeps row z 1 the first one that moves: only the part's far side tells the parts apart.
  assert.deepEqual(steps.map((record) => record.goesOn), ["part 0,0,9,1", "part 0,1,9,3", "part 0,1,9,5", "part 0,1,9,7", undefined]);
  assert.equal(steps.at(-1)!.detail, "leveled 10x10 (x 0..9, z 0..9) at y 64: dug 180, filled 0 (left 1 cell it may not dig, leveled around)");
});

test("level_area whose part holds only cells it may not dig sets them aside and levels the next part in the same step", async () => {
  const runtime = levelingWorld();
  // Row z 0 is one block it may not dig; row z 1 is 256 blocks, so the two never fit one part.
  runtime.world.set("5,64,0", "dirt");
  pileDirt(runtime, { minX: 0, maxX: 31, minZ: 1, maxZ: 1 }, 8);
  const refused = new Set(["5,64,0"]);
  refuseCells(runtime, refused);
  const result = await runStep(corners(31, 1), contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "done", detail: "leveled 32x2 (x 0..31, z 0..1) at y 64: dug 256, filled 0 (left 1 cell it may not dig, leveled around)" });
  applyBuilds(runtime, refused);
  assert.deepEqual(await runStep(corners(31, 1), contextFor(runtime, { areas: [] })), { status: "done", detail: "leveled 32x2 (x 0..31, z 0..1) at y 64: dug 0, filled 0 (left 1 cell it may not dig, leveled around)" });
});

/** A 3x3 zone, three blocks high above the level, leveled with `budget` blocks a go. */
async function levelSmallPile(budget: number) {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: 0, maxX: 2, minZ: 0, maxZ: 2 }, 3);
  let counts: LevelCounts | undefined;
  const result = await levelZone(contextFor(runtime), { minX: 0, maxX: 2, minZ: 0, maxZ: 2 }, 64, "the zone", { below: 1, budget, part: true, report: (got) => { counts = got; } });
  return { runtime, result, counts };
}

test("levelZone in parts never passes the budget: a one-column part over it is refused with the budget's words", async () => {
  const over = await levelSmallPile(2);
  assert.deepEqual(over.result, { status: "failed", detail: "leveling the zone, part x 0..0 z 0..0 means moving 3 blocks (3 to dig, 0 to fill), up to 3 deep; at most 2 blocks are moved at a time: ask for a smaller area or a nearer height" });
  assert.deepEqual(builds(over.runtime), []);
  assert.deepEqual(levelingAreas(over.runtime), []);
  const fits = await levelSmallPile(3);
  assert.deepEqual(fits.result, { status: "done", detail: "leveled the zone, part x 0..0 z 0..0: dug 3, filled 0" });
  assert.deepEqual(fits.counts, { moved: 3, left: 0, rest: 24, part: { minX: 0, maxX: 0, minZ: 0, maxZ: 0 } });
});

const TEN = { minX: 0, maxX: 9, minZ: 0, maxZ: 9 };

/** Open air down to `ground` under a 10x10 zone at y 64, with a shore of dirt beside its far (z 9) side only. */
function overAir(ground: number): FakeRuntime {
  const runtime = levelingWorld([{ name: "dirt", count: 128 }]);
  runtime.groundTop = ground;
  for (let x = 0; x <= 9; x += 1) runtime.world.set(`${x},63,10`, "dirt");
  return runtime;
}

test("levelZone takes the part its fill can stand on: from the far shore, step after step, with no column", async () => {
  // Ground within the area read, or none within reach: the shore holds the zone's fill either way (review of T7).
  for (const ground of [55, 20]) {
    const runtime = overAir(ground);
    const step = () => levelZone(contextFor(runtime), TEN, 64, "the zone", { below: 1, budget: 30, part: true });
    assert.deepEqual(await step(), { status: "done", detail: "leveled the zone, part x 0..9 z 7..9: dug 0, filled 30" }, `ground ${ground}`);
    applyBuilds(runtime);
    assert.deepEqual(await step(), { status: "done", detail: "leveled the zone, part x 0..9 z 4..9: dug 0, filled 30" }, `ground ${ground}, the next step`);
    assert.deepEqual(builds(runtime).flatMap((call) => call.blocks).filter((cell) => cell.y !== 63), [], `ground ${ground}: no support column`);
  }
});

test("levelZone cuts a row over the budget from the end its fill can stand on", async () => {
  const runtime = overAir(20);
  for (let x = 0; x <= 9; x += 1) runtime.world.delete(`${x},63,10`);
  runtime.world.set("10,63,0", "dirt");
  const result = await levelZone(contextFor(runtime), { ...TEN, maxZ: 0 }, 64, "the zone", { below: 1, budget: 5, part: true });
  assert.deepEqual(result, { status: "done", detail: "leveled the zone, part x 5..9 z 0..0: dug 0, filled 5" });
});

test("levelZone reads deeper for a platform in the air, and counts the zone's blocks outside the part as the rest", async () => {
  const runtime = overAir(55);
  for (let x = 0; x <= 9; x += 1) runtime.world.delete(`${x},63,10`);
  let reads = 0;
  const blocksIn = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => {
    reads += 1;
    return blocksIn(min, max);
  };
  let counts: LevelCounts | undefined;
  const result = await levelZone(contextFor(runtime), TEN, 64, "the zone", { below: 1, budget: 30, part: true, report: (got) => { counts = got; } });
  assert.deepEqual(result, { status: "done", detail: "leveled the zone, part x 0..9 z 0..1: dug 0, filled 27 (7 of them a support column up from the ground)" });
  assert.equal(reads, 2);
  // The zone's plan holds 100 layer cells and a column of 7 under its middle, 20 of them in the part.
  assert.deepEqual(counts, { moved: 27, left: 0, rest: 87, part: { minX: 0, maxX: 9, minZ: 0, maxZ: 1 } });
});

/** A 3x4 zone filled 4 high, between ground walls 4 high on its low-z, west and east sides; `closed` walls the far side too. */
async function levelBetweenWalls(closed: boolean) {
  const runtime = levelingWorld();
  pileDirt(runtime, { minX: -1, maxX: 3, minZ: -1, maxZ: closed ? 4 : 3 }, 4);
  const result = await levelZone(contextFor(runtime), { minX: 0, maxX: 2, minZ: 0, maxZ: 3 }, 64, "the zone", { below: 1, budget: 24, part: true });
  return detailOf(result);
}

test("levelZone tells a pit by the whole zone, not by a part whose far wall is the zone still to level", async () => {
  assert.equal(await levelBetweenWalls(false), "leveled the zone, part x 0..2 z 0..1: dug 24, filled 0");
  assert.equal(await levelBetweenWalls(true), "leveled the zone, part x 0..2 z 0..1: dug 24, filled 0 (this digs a pit 4 deep)");
});

test("level_area aborted between a part set aside and the next one sends no further build", async () => {
  const runtime = levelingWorld();
  runtime.world.set("5,64,0", "dirt");
  pileDirt(runtime, { minX: 0, maxX: 31, minZ: 1, maxZ: 1 }, 8);
  refuseCells(runtime, new Set(["5,64,0"]));
  const controller = new AbortController();
  const status = runtime.status.bind(runtime);
  // The inventory read before the next part is chosen, once the refused one was sent.
  runtime.status = async () => {
    if (builds(runtime).length > 0) controller.abort();
    return status();
  };
  assert.deepEqual(await runStep(corners(31, 1), contextFor(runtime, { areas: [], signal: controller.signal })), { status: "stopped" });
  assert.equal(builds(runtime).length, 1);
  assert.deepEqual(levelingAreas(runtime), []);
});

test("level_area aborted in a build, of a whole tile or of a part, stops and gives back the tile margin and the zone", async () => {
  const oneBlock = levelingWorld();
  oneBlock.world.set("10,64,-10", "dirt");
  for (const [what, runtime] of [["a whole tile", oneBlock], ["a part", bigSecondTile()]] as const) {
    const controller = new AbortController();
    const submit = runtime.submit.bind(runtime);
    runtime.submit = async (tool, input, ...rest) => {
      if (tool === "build_structure") controller.abort();
      return submit(tool, input, ...rest);
    };
    const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [], signal: controller.signal }));
    assert.deepEqual(result, { status: "stopped" }, what);
    assert.equal(builds(runtime).length, 1, what);
    assert.deepEqual(builds(runtime)[0]!.blocks.filter((cell) => cell.x < 1 || cell.z > 0), [], `${what}: tile 1 was level, no build for it`);
    assert.deepEqual(levelingAreas(runtime), [], what);
  }
});

test("level_area aborted while a level tile is looked at stops before the next tile sends a build", async () => {
  const runtime = levelingWorld();
  runtime.world.set("10,64,-10", "dirt");
  const controller = new AbortController();
  const blocksIn = runtime.blocksIn.bind(runtime);
  // The first tile's read: the tile itself is level, so nothing in it checks the signal.
  runtime.blocksIn = async (min, max) => {
    controller.abort();
    return blocksIn(min, max);
  };
  const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [], signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
  assert.deepEqual(builds(runtime), []);
  const held = runtime.submitted.filter((call) => call.tool === "protect_region").map((call) => String(call.input.label));
  assert.deepEqual(held, ["leveling zone 33x33", "leveling 17x17"], "no next tile is set aside after the abort");
  assert.deepEqual(levelingAreas(runtime), []);
});

test("level_area whose tile read throws gives back the zone; a zone the runtime will not hold sends no build", async () => {
  const thrown = levelingWorld();
  thrown.world.set("10,64,10", "dirt");
  thrown.blocksIn = async () => {
    throw new Error("[NOT_CONNECTED] the body is down");
  };
  await assert.rejects(runStep(AROUND_TOM, contextFor(thrown, { areas: [] })), /NOT_CONNECTED/u);
  assert.deepEqual(levelingAreas(thrown), [], "the zone and the tile margin given back");

  const refused = levelingWorld();
  refused.world.set("-10,64,-10", "dirt");
  const protect = refused.protectRegion.bind(refused);
  refused.protectRegion = async (request) => (request.label.startsWith("leveling zone") ? { status: "failed", error: "[REGION_LIMIT] too many protected regions" } : protect(request));
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(refused, { areas: [] })), { status: "failed", detail: "could not set the zone aside: [REGION_LIMIT] too many protected regions" });
  assert.deepEqual(builds(refused), []);
});

test("level_area over one tile holds no zone area", async () => {
  const runtime = levelingWorld();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 10.4, y: 64, z: -3.6 } }] };
  runtime.world.set("12,64,-2", "dirt");
  // Its result is level-zone.test.ts's "leveled 5x5 (x 8..12, z -6..-2) at y 64: dug 1, filled 0".
  assert.equal((await runStep(stepSchema.parse({ skill: "level_area", around: "tom", radius: 2 }), contextFor(runtime))).status, "done");
  const labels = runtime.submitted.filter((call) => call.tool === "protect_region").map((call) => String(call.input.label));
  assert.deepEqual(labels, ["leveling 5x5"]);
});

test("level_area counts a tile left with only cells it may not dig as level and goes on to the next", async () => {
  const runtime = levelingWorld([{ name: "wooden_shovel", count: 1 }, { name: "wooden_axe", count: 1 }]);
  runtime.world.set("-10,64,-10", "crafting_table");
  runtime.world.set("10,64,10", "dirt");
  const refused = new Set(["-10,64,-10"]);
  refuseCells(runtime, refused);
  const first = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled tile 4 of 4 (x 1..16, z 1..16) of 33x33 (x -16..16, z -16..16) at y 64: dug 1, filled 0; the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level except 1 cell it may not dig" });
  applyBuilds(runtime, refused);
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(runtime, { areas: [] })), { status: "done", detail: "the whole 33x33 (x -16..16, z -16..16) at y 64 zone is level except 1 cell it may not dig" });
});

test("level_area holds the whole zone while a later tile fetches its fill, so no fill is dug from a tile leveled before", async () => {
  const runtime = levelingWorld();
  runtime.simulateInventory = true;
  runtime.world.set("-10,64,-10", "dirt");
  assert.equal((await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }))).status, "done");
  applyBuilds(runtime);
  // Tile 2 has a hole under the level and she carries no dirt.
  runtime.world.set("10,63,-10", "air");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }] };
  // The id the runtime gave the zone, to find its release.
  const zoneIds: number[] = [];
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (outcome.status === "succeeded" && request.label === "leveling zone 33x33") zoneIds.push(outcome.area.regionId);
    return outcome;
  };
  const start = runtime.submitted.length;
  const second = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.match(detailOf(second) ?? "", /^leveled tile 2 of 4 \(x 1\.\.16, z -16\.\.0\) of 33x33 \(x -16\.\.16, z -16\.\.16\) at y 64: dug 0, filled 1; /u);
  const calls = runtime.submitted.map((call, index) => ({ ...call, index })).slice(start);
  const order = JSON.stringify(calls.map((call) => call.tool));
  const held = calls.findIndex((call) => call.tool === "protect_region" && call.input.label === "leveling zone 33x33");
  const gathering = calls.findIndex((call) => !["protect_region", "unprotect_region", "build_structure"].includes(call.tool));
  const released = calls.findIndex((call) => call.tool === "unprotect_region" && call.input.region_id === zoneIds[0]);
  assert.ok(held !== -1 && gathering !== -1 && released !== -1, order);
  assert.ok(held < gathering && gathering < released, `the zone is held while the fill is fetched: ${order}`);
  assert.deepEqual(levelingAreas(runtime), []);
});

test("levelBlockers releases a stale leveling area of hers over the zone, but not one the caller holds", async () => {
  const zone = { minX: 0, maxX: 4, minZ: 0, maxZ: 4 };
  const stale = { regionId: 7, owner: "self", label: "leveling 5x5", min: { x: -4, y: 56, z: -4 }, max: { x: 8, y: 79, z: 8 } };
  const held = new FakeRuntime();
  held.areas = [stale];
  assert.equal(await levelBlockers(contextFor(held, { self: "self" }), zone, 64, "5x5 at y 64", {}, [7]), null);
  assert.deepEqual(held.areas.map((area) => area.regionId), [7], "the caller's own area is kept");
  const left = new FakeRuntime();
  left.areas = [stale];
  assert.equal(await levelBlockers(contextFor(left, { self: "self" }), zone, 64, "5x5 at y 64", {}), null);
  assert.deepEqual(left.areas, [], "a stale one is released");
});
