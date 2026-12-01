// Tests of level_area over a zone bigger than one leveling tile: the tiles, one tile a step, the zone held while it works.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { levelTiles } from "../building/terrain.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { levelBlockers } from "./level-zone.ts";
import { builds, contextFor, refusedBuild } from "./skill-fixtures.test.ts";

/** A flat world (dirt up to y 63), the bot and Tom at 0.5 64 0.5 with a shovel: every 33 x 33 zone around Tom is level until a test adds a block. */
function levelingWorld(inventory: readonly { name: string; count: number }[] = [{ name: "wooden_shovel", count: 1 }]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory, players: [{ username: "Tom", position: { x: 0.5, y: 64, z: 0.5 } }] };
  return runtime;
}

/** Radius 16 around Tom: x and z -16..16, four tiles (x -16..0 and 1..16, z the same); the bot stands in the tile x -16..0, z -16..0. */
const AROUND_TOM = stepSchema.parse({ skill: "level_area", around: "Tom", radius: 16 });

/** The fake's `build_structure` leaves its world as it was: every cell sent so far is set in it, in order, as the game would; `refused` cells keep their block. */
function applyBuilds(runtime: FakeRuntime, refused: ReadonlySet<string> = new Set()): void {
  for (const cell of builds(runtime).flatMap((call) => call.blocks)) {
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (!refused.has(key)) runtime.world.set(key, cell.block_name);
  }
}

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
  assert.deepEqual(widest, { status: "done", detail: "the whole 64x64 zone at y 64 is level" });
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
  assert.match(detailOf(result) ?? "", /^leveled tile \d of 4 \(x -31\.\.0, z 27\.\.58\) of 64x64 at y 64: dug 1, filled 0; /u);
});

test("level_area levels the nearest tile that moves blocks each step, and says so until the whole zone is level", async () => {
  const runtime = levelingWorld();
  runtime.world.set("-10,64,-10", "dirt");
  runtime.world.set("10,64,10", "dirt");
  const first = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled tile 1 of 4 (x -16..0, z -16..0) of 33x33 at y 64: dug 1, filled 0; 1 of 4 tiles checked: the others may still need leveling: send the same level_area step again until it says the whole zone is level" });
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks), [{ x: -10, y: 64, z: -10, block_name: "air" }], "the nearest tile only");
  applyBuilds(runtime);
  const second = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(second, { status: "done", detail: "leveled tile 4 of 4 (x 1..16, z 1..16) of 33x33 at y 64: dug 1, filled 0; the whole 33x33 zone at y 64 is level" });
  applyBuilds(runtime);
  // The new end state: the same step again finds nothing left to do.
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(runtime, { areas: [] })), { status: "done", detail: "the whole 33x33 zone at y 64 is level" });
  assert.deepEqual(levelingAreas(runtime), [], "the zone and every tile margin given back");
});

test("level_area refuses a zone another owner's area reaches into before any tile moves a block", async () => {
  const runtime = levelingWorld();
  runtime.world.set("-10,64,-10", "dirt");
  runtime.areas = [{ regionId: 9, label: "Steve's garden", owner: "Steve", min: { x: 12, y: 60, z: 12 }, max: { x: 16, y: 72, z: 16 } }];
  const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "failed", detail: "33x33 at y 64 overlaps protected area #9 'Steve's garden' (owned by Steve): choose another zone clear of it, or ask whoever asked you" });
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
  assert.match(detailOf(first) ?? "", /^leveled tile 1 of 2 \(x -19\.\.0, z 0\.\.9\) of 40x10 at y 64: dug 1, filled 0; 1 of 2 tiles checked: /u);
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks), [{ x: -10, y: 64, z: 5, block_name: "air" }]);
  applyBuilds(runtime);
  const second = await runStep(step, contextFor(runtime, { areas: [] }));
  assert.deepEqual(second, { status: "done", detail: "leveled tile 2 of 2 (x -39..-20, z 0..9) of 40x10 at y 64: dug 1, filled 0; the whole 40x10 zone at y 64 is level" });
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks).filter((cell) => markers.has(`${cell.x},${cell.y},${cell.z}`)), [], "no marker cell is ever sent");
});

test("level_area fails a tile over the block budget with that tile's words, after a level tile, and digs nothing", async () => {
  const runtime = levelingWorld();
  // Tile 2 in distance order (x 1..16, z -16..0): 272 blocks above the level.
  for (let x = 1; x <= 16; x += 1) for (let z = -16; z <= 0; z += 1) runtime.world.set(`${x},64,${z}`, "dirt");
  const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(result, { status: "failed", detail: "leveling tile 2 of 4 (x 1..16, z -16..0) of 33x33 at y 64 means moving 272 blocks (272 to dig, 0 to fill), up to 1 deep; at most 256 blocks are moved at a time: ask for a smaller area or a nearer height" });
  assert.deepEqual(builds(runtime), []);
  assert.deepEqual(levelingAreas(runtime), []);
});

test("level_area aborted in a tile stops, and gives back the tile margin and the zone", async () => {
  const runtime = levelingWorld();
  runtime.world.set("10,64,-10", "dirt");
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure") controller.abort();
    return submit(tool, input, ...rest);
  };
  const result = await runStep(AROUND_TOM, contextFor(runtime, { areas: [], signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks), [{ x: 10, y: 64, z: -10, block_name: "air" }], "tile 1 was level: no build for it");
  assert.deepEqual(levelingAreas(runtime), []);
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
  // Its result is level-zone.test.ts's "leveled 5x5 at y 64: dug 1, filled 0".
  assert.equal((await runStep(stepSchema.parse({ skill: "level_area", around: "tom", radius: 2 }), contextFor(runtime))).status, "done");
  const labels = runtime.submitted.filter((call) => call.tool === "protect_region").map((call) => String(call.input.label));
  assert.deepEqual(labels, ["leveling 5x5"]);
});

test("level_area counts a tile left with only cells it may not dig as level and goes on to the next", async () => {
  const runtime = levelingWorld([{ name: "wooden_shovel", count: 1 }, { name: "wooden_axe", count: 1 }]);
  runtime.world.set("-10,64,-10", "crafting_table");
  runtime.world.set("10,64,10", "dirt");
  const refused = new Set(["-10,64,-10"]);
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    const cells = tool === "build_structure" ? (input.blocks as { x: number; y: number; z: number }[]) : [];
    if (cells.some((cell) => refused.has(`${cell.x},${cell.y},${cell.z}`))) runtime.failNext.build_structure = refusedBuild([{ x: -10, y: 64, z: -10, detail: "movement policy prohibits breaking this block" }]);
    return submit(tool, input, ...rest);
  };
  const first = await runStep(AROUND_TOM, contextFor(runtime, { areas: [] }));
  assert.deepEqual(first, { status: "done", detail: "leveled tile 4 of 4 (x 1..16, z 1..16) of 33x33 at y 64: dug 1, filled 0; the whole 33x33 zone at y 64 is level except 1 cell it may not dig" });
  applyBuilds(runtime, refused);
  assert.deepEqual(await runStep(AROUND_TOM, contextFor(runtime, { areas: [] })), { status: "done", detail: "the whole 33x33 zone at y 64 is level except 1 cell it may not dig" });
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
  assert.match(detailOf(second) ?? "", /^leveled tile 2 of 4 \(x 1\.\.16, z -16\.\.0\) of 33x33 at y 64: dug 0, filled 1; /u);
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
