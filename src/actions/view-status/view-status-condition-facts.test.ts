// The condition facts of view_status (plan 2026-11-07-p4-03-condition-line task 2): armour points, worn and carried armour, light, combat readout, respawn.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { viewStatusResultSchema } from "./contract.js";
import { formatViewStatusResult, observeLiveSituation } from "./view-status.js";
import { FEET, idleActivity, liveBot } from "./view-status-fixtures.test.js";
import { recordWake } from "../portal-entry/respawn-knowledge.js";
import { gearExposure } from "../../world/gear-exposure.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { observeConditionFacts } from "./condition-facts.js";

/** Open ground under the bot's feet: the fake answers sky 15 / block 0 for open air over a block (measured, light-in-cells). */
const GROUND = { "-10,98,18": "stone" } as const;

const situationOf = (bot: Bot, t: test.TestContext) => observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);

/** Every cell the bot reads above its feet reports the sky light `skyAt` gives for its height, and `null` where it says so: the scene of a shaft or a cave mouth, which the fake has no measured shape for. */
function skyByHeight(bot: Bot, skyAt: (y: number) => number | null | undefined): void {
  const read = bot.blockAt.bind(bot);
  bot.blockAt = (point, extraInfos) => {
    const sky = skyAt(Math.floor(point.y));
    if (sky === null) return null;
    const block = read(point, extraInfos);
    if (block && sky !== undefined) Object.assign(block, { skyLight: sky, light: 0 });
    return block;
  };
}

test("worn and carried armour are read from slots", (t) => {
  const bot = liveBot({ carried: { 36: { name: "stone_pickaxe" }, 9: { name: "diamond_helmet" }, 10: { name: "iron_chestplate" }, 11: { name: "iron_chestplate" } } });
  const situation = situationOf(bot, t);
  assert.deepEqual(situation.armourWorn, [
    { slot: "head", item: "diamond_helmet" },
    { slot: "torso", item: null },
    { slot: "legs", item: null },
    { slot: "feet", item: null },
  ]);
  assert.deepEqual(situation.armourCarried, [
    { item: "diamond_helmet", count: 1, slot: "head" },
    { item: "iron_chestplate", count: 2, slot: "torso" },
  ], "each carried piece with the slot it is for, summed per item; the worn helmet is not listed");
  assert.equal(situation.tools.armour.find((entry) => entry.class === "chestplate")?.item, "iron_chestplate", "tools.armour still names the best carried piece, unchanged");
});

test("view_status reports armour points, light, combat and respawn", (t) => {
  const bot = liveBot({ cells: GROUND, carried: { 36: { name: "iron_sword" }, 9: { name: "bow" }, 45: { name: "shield" } } });
  Object.assign(bot, { spawnPoint: new Vec3(FEET.x, FEET.y, FEET.z + 12) });
  const situation = situationOf(bot, t);
  assert.equal(viewStatusResultSchema.parse({ status: "succeeded", situation }).situation.light.sky, 15, "the result parses under the schema");
  assert.deepEqual(situation.light, { sky: 15, block: 0, openSkyAbove: null }, "open floor: the measured open values, and no open-sky distance to give");
  assert.deepEqual(situation.combat, { melee: "iron_sword", bow: "bow", arrows: 0, shield: "shield", exposure: gearExposure(bot).exposure, rangedItems: { bow: "bow", arrow: "arrow" } });
  assert.deepEqual(situation.respawn, { kind: "world_spawn", position: { x: FEET.x, y: FEET.y, z: FEET.z + 12 }, distance: 12 });
  assert.deepEqual([situation.vitals.armour, situation.vitals.armourToughness], [null, null], "a piece is worn and the server told no armour attribute: unknown, not 0");
});

test("view_status reports full exposure with no gear", (t) => {
  const { bot } = createFakeBot();
  assert.equal(situationOf(bot, t).combat.exposure, 1);
});

