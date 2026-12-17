import assert from "node:assert/strict";
import test from "node:test";
import { bestTool, consumedBy, heldKinds, junkHint, junkStacks, kindOf, neededItems, storeHintFor } from "./inventory-room.ts";
import { FakeRuntime, vanillaItemFamilies } from "./testing.ts";

const stack = (name: string, count: number) => ({ name, count, families: vanillaItemFamilies(name) });
const worn = (name: string, remaining: number, maximum: number) => ({ name, count: 1, durability: { remaining, maximum }, families: vanillaItemFamilies(name) });
const snapshot = (inventory: { name: string; count: number; families?: string[] }[], foods: string[] = []) => ({ inventory, foods: foods.map((name) => ({ name, hunger: 4, count: 1 })) }) as never;

test("neededItems: tools, armour, stations, foods, the house bill and the items being fetched", () => {
  const carried = snapshot([stack("stone_pickaxe", 1), stack("iron_boots", 1), stack("crafting_table", 1), stack("bread", 3), stack("snowball", 90), stack("oak_planks", 40)], ["bread"]);
  const needed = neededItems(carried, { houseBill: ["oak_planks"], wanted: new Set(["coal"]) });
  assert.deepEqual([...needed].sort(), ["bread", "coal", "crafting_table", "iron_boots", "oak_planks", "stone_pickaxe"]);
  assert.equal(needed.has("snowball"), false);
});

test("junkHint names the junk with whole counts and slots, most slots first, at most 6", () => {
  const snowballs = Array.from({ length: 15 }, (_, index) => stack("snowball", index === 0 ? 8 : 16));
  const carried = snapshot([...snowballs, stack("granite", 64), stack("stone_axe", 1), ...["a", "b", "c", "d", "e", "f"].map((n) => stack(`junk_${n}`, 1))]);
  const hint = junkHint(carried, neededItems(carried));
  assert.match(hint, /232 snowball \(15 slots\)/u);
  assert.match(hint, /64 granite \(1 slot\)/u);
  assert.doesNotMatch(hint, /stone_axe/u);
  assert.ok(hint.indexOf("snowball") < hint.indexOf("granite"));
  assert.ok(hint.includes('{"skill":"drop_item","items":[{"item":"snowball"},{"item":"granite"}'));
  assert.doesNotMatch(hint, /junk_f/u, "six at most");
});

test("junkHint with everything needed says to give something up", () => {
  const carried = snapshot([stack("stone_axe", 1)]);
  assert.match(junkHint(carried, neededItems(carried)), /everything you carry is needed/u);
});

const STORE_FIRST = 'your inventory is full: nothing you are doing needs 64 cobblestone (1 slot): keep them at home first with one store_items step, without counts ({"skill":"store_items","items":[{"item":"cobblestone"}]}) (your home is 140 blocks away); drop_item buries them only when you cannot store';
const DROP_TODAY = 'your inventory is full: nothing you are doing needs 64 cobblestone (1 slot): drop them all in one drop_item step, without counts ({"skill":"drop_item","items":[{"item":"cobblestone"}]})';
const NONE = new Set<string>();

test("junkHint with a home whose chest has room puts store_items first and drop_item last (owner 2026-12-11: storing before dropping)", () => {
  const carried = snapshot([stack("cobblestone", 64)]);
  assert.equal(junkHint(carried, neededItems(carried), { distance: 140, room: true, chestItem: null, held: NONE }), STORE_FIRST);
  assert.equal(junkHint(carried, neededItems(carried), { distance: 139.6, room: true, chestItem: "chest", held: NONE }), STORE_FIRST, "the chest item is named only when there is no room");
  assert.equal(junkHint(carried, neededItems(carried), { distance: 0.4, room: true, chestItem: null, held: NONE }), STORE_FIRST.replace("140 blocks", "0 blocks"), "the distance is rounded");
});

test("junkHint with a home and no chest to store into keeps the drop and says what makes storing possible", () => {
  const carried = snapshot([stack("cobblestone", 64)]);
  const needed = neededItems(carried);
  assert.equal(junkHint(carried, needed, { distance: 140, room: false, chestItem: "chest", held: NONE }), `${DROP_TODAY}; store_items keeps them at home once a chest is there or carried (get_items chest)`);
  assert.equal(junkHint(carried, needed, { distance: 140, room: false, chestItem: null, held: NONE }), `${DROP_TODAY}; store_items keeps them at home once a chest is there or carried`);
  assert.equal(junkHint(carried, needed, null), DROP_TODAY, "no home: byte for byte today's text");
  assert.equal(junkHint(carried, needed), DROP_TODAY, "no argument: today's text");
});

