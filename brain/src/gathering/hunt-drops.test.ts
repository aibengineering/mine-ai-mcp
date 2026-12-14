// Hunt refusals retain past sightings without treating them as currently loaded targets.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { cut } from "../prompt-budget.ts";
import { FAILURE_DETAIL_CHARS, STEP_DETAIL_CHARS } from "../prompt-parts.ts";
import { assessHuntFailure, describeLastSeen, describeSources, describeWhereabouts } from "./hunt-drops.ts";

const sightings = [{ x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 }];
const failure = { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained." } as const;
const sheep = { mob: "sheep", chance: 1, hostile: false, loaded: 0, spawnData: true, biomes: ["plains", "meadow"], explored: { biome: "plains", x: 12, z: -40, distance: 140 } };
const blaze = { mob: "blaze", chance: 1, hostile: true, loaded: 0, spawnData: true, biomes: [], elsewhere: ["the_nether"], explored: null };
// The sheep of the 1.21.4 data: its 23 biomes, the three longest first (the names after them are made up).
const SHEEP_BIOMES = ["windswept_gravelly_hills", "old_growth_birch_forest", "old_growth_spruce_taiga", ...Array.from({ length: 20 }, (_, index) => `made_up_biome_${index}`)];
const far = { mob: "sheep", chance: 1, hostile: false, loaded: 0, spawnData: true, biomes: SHEEP_BIOMES, explored: { biome: "windswept_gravelly_hills", x: -12345, z: -23456, distance: 1234 } };
const NOT_LOADED = { status: "failed" as const, detail: "[HUNT_TARGET_NOT_LOADED] No loaded sheep remained after observing white_wool 0/3." };
const NEAREST = "nearest explored windswept_gravelly_hills at -12345 -23456";

test("the hunted mob's spawn places join the failure, unless it is loaded", async () => {
  const cases = [
    { item: "white_wool", mob: "sheep", source: sheep, detail: "[HUNT_TARGET_NOT_LOADED] No loaded sheep remained. (sheep: nearest explored plains at 12 -40, 140 blocks away; none loaded, spawns in plains, meadow; hunted sheep for white_wool; no other mob drops it)" },
    { item: "white_wool", mob: "sheep", source: { ...sheep, loaded: 1 }, detail: "[HUNT_TARGET_NOT_LOADED] No loaded sheep remained. (hunted sheep for white_wool; no other mob drops it)" },
    { item: "blaze_rod", mob: "blaze", source: blaze, detail: "[HUNT_TARGET_NOT_LOADED] No loaded blaze remained. (blaze: none loaded, spawns only in the_nether; hunted blaze for blaze_rod; no other mob drops it)" },
  ];
  for (const { item, mob, source, detail } of cases) {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { [item]: [source] };
    const failure = { status: "failed" as const, detail: `[HUNT_TARGET_NOT_LOADED] No loaded ${mob} remained.` };
    assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, item, mob, failure), { status: "failed", detail });
  }
});

test("with spawn biomes and a sighting, both join the failure", async () => {
  const source = { ...sheep, sightings };
  assert.notEqual(describeLastSeen(source), "");
  const runtime = new FakeRuntime();
  runtime.mobDrops = { white_wool: [source] };
  const result = await assessHuntFailure({ runtime, signal: new AbortController().signal }, "white_wool", "sheep", { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded sheep remained." });
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.ok(detail.includes("sheep: " + describeWhereabouts(source)), detail);
});

test("none loaded names the hunted mob's kept places, preserving the old text without any", async () => {
  const legacyDetail = "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (hunted cow for beef; other sources: mooshroom: none loaded, spawns in mushroom_fields, none explored)";
  const cases = [
    { sightings, detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (cow: go_to X Z walks to one: 3 cow went out of sight 4 minutes ago at 210 -40, 130 blocks from you; hunted cow for beef; other sources: mooshroom: none loaded, spawns in mushroom_fields, none explored)" },
    { sightings: undefined, detail: legacyDetail },
    { sightings: [], detail: legacyDetail },
  ];
  for (const { sightings: kept, detail } of cases) {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { beef: [
      { mob: "cow", chance: 1, hostile: false, loaded: 0, sightings: kept },
      { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, biomes: ["mushroom_fields"] },
    ] };
    assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure), { status: "failed", detail });
  }
});

test("another source's kept places, every one in order, precede its spawn whereabouts", () => {
  const places = [...sightings, { x: 1300, y: 64, z: -2200, distance: 150, minutesAgo: 9, count: 1 }];
  const source = { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, sightings: places, biomes: ["mushroom_fields"], explored: null };
  assert.equal(describeSources([source], "cow"), "mooshroom: go_to X Z walks to one: 3 mooshroom went out of sight 4 minutes ago at 210 -40, 130 blocks from you; a mooshroom went out of sight 9 minutes ago at 1300 -2200, 150 blocks from you, none loaded, spawns in mushroom_fields, none explored");
});

test("two sources with one kept place each give the lead once per source", () => {
  const cowSource = { mob: "cow", chance: 1, hostile: false, loaded: 0, sightings, biomes: ["plains"], explored: null };
  const sheepSource = { mob: "sheep", chance: 1, hostile: false, loaded: 0, sightings: [{ x: 1300, y: 64, z: -2200, distance: 150, minutesAgo: 9, count: 1 }], biomes: ["plains"], explored: null };
  assert.equal(describeSources([cowSource, sheepSource], "pig"), "cow: go_to X Z walks to one: 3 cow went out of sight 4 minutes ago at 210 -40, 130 blocks from you, none loaded, spawns in plains, none explored; sheep: go_to X Z walks to one: a sheep went out of sight 9 minutes ago at 1300 -2200, 150 blocks from you, none loaded, spawns in plains, none explored");
});

test("currently loaded sources take precedence over a past sighting", async () => {
  const source = { mob: "cow", chance: 1, hostile: false, loaded: 1, sightings };
  assert.equal(describeSources([source], "mooshroom"), "cow: 1 loaded");
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [source] };
  assert.deepEqual(await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure), {
    status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (hunted cow for beef; no other mob drops it)",
  });
});

