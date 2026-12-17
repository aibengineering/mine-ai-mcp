// Tests raw caring needs before persona weighting.
import test from "node:test";
import assert from "node:assert/strict";
import { FIRST_TOOL_FAMILIES, WEAPON_FAMILIES, findCaringNeeds, rangedNeedFires, type CaringFacts, type ChestFacts, type HomeLightFacts } from "./caring-finders.ts";
import { snapshotWith } from "./prompt-fixtures.ts";
import { vanillaItemFamilies } from "./testing.ts";
import type { MobSource } from "./gathering/mob-source.ts";
import type { SightingPlace } from "#src/world/sighting-words.js";
import type { BotSnapshot } from "./runtime-client.ts";
import { caringFor } from "./agent/house-opportunities.ts";
import { AgentMemory } from "./agent/agent-memory.ts";
import { GameFacts } from "./agent/game-facts.ts";
import { Body, INSTANT_TYPING } from "./body.ts";
import { FakeRuntime, testPersona } from "./testing.ts";
import type { HomeSite } from "./building/site-survey.ts";

test("the weapon and first-tool families are named once, in the order the finders read them", () => {
  assert.deepEqual(WEAPON_FAMILIES, ["sword", "axe"]);
  assert.deepEqual(FIRST_TOOL_FAMILIES, ["pickaxe", "axe"]);
});

const facts = (snapshot = snapshotWith([])): CaringFacts => ({ snapshot, ownHome: false, unfinished: false, smallHouse: [], carriedBlocks: [], ranged: null });
const need = (f: CaringFacts, kind: string) => findCaringNeeds(f).filter((entry) => entry.kind === kind);

test("tool upgrades need a home unless ready from what is carried, and say their reach", () => {
  // Registry-backed gain: src/actions/view-status/tool-upgrade.test.ts.
  const upgrade = { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], harvestGain: 12 };
  const base = facts({ ...snapshotWith([{ name: "stone_pickaxe", count: 1, families: ["pickaxe"] }]), toolUpgrade: { ...upgrade, tier: "unknown" } });
  assert.deepEqual(need(base, "tool_upgrade"), []);
  assert.deepEqual(need({ ...facts(), ownHome: true }, "tool_upgrade"), []);
  // A same tier with no harvest gain drops the harvest clause (the unknown wording).
  for (const [tier, harvestGain, text] of [
    ["lags", 12, "your stone_pickaxe lags your other tools: a iron_pickaxe (from iron_ingot, stick) would be better"],
    ["same", 12, "your tools share a tier: a iron_pickaxe (from iron_ingot, stick) harvests 12 more kinds of blocks than your stone_pickaxe"],
    ["same", 0, "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe"],
    ["unknown", 12, "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe"],
  ] as const) {
    const inventory = [...base.snapshot.inventory, ...(tier === "unknown" ? [] : [{ name: tier === "same" ? "stone_axe" : "iron_axe", count: 1, families: ["axe"] }])];
    assert.deepEqual(need({ ...base, ownHome: true, snapshot: { ...base.snapshot, inventory, toolUpgrade: { ...upgrade, tier, harvestGain } } }, "tool_upgrade"), [{ kind: "tool_upgrade", urgency: 0.55, basic: false, item: "iron_pickaxe", text }]);
  }
  for (const material of ["cobblestone", "cobbled_deepslate"]) {
    const toolUpgrade = { class: "pickaxe", item: "wooden_pickaxe", next: "stone_pickaxe", ingredients: [material, "stick"], harvestGain: 75, tier: "unknown" as const };
    const base = facts({ ...snapshotWith([{ name: "wooden_pickaxe", count: 1, families: ["pickaxe"] }]), toolUpgrade });
    assert.deepEqual(need(base, "tool_upgrade"), []);
    const result = need({ ...base, ownHome: true }, "tool_upgrade")[0];
    assert.equal(result?.item, "stone_pickaxe");
    assert.ok(result?.text.includes(material));
  }
});

test("a tool upgrade is said ready from what is carried, or its missing items named, with or without a home", () => {
  const upgrade = { class: "pickaxe", item: "wooden_pickaxe", next: "stone_pickaxe", ingredients: ["cobblestone", "stick"], harvestGain: 75, tier: "unknown" as const };
  const carrying = (extra: object) => facts({ ...snapshotWith([{ name: "wooden_pickaxe", count: 1, families: ["pickaxe"] }]), toolUpgrade: { ...upgrade, ...extra } });
  // No home: only a ready upgrade that needs no crafting table is worth a hint.
  assert.deepEqual(need(carrying({ ready: false, table: false, missing: [] }), "tool_upgrade"), []);
  assert.deepEqual(need(carrying({ ready: true, table: true, missing: [] }), "tool_upgrade"), []);
  assert.deepEqual(need(carrying({ ready: true, table: false, missing: [] }), "tool_upgrade"), [{ kind: "tool_upgrade", urgency: 0.4, basic: false, item: "stone_pickaxe", text: "a stone_pickaxe (from cobblestone, stick) would improve your wooden_pickaxe; ready from what you carry: get_items stone_pickaxe makes it" }]);
  // With a home, on the unknown row: missing items are named, a ready upgrade that needs a table says so.
  const stone = { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], harvestGain: 12, tier: "unknown" as const };
  const homed = (extra: object) => ({ ...facts({ ...snapshotWith([{ name: "stone_pickaxe", count: 1, families: ["pickaxe"] }]), toolUpgrade: { ...stone, ...extra } }), ownHome: true });
  assert.deepEqual(need(homed({ ready: false, table: false, missing: [{ item: "iron_ingot", count: 3 }] }), "tool_upgrade"), [{ kind: "tool_upgrade", urgency: 0.55, basic: false, item: "iron_pickaxe", text: "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe; missing: 3 iron_ingot" }]);
  assert.equal(need(homed({ ready: false, table: true, missing: [] }), "tool_upgrade")[0]?.text, "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe");
  assert.deepEqual(need(homed({ ready: true, table: true, missing: [] }), "tool_upgrade"), [{ kind: "tool_upgrade", urgency: 0.55, basic: false, item: "iron_pickaxe", text: "a iron_pickaxe (from iron_ingot, stick) would improve your stone_pickaxe; ready from what you carry: get_items iron_pickaxe makes it (needs a crafting table)" }]);
});

