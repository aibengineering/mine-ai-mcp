import minecraftData from "minecraft-data";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { createFamilyIndex, familyIndexOf } from "../../world/item-families.js";
import { gearDataFor } from "../../world/gear-rank.js";
import { watchServerTags } from "../../world/server-tags.js";
import { carriesCombatWeapon, combatReadout, equipCombatLoadout, readCombatItems, selectCombatLoadout, selectMeleeLoadout } from "./equipment.js";

const registry = minecraftData("1.21.4");
const data = gearDataFor("1.21.4");
// The package exports a CommonJS loader; its default declaration is not callable under NodeNext.
const loadItem = createRequire(import.meta.url)("prismarine-item") as typeof import("prismarine-item").default;
const Item = loadItem(registry);
const item = (name: string) => new Item(registry.itemsByName[name]!.id, 1);
const idOf = (name: string) => registry.itemsByName[name]!.id;

/** A bot whose server sent no tags: the shipped 1.21.4 tags answer. */
function shippedIndex() {
  return familyIndexOf(createFakeBot().bot);
}

/** A bot that listens for the server's `tags` packet, as the runtime host does. */
function watchedBot(options: Parameters<typeof createFakeBot>[0] = {}) {
  const harness = createFakeBot(options);
  watchServerTags(harness.bot);
  return harness;
}

test("melee falls back to the best carried tool family, including when a bow is unloaded", () => {
  const index = shippedIndex();
  const axe = item("iron_axe");
  assert.deepEqual(selectCombatLoadout(index, [item("diamond_shovel"), item("wooden_pickaxe"), axe], { x: 2, y: 0, z: 0 }, data), {
    kind: "melee",
    weapon: axe,
    shield: null,
    // P4-07 D3: the measured iron axe speed is 0.9 attacks/s.
    cooldownTicks: 23,
  });
  const stoneAxe = item("stone_axe");
  assert.deepEqual(selectCombatLoadout(index, [item("bow"), stoneAxe], { x: 10, y: 0, z: 0 }, data), {
    kind: "melee",
    weapon: stoneAxe,
    shield: null,
    cooldownTicks: 25,
  });
});

test("a usable bow yields to melee at the six-block boundary", () => {
  const index = shippedIndex();
  const bow = item("bow");
  const sword = item("iron_sword");
  const shield = item("shield");
  const carried = [bow, item("arrow"), sword, shield];

  assert.deepEqual(selectCombatLoadout(index, carried, { x: 6, y: 0, z: 0 }, data), {
    kind: "melee",
    weapon: sword,
    shield,
    cooldownTicks: 13,
  });
  assert.deepEqual(selectCombatLoadout(index, carried, { x: 6.01, y: 0, z: 0 }, data), { kind: "bow", weapon: bow, shield });
});

test("each supported arrow makes a bow usable on every shipped version; an unloaded bow leaves an empty hand", () => {
  for (const version of ["1.21.4", "1.20.4", "1.19.4"]) {
    const { bot } = createFakeBot({ version });
    const VersionItem = loadItem(bot.registry);
    const make = (name: string) => new VersionItem(bot.registry.itemsByName[name]!.id, 1);
    const bow = make("bow");
    for (const arrow of ["arrow", "spectral_arrow", "tipped_arrow"]) {
      assert.deepEqual(selectCombatLoadout(familyIndexOf(bot), [bow, make(arrow)], { x: 10, y: 0, z: 0 }, gearDataFor(bot.version)), {
        kind: "bow", weapon: bow, shield: null,
      }, `${version} ${arrow}`);
    }
  }
  assert.deepEqual(selectCombatLoadout(shippedIndex(), [item("bow")], { x: 10, y: 0, z: 0 }, data), {
    kind: "melee",
    weapon: null,
    shield: null,
    cooldownTicks: 5,
  });
});

test("a nearby target above melee height uses the carried bow without changing ground melee selection", () => {
  const index = shippedIndex();
  const bow = item("bow");
  const sword = item("iron_sword");
  const carried = [bow, sword, item("arrow")];
  assert.equal(selectCombatLoadout(index, carried, { x: 3, y: 4, z: 0 }, data).kind, "bow");
  assert.equal(selectCombatLoadout(index, carried, { x: 3, y: 3, z: 0 }, data).kind, "melee");
  assert.equal(selectCombatLoadout(index, carried, { x: 5, y: 0, z: 0 }, data).kind, "melee");
  assert.equal(selectCombatLoadout(index, [bow, sword], { x: 3, y: 4, z: 0 }, data).kind, "melee");
});