test("view_status requires exposure within its inclusive bounds", (t) => {
  const situation = situationOf(liveBot(), t);
  const { melee, bow, arrows, shield, rangedItems } = situation.combat;
  const baseCombat = { melee, bow, arrows, shield, rangedItems };
  for (const [exposure, valid] of [[0.15, true], [1, true], [0.1499, false], [1.0001, false], [undefined, false]] as const) {
    const combat = exposure === undefined ? baseCombat : { ...baseCombat, exposure };
    const parse = () => viewStatusResultSchema.parse({ status: "succeeded", situation: { ...situation, combat } });
    if (valid) assert.equal(parse().situation.combat.exposure, exposure);
    else assert.throws(parse);
  }
});

test("view_status names the bed item a player would craft, and parses it", (t) => {
  const situation = situationOf(liveBot(), t);
  assert.equal(situation.bedItem, "white_bed", "the first registry bed whose recipe takes no bed");
  assert.equal(viewStatusResultSchema.parse({ status: "succeeded", situation }).situation.bedItem, "white_bed");
  assert.equal(viewStatusResultSchema.parse({ status: "succeeded", situation: { ...situation, bedItem: null } }).situation.bedItem, null, "no bed recipe: null parses");
});

test("view_status names the chest item a player would craft, and parses it", (t) => {
  const situation = situationOf(liveBot(), t);
  assert.equal(situation.chestItem, "chest", "the first registry chest whose recipe takes no chest (trapped_chest takes one)");
  assert.equal(viewStatusResultSchema.parse({ status: "succeeded", situation }).situation.chestItem, "chest");
  assert.equal(viewStatusResultSchema.parse({ status: "succeeded", situation: { ...situation, chestItem: null } }).situation.chestItem, null, "no chest recipe: null parses");
});

test("view_status describes the last wake and parses its kind", (t) => {
  const bot = liveBot({ cells: GROUND });
  recordWake(bot, { x: FEET.x, y: FEET.y, z: FEET.z + 12 }, "overworld");
  const result = viewStatusResultSchema.parse({ status: "succeeded", situation: situationOf(bot, t) });
  assert.equal(result.situation.respawn?.kind, "last_wake");
  assert.match(formatViewStatusResult(result), /respawn where it last woke 12 blocks away/);
});

test("the open sky distance is counted up the column", (t) => {
  const bot = liveBot({ cells: GROUND });
  const feetY = Math.floor(FEET.y);
  skyByHeight(bot, (y) => (y <= feetY + 2 ? 0 : 15));
  assert.deepEqual(situationOf(bot, t).light, { sky: 0, block: 0, openSkyAbove: 3 }, "sealed at the feet and the two cells over them, open sky from the third");
});

test("a cell with no light data reads null, not dark; an unloaded column above gives no open sky distance", (t) => {
  // A world of only air has no measured light section: the fake says nothing, and so does the report (never sky 0).
  assert.deepEqual(situationOf(liveBot(), t).light, { sky: null, block: null, openSkyAbove: null }, "no light data at the feet");
  const shaft = liveBot({ cells: GROUND });
  const feetY = Math.floor(FEET.y);
  skyByHeight(shaft, (y) => (y === feetY ? 0 : y === feetY + 1 ? null : 15));
  assert.deepEqual(situationOf(shaft, t).light, { sky: 0, block: 0, openSkyAbove: null }, "the cell above is not loaded: no distance, no throw");
});

test("the text names the condition facts on one line, a null piece left out", (t) => {
  const bot = liveBot({ cells: GROUND, carried: { 36: { name: "iron_sword" }, 9: { name: "iron_chestplate" } } });
  Object.assign(bot, { spawnPoint: new Vec3(FEET.x, FEET.y, FEET.z + 12) });
  const text = formatViewStatusResult(viewStatusResultSchema.parse({ status: "succeeded", situation: situationOf(bot, t) }));
  const line = text.split("\n").find((entry) => entry.startsWith("Condition facts:"));
  assert.equal(line, "Condition facts: worn head diamond_helmet; carried armour iron_chestplate; light sky 15 block 0; combat iron_sword, shield; respawn world spawn 12 blocks away.");
});