test("bare hands favour the bed and home pair and defer tools until an own home", () => {
  assert.deepEqual(findCaringNeeds(facts()).map(({ kind, urgency }) => [kind, urgency]), [["weapon", 0.7], ["food", 0.35], ["bed", 0.75], ["home", 0.75]]);
  assert.deepEqual(need({ ...facts(), ownHome: true }, "tools")[0], { kind: "tools", urgency: 0.5, basic: true, text: "no pickaxe, no axe: stone and logs break slowly by hand; get_items makes them" });
  assert.equal(need({ ...facts(snapshotWith([{ name: "kit", count: 1, families: ["pickaxe", "axe"] }])), ownHome: true }, "tools").length, 0);
});

test("weapon follows combat, danger and old family data", () => {
  const base = facts();
  assert.equal(need({ ...base, prefersRanged: true }, "weapon").length, 0);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, clock: { phase: "day", minutesUntilChange: 3 } } }, "weapon")[0]?.urgency, 1);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, clock: { phase: "day", minutesUntilChange: 3.1 } } }, "weapon")[0]?.urgency, 0.7);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, inventory: [{ name: "tool", count: 1, families: ["axe"] }] } }, "weapon").length, 0);
  assert.match(need({ ...base, snapshot: { ...base.snapshot, combat: { melee: null, bow: "bow", arrows: 0, shield: null } } }, "weapon")[0]?.text ?? "", /your bow has no arrows/);
  const armed = { melee: "weapon", bow: null, arrows: 0, shield: null };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, combat: armed } }, "weapon").length, 0);
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, clock: { phase: "night", minutesUntilChange: 8 } } }, "weapon")[0]?.urgency, 1);
  const mobs = [{ name: "mob", count: 1, distance: 4, hostile: true }];
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, mobs } }, "weapon")[0]?.urgency, 1);
  const partial = { ...base.snapshot, combat: armed, inventory: [{ name: "tool", count: 1, families: ["pickaxe"] }] };
  assert.equal(need({ ...base, ownHome: true, snapshot: partial }, "tools")[0]?.text, "no axe: stone and logs break slowly by hand; get_items makes them");
  assert.equal(need(facts(snapshotWith([{ name: "old", count: 1 }])), "weapon").length, 1);
});

test("ranged needs distinguish missing bow, low arrows and sufficient arrows", () => {
  const base = facts();
  const combat = { melee: null, bow: null, arrows: 0, shield: null };
  const ranged = { bow: { item: "bow-item", ingredients: ["wood", "string"] }, arrow: { item: "arrow-item", ingredients: ["flint", "stick"], droppedBy: ["skeleton"] }, arrows: 0 };
  const archer = { ...base, prefersRanged: true, ranged, snapshot: { ...base.snapshot, combat } };
  assert.deepEqual(need(archer, "ranged")[0], { kind: "ranged", urgency: 0.7, basic: true, text: "no bow: your stance prefers ranged; get_items bow-item (from wood, string); arrows (you carry 0) from flint, stick, or dropped by skeleton" });
  const low = { ...archer, snapshot: { ...archer.snapshot, combat: { ...combat, bow: "bow-item", arrows: 15 } } };
  assert.deepEqual(need(low, "ranged")[0], { kind: "ranged", urgency: 0.5, basic: false, text: "your bow-item has 15 arrows; get_items arrow-item (from flint, stick), or dropped by skeleton" });
  assert.equal(need({ ...low, snapshot: { ...low.snapshot, combat: { ...low.snapshot.combat, arrows: 16 } } }, "ranged").length, 0);
  assert.equal(need({ ...archer, ranged: null }, "ranged")[0]?.text, "no bow: your stance prefers ranged; arrows (you carry 0)");
  assert.equal(need({ ...archer, snapshot: { ...archer.snapshot, clock: { phase: "night", minutesUntilChange: 5 } } }, "ranged")[0]?.urgency, 0.9);
  assert.equal(need({ ...archer, prefersRanged: false }, "ranged").length, 0);
  const carriedBow = { ...combat, bow: "bow-item", arrows: 3 };
  assert.equal(need({ ...archer, ranged: null, snapshot: { ...archer.snapshot, combat: carriedBow } }, "ranged")[0]?.text, "your bow-item has 3 arrows; get more arrows");
  assert.equal(need({ ...archer, snapshot: { ...archer.snapshot, combat: undefined } }, "ranged").length, 0);
  assert.equal(rangedNeedFires({ ...archer.snapshot, combat: { ...combat, bow: "bow-item", arrows: 16 } }, true), false);
});