test("best ranked melee weapon: a netherite sword beats a diamond and a stone sword, whatever the carried order", () => {
  const index = shippedIndex();
  const netherite = item("netherite_sword");
  for (const carried of [
    [item("stone_sword"), item("diamond_sword"), netherite],
    [netherite, item("stone_sword"), item("diamond_sword")],
    [item("diamond_sword"), netherite, item("stone_sword")],
  ]) {
    assert.equal(selectMeleeLoadout(index, carried, data).weapon, netherite);
  }
});

test("measured damage per second ranks weapons across families", () => {
  const index = shippedIndex();
  const stoneSword = item("stone_sword");
  const axe = item("netherite_axe");
  // P4-07 D3: 10 damage/s beats the stone sword's 8, regardless of family.
  assert.deepEqual(selectMeleeLoadout(index, [axe, stoneSword], data), {
    kind: "melee",
    weapon: axe,
    shield: null,
    cooldownTicks: 20,
  });
  const rest = ["netherite_axe", "netherite_pickaxe", "netherite_shovel", "netherite_hoe"];
  // P4-07 D3: every hoe is at or below the bare hand's damage/s.
  const cooldowns = [20, 17, 20, 5];
  rest.forEach((name, position) => {
    const loadout = selectMeleeLoadout(index, rest.slice(position).map(item), data);
    assert.equal(loadout.weapon?.name ?? null, position === 3 ? null : name);
    assert.equal(loadout.cooldownTicks, cooldowns[position]);
  });
});

test("materials rank by measured damage per second, then remaining durability", () => {
  const index = shippedIndex();
  // Axes use their individual speeds; hoes do not beat the hand after the hurt window.
  for (const { tool, order, usable } of [
    { tool: "sword", order: ["netherite", "diamond", "iron", "stone", "wooden", "golden"], usable: 6 },
    { tool: "axe", order: ["netherite", "diamond", "iron", "stone", "golden", "wooden"], usable: 6 },
    { tool: "pickaxe", order: ["netherite", "diamond", "iron", "stone", "wooden", "golden"], usable: 6 },
    { tool: "shovel", order: ["netherite", "diamond", "iron", "stone", "wooden", "golden"], usable: 6 },
    { tool: "hoe", order: ["netherite", "diamond", "iron", "stone", "wooden", "golden"], usable: 0 },
  ]) {
    for (let dropped = 0; dropped < order.length; dropped++) {
      const carried = order.slice(dropped).reverse().map((material) => item(`${material}_${tool}`));
      assert.equal(selectMeleeLoadout(index, carried, data).weapon?.name ?? null,
        dropped < usable ? `${order[dropped]}_${tool}` : null, `${tool} from ${order[dropped]}`);
    }
  }
});

test("a bow with only an arrow a datapack added to the arrows tag is usable (B4)", () => {
  const { bot, emitTags } = watchedBot();
  const bow = item("bow");
  assert.equal(selectCombatLoadout(familyIndexOf(bot), [bow, item("stick")], { x: 10, y: 0, z: 0 }, gearDataFor(bot.version)).kind, "melee", "a stick is no arrow yet");
  emitTags([{ tagType: "minecraft:item", tags: [{ tagName: "minecraft:arrows", entries: [idOf("stick"), idOf("arrow")] }, { tagName: "minecraft:enchantable/bow", entries: [idOf("bow")] }] }]);
  assert.deepEqual(selectCombatLoadout(familyIndexOf(bot), [bow, item("stick")], { x: 10, y: 0, z: 0 }, gearDataFor(bot.version)), { kind: "bow", weapon: bow, shield: null });
});

test("an item the override files put in the shield family is the loadout's shield", () => {
  const { bot } = createFakeBot();
  const index = createFamilyIndex(bot, [{ namespace: "test", families: { shield: ["stick"] }, exclude: {}, data: {} }]);
  assert.equal(selectMeleeLoadout(index, [item("stone_sword"), item("stick")], data).shield?.name, "stick");
  assert.equal(selectMeleeLoadout(shippedIndex(), [item("stone_sword"), item("stick")], data).shield, null, "no override: a stick is no shield");
});

test("the shield stays: the vanilla shield in the off-hand is kept, the weapon alone is equipped", async () => {
  // The sword sits in a hotbar slot that is not selected, so equipping it is a real equip.
  const { bot } = createFakeBot({ slots: { 45: { name: "shield" }, 37: { name: "stone_sword" } } });
  const equip = mock.method(bot, "equip");
  const loadout = selectMeleeLoadout(familyIndexOf(bot), readCombatItems(bot), gearDataFor(bot.version));
  assert.equal(loadout.shield?.name, "shield");
  await equipCombatLoadout(bot, loadout);
  assert.deepEqual(equip.mock.calls.map((call) => call.arguments[1]), ["hand"]);
  await equipCombatLoadout(bot, selectMeleeLoadout(familyIndexOf(bot), readCombatItems(bot), gearDataFor(bot.version)));
  assert.deepEqual(equip.mock.calls.map((call) => call.arguments[1]), ["hand"], "a second turn changes nothing");
});

