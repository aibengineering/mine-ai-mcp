import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, itemOf } from "../../test-support/fake-bot/index.js";
import { familyIndexOf } from "../../world/item-families.js";
import { compareUpgradePriority, toolUpgrade } from "./tool-upgrade.js";
import { createRequire } from "node:module";
import type { Recipe as PrismarineRecipe } from "prismarine-recipe";
import { viewCraftingRequirements } from "../view-crafting-requirements/view-crafting-requirements.js";

test("upgrade ingredients follow the crafting plan as source evidence changes", async () => {
  let Recipe: typeof PrismarineRecipe;
  const { bot } = createFakeBot({ carried: { wooden_pickaxe: 1, stick: 2 }, overrides: {
    recipesAll: (id, metadata, table) => Recipe.find(id, metadata).filter((recipe) => !recipe.requiresTable || Boolean(table)),
  } });
  const id = bot.registry.itemsByName.stone_pickaxe!.id;
  const original = bot.registry;
  try {
    for (const reverse of [false, true]) {
      bot.registry = Object.assign(Object.create(Object.getPrototypeOf(original)), original, {
        recipes: { ...original.recipes, [id]: reverse ? [...original.recipes[id]!].reverse() : [...original.recipes[id]!] },
      });
      Recipe = (createRequire(import.meta.url)("prismarine-recipe") as (registry: typeof bot.registry) => { Recipe: typeof PrismarineRecipe })(bot.registry).Recipe;
      let stone = "cobblestone";
      const seen = (item: string) => ({ count: item === stone ? 10 : 0, nearest: item === stone ? 1 : null });
      for (const expected of ["cobblestone", "cobbled_deepslate"] as const) {
        stone = expected;
        const readout = toolUpgrade(bot, seen);
        const result = await viewCraftingRequirements(bot, { items: [{ itemName: "stone_pickaxe", count: 1 }] }, {}, seen);
        const ingredients = result.requirements.plan?.steps.find((step) => step.item === "stone_pickaxe")?.ingredients.map(({ item }) => item);
        assert.deepEqual(new Set(readout?.ingredients), new Set([expected, "stick"]));
        assert.deepEqual(new Set(readout?.ingredients), new Set(ingredients));
      }
    }
  } finally {
    bot.registry = original;
    createRequire(import.meta.url)("prismarine-recipe")(original);
  }
});