test("food urgency respects hunger and carried points boundaries", () => {
  const base = facts();
  const snapshot = { ...snapshotWith([]), foods: [{ name: "meal", count: 3, points: 8, saturation: 1 }] };
  const reserve = need({ ...facts(snapshot), foodReserve: 32 }, "food");
  assert.equal(reserve.length, 1);
  assert.match(reserve[0]!.text, /you carry food for 24 of the 32 points you like to keep/u);
  assert.equal(need(facts(snapshot), "food").length, 0);
  assert.equal(need({ ...facts({ ...snapshot, foods: [{ name: "meal", count: 4, points: 8, saturation: 1 }] }), foodReserve: 32 }, "food").length, 0);
  for (const [food, urgency] of [[6, 1], [7, 0.7], [14, 0.7], [15, 0.35]] as const) {
    assert.equal(need({ ...base, snapshot: { ...base.snapshot, food } }, "food")[0]?.urgency, urgency);
  }
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, foods: [{ name: "meal", count: 4, points: 5, saturation: 1 }] } }, "food").length, 0);
  const hungry = { ...base.snapshot, food: 5, foods: [{ name: "meal", count: 1, points: 19, saturation: 1 }], mobs: [{ name: "animal", count: 2, distance: 4, hostile: false }] };
  assert.equal(need({ ...base, snapshot: hungry }, "food")[0]?.text, "you carry food for 19 of the 20 points you like to keep (1 meal); your hunger is 5/20: you are starving, food comes before anything else; a new crop takes many minutes to grow, an animal near is quicker; animals in sight: 2 animal 4 blocks away");
  assert.equal(need({ ...base, snapshot: { ...hungry, foods: [{ name: "meal", count: 4, points: 5, saturation: 1 }] } }, "food").length, 0);
});

test("the food need names the animals in sight, and no villager", () => {
  const cow = { name: "cow", kind: "animal" as const, hostile: false, count: 1, distance: 4 };
  const villager = { name: "villager", kind: "passive" as const, hostile: false, count: 1, distance: 3 };
  const hungryWith = (mobs: BotSnapshot["mobs"]) => ({ ...facts(), snapshot: { ...snapshotWith([]), food: 12, foods: [], mobs } });
  assert.equal(need(hungryWith([cow]), "food")[0]?.text, "you carry no food; your hunger is 12/20; animals in sight: 1 cow 4 blocks away");
  assert.equal(need(hungryWith([villager]), "food")[0]?.text, "you carry no food; your hunger is 12/20");
});

test("the food need says what raw food cooks into and when the hunger reflex eats it", () => {
  const beef = { name: "beef", count: 3, points: 3, saturation: 1.8, cooksInto: { name: "cooked_beef", points: 8 } };
  const emergency = { allow: "emergency_only", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 } as const;
  const foodText = (extra: Partial<BotSnapshot>) => need(facts({ ...snapshotWith([]), food: 12, foods: [beef], ...extra }), "food")[0]?.text ?? "";
  assert.ok(foodText({ rawFood: emergency }).includes("raw food: 3 beef (cooked_beef 8 each); get_items cooks what you carry"));
  // The runtime reports registry food points and saturation (view-status-food.ts; 1.21.4).
  const chicken = { name: "chicken", count: 2, points: 2, saturation: 1.2, cooksInto: { name: "cooked_chicken", points: 6 } };
  assert.ok(foodText({ foods: [beef, chicken] }).includes("raw food: 3 beef (cooked_beef 8 each), 2 chicken (cooked_chicken 6 each); get_items cooks what you carry"));
  const kinds = Array.from({ length: 6 }, (_, index) => ({ name: `raw_${index}`, count: 1, points: 3, saturation: 1, cooksInto: { name: `cooked_${index}`, points: 8 } }));
  assert.ok(foodText({ foods: kinds }).includes("raw_1 (cooked_1 8 each), and 4 more; get_items cooks what you carry"));
  assert.ok(foodText({ rawFood: emergency }).includes("the hunger reflex eats raw food at hunger 6 or less, or below 10 health while hunger is under 18"));
  assert.ok(foodText({ rawFood: { ...emergency, allow: "never" } }).includes("the hunger reflex never eats raw food"));
  assert.ok(foodText({ rawFood: { ...emergency, allow: "always" } }).includes("eats raw food like any other"));
  assert.ok(foodText({}).includes("cooked_beef 8 each"));
  assert.ok(!foodText({}).includes("hunger reflex"));
  const bread = { ...snapshotWith([]), food: 12, foods: [{ name: "bread", count: 2, points: 5, saturation: 6, cooksInto: null }] };
  assert.equal(need(facts(bread), "food")[0]?.text, "you carry food for 10 of the 20 points you like to keep (2 bread); your hunger is 12/20");
});

test("armour only counts carried pieces for empty known slots", () => {
  const base = facts();
  const armour = { worn: [{ slot: "head", item: null }, { slot: "feet", item: "boots" }], carried: [{ item: "hat", count: 1, slot: "head" }, { item: "shoes", count: 1, slot: "feet" }, { item: "unknown", count: 1 }] };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, armour } }, "armour_unworn")[0]?.text, "you carry hat and wear nothing on head: equip wears them");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, armour: { ...armour, carried: armour.carried.slice(1) } } }, "armour_unworn").length, 0);
  const slots = ["head", "torso", "legs", "feet"];
  const full = { worn: slots.map((slot) => ({ slot, item: null })), carried: slots.map((slot) => ({ item: slot, count: 1, slot })) };
  assert.deepEqual(need({ ...base, snapshot: { ...base.snapshot, armour: full } }, "armour_unworn")[0], { kind: "armour_unworn", urgency: 0.8, basic: false, text: "you carry head, torso, legs, feet and wear nothing on head, torso, legs, feet: equip wears them" });
  const extra = { ...full, carried: [...full.carried, { item: "extra", count: 1, slot: "head" }] };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, armour: extra } }, "armour_unworn")[0]?.text.includes("extra"), false);
});