test("junkHint with everything needed says store once, or today's text without a store hint", () => {
  const carried = snapshot([stack("stone_axe", 1)]);
  const needed = neededItems(carried);
  assert.equal(junkHint(carried, needed), "everything you carry is needed: give up something you need least, or store it");
  assert.equal(junkHint(carried, needed, { distance: 9, room: true, chestItem: null, held: NONE }), "everything you carry is needed: give up something you need least, or store it");
  assert.equal(junkHint(carried, needed, { distance: 9, room: false, chestItem: "chest", held: NONE }), "everything you carry is needed: give up something you need least; store_items keeps them at home once a chest is there or carried (get_items chest)", "no chest to store into: its own 'or store it' goes, the clause says it once");
  assert.equal(junkHint(carried, needed, { distance: 9, room: false, chestItem: null, held: NONE }), "everything you carry is needed: give up something you need least; store_items keeps them at home once a chest is there or carried");
});

test("storeHintFor: no home gives none; a carried container makes room; the chest item and the held kinds are the status's and the home's", () => {
  const withChest = { inventory: [stack("cobblestone", 64), stack("chest", 1)], chestItem: "chest" };
  const without = { inventory: [stack("cobblestone", 64)], chestItem: "barrel" };
  assert.equal(storeHintFor(without, null), null);
  assert.deepEqual(storeHintFor(without, { distance: 12, room: false, held: NONE }), { distance: 12, room: false, chestItem: "barrel", held: NONE });
  assert.deepEqual(storeHintFor(without, { distance: 12, room: true, held: NONE }), { distance: 12, room: true, chestItem: "barrel", held: NONE });
  assert.deepEqual(storeHintFor(withChest, { distance: 12, room: false, held: NONE }), { distance: 12, room: true, chestItem: "chest", held: NONE }, "a carried container is room");
  assert.deepEqual(storeHintFor({ inventory: [stack("cobblestone", 64)] }, { distance: 3, room: false, held: NONE }), { distance: 3, room: false, chestItem: null, held: NONE }, "an older status has no chest item");
  const held = new Set(["cobblestone"]);
  assert.deepEqual(storeHintFor(without, { distance: 12, room: true, held }), { distance: 12, room: true, chestItem: "barrel", held }, "the held kinds of the home are copied");
});

test("heldKinds: a kind is held when the chests hold a full stack of it, summed over them, on each side of the stack size (T10)", () => {
  const heldOf = (...chests: [string, number][][]) => [...heldKinds(chests.map((items) => ({ items: items.map(([item, count]) => ({ item, count })) })))].sort();
  assert.deepEqual(heldOf([["cobblestone", 63]]), [], "63 of a 64 stack");
  assert.deepEqual(heldOf([["cobblestone", 64]]), ["cobblestone"], "a full stack");
  assert.deepEqual(heldOf([["egg", 15]]), [], "a stack of 16");
  assert.deepEqual(heldOf([["egg", 16]]), ["egg"], "a full stack of 16");
  assert.deepEqual(heldOf([["stone_pickaxe", 1]]), ["stone_pickaxe"], "a tool does not stack: one is full");
  assert.deepEqual(heldOf([["not_an_item", 1]]), ["not_an_item"], "an unknown item counts as a stack of 1");
  assert.deepEqual(heldOf([["cobblestone", 40]], [["cobblestone", 24]]), ["cobblestone"], "40 and 24 make 64 over two chests");
  assert.deepEqual(heldOf([["cobblestone", 40]], [["cobblestone", 23]]), [], "40 and 23 make 63");
  assert.deepEqual(heldOf([], [["cobblestone", 300]], []), ["cobblestone"], "a chest without items adds nothing; an empty one adds nothing");
  assert.deepEqual(heldKinds([{}]), new Set(), "a chest never opened adds nothing");
});

