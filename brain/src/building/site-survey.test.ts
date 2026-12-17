// Tests the home hint's site survey: the chunks a bot has seen, ranked from its own bot data, with no walk.
import test from "node:test";
import assert from "node:assert/strict";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { SqlBotData } from "../../../src/bot-data/sql-bot-data.js";
import { siteBox } from "../skills/build-house.ts";
import { FakeRuntime } from "../testing.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { planHouse, siteAt, styleOrDefault } from "./plan.ts";
import { HomeSurvey, SURVEY_CACHE_MS, homeSites, type HomeSite } from "./site-survey.ts";

interface Ground { readonly groundY?: number; readonly spread?: number; readonly wet?: number; readonly lava?: number; readonly trees?: number }

/** One explored chunk of `dimension` with its ground row (the defaults: ground 64, flat, dry, no lava, no trees). */
function seedChunk(data: SqlBotData, chunk: { readonly x: number; readonly z: number; readonly dimension?: string } & Ground): void {
  const key = `${chunk.dimension ?? "overworld"}|${chunk.x}|${chunk.z}`;
  data.transaction((database) => {
    database.prepare("INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction) VALUES (?, ?, ?, ?, '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:01.000Z', 0)")
      .run(key, chunk.dimension ?? "overworld", chunk.x, chunk.z);
    database.prepare("INSERT INTO frontier_chunk_ground (chunk_key, ground_y, ground_spread, wet_columns, lava_columns, tree_columns) VALUES (?, ?, ?, ?, ?, ?)")
      .run(key, chunk.groundY ?? 64, chunk.spread ?? 0, chunk.wet ?? 0, chunk.lava ?? 0, chunk.trees ?? 0);
  });
}

/** A brain runtime whose bot-data queries run on the real schema, with the bot at `position`. */
function surveyRuntime(data: SqlBotData, position: Position = { x: 8, y: 64, z: 8 }): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.queryBotData = async (sql) => data.transaction((database) => database.prepare(sql).all().map((row) => Object.values(row).map(Number)));
  runtime.snapshot = { ...runtime.snapshot, position };
  return runtime;
}

const style = styleOrDefault(undefined);
const doorOf = (site: HomeSite) => [site.door.x, site.door.y, site.door.z];

test("sites come dry, flat, open, near", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 1, z: 0, wet: 5 });
  seedChunk(data, { x: 1, z: 1, spread: 2 });
  seedChunk(data, { x: 2, z: 0, trees: 9 });
  seedChunk(data, { x: 9, z: 0 });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style, 4);
  // Dry first, then flat, then fewest trees, then nearest: the far open one, the treed one, the sloped one, the wet one.
  assert.deepEqual(sites.map(doorOf), [[9 * 16 + 8, 64, 5], [2 * 16 + 8, 64, 5], [1 * 16 + 8, 64, 1 * 16 + 5], [1 * 16 + 8, 64, 5]]);
  assert.deepEqual(sites.map((site) => [site.spread, site.wet, site.trees]), [[0, 0, 0], [0, 0, 9], [2, 0, 0], [0, 5, 0]]);
});

test("the door sits at the chunk's local (8, 5) and the house box stays in the window", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: -6, z: 124, groundY: 70 });
  const runtime = surveyRuntime(data, { x: -88, y: 70, z: 1989 });
  const [site] = await homeSites(runtime, runtime.snapshot, [], style);
  assert.deepEqual(doorOf(site!), [-88, 70, 1989]);
  const box = siteBox(planHouse(style, "small", siteAt(site!.door, null)));
  // The chunk's local 3..12 on x and z: x -93..-84, z 1987..1996.
  assert.ok(box.min.x >= -93 && box.max.x <= -84, `x ${box.min.x}..${box.max.x} leaves the window`);
  assert.ok(box.min.z >= 1987 && box.max.z <= 1996, `z ${box.min.z}..${box.max.z} leaves the window`);
});

test("a site whose north-facing box overlaps a protected area is dropped; one overlapping only a box facing the bot is kept", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 0, z: 0 });
  const runtime = surveyRuntime(data);
  const door = { x: 8, y: 64, z: 5 };
  const north = siteBox(planHouse(style, "small", siteAt(door, null)));
  const south = siteBox(planHouse(style, "small", siteAt(door, { x: door.x, y: door.y, z: door.z + 10 })));
  const area = (min: Position, max: Position): ProtectedArea => ({ regionId: 1, label: "house", owner: "Ayla", min, max });
  assert.deepEqual(await homeSites(runtime, runtime.snapshot, [area(north.min, north.max)], style), []);
  // A cell of the south-facing box that the north-facing one does not cover.
  let cell: Position | null = null;
  for (let x = south.min.x; x <= south.max.x && cell === null; x += 1) {
    for (let y = south.min.y; y <= south.max.y && cell === null; y += 1) {
      for (let z = south.min.z; z <= south.max.z && cell === null; z += 1) {
        const inNorth = x >= north.min.x && x <= north.max.x && y >= north.min.y && y <= north.max.y && z >= north.min.z && z <= north.max.z;
        if (!inNorth) cell = { x, y, z };
      }
    }
  }
  assert.notEqual(cell, null, "the south box lies inside the north box: the test has no cell to use");
  assert.equal((await homeSites(runtime, runtime.snapshot, [area(cell!, cell!)], style)).length, 1);
});