test("bed reports actual respawn and omits unknown distance", () => {
  const base = facts();
  const position = { x: 0, y: 64, z: 0 };
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "world_spawn", position, distance: 912 } } }, "bed")[0]?.text, "you carry no bed; your respawn point is world spawn 912 blocks away");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "last_wake", position, distance: null } } }, "bed")[0]?.text, "you carry no bed; your respawn point is last wake");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "world_spawn", position, distance: null } } }, "bed")[0]?.text, "you carry no bed; your respawn point is world spawn");
  assert.equal(need(base, "bed")[0]?.text, "you carry no bed");
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, respawn: { kind: "bed", position, distance: 5 } } }, "bed").length, 0);
});

const BED_BASE = "you carry no bed; your respawn point is world spawn 912 blocks away";
const BED_TAKES = "a white_bed takes 3 white_wool, 3 oak_planks";
const sheep = (loaded: number, sightings: readonly SightingPlace[] = []): MobSource => ({ mob: "sheep", chance: 1, hostile: false, loaded, sightings: [...sightings] });
const zombie: MobSource = { mob: "zombie", chance: 1, hostile: true, loaded: 1 };
const seenSheep: SightingPlace = { x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 };
/** The bed need's facts: a recipe whose wool comes from `from`, hunted through `hunt`, with `carriedWool` wool carried. */
function bedWith(from: MobSource, hunt: MobSource | null, carriedWool = 0): CaringFacts {
  const snapshot = snapshotWith(carriedWool > 0 ? [{ name: "white_wool", count: carriedWool }] : []);
  return {
    ...facts({ ...snapshot, respawn: { kind: "world_spawn", position: { x: 0, y: 64, z: 0 }, distance: 912 } }),
    bed: { item: "white_bed", ingredients: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }], mobs: [{ item: "white_wool", count: 3, from, hunt }] },
  };
}
const bedText = (f: CaringFacts) => need(f, "bed")[0]?.text;