test("the nearest explored biome survives the prompt cuts, with and without a kept sighting", async () => {
  const sighted = { ...far, sightings: [{ x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 }] };
  for (const [source, withSighting] of [[far, false], [sighted, true]] as const) {
    const runtime = new FakeRuntime();
    runtime.mobDrops = { white_wool: [source] };
    const result = await assessHuntFailure({ runtime, signal: new AbortController().signal }, "white_wool", "sheep", NOT_LOADED);
    const detail = result.status === "failed" ? result.detail : "";
    assert.ok(cut(detail, FAILURE_DETAIL_CHARS[2]!).includes(NEAREST), detail);
    assert.ok(cut(detail, STEP_DETAIL_CHARS).includes(NEAREST), detail);
    if (withSighting) {
      assert.ok(cut(detail, FAILURE_DETAIL_CHARS[1]!).includes(describeLastSeen(source)), detail);
    } else {
      assert.ok(cut(detail, FAILURE_DETAIL_CHARS[1]!).includes(`${NEAREST}, 1234 blocks away`), detail);
      assert.ok(cut(detail, FAILURE_DETAIL_CHARS[1]!).includes("and 20 more"), detail);
    }
  }
});

test("other sources stay inside the 300 cut", async () => {
  const cowBiomes = ["bamboo_jungle", "birch_forest", "cherry_grove", ...Array.from({ length: 18 }, (_, index) => `made_up_biome_${index}`)];
  const cow = { mob: "cow", chance: 1, hostile: false, loaded: 0, spawnData: true, biomes: cowBiomes, explored: { biome: "plains", x: 1158, z: -2335, distance: 140 } };
  const mooshroom = { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, spawnData: true, biomes: ["mushroom_fields"], explored: null };
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [cow, mooshroom] };
  const result = await assessHuntFailure({ runtime, signal: new AbortController().signal }, "beef", "cow", failure);
  const detail = result.status === "failed" ? result.detail : "";
  assert.ok(cut(detail, FAILURE_DETAIL_CHARS[1]!).includes("other sources: mooshroom"), detail);
});

test("an explored biome at the bot's own herd radius leads without coordinates", () => {
  const whereabouts = (distance: number) => describeWhereabouts({ ...sheep, explored: { biome: "plains", x: 12, z: -40, distance } });
  assert.equal(whereabouts(0), "explored plains within 16 blocks of you; none loaded, spawns in plains, meadow");
  assert.equal(whereabouts(16), "explored plains within 16 blocks of you; none loaded, spawns in plains, meadow");
  assert.equal(whereabouts(17), "nearest explored plains at 12 -40, 17 blocks away; none loaded, spawns in plains, meadow");
});

test("three or fewer spawn biomes are all named; more name three and count the rest", () => {
  const whereabouts = (biomes: string[]) => describeWhereabouts({ mob: "sheep", hostile: false, loaded: 0, spawnData: true, biomes, elsewhere: [], explored: null });
  assert.equal(whereabouts(["a_biome", "b_biome", "c_biome"]), "none loaded, spawns in a_biome, b_biome, c_biome, none explored");
  assert.equal(whereabouts(["a_biome", "b_biome", "c_biome", "d_biome"]), "none loaded, spawns in a_biome, b_biome, c_biome and 1 more, none explored");
});
