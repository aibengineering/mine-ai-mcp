import assert from "node:assert/strict";
import test from "node:test";
import type { Item } from "prismarine-item";
import { createFakeClock } from "../test-support/fake-bot/fake-clock.js";
import { createFakeBot, itemOf } from "../test-support/fake-bot/index.js";
import { itemAttack } from "./combat-data.js";
import { bestGear, compareGear, type GearData, gearDataFor, meleeCooldownTicks } from "./gear-rank.js";
import { familyIndexOf } from "./item-families.js";

const VERSION = "1.21.4";
type Armour = Record<string, { armor: number; toughness: number }>;

/** Measured armour from a fixture, independent of the shipped file; the melee numbers come from the shipped data. */
const fixtureGear = (armour: Armour): GearData => ({
  attack: (item) => itemAttack(item, VERSION),
  armour: (item) => armour[item] ?? null,
});
const ARMOUR: Armour = {
  iron_chestplate: { armor: 6, toughness: 0 },
  chainmail_chestplate: { armor: 5, toughness: 0 },
  diamond_chestplate: { armor: 8, toughness: 2 },
  netherite_chestplate: { armor: 8, toughness: 0 },
};

/** A stack of `name` with `used` durability spent. */
const stack = (bot: { registry: Parameters<typeof itemOf>[0] }, name: string, used = 0): Item =>
  Object.assign(itemOf(bot.registry, name), { durabilityUsed: used });

test("melee: a diamond axe beats a stone sword, and an iron sword beats a diamond axe", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const index = familyIndexOf(bot);
  const data = gearDataFor(VERSION);
  assert.ok(compareGear(index, data, "hand", stack(bot, "diamond_axe"), stack(bot, "stone_sword")) < 0);
  assert.ok(compareGear(index, data, "hand", stack(bot, "iron_sword"), stack(bot, "diamond_axe")) < 0);
});

test("melee: a stone pickaxe beats the bare hand and a golden sword beats the pickaxe", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const data = gearDataFor(VERSION);
  const weak = ["stone_pickaxe"].map((name) => stack(bot, name));
  for (const item of weak) bot.inventory.updateSlot(9 + weak.indexOf(item), item);
  assert.deepEqual(bestGear(bot, data, bot.inventory.items()).hand, { item: weak[0], sourceSlot: 9, better: true });
  bot.inventory.updateSlot(20, stack(bot, "golden_sword"));
  assert.equal(bestGear(bot, data, bot.inventory.items()).hand.item?.name, "golden_sword");
});

test("melee: of two iron swords the one with more durability left", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const index = familyIndexOf(bot);
  const data = gearDataFor(VERSION);
  assert.ok(compareGear(index, data, "hand", stack(bot, "iron_sword", 10), stack(bot, "iron_sword", 200)) < 0);
  assert.ok(compareGear(index, data, "hand", stack(bot, "iron_sword", 200), stack(bot, "iron_sword", 10)) > 0);
});

test("cooldown: the swing wait is ceil(20 / attack speed) ticks, the bare hand's 5 for no item", () => {
  const data = gearDataFor(VERSION);
  assert.equal(meleeCooldownTicks(data, "iron_sword"), 13);
  assert.equal(meleeCooldownTicks(data, "wooden_axe"), 25);
  assert.equal(meleeCooldownTicks(data, "iron_axe"), 23);
  assert.equal(meleeCooldownTicks(data, "diamond_axe"), 20);
  assert.equal(meleeCooldownTicks(data, "iron_pickaxe"), 17);
  assert.equal(meleeCooldownTicks(data, null), 5);
});

/** Each row: the better piece first (more armor; toughness on an armor tie; a measured piece over an unmeasured one that
 *  the family ranking would put first, so ignoring the measured numbers fails the row). */
const ARMOUR_PAIRS: readonly (readonly [Armour, string, string])[] = [
  [ARMOUR, "iron_chestplate", "chainmail_chestplate"],
  [ARMOUR, "diamond_chestplate", "netherite_chestplate"],
  [{ leather_chestplate: { armor: 1, toughness: 0 } }, "leather_chestplate", "iron_chestplate"],
];

test("armour: the better measured piece ranks first in both orders", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const index = familyIndexOf(bot);
  for (const [armour, better, worse] of ARMOUR_PAIRS) {
    const data = fixtureGear(armour);
    assert.ok(compareGear(index, data, "torso", stack(bot, better), stack(bot, worse)) < 0, `${better} over ${worse}`);
    assert.ok(compareGear(index, data, "torso", stack(bot, worse), stack(bot, better)) > 0, `${worse} under ${better}`);
  }
});

test("armour: with no measured values at all the family ranking decides", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const index = familyIndexOf(bot);
  const iron = stack(bot, "iron_chestplate");
  const leather = stack(bot, "leather_chestplate");
  assert.equal(compareGear(index, fixtureGear({}), "torso", iron, leather), index.compareRank(iron, leather, "chestplate"));
  assert.ok(compareGear(index, fixtureGear({}), "torso", iron, leather) < 0);
});

test("bestGear: each slot is seeded with what it holds, and a carried piece only wins by a better number", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const data = fixtureGear(ARMOUR);
  bot.inventory.updateSlot(6, stack(bot, "diamond_chestplate"));
  assert.deepEqual(bestGear(bot, data, []).torso, { item: bot.inventory.slots[6], sourceSlot: 6, better: false });
});