test("the bed hint names the recipe and strongly recommends the hunt when the wool's mob is loaded or was seen", () => {
  assert.equal(bedText(bedWith(sheep(2), sheep(2))), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: 2 loaded; hunting sheep for the 3 white_wool is strongly recommended`);
  const seen = sheep(0, [seenSheep]);
  assert.equal(bedText(bedWith(seen, seen)), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: go_to X Z walks to one: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you; hunting sheep for the 3 white_wool is strongly recommended`);
  assert.equal(bedText(bedWith(sheep(0), sheep(0))), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: none loaded`);
  assert.equal(bedText(bedWith(sheep(2), sheep(2), 2)), `${BED_BASE}; ${BED_TAKES}; white_wool from sheep: 2 loaded; hunting sheep for the 1 more white_wool is strongly recommended`);
  assert.equal(bedText(bedWith(sheep(2), sheep(2), 3)), `${BED_BASE}; ${BED_TAKES}; you carry the 3 white_wool`);
  assert.equal(bedText(bedWith(zombie, null)), `${BED_BASE}; ${BED_TAKES}; white_wool from zombie: 1 loaded`);
  // The from clause and the hunt are different species: the hunt is named, the first source's loaded count is not the hunt's.
  assert.equal(bedText(bedWith(zombie, sheep(2))), `${BED_BASE}; ${BED_TAKES}; white_wool from zombie: 1 loaded; hunting sheep for the 3 white_wool is strongly recommended`);
  // No mob source for the wool (the lookup failed): the recipe clause alone.
  const noMobs = { ...bedWith(sheep(2), sheep(2)), bed: { item: "white_bed", ingredients: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }], mobs: [] } };
  assert.equal(bedText(noMobs), `${BED_BASE}; ${BED_TAKES}`);
  // No recipe facts: the bed need keeps its old text.
  assert.equal(bedText({ ...bedWith(sheep(2), sheep(2)), bed: null }), BED_BASE);
  assert.equal(bedText({ ...facts(), bed: undefined }), "you carry no bed");
});

test("worn tools include the boundary and exclude healthier tools", () => {
  const base = facts(snapshotWith([
    { name: "one", count: 1, durability: { remaining: 16, maximum: 100 } },
    { name: "seventeen", count: 1, durability: { remaining: 17, maximum: 100 } },
    { name: "two", count: 1, durability: { remaining: 20, maximum: 200 } },
    { name: "healthy", count: 1, durability: { remaining: 21, maximum: 200 } },
  ]));
  assert.deepEqual(need(base, "tool_wear").map((entry) => entry.text), ["your one has 16 uses left", "your two has 20 uses left"]);
});

test("home urgency stays high after basics and carried bed suppresses bed", () => {
  const snapshot = { ...snapshotWith([{ name: "kit", count: 1, families: ["sword", "pickaxe", "axe", "bed"] }]), foods: [{ name: "meal", count: 4, points: 5, saturation: 1 }] };
  const base = facts(snapshot);
  assert.equal(need(base, "home")[0]?.urgency, 0.75);
  assert.equal(need(base, "bed").length, 0);
  assert.equal(need({ ...base, unfinished: true }, "home").length, 0);
  assert.equal(need({ ...base, ownHome: true }, "home").length, 0);
  const noBed = { ...snapshot, inventory: snapshot.inventory.map((stack) => ({ ...stack, families: ["sword", "pickaxe", "axe"] })) };
  assert.equal(need(facts(noBed), "bed")[0]?.urgency, 0.75);
  assert.equal(need({ ...base, smallHouse: [{ role: "wall", count: 2 }], carriedBlocks: [{ name: "block", count: 3 }] }, "home")[0]?.text, "you have no house of your own yet; a small house takes 2 wall blocks; build can use other blocks per role: you carry 3 block");
});

const HOME_HEAD = "you have no house of your own yet";
const LIST_STEP = (blocks: readonly string[]) => JSON.stringify({ skill: "build", structure: "house", size: "small", own: true, materials: blocks });

test("the home hint offers the list step only when it covers every role", () => {
  const home = (cheapHouse: CaringFacts["cheapHouse"]) => need({ ...facts(), cheapHouse }, "home")[0]?.text;
  const styleDoor = "oak_door";
  assert.equal(home({ blocks: ["cobblestone", "dirt"], door: false, styleDoor }),
    `${HOME_HEAD}; a temporary house from what you carry: ${LIST_STEP(["cobblestone", "dirt"])} (improve_house swaps in your style's blocks later); it also takes 1 oak_door (you carry no door)`);
  assert.equal(home({ blocks: ["cobblestone", "dirt"], door: true, styleDoor }),
    `${HOME_HEAD}; a temporary house from what you carry: ${LIST_STEP(["cobblestone", "dirt"])} (improve_house swaps in your style's blocks later)`);
  assert.equal(home({ role: "roof", need: 49, most: { name: "cobblestone", count: 48 } }),
    `${HOME_HEAD}; a temporary house takes one kind of full block per part: the roof alone takes 49 (your most: 48 cobblestone)`);
  assert.equal(home({ role: "floor", need: 9, most: { name: "cobblestone", count: 8 } }),
    `${HOME_HEAD}; a temporary house takes one kind of full block per part: the floor alone takes 9 (your most: 8 cobblestone)`);
  assert.equal(home({ role: "roof", need: 49, most: null }),
    `${HOME_HEAD}; a temporary house takes one kind of full block per part: the roof alone takes 49 (you carry no full block)`);
  assert.equal(home(undefined), HOME_HEAD, "no facts: the hint keeps its old text");
  // The clauses follow the old ones, and a house of its own or an unfinished one has no home hint at all.
  const both = need({ ...facts(), smallHouse: [{ role: "wall", count: 2 }], carriedBlocks: [{ name: "dirt", count: 3 }], cheapHouse: { blocks: ["dirt"], door: true, styleDoor } }, "home")[0]?.text;
  assert.equal(both?.startsWith(`${HOME_HEAD}; a small house takes 2 wall blocks; build can use other blocks per role: you carry 3 dirt; a temporary house from what you carry: `), true);
  assert.deepEqual(need({ ...facts(), ownHome: true, cheapHouse: { blocks: ["dirt"], door: true, styleDoor } }, "home"), []);
});

test("the home hint names the best known sites, and its list step carries the first one's coordinates", () => {
  const sites: HomeSite[] = [
    { door: { x: 120, y: 70, z: -44 }, spread: 1, wet: 0, trees: 3 },
    { door: { x: 8, y: 64, z: 5 }, spread: 0, wet: 4, trees: 0 },
  ];
  const snapshot = { ...snapshotWith([]), position: { x: 0, y: 64, z: 0 } };
  const text = need({ ...facts(snapshot), cheapHouse: { blocks: ["cobblestone", "dirt"], door: true, styleDoor: "oak_door" }, homeSites: sites }, "home")[0]?.text;
  const step = JSON.stringify({ skill: "build", structure: "house", size: "small", own: true, materials: ["cobblestone", "dirt"], x: 120, y: 70, z: -44 });
  assert.equal(text, `${HOME_HEAD}; a temporary house from what you carry: ${step} (improve_house swaps in your style's blocks later); best known sites: `
    + "128 blocks east at 120 70 -44 (flat within 1, dry, 3 of 100 columns under trees); "
    + "9 blocks south-east at 8 64 5 (flat within 0, water in 4 of 100 columns, 0 of 100 columns under trees)");
});

/** The home hint the goal tier builds for a bot carrying `inventory` (the shared fake: sand and gravel fall). */
async function homeHint(inventory: BotSnapshot["inventory"]): Promise<string | undefined> {
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const { needs } = await caringFor({ memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined }, snapshotWith(inventory), 1);
  return needs.find((entry) => entry.kind === "home")?.text;
}

test("caringFor hands the home hint the shortest list of carried full blocks that covers the house, most carried first", async () => {
  const covered = await homeHint([{ name: "dirt", count: 37 }, { name: "cobblestone", count: 107 }, { name: "sand", count: 500 }]);
  assert.ok(covered?.endsWith(`a temporary house from what you carry: ${LIST_STEP(["cobblestone", "dirt"])} (improve_house swaps in your style's blocks later); it also takes 1 oak_door (you carry no door)`), String(covered));
  const withDoor = await homeHint([{ name: "cobblestone", count: 140 }, { name: "oak_door", count: 1 }]);
  assert.ok(withDoor?.endsWith(`${LIST_STEP(["cobblestone"])} (improve_house swaps in your style's blocks later)`), String(withDoor));
  // 48 of each of three blocks sum past 125 but no one covers the roof's 49.
  const split = await homeHint([{ name: "cobblestone", count: 48 }, { name: "dirt", count: 48 }, { name: "stone", count: 48 }]);
  assert.ok(split?.endsWith("a temporary house takes one kind of full block per part: the roof alone takes 49 (your most: 48 cobblestone)"), String(split));
  // 100 cobblestone and 30 dirt cover 125 cells in all, but the floor is left with 8 and 6: the hint names the floor, not the roof.
  const unlucky = await homeHint([{ name: "cobblestone", count: 100 }, { name: "dirt", count: 30 }]);
  assert.ok(unlucky?.endsWith("a temporary house takes one kind of full block per part: the floor alone takes 9 (your most: 8 cobblestone)"), String(unlucky));
  // A falling block is no full block for a house.
  const falling = await homeHint([{ name: "sand", count: 200 }]);
  assert.ok(falling?.endsWith("the roof alone takes 49 (you carry no full block)"), String(falling));
});

/** A shared fake runtime whose bot-data reads answer the site survey's row shape (`homeSitesSql`: x, z, ground y, spread, wet, trees) and count the reads. */
function surveyedHome(): { readonly runtime: FakeRuntime; readonly memory: AgentMemory; readonly reads: () => number } {
  const runtime = new FakeRuntime();
  let reads = 0;
  runtime.queryBotData = async () => {
    reads += 1;
    return [[3, 2, 70, 1, 0, 4]];
  };
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  return { runtime, memory, reads: () => reads };
}

test("caringFor reads the site survey into the home hint only while the hint can fire", async () => {
  const snapshot = { ...snapshotWith([]), position: { x: 56, y: 70, z: 17 } };
  const homeless = surveyedHome();
  const { needs } = await caringFor({ memory: homeless.memory, facts: new GameFacts(homeless.runtime, () => undefined), runtime: homeless.runtime, style: undefined, log: () => undefined }, snapshot, 1);
  assert.ok(needs.find((entry) => entry.kind === "home")?.text.endsWith("; best known sites: 20 blocks south at 56 70 37 (flat within 1, dry, 4 of 100 columns under trees)"), String(needs.find((entry) => entry.kind === "home")?.text));
  assert.equal(homeless.reads(), 1);

  const housed = surveyedHome();
  housed.memory.learnPlace({ name: "the small house you built", detail: "door 0 64 2 facing north", own: true });
  const result = await caringFor({ memory: housed.memory, facts: new GameFacts(housed.runtime, () => undefined), runtime: housed.runtime, style: undefined, log: () => undefined }, snapshot, 1);
  assert.equal(result.needs.some((entry) => entry.kind === "home"), false);
  assert.equal(housed.reads(), 0, "a bot with a house of its own does not read the survey");
});

test("gearBetter entries fire armour_unworn with the equip best text, off-hand included, the hand entry left out", () => {
  const base = facts();
  const torso = [{ slot: "torso" as const, item: "iron_chestplate", sourceSlot: 3 }];
  assert.deepEqual(need({ ...base, snapshot: { ...base.snapshot, gearBetter: torso } }, "armour_unworn")[0], { kind: "armour_unworn", urgency: 0.8, basic: false, text: `you carry better gear than you wear: iron_chestplate: {"skill":"equip","best":true} wears it all` });
  const offHand = [{ slot: "off-hand" as const, item: "shield", sourceSlot: 5 }];
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearBetter: offHand } }, "armour_unworn")[0]?.text, `you carry better gear than you wear: shield: {"skill":"equip","best":true} wears it all`);
  const withHand = [{ slot: "hand" as const, item: "wooden_sword", sourceSlot: 1 }, { slot: "head" as const, item: "leather_helmet", sourceSlot: 2 }];
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearBetter: withHand } }, "armour_unworn")[0]?.text, `you carry better gear than you wear: leather_helmet: {"skill":"equip","best":true} wears it all`);
});

