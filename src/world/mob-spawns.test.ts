import assert from "node:assert/strict";
import test from "node:test";
import { zip } from "../test-support/zip.js";
import { biomeDimension, hasSpawnData, spawnBiomesIn, spawnDimensionsOf, spawnsIn } from "./mob-spawns.js";
import { extractMobSpawns } from "./mob-spawns-extract.js";

const biome = (name: string, spawners: Readonly<Record<string, readonly string[]>>) => ({
  [`data/minecraft/worldgen/biome/${name}.json`]: JSON.stringify({
    spawners: Object.fromEntries(Object.entries(spawners).map(([category, mobs]) => [category, mobs.map((type) => ({ type: `minecraft:${type}`, weight: 1, minCount: 1, maxCount: 2 }))])),
  }),
});

test("every biome's spawner lists, all categories together, become that biome's mobs", () => {
  const biomes = extractMobSpawns(zip({
    ...biome("plains", { creature: ["pig", "cow"], monster: ["zombie", "pig"], ambient: [] }),
    ...biome("crimson_forest", { monster: ["hoglin"] }),
    ...biome("the_void", {}),
    "data/minecraft/worldgen/configured_feature/oak.json": "{}",
  }));
  assert.deepEqual(biomes, { crimson_forest: ["hoglin"], plains: ["cow", "pig", "zombie"] });
});

test("a mob spawns in a dimension when one of that dimension's biomes lists it", () => {
  assert.equal(spawnsIn("pig", "overworld", "1.21.4"), true);
  assert.equal(spawnsIn("hoglin", "overworld", "1.21.4"), false);
  assert.equal(spawnsIn("hoglin", "the_nether", "1.21.4"), true);
  assert.equal(spawnsIn("pig", "minecraft:the_nether", "1.21.4"), false);
  assert.equal(spawnsIn("enderman", "the_end", "1.21.4"), true);
});

test("no shipped data for the version, or an unknown dimension, says it does not spawn", () => {
  assert.equal(spawnsIn("pig", "overworld", "1.8"), false);
  assert.equal(spawnsIn("pig", undefined, "1.21.4"), false);
});

test("spawn data lists the biomes and game dimensions of a species", () => {
  assert.deepEqual(spawnBiomesIn("mooshroom", "overworld", "1.21.4"), ["mushroom_fields"]);
  assert.deepEqual(spawnDimensionsOf("hoglin", "1.21.4"), ["the_nether"]);
  assert.deepEqual(spawnBiomesIn("guardian", "overworld", "1.21.4"), []);
  assert.deepEqual(spawnBiomesIn("mooshroom", "unknown", "1.21.4"), []);
  assert.equal(hasSpawnData("1.21.4"), true);
  assert.equal(hasSpawnData("1.8"), false);
});

test("a biome's game dimension, null for a biome the version does not know", () => {
  assert.equal(biomeDimension("plains", "1.21.4"), "overworld");
  assert.equal(biomeDimension("nether_wastes", "1.21.4"), "the_nether");
  assert.equal(biomeDimension("the_end", "1.21.4"), "the_end");
  assert.equal(biomeDimension("no_such_biome", "1.21.4"), null);
});
