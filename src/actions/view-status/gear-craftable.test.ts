import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, itemOf } from "../../test-support/fake-bot/index.js";
import { watchServerTags } from "../../world/server-tags.js";
import { planCraftingFromInventory } from "../../utils/craft-plan.js";
import { gearCraftable } from "./gear-craftable.js";

test("a wooden pickaxe craft improves an empty hand", () => {
  const { bot } = createFakeBot({ carried: { oak_planks: 3, stick: 2, crafting_table: 1 } });
  const pickaxeOnly: typeof planCraftingFromInventory = (bot, goals, options) => planCraftingFromInventory(bot, goals, {
    ...options, recipes: (id) => id === bot.registry.itemsByName.wooden_pickaxe!.id ? options!.recipes!(id) : [],
  });
  assert.ok(gearCraftable(bot, pickaxeOnly).some((entry) => entry.slot === "hand" && entry.item === "wooden_pickaxe"));
});

test("the best piece the carried items craft, one per slot", () => {
  for (const table of [false, true]) {
    const carried = { iron_ingot: 9, stick: 2, ...(table ? {} : { crafting_table: 1 }) };
    const { bot } = createFakeBot({ slots: { 36: { name: "stone_sword" } }, carried });
    const result = gearCraftable(bot);
    assert.ok(result.some((entry) => entry.slot === "hand" && entry.item === "iron_sword" && entry.table === table));
    assert.ok(result.some((entry) => entry.slot === "torso" && entry.item === "iron_chestplate" && entry.table === table));
    assert.equal(new Set(result.map((entry) => entry.slot)).size, result.length);
  }
});

test("equal fresh gear is not an improvement", () => {
  const { bot } = createFakeBot({ slots: { 36: { name: "iron_sword" }, 6: { name: "iron_chestplate" } }, carried: { iron_ingot: 9, stick: 2, crafting_table: 1 } });
  assert.equal(gearCraftable(bot).some(({ slot }) => slot === "hand" || slot === "torso"), false);
});

test("craftable gear beats the slot on its stats, not on wear", () => {
  // Both worn pieces are used: a fresh copy of the same item must not look better only for its durability.
  const { bot } = createFakeBot({ slots: { 36: { name: "iron_sword" }, 6: { name: "iron_chestplate" } }, carried: { iron_ingot: 9, stick: 2, crafting_table: 1 } });
  bot.inventory.slots[36]!.durabilityUsed = 1;
  bot.inventory.slots[6]!.durabilityUsed = 1;
  assert.equal(gearCraftable(bot).some(({ slot }) => slot === "hand" || slot === "torso"), false);
});

test("an iron sword in the off-hand is the hand's best: no craft for the hand while 2 iron and a stick are carried", () => {
  const { bot } = createFakeBot({ slots: { 45: { name: "iron_sword" } }, carried: { iron_ingot: 2, stick: 1, crafting_table: 1 } });
  assert.equal(gearCraftable(bot).some((entry) => entry.slot === "hand"), false);
});

test("a worn diamond chestplate gives no torso entry from iron", () => {
  const { bot } = createFakeBot({ slots: { 6: { name: "diamond_chestplate" } }, carried: { iron_ingot: 9 } });
  assert.equal(gearCraftable(bot).some((entry) => entry.slot === "torso"), false);
});

test("a piece that protects nothing is never a craft, even when its ingredients are carried", () => {
  // Only a carved pumpkin reads as craftable here: with the protection rule it is no head candidate, so no head entry.
  const evidence = { steps: [], requiredMaterials: [], carriedMaterials: [], missingMaterials: [], requiresCraftingTable: false, tree: "" };
  const pumpkinOnly: typeof planCraftingFromInventory = (_bot, targets) => targets[0]?.name === "carved_pumpkin"
    ? { kind: "ready", plan: { ...evidence, status: "ready" }, applications: [] }
    : { kind: "missing_materials", plan: { ...evidence, status: "missing_materials" } };
  const { bot } = createFakeBot();
  assert.equal(gearCraftable(bot, pumpkinOnly).some((entry) => entry.slot === "head"), false);
});

test("nothing plannable gives an empty list", () => {
  assert.deepEqual(gearCraftable(createFakeBot().bot), []);
});

test("memo tracks durability, worn gear, tag revision and planner identity", () => {
  const harness = createFakeBot({ slots: { 36: { name: "stone_sword" } }, carried: { iron_ingot: 9, stick: 2 } });
  const { bot } = harness;
  let calls = 0;
  const planner: typeof planCraftingFromInventory = (...args) => { calls += 1; return planCraftingFromInventory(...args); };
  const other: typeof planCraftingFromInventory = (...args) => { calls += 1; return planCraftingFromInventory(...args); };
  gearCraftable(bot, planner);
  assert.ok(calls > 0);
  calls = 0;
  gearCraftable(bot, planner);
  assert.equal(calls, 0, "unchanged bag reuses the answer");
  bot.inventory.slots[36]!.durabilityUsed += 1;
  gearCraftable(bot, planner);
  assert.ok(calls > 0, "durability change recomputes");
  calls = 0;
  bot.inventory.updateSlot(6, itemOf(bot.registry, "diamond_chestplate"));
  gearCraftable(bot, planner);
  assert.ok(calls > 0, "worn change recomputes");
  calls = 0;
  watchServerTags(bot);
  harness.emitTags([]);
  gearCraftable(bot, planner);
  assert.ok(calls > 0, "tag revision recomputes");
  calls = 0;
  gearCraftable(bot, other);
  assert.ok(calls > 0, "another planner does not share the memo");
});

test("the default recipe source asks Mineflayer for table recipes", () => {
  const { bot } = createFakeBot();
  const calls: unknown[][] = [];
  bot.recipesAll = (...args) => { calls.push(args); return []; };
  const item = bot.registry.itemsByName.iron_sword!;
  planCraftingFromInventory(bot, [{ id: item.id, name: item.name, count: 1 }]);
  assert.deepEqual(calls, [[item.id, null, true]]);
});