test("gearBetter drops the hand entry before the four-item cap, so a hand entry first still leaves four names", () => {
  const handFirst = [
    { slot: "hand" as const, item: "iron_sword", sourceSlot: 0 },
    { slot: "head" as const, item: "iron_helmet", sourceSlot: 1 },
    { slot: "torso" as const, item: "iron_chestplate", sourceSlot: 2 },
    { slot: "legs" as const, item: "iron_leggings", sourceSlot: 3 },
    { slot: "feet" as const, item: "iron_boots", sourceSlot: 4 },
    { slot: "off-hand" as const, item: "shield", sourceSlot: 5 },
  ];
  assert.equal(need({ ...facts(), snapshot: { ...snapshotWith([]), gearBetter: handFirst } }, "armour_unworn")[0]?.text, `you carry better gear than you wear: iron_helmet, iron_chestplate, iron_leggings, iron_boots: {"skill":"equip","best":true} wears it all`);
});

test("gearCraftable fires gear_craftable 0.6 by day, 0.8 at night", () => {
  const base = { ...facts(), ownHome: true };
  const gearCraftable = [{ slot: "torso" as const, item: "iron_chestplate", table: false }];
  const withClock = (clock: NonNullable<BotSnapshot["clock"]>, mobs: BotSnapshot["mobs"] = []) => ({ ...base, snapshot: { ...base.snapshot, gearCraftable, clock, mobs } });
  assert.equal(need(withClock({ phase: "day", minutesUntilChange: 3.1 }), "gear_craftable")[0]?.urgency, 0.6);
  assert.equal(need(withClock({ phase: "day", minutesUntilChange: 3 }), "gear_craftable")[0]?.urgency, 0.8);
  assert.equal(need(withClock({ phase: "night", minutesUntilChange: 8 }), "gear_craftable")[0]?.urgency, 0.8);
  assert.equal(need(withClock({ phase: "day", minutesUntilChange: 8 }, [{ name: "mob", count: 1, distance: 4, hostile: true }]), "gear_craftable")[0]?.urgency, 0.8);
  assert.deepEqual(need(withClock({ phase: "day", minutesUntilChange: 8 }), "gear_craftable")[0], { kind: "gear_craftable", urgency: 0.6, basic: false, text: "you can craft better gear from what you carry: iron_chestplate; get_items makes them" });
  for (const phase of ["day", "night"] as const) assert.equal(need({ ...withClock({ phase, minutesUntilChange: 8 }), ownHome: false }, "gear_craftable")[0]?.urgency, 0.3);
});