test("among equally dry, flat and treeless ground the nearer chunk comes first", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  // The far chunk's key ("overworld|-9|0") sorts before the near one's ("overworld|2|1"), so a scan without a distance key returns it first.
  seedChunk(data, { x: -9, z: 0 });
  seedChunk(data, { x: 2, z: 1 });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style);
  assert.deepEqual(sites.map(doorOf), [[2 * 16 + 8, 64, 1 * 16 + 5], [-9 * 16 + 8, 64, 5]]);
});

test("the limit keeps the best few; one read holds at most 64 rows", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  for (let x = 1; x <= 5; x += 1) seedChunk(data, { x, z: 0 });
  const runtime = surveyRuntime(data);
  assert.deepEqual((await homeSites(runtime, runtime.snapshot, [], style, 4)).map(doorOf), [[24, 64, 5], [40, 64, 5], [56, 64, 5], [72, 64, 5]]);
  assert.deepEqual((await homeSites(runtime, runtime.snapshot, [], style)).map(doorOf), [[24, 64, 5], [40, 64, 5], [56, 64, 5]]);

  // A 9 x 9 grid of chunks, all inside the radius: the read takes 64 rows, so the farthest chunk, (8, 8), is never returned.
  const grid = temporaryBotData({ closeAfter: t });
  for (let x = 0; x <= 8; x += 1) for (let z = 0; z <= 8; z += 1) seedChunk(grid, { x, z });
  const gridRuntime = surveyRuntime(grid);
  const many = await homeSites(gridRuntime, gridRuntime.snapshot, [], style, 100);
  assert.equal(many.length, 64);
  assert.equal(many.some((site) => site.door.x === 8 * 16 + 8 && site.door.z === 8 * 16 + 5), false, "chunk (8, 8) is the 81st row, past the read");
});

test("no site in another dimension or with lava", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 1, z: 0, dimension: "the_nether" });
  seedChunk(data, { x: 2, z: 0, lava: 1 });
  seedChunk(data, { x: 3, z: 0 });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style);
  assert.deepEqual(sites.map(doorOf), [[3 * 16 + 8, 64, 5]]);
});

test("the radius bound: a chunk middle exactly SURVEY_RADIUS away is kept, one chunk farther is not", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  // The bot at (8, 8): chunk 16 of x has its middle 256 blocks east; chunk 17 has it 272 (chunk middles are 16 apart).
  // Chunk (16, 1) is off-axis: its middle is 256 east and 16 south, 256.5 blocks, so a radius of 257 would keep it (65 792 > 65 536).
  seedChunk(data, { x: 16, z: 0 });
  seedChunk(data, { x: 16, z: 1 });
  seedChunk(data, { x: 17, z: 0 });
  const runtime = surveyRuntime(data);
  const sites = await homeSites(runtime, runtime.snapshot, [], style);
  assert.deepEqual(sites.map(doorOf), [[16 * 16 + 8, 64, 5]]);
});

test("the site cache keeps one read for under 60 s and under 16 blocks of walking, and reads again past either", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  let reads = 0;
  const runtime = surveyRuntime(temporaryBotData({ closeAfter: t }));
  runtime.queryBotData = async () => {
    reads += 1;
    return [];
  };
  const at = (x: number) => ({ ...runtime.snapshot, position: { x, y: 64, z: 8 } });
  const survey = new HomeSurvey(() => {});
  await survey.sites(runtime, runtime.snapshot, style);
  await clock.advance(59_999);
  await survey.sites(runtime, runtime.snapshot, style);
  assert.equal(reads, 1, "59 999 ms: cached");
  await clock.advance(1);
  await survey.sites(runtime, runtime.snapshot, style);
  assert.equal(reads, 2, "60 000 ms: read again");
  await survey.sites(runtime, at(8 + 15), style);
  assert.equal(reads, 2, "15 blocks from the read: cached");
  await survey.sites(runtime, at(8 + 16), style);
  assert.equal(reads, 3, "16 blocks from the read: read again");
});

test("a throwing survey read gives no sites and is logged once for a streak of failures", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const logs: string[] = [];
  const runtime = surveyRuntime(temporaryBotData({ closeAfter: t }));
  runtime.queryBotData = async () => {
    throw new Error("database is locked");
  };
  const survey = new HomeSurvey((line) => logs.push(line));
  assert.deepEqual(await survey.sites(runtime, runtime.snapshot, style), []);
  await clock.advance(SURVEY_CACHE_MS);
  assert.deepEqual(await survey.sites(runtime, runtime.snapshot, style), []);
  assert.equal(logs.length, 1, logs.join("\n"));
});

test("the cache re-reads when the bot changes dimension within 60 s", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const data = temporaryBotData({ closeAfter: t });
  seedChunk(data, { x: 1, z: 0 });
  seedChunk(data, { x: 2, z: 0, dimension: "the_nether" });
  const runtime = surveyRuntime(data);
  const survey = new HomeSurvey(() => {});
  assert.deepEqual((await survey.sites(runtime, runtime.snapshot, style)).map(doorOf), [[24, 64, 5]]);
  await clock.advance(1);
  const nether = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
  assert.deepEqual((await survey.sites(runtime, nether, style)).map(doorOf), [[40, 64, 5]], "the Nether bot gets Nether sites, not the overworld's");
});