test("tool upgrades follow carried tiers and registry harvest capability", () => {
  const rows = [
    [{ stone_pickaxe: 1, iron_axe: 1, iron_shovel: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "lags", 12],
    [{ stone_pickaxe: 1, stone_axe: 1, stone_shovel: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "same", 12],
    [{ golden_axe: 1, stone_pickaxe: 1 }, "axe", "golden_axe", "wooden_axe", "lags", 0],
    [{ stone_axe: 1, stone_pickaxe: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "same", 12],
    [{ netherite_pickaxe: 1, iron_axe: 1 }, "axe", "iron_axe", "diamond_axe", "unknown", 0],
    [{ stone_pickaxe: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "unknown", 12],
    [{ wooden_pickaxe: 1 }, "pickaxe", "wooden_pickaxe", "stone_pickaxe", "unknown", 75],
    [{ wooden_axe: 1, stone_pickaxe: 1, iron_shovel: 1 }, "axe", "wooden_axe", "stone_axe", "lags", 0],
    [{ stone_pickaxe: 1, stone_shovel: 1, iron_axe: 1 }, "pickaxe", "stone_pickaxe", "iron_pickaxe", "lags", 12],
  ] as const;
  for (const [carried, kind, item, next, tier, harvestGain] of rows) {
    const { bot } = createFakeBot({ carried });
    const result = toolUpgrade(bot) as { class: string; item: string; next: string; tier: string; harvestGain: number; ingredients: string[] };
    assert.deepEqual([result?.class, result?.item, result?.next, result?.tier, result?.harvestGain], [kind, item, next, tier, harvestGain]);
    assert.ok(result.ingredients.length > 0);
    if (next === "iron_pickaxe") assert.ok(result.ingredients.includes("iron_ingot") && result.ingredients.includes("stick"));
    if (item === "golden_axe") assert.deepEqual(result.ingredients, ["pale_oak_planks", "stick"]);
  }
});

test("ties use registry durability and id, while absent upgrades return null", () => {
  const { bot } = createFakeBot({ carried: { stone_axe: 1, stone_shovel: 1 } });
  const result = toolUpgrade(bot) as { class: string; harvestGain: number };
  assert.equal(result.class, "shovel");
  assert.equal(result.harvestGain, 0);
  const index = familyIndexOf(bot);
  assert.deepEqual(["pickaxe", "axe", "shovel"].map((kind) =>
    index.harvestCapability(`iron_${kind}`) - index.harvestCapability(`stone_${kind}`)), [12, 0, 0]);
  assert.ok(index.compareRank({ name: "wooden_pickaxe" }, { name: "golden_pickaxe" }, "pickaxe") < 0);
  assert.equal(toolUpgrade(createFakeBot({ carried: { diamond_pickaxe: 1 } }).bot), null);
  assert.equal(toolUpgrade(createFakeBot().bot), null);
});

test("inventory changes invalidate the memo", () => {
  const { bot } = createFakeBot({ carried: { stone_pickaxe: 1 } });
  const first = toolUpgrade(bot);
  assert.equal(first?.tier, "unknown");
  bot.inventory.updateSlot(10, itemOf(bot.registry, "iron_axe"));
  assert.equal(toolUpgrade(bot)?.tier, "lags");
  assert.equal(toolUpgrade(bot)?.next, "iron_pickaxe");
});

test("equal tier and harvest gain prefer durability, then registry id", () => {
  const base = { gap: 0, gain: 0, durability: 10, id: 2 };
  assert.ok(compareUpgradePriority({ ...base, durability: 20 }, base) < 0);
  assert.ok(compareUpgradePriority(base, { ...base, durability: 20 }) > 0);
  assert.ok(compareUpgradePriority({ ...base, id: 1 }, base) < 0);
  assert.ok(compareUpgradePriority(base, { ...base, id: 1 }) > 0);
});

test("a carried upgrade is ready with nothing missing", () => {
  const { bot } = createFakeBot({ carried: { wooden_pickaxe: 1, stick: 2, cobblestone: 3, crafting_table: 1 } });
  const result = toolUpgrade(bot);
  assert.equal(result?.next, "stone_pickaxe");
  assert.equal(result?.ready, true);
  assert.equal(result?.table, false);
  assert.deepEqual(result?.missing, []);
});

test("a ready upgrade without a crafting table says so", () => {
  const { bot } = createFakeBot({ carried: { wooden_pickaxe: 1, stick: 2, cobblestone: 3 } });
  const result = toolUpgrade(bot);
  assert.equal(result?.ready, true);
  assert.equal(result?.table, true);
});

test("a partly carried upgrade names what is missing", () => {
  const seen = (item: string) => ({ count: item === "cobblestone" ? 10 : 0, nearest: item === "cobblestone" ? 1 : null });
  const { bot } = createFakeBot({ carried: { wooden_pickaxe: 1, stick: 2, cobblestone: 1, crafting_table: 1 } });
  const result = toolUpgrade(bot, seen);
  assert.equal(result?.ready, false);
  assert.deepEqual(result?.missing, [{ item: "cobblestone", count: 2 }]);
});

test("an iron upgrade names the ingot the planner asks for", () => {
  const { bot } = createFakeBot({ carried: { stone_pickaxe: 1, stone_axe: 1, stick: 2, crafting_table: 1 } });
  const result = toolUpgrade(bot);
  assert.equal(result?.next, "iron_pickaxe");
  assert.deepEqual(result?.missing, [{ item: "iron_ingot", count: 3 }]);
});