test("the hand entry is left out of gear_craftable while the weapon need is found", () => {
  const base = facts();
  const gearCraftable = [{ slot: "hand" as const, item: "iron_sword", table: false }, { slot: "torso" as const, item: "iron_chestplate", table: false }];
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearCraftable } }, "gear_craftable")[0]?.text, "you can craft better gear from what you carry: iron_chestplate; get_items makes them");
  const armed = { ...base.snapshot, combat: { melee: "stone_sword", bow: null, arrows: 0, shield: null } };
  assert.equal(need({ ...base, snapshot: { ...armed, gearCraftable } }, "gear_craftable")[0]?.text, "you can craft better gear from what you carry: iron_sword, iron_chestplate; get_items makes them");
});

test("gear_craftable keeps all six craftable entries, not only four", () => {
  const base = facts();
  const gearCraftable = [
    { slot: "head", item: "iron_helmet", table: false },
    { slot: "torso", item: "iron_chestplate", table: false },
    { slot: "legs", item: "iron_leggings", table: false },
    { slot: "feet", item: "iron_boots", table: false },
    { slot: "off-hand", item: "iron_shovel", table: false },
    { slot: "head", item: "diamond_helmet", table: true },
  ] as const;
  assert.equal(need({ ...base, snapshot: { ...base.snapshot, gearCraftable: [...gearCraftable] } }, "gear_craftable")[0]?.text, "you can craft better gear from what you carry: iron_helmet, iron_chestplate, iron_leggings, iron_boots, iron_shovel, diamond_helmet (needs a crafting table); get_items makes them");
});

type ArmourNext = NonNullable<BotSnapshot["armourNext"]>;
const pieceOf = (over: Partial<ArmourNext[number]> = {}): ArmourNext => [{ slot: "feet", item: "iron_boots", table: false, missing: [], smelt: [{ item: "raw_iron", count: 4 }], ...over }];
const homedWith = (armourNext: ArmourNext | undefined, gearCraftable?: BotSnapshot["gearCraftable"], clock?: BotSnapshot["clock"]): CaringFacts => ({ ...facts({ ...snapshotWith([]), armourNext, gearCraftable, clock }), ownHome: true });
const gearText = (f: CaringFacts) => need(f, "gear_craftable")[0]?.text;

test("a smelted piece alone is the benched text, its urgency 0.6 by day, 0.8 at night, 0.3 before a home", () => {
  assert.equal(gearText(homedWith(pieceOf())), "you can craft better gear once your 4 raw_iron are smelted: iron_boots; get_items smelts and makes it");
  assert.equal(need(homedWith(pieceOf()), "gear_craftable")[0]?.urgency, 0.6);
  assert.equal(need(homedWith(pieceOf(), undefined, { phase: "night", minutesUntilChange: 8 }), "gear_craftable")[0]?.urgency, 0.8);
  assert.equal(need({ ...homedWith(pieceOf()), ownHome: false }, "gear_craftable")[0]?.urgency, 0.3);
});

test("craftable gear and the smelted piece share one line; the table words sit on the piece", () => {
  const craft = [{ slot: "torso" as const, item: "iron_chestplate", table: false }];
  assert.equal(gearText(homedWith(pieceOf(), craft)), "you can craft better gear from what you carry: iron_chestplate, or once your 4 raw_iron are smelted: iron_boots; get_items makes them");
  assert.equal(gearText(homedWith(pieceOf({ table: true }))), "you can craft better gear once your 4 raw_iron are smelted: iron_boots (needs a crafting table); get_items smelts and makes it");
});

test("two smelt entries are joined with and", () => {
  assert.equal(gearText(homedWith(pieceOf({ smelt: [{ item: "raw_iron", count: 4 }, { item: "raw_gold", count: 2 }] }))), "you can craft better gear once your 4 raw_iron and 2 raw_gold are smelted: iron_boots; get_items smelts and makes it");
});

test("no smelted part with a short ingredient, no smelt entry, no smelt field, no armourNext, or craftable gear for the same slot", () => {
  assert.equal(need(homedWith(pieceOf({ missing: [{ item: "iron_ingot", count: 1 }], smelt: [{ item: "raw_iron", count: 3 }] })), "gear_craftable").length, 0, "short");
  assert.equal(need(homedWith(pieceOf({ smelt: [] })), "gear_craftable").length, 0, "empty smelt");
  assert.equal(need(homedWith(pieceOf({ smelt: undefined })), "gear_craftable").length, 0, "older runtime");
  assert.equal(need(homedWith(undefined), "gear_craftable").length, 0, "no armourNext");
  assert.equal(need(homedWith([]), "gear_craftable").length, 0, "empty armourNext");
  assert.equal(gearText(homedWith(pieceOf(), [{ slot: "feet", item: "iron_boots", table: false }])), "you can craft better gear from what you carry: iron_boots; get_items makes them", "same slot");
});

