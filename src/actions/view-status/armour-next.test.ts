import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, itemOf } from "../../test-support/fake-bot/index.js";
import { planCraftingFromInventory } from "../../utils/craft-plan.js";
import { armourNext } from "./armour-next.js";

const armourOut = (bot: ReturnType<typeof createFakeBot>["bot"]) => armourNext(bot).map(({ slot, item, table, missing, smelt }) => ({ slot, item, table, missing, smelt }));

// One row per bag: what is carried, and the one piece offered. Two furnace inputs for one ingredient (iron_ore, then raw_iron) cover it in turn.
test("the first armour piece a bag gives: the cheapest short piece, the ready one, what is smelted first", () => {
  const rows = [
    ["empty bag: the cheapest leather piece, the count read from the registry recipe, a table needed", {}, [{ slot: "feet", item: "leather_boots", table: true, missing: [{ item: "leather", count: 4 }], smelt: [] }]],
    ["3 leather carried: the piece that is 1 leather short", { leather: 3 }, [{ slot: "feet", item: "leather_boots", table: true, missing: [{ item: "leather", count: 1 }], smelt: [] }]],
    ["3 leather and a crafting table carried: the same piece, no table needed (table false)", { leather: 3, crafting_table: 1 }, [{ slot: "feet", item: "leather_boots", table: false, missing: [{ item: "leather", count: 1 }], smelt: [] }]],
    ["2 iron ingots carried and no leather: the iron piece 2 short", { iron_ingot: 2 }, [{ slot: "feet", item: "iron_boots", table: true, missing: [{ item: "iron_ingot", count: 2 }], smelt: [] }]],
    ["a ready piece is offered with nothing missing", { iron_ingot: 4 }, [{ slot: "feet", item: "iron_boots", table: true, missing: [], smelt: [] }]],
    ["5 raw_iron: iron boots ready once smelted, the 4 raw iron its recipe uses in smelt", { raw_iron: 5 }, [{ slot: "feet", item: "iron_boots", table: true, missing: [], smelt: [{ item: "raw_iron", count: 4 }] }]],
    ["3 raw_iron: iron boots 1 short after smelting 3", { raw_iron: 3 }, [{ slot: "feet", item: "iron_boots", table: true, missing: [{ item: "iron_ingot", count: 1 }], smelt: [{ item: "raw_iron", count: 3 }] }]],
    ["2 iron_ore and 2 raw_iron: both inputs smelted, iron boots ready", { iron_ore: 2, raw_iron: 2 }, [{ slot: "feet", item: "iron_boots", table: true, missing: [], smelt: [{ item: "iron_ore", count: 2 }, { item: "raw_iron", count: 2 }] }]],
    ["1 iron_ore and 1 raw_iron: both inputs smelted, iron boots still 2 ingots short", { iron_ore: 1, raw_iron: 1 }, [{ slot: "feet", item: "iron_boots", table: true, missing: [{ item: "iron_ingot", count: 2 }], smelt: [{ item: "iron_ore", count: 1 }, { item: "raw_iron", count: 1 }] }]],
    ["4 leather and 4 raw_iron: both boots 0 short, the iron piece (the better) is offered", { leather: 4, raw_iron: 4 }, [{ slot: "feet", item: "iron_boots", table: true, missing: [], smelt: [{ item: "raw_iron", count: 4 }] }]],
    // An ingredient an earlier craft of the same ready plan makes (iron_block to iron_ingot, rabbit_hide to leather, iron_nugget to
    // iron_ingot) is not short: the ready piece is offered with nothing missing. Red on the old code, which counted the last step's
    // ingredients against the bag and offered a short leather piece.
    ["1 iron_block and a crafting table: the iron chestplate is ready (9 ingots), no table needed", { iron_block: 1, crafting_table: 1 }, [{ slot: "torso", item: "iron_chestplate", table: false, missing: [], smelt: [] }]],
    ["40 iron_nugget and a crafting table: iron boots ready (4 ingots), no table needed", { iron_nugget: 40, crafting_table: 1 }, [{ slot: "feet", item: "iron_boots", table: false, missing: [], smelt: [] }]],
    ["16 rabbit_hide and a crafting table: leather boots ready, no table needed", { rabbit_hide: 16, crafting_table: 1 }, [{ slot: "feet", item: "leather_boots", table: false, missing: [], smelt: [] }]],
    ["2 iron_ingot and 18 iron_nugget: iron boots ready (4 ingots), a table needed", { iron_ingot: 2, iron_nugget: 18 }, [{ slot: "feet", item: "iron_boots", table: true, missing: [], smelt: [] }]],
    ["1 iron_block and 2 raw_iron: the iron chestplate ready from the block, no smelt", { iron_block: 1, raw_iron: 2 }, [{ slot: "torso", item: "iron_chestplate", table: true, missing: [], smelt: [] }]],
    ["1 iron_block and 4 leather: the iron chestplate ready, no smelt", { iron_block: 1, leather: 4 }, [{ slot: "torso", item: "iron_chestplate", table: true, missing: [], smelt: [] }]],
  ] as const;
  for (const [name, carried, expected] of rows) {
    const { bot } = createFakeBot({ carried });
    assert.deepEqual(armourOut(bot), expected, name);
  }
});