test("a tags packet cannot make an unmeasured sword beat the bare hand", () => {
  const { bot, emitTags } = watchedBot({ carried: { stick: 1, stone_axe: 1 } });
  const choose = () => selectMeleeLoadout(familyIndexOf(bot), readCombatItems(bot), gearDataFor(bot.version));
  assert.equal(choose().weapon?.name, "stone_axe");
  emitTags([{ tagType: "minecraft:item", tags: [
    { tagName: "minecraft:swords", entries: [idOf("stick")] },
    { tagName: "minecraft:axes", entries: [idOf("stone_axe")] },
  ] }]);
  const after = choose();
  // P4-07 D3: tag membership supplies no attack values, so the measured axe stays.
  assert.equal(after.weapon?.name, "stone_axe");
  assert.equal(after.cooldownTicks, 25);
});

for (const { name, carried, weapon, cooldownTicks } of [
  { name: "the reflex swings a diamond axe over a stone sword", carried: ["stone_sword", "diamond_axe"], weapon: "diamond_axe", cooldownTicks: 20 },
  { name: "a wooden pickaxe alone is a weapon", carried: ["wooden_pickaxe"], weapon: "wooden_pickaxe", cooldownTicks: 17 },
  { name: "a stone pickaxe alone is a weapon", carried: ["stone_pickaxe"], weapon: "stone_pickaxe", cooldownTicks: 17 },
  { name: "a wooden shovel alone is a weapon", carried: ["wooden_shovel"], weapon: "wooden_shovel", cooldownTicks: 20 },
  { name: "an iron hoe ties the hand", carried: ["iron_hoe"], weapon: null, cooldownTicks: 5 },
  { name: "an iron axe waits 23 ticks", carried: ["iron_axe"], weapon: "iron_axe", cooldownTicks: 23 },
  { name: "a sword alone keeps 13 ticks", carried: ["iron_sword"], weapon: "iron_sword", cooldownTicks: 13 },
]) test(name, () => {
  const { bot } = createFakeBot({ carried: Object.fromEntries(carried.map(name => [name, 1])) });
  const loadout = selectMeleeLoadout(familyIndexOf(bot), readCombatItems(bot), gearDataFor(bot.version));
  assert.equal(loadout.weapon?.name ?? null, weapon);
  assert.equal(loadout.cooldownTicks, cooldownTicks);
  assert.equal(combatReadout(bot).melee, weapon);
  if (name === "a stone pickaxe alone is a weapon") assert.equal(carriesCombatWeapon(bot), true);
});

/** Slots 9-44 (the main inventory and the hotbar) hold dirt, except the names given: null leaves a slot empty. */
function bagWith(named: Record<number, string | null>): Record<number, { name: string } | null> {
  const slots: Record<number, { name: string } | null> = {};
  for (let slot = 9; slot <= 44; slot++) slots[slot] = { name: "dirt" };
  for (const [slot, name] of Object.entries(named)) slots[Number(slot)] = name === null ? null : { name };
  return slots;
}

/** The names of the player window's slots 9-45 (the main inventory, the hotbar, the off-hand), null where empty. */
function playerSlotNames(bot: { inventory: { slots: readonly ({ name: string } | null | undefined)[] } }): (string | null)[] {
  return Array.from({ length: 37 }, (_, index) => bot.inventory.slots[index + 9]?.name ?? null);
}

/** Item entities on the ground: a dropped stack is one. */
function droppedItems(bot: { entities: Record<number, { name?: string }> }): number {
  return Object.values(bot.entities).filter((entity) => entity.name === "item").length;
}

test("a full bag keeps a held stone hoe in hand: an empty hand would toss it (s3 B2)", async () => {
  const { bot } = createFakeBot({ slots: bagWith({ 36: "stone_hoe" }) });
  const before = playerSlotNames(bot);
  const unequip = mock.method(bot, "unequip");
  const tossed = mock.method(bot, "tossStack");
  await equipCombatLoadout(bot, selectMeleeLoadout(familyIndexOf(bot), readCombatItems(bot), gearDataFor(bot.version)));
  assert.equal(bot.heldItem?.name, "stone_hoe");
  assert.deepEqual(playerSlotNames(bot), before, "the bag, the hotbar and the off-hand are unchanged");
  assert.equal(droppedItems(bot), 0, "no item entity on the ground");
  assert.equal(unequip.mock.callCount(), 0, "no unequip of the hand");
  assert.equal(tossed.mock.callCount(), 0, "no dropped stack");
});