test("bestGear: a worn iron chestplate keeps its seat against a carried leather one", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const data = fixtureGear(ARMOUR);
  bot.inventory.updateSlot(6, stack(bot, "iron_chestplate"));
  bot.inventory.updateSlot(9, stack(bot, "leather_chestplate"));
  assert.deepEqual(bestGear(bot, data, bot.inventory.items()).torso, { item: bot.inventory.slots[6], sourceSlot: 6, better: false });
});

test("bestGear: with nothing worn a carried iron chestplate is the best, from its window slot", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const data = fixtureGear(ARMOUR);
  bot.inventory.updateSlot(11, stack(bot, "iron_chestplate"));
  assert.deepEqual(bestGear(bot, data, bot.inventory.items()).torso, { item: bot.inventory.slots[11], sourceSlot: 11, better: true });
});

test("bestGear: a held sword listed again in the carried stacks is one candidate, from its own slot", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const data = gearDataFor(VERSION);
  bot.inventory.updateSlot(36, stack(bot, "iron_sword"));
  const best = bestGear(bot, data, bot.inventory.items()).hand;
  assert.deepEqual({ name: best.item?.name, sourceSlot: best.sourceSlot, better: best.better }, { name: "iron_sword", sourceSlot: 36, better: false });
});

test("bestGear: a held hoe that cannot beat the bare hand is not the hand's seed", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  bot.inventory.updateSlot(36, stack(bot, "wooden_hoe"));
  assert.deepEqual(bestGear(bot, gearDataFor(VERSION), bot.inventory.items()).hand, { item: null, sourceSlot: null, better: false });
});

test("shield: the one with more durability left", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const index = familyIndexOf(bot);
  const data = gearDataFor(VERSION);
  assert.ok(compareGear(index, data, "off-hand", stack(bot, "shield", 10), stack(bot, "shield", 300)) < 0);
  assert.ok(compareGear(index, data, "off-hand", stack(bot, "shield", 300), stack(bot, "shield", 10)) > 0);
});

test("bestGear: a sword in the off-hand never displaces a carried shield or becomes off-hand gear", () => {
  const { bot, inventory } = createFakeBot({ slots: { 45: { name: "iron_sword" }, 12: { name: "shield" } } });
  const data = gearDataFor(VERSION);
  assert.deepEqual(bestGear(bot, data, bot.inventory.items())["off-hand"], {
    item: bot.inventory.slots[12], sourceSlot: 12, better: true,
  });
  inventory.tossStack(bot.inventory.slots[12]!);
  assert.deepEqual(bestGear(bot, data, bot.inventory.items())["off-hand"], {
    item: null, sourceSlot: null, better: false,
  });
});

test("bestGear: an item exactly as strong as the bare hand is not gear for the hand", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const tie: GearData = { attack: (item) => itemAttack(item === "wooden_sword" ? null : item, VERSION), armour: () => null };
  bot.inventory.updateSlot(9, stack(bot, "wooden_sword"));
  assert.deepEqual(bestGear(bot, tie, bot.inventory.items()).hand, { item: null, sourceSlot: null, better: false });
});

test("armour: equal armor and toughness go to family rank, then durability left", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const index = familyIndexOf(bot);
  const data = fixtureGear({
    iron_chestplate: { armor: 6, toughness: 0 },
    leather_chestplate: { armor: 6, toughness: 0 },
  });
  const ironWorn = stack(bot, "iron_chestplate", 200);
  const leatherFresh = stack(bot, "leather_chestplate", 10);
  const rank = index.compareRank(ironWorn, leatherFresh, "chestplate");
  assert.ok(rank < 0);
  assert.equal(compareGear(index, data, "torso", ironWorn, leatherFresh), rank);
  assert.ok(compareGear(index, data, "torso", stack(bot, "iron_chestplate", 10), stack(bot, "iron_chestplate", 200)) < 0);
});

test("bestGear: an armour piece that protects nothing is no gear for its slot; an unmeasured one still fits", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const pumpkin = stack(bot, "carved_pumpkin");
  const elytra = stack(bot, "elytra");
  const best = bestGear(bot, gearDataFor(VERSION), [pumpkin, elytra]);
  assert.deepEqual({ head: best.head.item, torso: best.torso.item }, { head: null, torso: null });
  assert.equal(bestGear(bot, fixtureGear({}), [pumpkin]).head.item?.name, "carved_pumpkin");
  const toughnessOnly = fixtureGear({ iron_helmet: { armor: 0, toughness: 1 } });
  assert.equal(bestGear(bot, toughnessOnly, [stack(bot, "iron_helmet")]).head.item?.name, "iron_helmet", "toughness alone protects");
});

test("bestGear: a carried stack repeated at one window slot counts once, the first one seen", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot } = createFakeBot({ clock });
  const worn = Object.assign(stack(bot, "iron_chestplate", 200), { slot: 11 });
  const later = Object.assign(stack(bot, "iron_chestplate", 10), { slot: 11 });
  const best = bestGear(bot, fixtureGear(ARMOUR), [worn, later]).torso;
  assert.deepEqual({ sourceSlot: best.sourceSlot, used: best.item?.durabilityUsed, better: best.better }, { sourceSlot: 11, used: 200, better: true });
});