test("junkHint with a home chest that holds a full stack of a junk kind: store the rest, drop the held kind at once (owner 2026-12-12)", () => {
  const held = { distance: 140, room: true, chestItem: null, held: new Set(["cobblestone"]) };
  const carried = snapshot([stack("cobblestone", 64), stack("dirt", 12)]);
  assert.equal(junkHint(carried, neededItems(carried), held), 'your inventory is full: nothing you are doing needs 64 cobblestone (1 slot), 12 dirt (1 slot): keep dirt at home first with one store_items step, without counts ({"skill":"store_items","items":[{"item":"dirt"}]}) (your home is 140 blocks away); your home chests already hold cobblestone, so drop it with one drop_item step, without counts ({"skill":"drop_item","items":[{"item":"cobblestone"}]})');
  const three = snapshot([stack("cobblestone", 64), stack("dirt", 12), stack("gravel", 5)]);
  assert.equal(junkHint(three, neededItems(three), { ...held, held: new Set(["cobblestone", "dirt"]) }), 'your inventory is full: nothing you are doing needs 64 cobblestone (1 slot), 12 dirt (1 slot), 5 gravel (1 slot): keep gravel at home first with one store_items step, without counts ({"skill":"store_items","items":[{"item":"gravel"}]}) (your home is 140 blocks away); your home chests already hold cobblestone, dirt, so drop them with one drop_item step, without counts ({"skill":"drop_item","items":[{"item":"cobblestone"},{"item":"dirt"}]})', "two held kinds: them");
  assert.equal(junkHint(carried, neededItems(carried), { ...held, held: new Set(["cobblestone", "dirt"]) }), 'your inventory is full: nothing you are doing needs 64 cobblestone (1 slot), 12 dirt (1 slot): drop them all in one drop_item step, without counts ({"skill":"drop_item","items":[{"item":"cobblestone"},{"item":"dirt"}]})', "every shown kind held: drop them all, no store clause");
});

test("junkHint with every shown kind held drops them all, with no store clause", () => {
  const carried = snapshot([stack("cobblestone", 64)]);
  assert.equal(junkHint(carried, neededItems(carried), { distance: 140, room: true, chestItem: null, held: new Set(["cobblestone"]) }), DROP_TODAY);
});

test("junkHint with no room keeps the drop clause whatever is held, and the held kinds change nothing without a store hint", () => {
  const carried = snapshot([stack("cobblestone", 64)]);
  const needed = neededItems(carried);
  const heldCobble = new Set(["cobblestone"]);
  assert.equal(junkHint(carried, needed, { distance: 140, room: false, chestItem: "chest", held: heldCobble }), `${DROP_TODAY}; store_items keeps them at home once a chest is there or carried (get_items chest)`);
  assert.equal(junkHint(carried, needed, null), DROP_TODAY);
});

// A control, not a red proof: the old code passes it too (it never names a seventh kind). It guards the six-kind cap that the held text keeps (test-writing T9).
test("a seventh junk kind, beyond the six shown, is in neither list", () => {
  const carried = snapshot(["a", "b", "c", "d", "e", "f", "g"].map((letter) => stack(`junk_${letter}`, 1)));
  const hint = junkHint(carried, new Set(), { distance: 140, room: true, chestItem: null, held: new Set(["junk_g"]) });
  assert.doesNotMatch(hint, /junk_g/u);
  assert.match(hint, /^your inventory is full: nothing you are doing needs 1 junk_a \(1 slot\), .*junk_f \(1 slot\): keep them at home first with one store_items step/u);
});

test("a carried container is needed: neededItems holds it, junkStacks and junkHint never list it", () => {
  const carried = snapshot([stack("cobblestone", 64), { name: "chest", count: 2, families: vanillaItemFamilies("chest") }, stack("dirt", 5)]);
  const needed = neededItems(carried);
  assert.equal(needed.has("chest"), true);
  assert.deepEqual(junkStacks(carried, needed).map((junk) => junk.name), ["cobblestone", "dirt"]);
  assert.doesNotMatch(junkHint(carried, needed), /chest/u);
});

// A control, not a red proof: the old code keeps these too (the family container holds them all). It guards the storage containers a bot keeps (D3.6).
test("a carried chest, barrel and shulker box are needed: the storage family, never listed as junk", () => {
  const carried = snapshot([stack("cobblestone", 64), stack("chest", 1), stack("barrel", 1), stack("shulker_box", 1)]);
  const needed = neededItems(carried);
  assert.deepEqual(["chest", "barrel", "shulker_box"].filter((name) => !needed.has(name)), []);
  assert.deepEqual(junkStacks(carried, needed).map((junk) => junk.name), ["cobblestone"]);
});