const CHEST_HEAD = "you have no chest at home: what you cannot carry gets buried; a chest keeps it with store_items";
const chestFacts = (craft: ChestFacts["craft"], item = "chest"): ChestFacts => ({ item, homeChests: 0, craft });
const homed = (extra: Partial<CaringFacts> = {}): CaringFacts => ({ ...facts(), ownHome: true, chest: chestFacts({ status: "ready" }), ...extra });

test("the chest need's ready text names the fact's item (the missing and other texts: caring.test.ts)", () => {
  assert.deepEqual(need(homed(), "chest"), [{ kind: "chest", urgency: 0.7, basic: false, text: `${CHEST_HEAD}; get_items chest makes one from what you carry` }]);
  assert.equal(need(homed({ chest: chestFacts({ status: "ready" }, "barrel") }), "chest")[0]?.text, `${CHEST_HEAD}; get_items barrel makes one from what you carry`, "the item is the fact's, never a name in the finder");
});

test("the chest need fires only with an own home, no chest at home and no container carried", () => {
  assert.equal(need(homed(), "chest").length, 1);
  assert.equal(need({ ...homed(), ownHome: false }, "chest").length, 0, "no own home");
  assert.equal(need(homed({ chest: { ...chestFacts({ status: "ready" }), homeChests: 1 } }), "chest").length, 0, "a chest at home");
  assert.equal(need(homed({ chest: null }), "chest").length, 0, "no fact: the home read or the item is missing");
  const barrel = { ...homed().snapshot, inventory: [{ name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }] };
  assert.equal(need(homed({ snapshot: barrel }), "chest").length, 0, "a carried barrel (family storage) silences it");
});

// Red on the old code: the finder read the family container, which holds the hopper; a hopper is no chest at home (D3.6).
test("the chest need: a carried hopper does not silence it; a carried storage item (chest, barrel, shulker box) does", () => {
  const carrying = (name: string) => ({ ...homed().snapshot, inventory: [{ name, count: 1, families: vanillaItemFamilies(name) }] });
  assert.equal(need(homed({ snapshot: carrying("hopper") }), "chest").length, 1, "a hopper is not a storage container");
  for (const name of ["chest", "barrel", "shulker_box"]) assert.equal(need(homed({ snapshot: carrying(name) }), "chest").length, 0, `a carried ${name} silences it`);
});

const INSIDE = `your home has no light inside: monsters can spawn in it in the dark; {"skill":"light_zone","zone":"interior"} places your torch (you carry 12)`;
const AREA = (n: number) => `${n} spots of your home's area have no light near them: monsters can spawn there in the dark; {"skill":"light_zone","zone":"area"} places your torch (you carry 12)`;
const lightFacts = (extra: Partial<HomeLightFacts> = {}): HomeLightFacts => ({ interiorUncovered: 0, areaUncovered: null, block: { name: "torch", count: 12 }, lightBlock: "torch", craft: "get_items torch makes 4 from what you carry", ...extra });
const lit = (homeLight: HomeLightFacts | null | undefined) => need({ ...facts(), ownHome: true, homeLight }, "home_light");

test("the home light need: the interior line first at 0.55, else the area line naming its count at 0.45, never a spacing", () => {
  assert.deepEqual(lit(lightFacts({ interiorUncovered: 1 })), [{ kind: "home_light", urgency: 0.55, basic: false, text: INSIDE }]);
  assert.deepEqual(lit(lightFacts({ areaUncovered: 4 })), [{ kind: "home_light", urgency: 0.45, basic: false, text: AREA(4) }]);
  assert.deepEqual(lit(lightFacts({ areaUncovered: 1 })).map((entry) => entry.text), [AREA(1)], "one uncovered point is a need");
  assert.deepEqual(lit(lightFacts({ interiorUncovered: 2, areaUncovered: 4 })).map((entry) => entry.text), [INSIDE], "at most one line: the inside first");
  for (const entry of [...lit(lightFacts({ interiorUncovered: 3 })), ...lit(lightFacts({ areaUncovered: 9 }))]) assert.doesNotMatch(entry.text, /every \d|spacing|apart/u, "the model is never told a spacing");
});

test("the home light need fires nothing with no read, a lit interior and an area that is lit or not read", () => {
  assert.deepEqual(lit(undefined), [], "no facts");
  assert.deepEqual(lit(null), [], "no home or no read");
  assert.deepEqual(lit(lightFacts()), [], "interior 0, area not read");
  assert.deepEqual(lit(lightFacts({ areaUncovered: 0 })), [], "interior 0, area 0");
});

test("a light block not carried: the line offers the craft clause the reader worked out in place of the step", () => {
  const craft = "get_items torch makes 3 from what you carry";
  assert.equal(lit(lightFacts({ interiorUncovered: 3, block: null, craft }))[0]?.text, `your home has no light inside: monsters can spawn in it in the dark; ${craft}`);
  assert.equal(lit(lightFacts({ areaUncovered: 5, block: null, craft: "you carry no torch" }))[0]?.text, "5 spots of your home's area have no light near them: monsters can spawn there in the dark; you carry no torch");
});

test("the home light need comes last in the finders' order, after the chest", () => {
  const both = { ...homed(), homeLight: lightFacts({ interiorUncovered: 1 }) };
  assert.deepEqual(findCaringNeeds(both).map((entry) => entry.kind).filter((kind) => kind === "chest" || kind === "home_light"), ["chest", "home_light"]);
});

