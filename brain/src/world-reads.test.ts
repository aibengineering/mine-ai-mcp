import assert from "node:assert/strict";
import test from "node:test";
import { nearestBiomeSql } from "./bot-data-sql.ts";
import { parseMobWhereabouts, parseNameFacts, readNearestBiome } from "./world-reads.ts";

const sheep = { mob: "sheep", hostile: false, spawnsInDimension: true, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, sightings: [] };
const plains = { name: "plains", block: false, item: false, mob: false, creature: false, biome: true, biomeDimension: "overworld", biomeCategory: "plains", closest: [] };
const here = { x: 15, y: 64, z: 8 };

test("parseMobWhereabouts keys a recorded view_block_drops result by mob and rejects a malformed one", () => {
  assert.deepEqual(parseMobWhereabouts({ drops: { items: [], blocks: [], mobs: [sheep], names: [] } }), { sheep });
  assert.throws(() => parseMobWhereabouts({ drops: { mobs: [{ ...sheep, chance: 1 }] } }), "a chance is not a whereabouts field");
  assert.throws(() => parseMobWhereabouts({ drops: { mobs: [{ mob: "sheep" }] } }));
});

test("parseNameFacts keys a recorded view_block_drops result by name and rejects a malformed one", () => {
  assert.deepEqual(parseNameFacts({ drops: { items: [], blocks: [], mobs: [], names: [plains] } }), { plains });
  assert.throws(() => parseNameFacts({ drops: { names: [{ ...plains, closest: "none" }] } }));
  assert.throws(() => parseNameFacts({ drops: { names: [{ name: "plains" }] } }));
});

test("nearestBiomeSql reads the explored chunks holding the biome in the dimension, nearest first", () => {
  const sql = nearestBiomeSql("mushroom_fields", here, "overworld");
  assert.ok(sql !== null);
  assert.match(sql, /frontier_chunk_biomes/u);
  assert.match(sql, /b\.biome = 'mushroom_fields'/u);
  assert.match(sql, /ORDER BY .*LIMIT 1$/u);
  assert.notEqual(nearestBiomeSql("mushroom_fields", here, "minecraft:overworld"), null, "either spelling of the dimension");
  assert.equal(nearestBiomeSql("mushroom'fields", here, "overworld"), null, "a biome that could break the literal");
  assert.equal(nearestBiomeSql("mushroom_fields", here, "over'world"), null, "a dimension that could break the literal");
});

test("readNearestBiome maps the nearest row to its middle and distance, and sends no query for a biome SQL cannot hold", async () => {
  const sent: string[] = [];
  const query = async (sql: string) => { sent.push(sql); return [[24, 8]]; };
  assert.deepEqual(await readNearestBiome(query, "mushroom_fields", here, "overworld"), { x: 24, z: 8, distance: 9 });
  assert.equal(sent.length, 1);
  assert.equal(await readNearestBiome(query, "mushroom'fields", here, "overworld"), null);
  assert.equal(sent.length, 1, "no query for the bad biome");
  assert.equal(await readNearestBiome(async () => [], "mushroom_fields", here, "overworld"), null, "no explored chunk holds it");
});