// Red on the old code: the family container held the hopper, so the old code kept it (D3.6: a hopper is not a storage container).
test("a carried hopper is junk: neededItems does not hold it, junkStacks and junkHint list it", () => {
  const carried = snapshot([stack("cobblestone", 64), stack("hopper", 1), stack("chest", 1)]);
  const needed = neededItems(carried);
  assert.equal(needed.has("hopper"), false);
  assert.equal(needed.has("chest"), true);
  assert.deepEqual(junkStacks(carried, needed).map((junk) => junk.name), ["cobblestone", "hopper"]);
  assert.match(junkHint(carried, needed), /hopper \(1 slot\)/u);
});

// Red on the old code: the family container held the dropper and the dispenser, so the old code kept them (D3.6: neither stores items for the bot).
test("a carried dropper and dispenser are junk too: the family storage holds neither", () => {
  const carried = snapshot([stack("cobblestone", 64), stack("dropper", 1), stack("dispenser", 1)]);
  const needed = neededItems(carried);
  assert.equal(needed.has("dropper"), false);
  assert.equal(needed.has("dispenser"), false);
  assert.deepEqual(junkStacks(carried, needed).map((junk) => junk.name), ["cobblestone", "dispenser", "dropper"]);
});

// Red on the old code: storeHintFor read the family container, so a carried hopper gave room (D3.6).
test("storeHintFor: a carried hopper is no room; a carried chest or barrel is room (the storage family)", () => {
  const hopper = { inventory: [stack("cobblestone", 64), stack("hopper", 1)], chestItem: "chest" };
  assert.equal(storeHintFor(hopper, { distance: 12, room: false, held: NONE })?.room, false, "a hopper is not room");
  const barrel = { inventory: [stack("barrel", 1)], chestItem: "barrel" };
  assert.equal(storeHintFor(barrel, { distance: 12, room: false, held: NONE })?.room, true, "a barrel is room");
  assert.equal(storeHintFor({ inventory: [stack("chest", 1)], chestItem: "chest" }, { distance: 12, room: false, held: NONE })?.room, true, "a chest is room");
});

test("neededItems: an item the objective names is never junk, and neither is the block a step mines (live 2026-10-11: Theo's hint dropped cobblestone for \"Mine cobblestone\")", () => {
  const carried = snapshot([stack("cobblestone", 256), stack("dirt", 128), stack("oak_log", 4)]);
  const needed = neededItems(carried, { objective: "Mine cobblestone", wanted: new Set(["oak_log"]) });
  assert.deepEqual([...needed].sort(), ["cobblestone", "oak_log"]);
  const hint = junkHint(carried, needed);
  assert.match(hint, /128 dirt/u);
  assert.doesNotMatch(hint, /cobblestone|oak_log/u);
  assert.equal(neededItems(carried, { objective: "Mine something else" }).has("cobblestone"), false);
});

test("junkStacks lists the unneeded kinds with their stacks in inventory order, most slots first", () => {
  const carried = snapshot([stack("dirt", 30), stack("cobblestone", 64), stack("gravel", 40), stack("dirt", 5), stack("stone_axe", 1)]);
  const junk = junkStacks(carried, new Set(["cobblestone", "stone_axe"]));
  assert.deepEqual(junk, [
    { name: "dirt", count: 35, slots: 2, stacks: [30, 5] },
    { name: "gravel", count: 40, slots: 1, stacks: [40] },
  ]);
  assert.deepEqual(junkStacks(carried, new Set(["dirt", "gravel", "cobblestone", "stone_axe"])), []);
});

test("consumedBy: a craft's whole recipe tree, a smelt's input and fuel, nothing else", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = {
    stick: { makes: 4, needs: [{ item: "oak_planks", count: 2 }] },
    oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] },
    stone_shovel: { makes: 1, needs: [{ item: "cobblestone", count: 1 }, { item: "stick", count: 2 }] },
  };
  const craft = await consumedBy(runtime, "craft_item", { items: [{ item_name: "stone_shovel", count: 1 }] });
  assert.deepEqual([...craft].sort(), ["cobblestone", "oak_log", "oak_planks", "stick"]);
  assert.deepEqual([...(await consumedBy(runtime, "smelt_item", { item_name: "raw_iron", count: 3, fuel_item_name: "coal" }))].sort(), ["coal", "raw_iron"]);
  assert.equal((await consumedBy(runtime, "navigate", { x: 1 })).size, 0);
});