test("gearBetter lists the carried gear that beats the worn or held piece, with its window slot", (t) => {
  const rows = [
    { bot: liveBot({ carried: { 6: { name: "leather_chestplate" }, 10: { name: "iron_chestplate" } } }), expected: [{ slot: "torso", item: "iron_chestplate", sourceSlot: 10 }], why: "a carried piece better than the worn one is listed" },
    { bot: liveBot({ carried: { 6: { name: "iron_chestplate" }, 10: { name: "leather_chestplate" } } }), expected: [], why: "the worn iron piece is better: nothing listed" },
    { bot: liveBot({ carried: { 45: null, 10: { name: "shield" } } }), expected: [{ slot: "off-hand", item: "shield", sourceSlot: 10 }], why: "empty off-hand: the bag shield is the better one, listed once" },
    { bot: liveBot({ carried: { 10: { name: "shield" } } }), expected: [], why: "a shield worn and an equal one carried: not listed" },
    { bot: liveBot({ carried: { 36: { name: "stone_sword" }, 37: { name: "iron_sword" } } }), expected: [{ slot: "hand", item: "iron_sword", sourceSlot: 37 }], why: "the best sword carried but not held is listed for the hand" },
    { bot: liveBot({ carried: { 45: { name: "iron_sword" } } }), expected: [{ slot: "hand", item: "iron_sword", sourceSlot: 45 }], why: "a sword in the off-hand with the hand empty is the hand's candidate, as equip best would move it" },
    { bot: liveBot(), expected: [], why: "nothing better gives []" },
  ];
  for (const { bot, expected, why } of rows) assert.deepEqual(situationOf(bot, t).gearBetter, expected, why);
});

test("gearBetter: a carved pumpkin and an elytra protect nothing, so they are no gear; an iron helmet still is", (t) => {
  // Slot 5 (the head) is emptied: liveBot wears a diamond helmet by default.
  const bare = liveBot({ carried: { 5: null, 9: { name: "carved_pumpkin" }, 10: { name: "elytra" } } });
  assert.deepEqual(situationOf(bare, t).gearBetter, [], "nothing worn and no armour value: no gear for the head or torso");
  const withHelmet = liveBot({ carried: { 5: null, 9: { name: "carved_pumpkin" }, 10: { name: "elytra" }, 11: { name: "iron_helmet" } } });
  assert.deepEqual(situationOf(withHelmet, t).gearBetter, [{ slot: "head", item: "iron_helmet", sourceSlot: 11 }]);
});

test("view_status exposes craftable improvements", (t) => {
  const { bot } = createFakeBot({ carried: { iron_ingot: 9, stick: 2 } });
  const situation = situationOf(bot, t);
  assert.ok(situation.gearCraftable.some((entry) => entry.slot === "torso" && entry.item === "iron_chestplate" && entry.table));
  assert.deepEqual(viewStatusResultSchema.parse({ status: "succeeded", situation }).situation.gearCraftable, situation.gearCraftable);
});

test("view_status exposes the next tool upgrade through its contract", (t) => {
  const { bot } = createFakeBot({ carried: { stone_pickaxe: 1 } });
  const situation = situationOf(bot, t);
  assert.equal(situation.toolUpgrade?.next, "iron_pickaxe");
  assert.deepEqual(viewStatusResultSchema.parse({ status: "succeeded", situation }).situation.toolUpgrade, situation.toolUpgrade);
});

test("no armour worn: the first piece an empty slot could make and what it lacks; a ready piece is offered with nothing missing", () => {
  const { bot } = createFakeBot({ carried: { leather: 3 } });
  assert.deepEqual(observeConditionFacts(bot).armourNext, [{ slot: "feet", item: "leather_boots", table: true, missing: [{ item: "leather", count: 1 }], smelt: [] }]);
  const ready = createFakeBot({ carried: { leather: 4, crafting_table: 1 } }).bot;
  assert.deepEqual(observeConditionFacts(ready).armourNext, [{ slot: "feet", item: "leather_boots", table: false, missing: [], smelt: [] }]);
});