test("every slot worn: empty", () => {
  const { bot } = createFakeBot({ slots: { 5: { name: "iron_helmet" }, 6: { name: "iron_chestplate" }, 7: { name: "iron_leggings" }, 8: { name: "iron_boots" } }, carried: { iron_ingot: 9 } });
  assert.deepEqual(armourNext(bot), []);
});

// Review 2026-12-12 hide F2: the prompt shows the piece only with no armour worn (`armourSegments`), so a bot with any piece worn
// gets the empty answer before any craft plan is asked.
test("any piece worn: the empty answer and no craft plan is asked; none worn: the piece, planned as before", () => {
  const asked = (slots: Record<number, { name: string }>) => {
    const { bot } = createFakeBot({ slots, carried: { leather: 3 } });
    let calls = 0;
    const planner: typeof planCraftingFromInventory = (...args) => { calls += 1; return planCraftingFromInventory(...args); };
    return { answer: armourNext(bot, planner), calls };
  };
  for (const [name, slots] of [["head", { 5: { name: "iron_helmet" } }], ["torso", { 6: { name: "iron_chestplate" } }], ["legs", { 7: { name: "iron_leggings" } }], ["feet", { 8: { name: "iron_boots" } }]] as const) {
    assert.deepEqual(asked(slots), { answer: [], calls: 0 }, `${name} worn`);
  }
  const none = asked({});
  assert.deepEqual(none.answer.map(({ slot, item, table, missing, smelt }) => ({ slot, item, table, missing, smelt })), [{ slot: "feet", item: "leather_boots", table: true, missing: [{ item: "leather", count: 1 }], smelt: [] }]);
  assert.ok(none.calls > 0, "none worn: the planner is asked");
  // A piece put on after the answer was memoised ends the answer on the next read (the early return sits before the memo).
  const { bot } = createFakeBot({ carried: { leather: 3 } });
  assert.equal(armourNext(bot).length, 1);
  bot.inventory.updateSlot(bot.getEquipmentDestSlot("head"), itemOf(bot.registry, "iron_helmet", 1));
  assert.deepEqual(armourNext(bot), []);
});

test("the memo key follows the inventory", () => {
  const { bot } = createFakeBot({ carried: { leather: 3 } });
  let calls = 0;
  const planner: typeof planCraftingFromInventory = (...args) => { calls += 1; return planCraftingFromInventory(...args); };
  armourNext(bot, planner);
  assert.ok(calls > 0);
  calls = 0;
  armourNext(bot, planner);
  assert.equal(calls, 0, "unchanged bag reuses the answer");
  bot.inventory.updateSlot(9, itemOf(bot.registry, "leather", 3));
  armourNext(bot, planner);
  assert.ok(calls > 0, "a changed stack recomputes");
  const before = armourNext(bot, planner);
  calls = 0;
  bot.inventory.updateSlot(9, itemOf(bot.registry, "leather", 4));
  assert.notDeepEqual(armourNext(bot, planner), before, "a changed stack changes the answer");
  assert.ok(calls > 0, "the new count recomputes");
});

test("a planner that throws: empty, and the call still answers", () => {
  const { bot } = createFakeBot({ carried: { leather: 3 } });
  const throwing: typeof planCraftingFromInventory = () => { throw new Error("planner down"); };
  assert.deepEqual(armourNext(bot, throwing), []);
});