test("neededItems keeps one tool of each class, the best tier: a lesser tier of the same class is spare (run 15 N5)", () => {
  const carried = snapshot([worn("wooden_pickaxe", 59, 59), worn("stone_pickaxe", 131, 131), stack("wooden_sword", 1), stack("white_bed", 1), stack("oak_boat", 1)]);
  const needed = neededItems(carried);
  assert.deepEqual([...needed].sort(), ["oak_boat", "stone_pickaxe", "white_bed", "wooden_sword"]);
});

test("junkStacks lists the copies of a needed tool beyond the first as junk", () => {
  const carried = snapshot([stack("wooden_sword", 1), stack("dirt", 4), stack("wooden_sword", 1), stack("wooden_sword", 1)]);
  assert.deepEqual(junkStacks(carried, new Set(["wooden_sword"])), [
    { name: "wooden_sword", count: 2, slots: 2, stacks: [1, 1] },
    { name: "dirt", count: 4, slots: 1, stacks: [4] },
  ]);
});

test("the best tool of a class is the one with the larger durability maximum: a stone pickaxe beats a golden one, diamond beats iron", () => {
  // Review 2026-10-18 #9: a hardcoded tier list put golden above stone. The ladder is the game's own: wooden 59, golden 32, stone 131, iron 250, diamond 1561.
  const stoneAndGolden = snapshot([worn("golden_pickaxe", 32, 32), worn("stone_pickaxe", 131, 131)]);
  assert.deepEqual([...neededItems(stoneAndGolden)], ["stone_pickaxe"]);
  assert.deepEqual(junkStacks(stoneAndGolden, neededItems(stoneAndGolden)).map(({ name }) => name), ["golden_pickaxe"]);
  assert.deepEqual([...neededItems(snapshot([worn("iron_pickaxe", 250, 250), worn("diamond_pickaxe", 1561, 1561)]))], ["diamond_pickaxe"]);
});

test("with equal maxima the tool with more durability left is the one kept", () => {
  assert.equal(bestTool([worn("copper_pickaxe", 20, 200), worn("tin_pickaxe", 150, 200)])?.name, "tin_pickaxe");
});

test("a tool reporting no durability ranks last, and a lone one is still kept", () => {
  const older = stack("wooden_pickaxe", 1);
  assert.equal(bestTool([older, worn("golden_pickaxe", 5, 32)])?.name, "golden_pickaxe");
  assert.deepEqual([...neededItems(snapshot([older]))], ["wooden_pickaxe"]);
  assert.equal(bestTool([]), undefined);
});

test("two stacks of one tool with different wear are one name: that name is kept once", () => {
  const carried = snapshot([worn("iron_axe", 10, 250), worn("iron_axe", 200, 250), worn("wooden_axe", 59, 59)]);
  assert.deepEqual([...neededItems(carried)], ["iron_axe"]);
});

const familied = (name: string, families: string[], count = 1) => ({ name, count, families });

test("the last sword is kept, whatever its name: the stack's family decides, not the id's last word", () => {
  assert.deepEqual([...neededItems(snapshot([familied("obsidian_blade", ["sword"])]))], ["obsidian_blade"]);
  assert.equal(neededItems(snapshot([familied("obsidian_blade", ["sword"]), familied("wooden_sword", ["sword"])])).size, 1, "one sword of the class is kept");
});

test("B6: bamboo_raft is kept as the boat, and a second boat of any wood is a copy", () => {
  assert.deepEqual([...neededItems(snapshot([familied("bamboo_raft", ["boat"])]))], ["bamboo_raft"]);
  assert.equal(neededItems(snapshot([familied("bamboo_raft", ["boat"]), familied("cherry_boat", ["boat"])])).size, 1);
  const twoRafts = snapshot([familied("bamboo_raft", ["boat"]), familied("bamboo_raft", ["boat"])]);
  assert.deepEqual(junkStacks(twoRafts, new Set(["bamboo_raft"])), [{ name: "bamboo_raft", count: 1, slots: 1, stacks: [1] }], "the second raft is a copy");
});

test("armour is needed by family: a helmet, a chestplate, leggings and boots are never junk, nor is a station", () => {
  const carried = snapshot([
    familied("mythril_cap", ["helmet"]), familied("mythril_vest", ["chestplate"]), familied("mythril_legs", ["leggings"]), familied("mythril_shoes", ["boots"]),
    familied("forge", ["station"]), familied("granite", []),
  ]);
  assert.deepEqual([...neededItems(carried)].sort(), ["forge", "mythril_cap", "mythril_legs", "mythril_shoes", "mythril_vest"]);
});

