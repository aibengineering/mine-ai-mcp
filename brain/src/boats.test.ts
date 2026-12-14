import assert from "node:assert/strict";
import test from "node:test";
import { boatMaterials, isBoatName } from "./boats.ts";

// Recorded from minecraft-data 26.1 (the newest registry) before the move out of prompt-parts.ts.
const BOATS = [
  "acacia_boat", "acacia_chest_boat", "bamboo_chest_raft", "bamboo_raft", "birch_boat", "birch_chest_boat", "cherry_boat",
  "cherry_chest_boat", "dark_oak_boat", "dark_oak_chest_boat", "jungle_boat", "jungle_chest_boat", "mangrove_boat",
  "mangrove_chest_boat", "oak_boat", "oak_chest_boat", "pale_oak_boat", "pale_oak_chest_boat", "spruce_boat", "spruce_chest_boat",
];
const PLANKS = [
  "acacia_planks", "bamboo_planks", "birch_planks", "cherry_planks", "dark_oak_planks", "jungle_planks", "mangrove_planks",
  "oak_planks", "pale_oak_planks", "spruce_planks",
];

test("boatMaterials holds the boats and rafts of the registry, chest boats included", () => {
  assert.deepEqual([...boatMaterials().boats].sort(), BOATS);
});

test("boatMaterials takes planks and counts only from recipes of one kind of item", () => {
  const materials = boatMaterials();
  assert.deepEqual([...materials.planks].sort(), PLANKS);
  assert.deepEqual([...materials.counts].sort((a, b) => a - b), [5]);
});

test("isBoatName is true for every boat or raft of the registry and false for planks", () => {
  for (const boat of boatMaterials().boats) assert.equal(isBoatName(boat), true, boat);
  assert.equal(isBoatName("oak_planks"), false);
  assert.equal(isBoatName("oak_log"), false);
});