for (const ticksPerSecond of [20, 10]) {
  test(`one empty main slot: the hand empties and the stone hoe sits in slot 20 at ${ticksPerSecond} tps (s3 B2)`, async () => {
    const { bot, clock, server } = createFakeBot({ slots: bagWith({ 36: "stone_hoe", 20: null }), server: { ticksPerSecond } });
    const tossed = mock.method(bot, "tossStack");
    const startTick = server.gameTime;
    await clock.settle(equipCombatLoadout(bot, selectMeleeLoadout(familyIndexOf(bot), readCombatItems(bot), gearDataFor(bot.version))), 5_000);
    // The fake answers the click at the server's next tick: wait the 40-tick bound of a window answer, in server ticks.
    await clock.advance((40 * 1_000) / ticksPerSecond);
    assert.ok(server.gameTime - startTick >= 40, `the server ran ${server.gameTime - startTick} ticks at ${ticksPerSecond} tps`);
    assert.equal(bot.heldItem, null);
    assert.equal(bot.inventory.slots[20]?.name, "stone_hoe");
    assert.equal(droppedItems(bot), 0, "no item entity on the ground");
    assert.equal(tossed.mock.callCount(), 0, "the hoe is put away, not dropped");
  });
}

test("a stopped server and an abort mid-equip leave the stone hoe in hand or in slot 20, never on the ground (s3 B2)", async () => {
  const { bot, clock, server } = createFakeBot({ slots: bagWith({ 36: "stone_hoe", 20: null }) });
  const unequip = mock.method(bot, "unequip");
  const tossed = mock.method(bot, "tossStack");
  server.stop();
  const owner = new AbortController();
  const equip = equipCombatLoadout(bot, selectMeleeLoadout(familyIndexOf(bot), readCombatItems(bot), gearDataFor(bot.version)), owner.signal);
  // The stopped server answers nothing for a second of clock; the click branch has started by then.
  await clock.advance(1_000);
  assert.equal(unequip.mock.callCount(), 1, "the click branch started before the abort");
  owner.abort();
  await clock.settle(equip.then(() => undefined, () => undefined), 5_000);
  const kept = bot.heldItem?.name === "stone_hoe" || bot.inventory.slots[20]?.name === "stone_hoe";
  assert.ok(kept, "the stone hoe is in hand or in slot 20");
  assert.equal(droppedItems(bot), 0, "no item entity on the ground");
  assert.equal(tossed.mock.callCount(), 0);
});

// The kept state is the full-bag test's: a stone hoe held, nothing selected. This bag is that bag after one dirt stack is
// removed (slot 10) and a stone sword is in the bag (slot 9): the next selection picks the sword and the equip takes it.
test("the next action from a kept hoe on a full bag: a stone sword in the bag is equipped (s3 B2 new end state)", async () => {
  const { bot } = createFakeBot({ slots: bagWith({ 36: "stone_hoe", 9: "stone_sword", 10: null }) });
  const loadout = selectMeleeLoadout(familyIndexOf(bot), readCombatItems(bot), gearDataFor(bot.version));
  assert.equal(loadout.weapon?.name, "stone_sword");
  await equipCombatLoadout(bot, loadout);
  assert.equal(bot.heldItem?.name, "stone_sword");
});

test("combatReadout gives the reflex's melee, a bow without arrows, the arrow count and the shield", () => {
  const empty = combatReadout(createFakeBot({ carried: { iron_sword: 1, bow: 1, shield: 1 } }).bot);
  assert.deepEqual(empty, { melee: "iron_sword", bow: "bow", arrows: 0, shield: "shield" }, "a bow with no arrows is still reported, with 0 arrows");
  assert.deepEqual(combatReadout(createFakeBot().bot), { melee: null, bow: null, arrows: 0, shield: null }, "bare hands: nothing");
  // The held stack is read twice by `readCombatItems` (hand, then inventory): the count must not double it.
  const inHand = combatReadout(createFakeBot({ slots: { 36: { name: "arrow", count: 12 }, 9: { name: "bow" } } }).bot);
  assert.equal(inHand.arrows, 12, "12 arrows in the held slot are 12, not 24");
  const offHand = combatReadout(createFakeBot({ slots: { 45: { name: "arrow", count: 7 }, 10: { name: "spectral_arrow", count: 5 } } }).bot);
  assert.equal(offHand.arrows, 12, "the off-hand and a carried stack of another arrow kind add up, each slot once");
});
