// Registry-derived ranged item names.
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import type { Recipe as RecipeType } from "prismarine-recipe";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { createFamilyIndex, familyIndexOf } from "../../world/item-families.js";
import { craftableFamilyItem, rangedItems } from "./ranged-items.js";

test("the bed family's first independent recipe", () => {
  const { bot } = createFakeBot();
  assert.equal(craftableFamilyItem(bot, "bed"), "white_bed", "the first bed whose recipe takes no bed: 1.21.4 white_bed");
});

test("ranged items are the first family members with recipes independent of their family", () => {
  const { bot } = createFakeBot();
  const index = familyIndexOf(bot);
  const Recipe = (createRequire(import.meta.url)("prismarine-recipe") as (registry: typeof bot.registry) => { Recipe: typeof RecipeType })(bot.registry).Recipe;
  const actual = rangedItems(bot, index);
  for (const family of ["bow", "arrow"] as const) {
    const candidates = bot.registry.itemsArray.toSorted((a, b) => a.id - b.id).filter((item) => index.itemFamilies(item.name).includes(family));
    const independent = candidates.filter((item) => Recipe.find(item.id, null).some((recipe) => recipe.delta.filter((entry) => entry.count < 0).every((entry) => !index.itemFamilies(bot.registry.items[entry.id]?.name ?? "").includes(family))));
    assert.ok(independent.length > 0);
    assert.equal(actual[family], independent[0]!.name);
    if (family === "arrow") assert.ok(candidates.some((item) => Recipe.find(item.id, null).some((recipe) => recipe.delta.some((entry) => entry.count < 0 && index.itemFamilies(bot.registry.items[entry.id]?.name ?? "").includes(family)))));
  }
});

test("missing families and recipes return null and each supplied index has its own cache", () => {
  const { bot } = createFakeBot();
  const all = bot.registry.itemsArray.map((item) => item.name);
  const empty = createFamilyIndex(bot, [{ namespace: "test", families: {}, exclude: { bow: all, arrow: all }, data: {} }]);
  const noRecipe = createFamilyIndex(bot, [{ namespace: "test", families: { bow: ["bedrock"] }, exclude: { bow: all.filter((name) => name !== "bedrock"), arrow: all }, data: {} }]);
  assert.deepEqual(rangedItems(bot, empty), { bow: null, arrow: null });
  assert.deepEqual(rangedItems(bot, noRecipe), { bow: null, arrow: null });
  assert.notEqual(rangedItems(bot, familyIndexOf(bot)).bow, null);
  const dependentOnly = createFamilyIndex(bot, [{ namespace: "test", families: { arrow: ["spectral_arrow", "glowstone_dust"] }, exclude: { bow: all, arrow: all.filter((name) => name !== "spectral_arrow" && name !== "glowstone_dust") }, data: {} }]);
  const Recipe = (createRequire(import.meta.url)("prismarine-recipe") as (registry: typeof bot.registry) => { Recipe: typeof RecipeType })(bot.registry).Recipe;
  assert.ok(Recipe.find(bot.registry.itemsByName.spectral_arrow!.id, null).some((recipe) => recipe.delta.some((entry) => entry.count < 0 && dependentOnly.itemFamilies(bot.registry.items[entry.id]?.name ?? "").includes("arrow"))));
  assert.equal(Recipe.find(bot.registry.itemsByName.glowstone_dust!.id, null).length, 0);
  assert.deepEqual(rangedItems(bot, dependentOnly), { bow: null, arrow: null });
  const twoBows = createFamilyIndex(bot, [{ namespace: "test", families: { bow: ["crossbow"] }, exclude: {}, data: {} }]);
  assert.ok(bot.registry.itemsByName.bow!.id < bot.registry.itemsByName.crossbow!.id);
  assert.ok(Recipe.find(bot.registry.itemsByName.crossbow!.id, null).some((recipe) => recipe.delta.filter((entry) => entry.count < 0).every((entry) => !twoBows.itemFamilies(bot.registry.items[entry.id]?.name ?? "").includes("bow"))));
  assert.equal(rangedItems(bot, twoBows).bow, "bow");
});