test("a family-less stack from an older runtime falls back to empty families: nothing is kept by its name", () => {
  const olderRuntime = (name: string) => ({ name, count: 1 });
  const carried = snapshot(["stone_pickaxe", "iron_boots", "crafting_table", "oak_boat"].map(olderRuntime));
  assert.deepEqual([...neededItems(carried)], []);
  assert.equal(kindOf(olderRuntime("stone_pickaxe")), null);
});

// The 16:07:38 inventory of the first live run of the light need (plan 2026-12-11-l6-light-at-home-a1 Task 11): 242 dirt the objective names, and the kinds nothing needs.
const liveFullInventory = () => snapshot([familied("dirt", ["block"], 242), familied("oak_log", ["log"], 51), familied("oak_stairs", ["stairs"], 44), familied("torch", ["light"], 24), familied("stick", [], 22), familied("glass_pane", [], 16), familied("oak_sapling", ["sapling"], 12)]);

test("the light block the home's raised light need offers is needed: a full inventory keeps the torches and names only the other junk (plan 2026-12-11-l6-light-at-home-a1 Task 11)", () => {
  const carried = liveFullInventory();
  const objective = "Replace the dirt walls";
  const hint = junkHint(carried, neededItems(carried, { objective, lightBlock: "torch" }));
  assert.match(hint, /nothing you are doing needs 51 oak_log \(1 slot\), 44 oak_stairs \(1 slot\), 22 stick \(1 slot\), 16 glass_pane \(1 slot\), 12 oak_sapling \(1 slot\): drop them all in one drop_item step, without counts \(\{"skill":"drop_item","items":\[\{"item":"oak_log"\},\{"item":"oak_stairs"\},\{"item":"stick"\},\{"item":"glass_pane"\},\{"item":"oak_sapling"\}\]\}\)$/u);
  assert.doesNotMatch(hint, /torch/u, "the torches are not in the list nor the items JSON");
});

// Review 2026-12-12 storage F1: store_items found no free cell to put the carried chest on, and every full inventory sent the bot home again.
const NO_CELL = "your home has no free cell for the chest you carry: empty a chest there or clear a floor cell before you store";
const NO_CELL_AT_EMPTY_HOME = "your home has no free cell for the chest you carry: clear a floor cell before you store";

test("storeHintFor: a home that has no free cell takes no room from a carried container; a chest of the home with room still counts", () => {
  const withChest = { inventory: [stack("cobblestone", 64), stack("chest", 1)], chestItem: "chest" };
  assert.deepEqual(storeHintFor(withChest, { distance: 12, room: false, held: NONE, noFreeCell: { chests: 1 } }), { distance: 12, room: false, chestItem: "chest", held: NONE, noFreeCell: { chests: 1 } }, "the carried chest cannot be placed there");
  assert.deepEqual(storeHintFor(withChest, { distance: 12, room: true, held: NONE, noFreeCell: { chests: 1 } }), { distance: 12, room: true, chestItem: "chest", held: NONE, noFreeCell: { chests: 1 } }, "a chest with room is room");
  assert.deepEqual(storeHintFor(withChest, { distance: 12, room: false, held: NONE }), { distance: 12, room: true, chestItem: "chest", held: NONE }, "unchanged without the fact");
});

test("junkHint for a home with no free cell says why and what helps, never store_items, and the drop stays the answer", () => {
  const carried = snapshot([stack("cobblestone", 64), stack("chest", 1)]);
  const hint = junkHint(carried, neededItems(carried), { distance: 140, room: false, chestItem: "chest", held: NONE, noFreeCell: { chests: 1 } });
  assert.equal(hint, `${DROP_TODAY}; ${NO_CELL}`);
  assert.doesNotMatch(hint, /store_items/u);
  const allNeeded = snapshot([stack("stone_axe", 1)]);
  assert.equal(junkHint(allNeeded, neededItems(allNeeded), { distance: 9, room: false, chestItem: "chest", held: NONE, noFreeCell: { chests: 1 } }), `everything you carry is needed: give up something you need least; ${NO_CELL}`);
  // A home with no chest at all has none to empty: the clause names only the floor cell (task review item 1).
  assert.equal(junkHint(carried, neededItems(carried), { distance: 140, room: false, chestItem: "chest", held: NONE, noFreeCell: { chests: 0 } }), `${DROP_TODAY}; ${NO_CELL_AT_EMPTY_HOME}`);
});
