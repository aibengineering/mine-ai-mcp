// Tests persona-weighted caring needs and their presentation.
import test from "node:test";
import assert from "node:assert/strict";
import { ANSWERED_BY, basicsMissing, bedSources, caringAnswer, caringHints, caringNeeds, caringWeight, chooseShown, rangedSources, type CaringFacts, type CaringKind, type CaringNeed, type ChestFacts, type HomeLightFacts, type WeightedNeed } from "./caring.ts";
import type { HomeRecord } from "./mind.ts";
import type { BotSnapshot, CraftingNeeds, KnownContainer } from "./runtime-client.ts";
import type { MobSource } from "./gathering/mob-source.ts";
import { Body, INSTANT_TYPING } from "./body.ts";
import { caringFor } from "./agent/house-opportunities.ts";
import { GameFacts } from "./agent/game-facts.ts";
import { AgentMemory } from "./agent/agent-memory.ts";
import { FIRST_TOOL_FAMILIES, WEAPON_FAMILIES } from "./caring-finders.ts";
import { RECORDED_CALLS } from "./fixtures/caring-home-light-live.test.ts";

test("the answer vocabulary reads the named families, so each family is written once", () => {
  assert.deepEqual(ANSWERED_BY.weapon, WEAPON_FAMILIES);
  assert.deepEqual(ANSWERED_BY.tools, FIRST_TOOL_FAMILIES);
});
import { snapshotWith } from "./prompt-fixtures.ts";
import { FakeRuntime, testPersona, vanillaItemFamilies } from "./testing.ts";
import { personaSchema, type Preferences } from "./persona.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";

test("ranged sources preserve available recipes and likely mob drops when one lookup fails", async () => {
  const runtime = new FakeRuntime();
  runtime.craftingNeeds = async ([item]) => {
    if (item?.item === "bow-item") throw new Error("unavailable");
    return { status: "ready", missing: [], inputs: ["stick", "flint"] };
  };
  runtime.mobDrops = { "arrow-item": [{ mob: "first", chance: 0.5, hostile: true }, { mob: "rare", chance: 0.49, hostile: false }, { mob: "last", chance: 1, hostile: true }] };
  const snapshot = { ...snapshotWith([]), combat: { melee: null, bow: null, arrows: 3, shield: null, rangedItems: { bow: "bow-item", arrow: "arrow-item" } } };
  assert.deepEqual(await rangedSources(runtime, snapshot), { bow: { item: "bow-item", ingredients: [] }, arrow: { item: "arrow-item", ingredients: ["stick", "flint"], droppedBy: ["first", "last"] }, arrows: 3 });
  assert.equal(await rangedSources(runtime, { ...snapshot, combat: { ...snapshot.combat, rangedItems: undefined } }), null);
});

test("an archer's bow and arrows answer the missing ranged basic, but not a melee need", () => {
  const before = { ...snapshotWith([]), combat: { melee: null, bow: null, arrows: 0, shield: null } };
  const facts = { snapshot: before, ownHome: false, unfinished: false, smallHouse: [], carriedBlocks: [], ranged: null, prefersRanged: true };
  assert.ok(basicsMissing(caringNeeds(facts, 1)).includes("a bow and arrows"));
  for (const family of ["bow", "arrow"]) {
    const after = { inventory: [{ name: "new item", count: 1, families: [family] }] };
    assert.equal(caringAnswer(before, after, true, false, new Set(["new item"])), true, family);
    assert.equal(caringAnswer(before, after, false, false, new Set(["new item"])), false, family);
  }
  const armed = { ...before, combat: { ...before.combat, bow: "bow", arrows: 16 } };
  assert.equal(caringAnswer(armed, { inventory: [{ name: "arrow", count: 1, families: ["arrow"] }] }, true, false, new Set(["arrow"])), false);
});

const facts = (snapshot = snapshotWith([])): CaringFacts => ({ snapshot, ownHome: false, unfinished: false, smallHouse: [], carriedBlocks: [], ranged: null });
const preferences: Preferences = { loves: "caring", likes: "farming", dislikes: "mining", hates: "building" };
const defaultPersona = testPersona();
const persona = (prefs: Preferences | undefined, multipliers = defaultPersona.settings.feelingMultipliers) => ({ preferences: prefs, settings: { ...defaultPersona.settings, feelingMultipliers: multipliers } });
const equipped = () => ({ ...snapshotWith([{ name: "kit", count: 1, families: ["sword", "pickaxe", "axe"] }]), foods: [{ name: "meal", count: 4, points: 6, saturation: 1 }] });

test("upgrade selection and gains respect other needs and home", () => {
  const toolUpgrade = { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], tier: "unknown" as const, harvestGain: 12 };
  const before = { ...equipped(), inventory: [{ name: "stone_pickaxe", count: 1, families: ["pickaxe"] }, { name: "sword", count: 1, families: ["sword"] }], toolUpgrade };
  const after = (name: string) => ({ inventory: [...before.inventory, { name, count: 1 }] });
  assert.equal(caringAnswer(before, after("iron_pickaxe"), false, true, new Set(["iron_pickaxe"])), true);
  assert.equal(caringAnswer(before, after("iron_pickaxe"), false, false, new Set(["iron_pickaxe"])), false);
  assert.equal(caringAnswer(before, after("other"), false, true, new Set(["other"])), false);
  const only = { ...before, inventory: [...before.inventory, { name: "bed", count: 1, families: ["bed"] }] };
  assert.deepEqual(caringNeeds({ ...facts(only), ownHome: true }, 1).filter((n) => n.shown).map((n) => n.kind), ["tool_upgrade", "tools"]);
  const crowded = { ...before, inventory: [...before.inventory, { name: "worn", count: 1, durability: { remaining: 1, maximum: 100 } }], gearCraftable: [{ slot: "head" as const, item: "helmet", table: false }] };
  const needs = caringNeeds({ ...facts(crowded), ownHome: true }, 1);
  // The bed is a house kind: it takes no place of the cap of two, so gear_craftable shows as the second need.
  assert.deepEqual(needs.filter((n) => n.shown).map((n) => n.kind), ["bed", "tool_wear", "gear_craftable"]);
  assert.equal(needs.find((n) => n.kind === "tool_upgrade")?.shown, false);
  const night = caringNeeds({ ...facts({ ...before, clock: { phase: "night", minutesUntilChange: 8 }, gearCraftable: [{ slot: "head", item: "helmet", table: false }] }), ownHome: true }, 1);
  // The bed takes no place of the cap, so tool_upgrade (0.55, the second non-house need) shows after the gear.
  assert.deepEqual(night.filter((n) => n.shown).map((n) => n.kind), ["gear_craftable", "bed", "tool_upgrade"]);
});

test("feelings and multiplier overrides produce finite weights including zero neutral", () => {
  const base = defaultPersona.settings.feelingMultipliers;
  for (const [prefs, expected] of [[preferences, 2], [{ ...preferences, loves: "building", likes: "caring", hates: "farming" }, 1.5], [{ ...preferences, loves: "building", dislikes: "caring", hates: "mining" }, 0.6], [{ ...preferences, loves: "building", hates: "caring" }, 0.3], [{ ...preferences, loves: "building", hates: "crafting" }, 1]] as const) {
    assert.equal(caringWeight(persona(prefs)), expected);
  }
  for (const [prefs, multipliers, expected] of [
    [undefined, { ...base, neutral: 0 }, 1],
    [preferences, { ...base, neutral: 0, loves: 2 }, 2],
    [{ ...preferences, loves: "building", hates: "caring" }, { ...base, neutral: 0, hates: 0 }, 0],
    [preferences, { loves: 0, likes: 0, neutral: 0, dislikes: 0, hates: 0 }, 0],
    [preferences, { ...base, neutral: 2, loves: 3 }, 1.5],
  ] as const) assert.equal(caringWeight(persona(prefs, multipliers)), expected);
});

test("tiny valid neutral multiplier keeps weights finite and urgency ordering intact", () => {
  const parsed = personaSchema.parse({ ...defaultPersona, preferences, settings: { feelingMultipliers: { neutral: 1e-309, loves: 2 } } });
  const weight = caringWeight(parsed);
  assert.ok(Number.isFinite(weight));
  const snapshot = { ...snapshotWith([]), armour: { worn: [{ slot: "head", item: null }], carried: [{ item: "hat", count: 1, slot: "head" }] } };
  const needs = caringNeeds(facts(snapshot), weight);
  assert.ok(needs.every((need) => Number.isFinite(need.weighted)));
  // home and bed are house kinds: they take no place of the cap, so weapon shows as the second need after armour.
  assert.deepEqual(needs.filter((need) => need.shown).map((need) => need.kind), ["armour_unworn", "bed", "home", "weapon"]);
});

test("spawn basics respect threshold and tastes even when not shown", () => {
  const base = facts();
  const neutral = caringNeeds(base, 1);
  assert.deepEqual(neutral.filter((n) => n.shown).map((n) => n.kind), ["bed", "home", "weapon"]);
  const text = (needs: typeof neutral, kind: string) => needs.find((need) => need.kind === kind)!.text;
  assert.deepEqual(caringHints(neutral).map((hint) => hint.text), [`${text(neutral, "bed")}; ${text(neutral, "home")}`, text(neutral, "weapon")]);
  assert.deepEqual(basicsMissing(neutral), ["a weapon"]);
  const hungry = caringNeeds({ ...base, snapshot: { ...base.snapshot, food: 12 } }, 1);
  // Food (hungry) takes the second place after the weapon; home and bed take no place.
  assert.deepEqual(hungry.filter((n) => n.shown).map((n) => n.kind), ["bed", "home", "weapon", "food"]);
  assert.deepEqual(basicsMissing(hungry), ["a weapon", "food"]);
  const hated = caringNeeds({ ...base, snapshot: { ...base.snapshot, clock: { phase: "night", minutesUntilChange: 8 } } }, 0.3);
  assert.equal(hated.find((n) => n.kind === "weapon")?.shown, true);
  assert.equal(hated.find((n) => n.kind === "weapon")?.weighted, 0.3);
  assert.deepEqual(basicsMissing(hated), ["a weapon"]);
  const loved = caringNeeds(base, 2);
  // home and bed take no place of the cap, so food (0.7) shows as the second non-house need after the weapon.
  assert.deepEqual(loved.filter((n) => n.shown).map((n) => [n.kind, n.weighted]), [["bed", 1.5], ["home", 1.5], ["weapon", 1.4], ["food", 0.7]]);
  const night = caringNeeds({ ...base, snapshot: { ...base.snapshot, clock: { phase: "night", minutesUntilChange: 8 } } }, 1);
  assert.deepEqual(night.filter((n) => n.shown).map((n) => n.kind), ["weapon", "bed", "home"]);
  assert.deepEqual(caringHints(night).map((hint) => hint.text), [text(night, "weapon"), `${text(night, "bed")}; ${text(night, "home")}`]);
  for (const [ownHome, expected] of [[false, ["weapon"]], [true, ["weapon", "tools"]]] as const) {
    assert.deepEqual(caringNeeds({ ...base, ownHome }, 1).filter((n) => n.kind === "weapon" || n.kind === "tools").map((n) => n.kind), expected);
  }
});

test("starving food precedes the night weapon while daytime ties retain finder order", () => {
  const base = facts();
  const armour = { worn: [{ slot: "head", item: null }], carried: [{ item: "hat", count: 1, slot: "head" }] };
  const night = { ...base.snapshot, food: 5, armour, clock: { phase: "night" as const, minutesUntilChange: 8 } };
  for (const weight of [0, 0.3, 1, 2]) {
    const needs = caringNeeds({ ...base, snapshot: night }, weight);
    // home and bed are house kinds and take no place: the cap of two is food and weapon.
    assert.deepEqual(needs.filter((n) => n.shown && !["home", "bed"].includes(n.kind)).map((n) => [n.kind, n.urgency]), [["food", 1], ["weapon", 1]]);
    assert.deepEqual(basicsMissing(needs), ["food", "a weapon"]);
    if (weight >= 1) {
      // At weight 1 and 2 the shown needs are food, weapon and the house line (home and bed), and the hints follow that order.
      assert.deepEqual(needs.filter((n) => n.shown).map((n) => n.kind), ["food", "weapon", "bed", "home"]);
      assert.deepEqual(caringHints(needs).map((hint) => hint.text), [needs.find((n) => n.kind === "food")!.text, needs.find((n) => n.kind === "weapon")!.text, `${needs.find((n) => n.kind === "bed")!.text}; ${needs.find((n) => n.kind === "home")!.text}`]);
    }
    assert.ok(needs.filter((n) => n.kind === "armour_unworn").every((n) => !n.shown));
    const fed = caringNeeds({ ...base, snapshot: { ...night, food: 20 } }, weight);
    assert.equal(fed[0]?.kind, "weapon");
    assert.equal(fed[0]?.shown, true);
    assert.ok(Number.isFinite(fed[0]!.weighted));
    assert.ok(basicsMissing(fed).includes("a weapon"));
    if (weight === 0) assert.deepEqual(fed.filter((n) => n.shown).map((n) => n.kind), ["weapon"]);
  }
  const day = { ...base.snapshot, food: 12, clock: { phase: "day" as const, minutesUntilChange: 8 } };
  const ordinary = caringNeeds({ ...base, ownHome: true, snapshot: { ...day, inventory: [{ name: "bed", count: 1, families: ["bed"] }] } }, 1).filter((n) => n.shown);
  assert.deepEqual(ordinary.map((n) => n.kind), ["weapon", "food"]);
  const hatedDay = caringNeeds({ ...base, snapshot: { ...day, food: 20 } }, 0.3);
  assert.equal(hatedDay.find((n) => n.kind === "weapon")?.weighted, 0.21);
  assert.ok(!caringHints(hatedDay).some((hint) => hint.text.startsWith("no weapon")));
  assert.ok(!basicsMissing(hatedDay).includes("a weapon"));
});

test("bed and home share one line, the bed text first", () => {
  const needs = caringNeeds(facts(equipped()), 2);
  assert.deepEqual(needs.filter((n) => n.shown).map((n) => [n.kind, n.weighted]), [["bed", 1.5], ["home", 1.5]]);
  assert.deepEqual(caringHints(needs).map((hint) => hint.text), [needs.filter((n) => n.shown).map((n) => n.text).join("; ")]);
  // The bed text leads the shared line (bed-first, plan 2026-12-13-l6fix-home-texts Task 3); the home text follows it.
  const [line] = caringHints(needs).map((hint) => hint.text);
  assert.ok(line?.startsWith("you carry no bed"), line);
  assert.ok(line!.indexOf("you carry no bed") < line!.indexOf("; you have no house of your own yet"), line);
  assert.deepEqual(basicsMissing(needs), []);
  const base = facts();
  const night = { ...base.snapshot, clock: { phase: "night" as const, minutesUntilChange: 8 } };
  const cases = [
    [{ ...base, snapshot: { ...equipped(), food: 12, foods: [] } }, 1, ["bed", "home", "food"], [["bed", "home"], ["food"]]],
    // At weight 1 the house line (bed and home) is shown too; it takes no place of the cap.
    [{ ...base, snapshot: { ...night, food: 5, foods: [] } }, 1, ["food", "weapon", "bed", "home"], [["food"], ["weapon"], ["bed", "home"]]],
    [{ ...base, ownHome: true, snapshot: equipped() }, 1, ["bed"], [["bed"]]],
    [{ ...base, snapshot: { ...night, food: 5, foods: [] } }, 0.3, ["food", "weapon"], [["food"], ["weapon"]]],
  ] as const;
  for (const [input, weight, expected, hintKinds] of cases) {
    const selected = caringNeeds(input, weight);
    assert.deepEqual(selected.filter((n) => n.shown).map((n) => n.kind), expected);
    assert.deepEqual(caringHints(selected).map((hint) => hint.text), hintKinds.map((kinds: readonly CaringKind[]) => kinds.map((kind: CaringKind) => selected.find((n) => n.kind === kind)!.text).join("; ")));
  }
});

test("starvation outranks loved home and shows even at zero weight", () => {
  const snapshot = { ...equipped(), food: 5, foods: [{ name: "meal", count: 1, points: 8, saturation: 1 }] };
  const loved = caringNeeds(facts(snapshot), 2);
  assert.deepEqual(loved.filter((n) => n.shown).map((n) => n.kind), ["food", "bed", "home"]);
  const zero = caringNeeds(facts(snapshot), 0);
  assert.deepEqual(zero.filter((n) => n.shown).map((n) => n.kind), ["food"]);
  assert.deepEqual(basicsMissing(zero), ["food"]);
  assert.ok(zero.every((n) => Number.isFinite(n.weighted)));
});

test("two highest needs become pressing caring hints", () => {
  const snapshot = { ...snapshotWith([{ name: "worn", count: 1, durability: { remaining: 1, maximum: 100 } }]), food: 12, clock: { phase: "night" as const, minutesUntilChange: 8 }, armour: { worn: [{ slot: "head", item: null }], carried: [{ item: "hat", count: 1, slot: "head" }] } };
  const needs = caringNeeds(facts(snapshot), 1);
  // home and bed are house kinds: shown, and they take no place of the cap, so armour_unworn is the second need.
  assert.deepEqual(needs.filter((n) => n.shown).map((n) => n.kind), ["weapon", "armour_unworn", "bed", "home"]);
  assert.deepEqual(needs.filter((n) => n.kind === "home" || n.kind === "bed").map((n) => n.shown), [true, true]);
  assert.deepEqual(caringHints(needs).map((hint) => hint.text), [needs.find((n) => n.kind === "weapon")!.text, needs.find((n) => n.kind === "armour_unworn")!.text, `${needs.find((n) => n.kind === "bed")!.text}; ${needs.find((n) => n.kind === "home")!.text}`]);
});

test("a house kind shows at exactly 0.4 and stays hidden at 0.399", () => {
  for (const kind of ["home", "bed", "chest", "home_light"] as const) {
    assert.equal(chooseShown([need(kind, 0.4)], 1)[0]?.shown, true, `${kind} at 0.4 shows`);
    assert.equal(chooseShown([need(kind, 0.399)], 1)[0]?.shown, false, `${kind} at 0.399 is hidden`);
  }
});

test("threshold includes equality and excludes values just below it", () => {
  for (const [weight, expected] of [[0.8, true], [0.799, false]] as const) {
    const needs = caringNeeds({ ...facts(snapshotWith([{ name: "bed", count: 1, families: ["bed"] }])), ownHome: true }, weight);
    assert.equal(needs.find((n) => n.kind === "tools")?.shown, expected);
    assert.equal(basicsMissing(needs).includes("tools"), expected);
    assert.equal(needs.find((n) => n.kind === "weapon")?.shown, true);
  }
});

test("a lover sees a deferred upgrade after home", () => {
  const snapshot = { ...equipped(), gearCraftable: [{ slot: "torso" as const, item: "iron_chestplate", table: false }] };
  assert.deepEqual(caringNeeds(facts(snapshot), 2).filter((n) => n.shown).map((n) => [n.kind, n.weighted]), [["bed", 1.5], ["home", 1.5], ["gear_craftable", 0.6]]);
});

test("a ready upgrade before a home reaches a neutral persona's hints", () => {
  const snapshot = { ...equipped(), toolUpgrade: { class: "pickaxe", item: "stone_pickaxe", next: "iron_pickaxe", ingredients: ["iron_ingot", "stick"], tier: "unknown" as const, harvestGain: 12, ready: true, table: false, missing: [] } };
  const needs = caringNeeds(facts(snapshot), caringWeight(persona(undefined)));
  const upgrade = needs.find((n) => n.kind === "tool_upgrade");
  assert.equal(upgrade?.shown, true, JSON.stringify(upgrade));
  assert.match(caringHints(needs).map((hint) => hint.text).join("; "), /ready from what you carry: get_items iron_pickaxe makes it/);
});

test("gains answer raw basic needs even when the hint would be hidden", () => {
  const empty = snapshotWith([]);
  const pickaxe = { inventory: [{ name: "pickaxe", count: 1, families: ["pickaxe"] }] };
  assert.equal(caringAnswer(empty, pickaxe, false, false, new Set(["pickaxe"])), false);
  assert.equal(caringAnswer(empty, pickaxe, false, true, new Set(["pickaxe"])), true);
  for (const family of ["sword", "axe", "food", "bed"]) {
    const before = snapshotWith([]);
    assert.equal(caringAnswer(before, { inventory: [{ name: "modded_item", count: 1, families: [family] }] }, false, true, new Set(["modded_item"])), true, family);
  }
  const ready = { ...equipped(), inventory: [...equipped().inventory, { name: "meal", count: 4, families: ["food"] }] };
  const after = { inventory: [...equipped().inventory, { name: "meal", count: 5, families: ["food"] }] };
  for (const [reserve, expected] of [[undefined, false], [20, false], [32, true]] as const) {
    assert.equal(caringAnswer(ready, after, false, false, new Set(["meal"]), reserve), expected);
  }
});

test("gains sum each item across stacks so splits, moves and losses earn no caring time", () => {
  const before = snapshotWith([{ name: "meal", count: 3, families: ["food"] }, { name: "meal", count: 2, families: ["food"] }]);
  for (const [counts, expected] of [[[2, 3], false], [[5], false], [[1, 3], false], [[3, 3], true]] as const) {
    assert.equal(caringAnswer(before, { inventory: counts.map((count: number) => ({ name: "meal", count, families: ["food"] })) }, false, false, new Set(["meal"])), expected, String(counts));
  }
  assert.equal(caringAnswer(before, { inventory: [{ name: "meal", count: 6 }] }, false, false, new Set(["meal"])), false, "unknown families prove no answer");
});

test("new armour answers only its empty worn slot, even without a carried piece", () => {
  for (const [slot, family] of [["head", "helmet"], ["torso", "chestplate"], ["legs", "leggings"], ["feet", "boots"]] as const) {
    const before = { ...equipped(), armour: { worn: [{ slot, item: null }], carried: [] } };
    const after = { inventory: [...before.inventory, { name: "piece", count: 1, families: [family] }] };
    assert.equal(caringAnswer(before, after, false, false, new Set(["piece"])), true, slot);
    assert.equal(caringAnswer({ ...before, armour: { worn: [{ slot, item: "worn_piece" }], carried: [] } }, after, false, false, new Set(["piece"])), false, slot);
    assert.equal(caringAnswer({ ...before, armour: undefined }, after, false, false, new Set(["piece"])), false, "unknown slots");
  }
  const before = { ...equipped(), armour: { worn: [{ slot: "head", item: null }, { slot: "feet", item: "boots" }], carried: [] } };
  assert.equal(caringAnswer(before, { inventory: [...before.inventory, { name: "spare_boots", count: 1, families: ["boots"] }] }, false, false, new Set(["spare_boots"])), false);
});

test("a gained stack named in gearCraftable answers gear_craftable, an unrelated gain does not", () => {
  const before = { ...equipped(), gearCraftable: [{ slot: "hand" as const, item: "iron_pickaxe", table: false }, { slot: "off-hand" as const, item: "iron_shovel", table: false }, { slot: "torso" as const, item: "iron_chestplate", table: false }] };
  for (const name of ["iron_pickaxe", "iron_shovel", "iron_chestplate"]) {
    assert.equal(caringAnswer(before, { inventory: [...before.inventory, { name, count: 1 }] }, false, false, new Set([name])), true, name);
  }
  assert.equal(caringAnswer(before, { inventory: [...before.inventory, { name: "stone_axe", count: 1, families: ["axe"] }] }, false, false, new Set(["stone_axe"])), false, "unrelated gain");
  assert.equal(caringAnswer({ ...before, inventory: [...before.inventory, { name: "iron_chestplate", count: 1 }] }, { inventory: [...before.inventory, { name: "iron_chestplate", count: 1 }] }, false, false, new Set(["iron_chestplate"])), false, "already carried, unchanged count");
  assert.equal(caringAnswer({ ...before, gearCraftable: undefined }, { inventory: [...before.inventory, { name: "iron_chestplate", count: 1 }] }, false, false, new Set(["iron_chestplate"])), false, "no gearCraftable entry");
});

test("a smelted piece is shown for a homed bot, hidden before a home at weight 1, and its gain answers the need", () => {
  const snapshot = { ...equipped(), armourNext: [{ slot: "feet" as const, item: "iron_boots", table: false, missing: [], smelt: [{ item: "raw_iron", count: 4 }] }] };
  assert.ok(caringNeeds({ ...facts(snapshot), ownHome: true }, 1).some((n) => n.kind === "gear_craftable" && n.shown));
  assert.ok(!caringNeeds({ ...facts(snapshot), ownHome: false }, 1).some((n) => n.kind === "gear_craftable" && n.shown));
  assert.equal(caringAnswer(snapshot, { inventory: [...snapshot.inventory, { name: "iron_boots", count: 1 }] }, false, true, new Set(["iron_boots"])), true, "the piece gained");
  assert.equal(caringAnswer(snapshot, { inventory: [...snapshot.inventory, { name: "stone_axe", count: 1, families: ["axe"] }] }, false, true, new Set(["stone_axe"])), false, "unrelated gain");
});

test("a gained stack named in gearBetter answers armour_unworn, an unrelated gain does not", () => {
  const before = { ...equipped(), armour: { worn: [{ slot: "head" as const, item: "leather_cap" }], carried: [] }, gearBetter: [{ slot: "head" as const, item: "iron_helmet", sourceSlot: null }] };
  assert.equal(caringAnswer(before, { inventory: [...before.inventory, { name: "iron_helmet", count: 1 }] }, false, false, new Set(["iron_helmet"])), true, "named gain");
  assert.equal(caringAnswer(before, { inventory: [...before.inventory, { name: "stone_axe", count: 1, families: ["axe"] }] }, false, false, new Set(["stone_axe"])), false, "unrelated gain");
  assert.equal(caringAnswer({ ...before, gearBetter: undefined }, { inventory: [...before.inventory, { name: "iron_helmet", count: 1 }] }, false, false, new Set(["iron_helmet"])), false, "no gearBetter entry");
});

test("a replacement answers only the family of a worn tool", () => {
  const before = { ...equipped(), inventory: [{ name: "old_shovel", count: 1, families: ["shovel"], durability: { remaining: 16, maximum: 100 } }, ...equipped().inventory] };
  for (const [family, expected] of [["shovel", true], ["hoe", false], ["sword", false]] as const) {
    const after = { inventory: [...before.inventory, { name: "replacement", count: 1, families: [family] }] };
    assert.equal(caringAnswer(before, after, false, false, new Set(["replacement"])), expected, family);
    assert.equal(caringAnswer({ ...before, inventory: before.inventory.map((stack) => ({ ...stack, durability: { remaining: 17, maximum: 100 } })) }, after, false, false, new Set(["replacement"])), false, "not worn");
  }
});

test("a grown stack answers a need only when the step named it", () => {
  const kit = () => ({
    ...snapshotWith([{ name: "stone_sword", count: 1, families: ["sword"] }, { name: "stone_pickaxe", count: 1, families: ["pickaxe"] }, { name: "bed", count: 1, families: ["bed"] }, { name: "bread", count: 2, families: ["food"] }]),
    foods: [{ name: "bread", count: 2, points: 5, saturation: 6 }],
  });
  const before = kit();
  const gained = (name: string, families: string[]) => ({ inventory: [...before.inventory, { name, count: 2, families }] });
  assert.equal(caringAnswer(before, gained("mutton", ["food"]), false, false, new Set(["white_wool"])), false, "get_items white_wool, unnamed mutton gained");
  assert.equal(caringAnswer(before, { inventory: [...before.inventory, { name: "rotten_flesh", count: 1, families: ["food", "avoided_food"] }] }, false, false, new Set(["cobblestone"])), false, "get_items cobblestone, unnamed rotten flesh gained");
  assert.equal(caringAnswer(before, { inventory: [...before.inventory, { name: "rotten_flesh", count: 1, families: ["food", "avoided_food"] }] }, false, false, new Set(["rotten_flesh"])), false, "an avoided food never answers the food need");
  assert.equal(caringAnswer(before, gained("bread", ["food"]), false, false, new Set(["bread"])), true, "the named food answers the food need");
  const noSword = { ...before, inventory: before.inventory.filter((stack) => stack.name !== "stone_sword") };
  assert.equal(caringAnswer(noSword, { inventory: [...noSword.inventory, { name: "stone_sword", count: 1, families: ["sword"] }] }, false, false, new Set(["stone_sword"])), true, "craft_item stone_sword answers the weapon need");
});

const BED_EDGE = { result: "white_bed", ingredients: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }] };
const bedSnapshot = { ...snapshotWith([]), bedItem: "white_bed" };
const woolSheep: MobSource = { mob: "sheep", chance: 1, hostile: false, loaded: 2, sightings: [] };

test("bedSources caches a found edge only, per runtime and bed item", async () => {
  const runtime = new FakeRuntime();
  let recipeCalls = 0;
  let sourceCalls = 0;
  const redEdge = { result: "red_bed", ingredients: [{ item: "red_wool", count: 3 }] };
  runtime.craftingNeeds = async ([{ item }]) => { recipeCalls++; return { status: "ready", missing: [], recipes: [item === "red_bed" ? redEdge : BED_EDGE] }; };
  runtime.mobDrops = { white_wool: [woolSheep] };
  const mobSourcesOf = runtime.mobSources.bind(runtime);
  runtime.mobSources = (items) => { sourceCalls++; return mobSourcesOf(items); };
  const found = await bedSources(runtime, bedSnapshot);
  assert.deepEqual(found?.mobs.map((entry) => [entry.item, entry.from.mob, entry.hunt?.mob]), [["white_wool", "sheep", "sheep"]]);
  await bedSources(runtime, bedSnapshot);
  assert.equal(recipeCalls, 1);
  assert.equal(sourceCalls, 2);
  // A second bed item has its own edge: the cache is keyed by the item, not the first edge found.
  assert.deepEqual((await bedSources(runtime, { ...snapshotWith([]), bedItem: "red_bed" }))?.ingredients, [{ item: "red_wool", count: 3 }]);
  assert.equal(recipeCalls, 2);
  assert.equal(await bedSources(runtime, snapshotWith([])), null);
  assert.equal(recipeCalls, 2, "no bed item, no lookup");
});

test("bedSources retries a failed or edge-less recipe lookup until it finds the edge", async () => {
  const runtime = new FakeRuntime();
  let recipeCalls = 0;
  runtime.craftingNeeds = async () => {
    recipeCalls++;
    if (recipeCalls === 1) throw new Error("planner down");
    if (recipeCalls === 2) return { status: "ready", missing: [], recipes: [{ result: "oak_planks", ingredients: [] }] };
    return { status: "ready", missing: [], recipes: [BED_EDGE] };
  };
  runtime.mobDrops = { white_wool: [woolSheep] };
  assert.equal(await bedSources(runtime, bedSnapshot), null);
  assert.equal(await bedSources(runtime, bedSnapshot), null);
  assert.equal((await bedSources(runtime, bedSnapshot))?.item, "white_bed");
  assert.equal(recipeCalls, 3);
});

test("bedSources survives a mobSources failure with the recipe and no sources", async () => {
  const runtime = new FakeRuntime();
  runtime.craftingNeeds = async () => ({ status: "ready", missing: [], recipes: [BED_EDGE] });
  runtime.mobSources = async () => { throw new Error("lookup failed"); };
  assert.deepEqual(await bedSources(runtime, bedSnapshot), { item: "white_bed", ingredients: BED_EDGE.ingredients, mobs: [] });
});

test("bedSources takes the first source as from and the first huntable, non-hostile one as hunt", async () => {
  const runtime = new FakeRuntime();
  runtime.craftingNeeds = async () => ({ status: "ready", missing: [], recipes: [BED_EDGE] });
  const zombie: MobSource = { mob: "zombie", chance: 1, hostile: true, loaded: 1, sightings: [] };
  const goat: MobSource = { mob: "goat", chance: 0.49, hostile: false, loaded: 1, sightings: [] };
  const sheepAtBound: MobSource = { ...woolSheep, chance: 0.5 };
  runtime.mobDrops = { white_wool: [zombie, goat, sheepAtBound] };
  const found = await bedSources(runtime, bedSnapshot);
  assert.deepEqual(found?.mobs.map((entry) => [entry.from.mob, entry.hunt?.mob]), [["zombie", "sheep"]]);
});

/** The goal tier's source over a runtime: the agent's memory and the game facts read the same runtime. */
function caringSource(runtime: FakeRuntime) {
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  return { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined };
}
const bedRespawn = { respawn: { kind: "world_spawn" as const, position: { x: 0, y: 64, z: 0 }, distance: 912 } };

test("caringFor with a failing runtime still returns the bed need with its old text", async () => {
  const runtime = new FakeRuntime();
  runtime.craftingNeeds = async () => { throw new Error("planner down"); };
  runtime.mobSources = async () => { throw new Error("lookup failed"); };
  const snapshot = { ...snapshotWith([]), bedItem: "white_bed", ...bedRespawn };
  const { needs } = await caringFor(caringSource(runtime), snapshot, 1);
  assert.equal(needs.find((need) => need.kind === "bed")?.text, "you carry no bed; your respawn point is world spawn 912 blocks away");
});

test("caringFor hands the bed recipe and its wool sources to the bed need", async () => {
  const runtime = new FakeRuntime();
  runtime.craftingNeeds = async () => ({ status: "ready", missing: [], recipes: [BED_EDGE] });
  runtime.mobDrops = { white_wool: [woolSheep] };
  const snapshot = { ...snapshotWith([]), bedItem: "white_bed", ...bedRespawn };
  const { needs } = await caringFor(caringSource(runtime), snapshot, 1);
  assert.equal(needs.find((need) => need.kind === "bed")?.text, "you carry no bed; your respawn point is world spawn 912 blocks away; a white_bed takes 3 white_wool, 3 oak_planks; white_wool from sheep: 2 loaded; hunting sheep for the 3 white_wool is strongly recommended");
});

test("caringFor looks up no bed recipe or sources while a bed is carried", async () => {
  const runtime = new FakeRuntime();
  let bedLookups = 0;
  const craftingNeeds = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = (items) => { if (items.some(({ item }) => item === "white_bed")) bedLookups++; return craftingNeeds(items); };
  const mobSourcesOf = runtime.mobSources.bind(runtime);
  runtime.mobSources = (items) => { if (items.includes("white_wool")) bedLookups++; return mobSourcesOf(items); };
  const snapshot = { ...snapshotWith([{ name: "white_bed", count: 1, families: ["bed"] }]), bedItem: "white_bed", ...bedRespawn };
  const { needs } = await caringFor(caringSource(runtime), snapshot, 1);
  assert.equal(needs.find((need) => need.kind === "bed"), undefined);
  assert.equal(bedLookups, 0);
});

const chestOf = (craft: ChestFacts["craft"] = { status: "ready" }): ChestFacts => ({ item: "chest", homeChests: 0, craft });
const homedWith = (snapshot: BotSnapshot, extra: Partial<CaringFacts> = {}): CaringFacts => ({ ...facts(snapshot), ownHome: true, chest: chestOf(), ...extra });
const kinds = (needs: readonly WeightedNeed[], pick: readonly string[]) => needs.map((need) => need.kind).filter((kind) => pick.includes(kind));

test("the chest need shares the bed's house line, and the cap of two counts only the other needs", () => {
  const needs = caringNeeds(homedWith(equipped()), 1);
  assert.deepEqual(needs.filter((n) => n.shown).map((n) => n.kind), ["bed", "chest"]);
  assert.deepEqual(caringHints(needs).map((hint) => hint.text), [`${needs.find((n) => n.kind === "bed")!.text}; ${needs.find((n) => n.kind === "chest")!.text}`]);
  // The bed and the chest are house kinds: one line, no place taken. Armour (0.8) is the one other need and shows.
  const armed = caringNeeds(homedWith({ ...equipped(), gearBetter: [{ slot: "torso", item: "iron_chestplate", sourceSlot: 3 }] }), 1);
  assert.deepEqual(armed.map((n) => [n.kind, n.shown]), [["armour_unworn", true], ["bed", true], ["chest", true]]);
  // Weight 0.5 takes the chest to 0.35, under the show threshold.
  assert.equal(caringNeeds(homedWith(equipped()), 0.5).find((n) => n.kind === "chest")?.shown, false);
});

test("the chest need ties after the day weapon and hungry food at 0.7, and after the night gear at 0.8 before the bed", () => {
  const tied = { ...snapshotWith([]), clock: { phase: "day" as const, minutesUntilChange: 8 }, food: 12, foods: [] };
  assert.deepEqual(kinds(caringNeeds(homedWith(tied), 1), ["weapon", "food", "chest"]), ["weapon", "food", "chest"]);
  assert.deepEqual(caringNeeds(homedWith(tied), 1).filter((n) => n.kind === "chest").map((n) => n.weighted), [0.7]);
  const night = { ...equipped(), clock: { phase: "night" as const, minutesUntilChange: 8 }, gearCraftable: [{ slot: "torso" as const, item: "iron_chestplate", table: false }] };
  assert.deepEqual(kinds(caringNeeds(homedWith(night), 1), ["gear_craftable", "bed", "chest"]), ["gear_craftable", "bed", "chest"]);
});

const lightOf = (extra: Partial<HomeLightFacts>): HomeLightFacts => ({ interiorUncovered: 0, areaUncovered: null, block: { name: "torch", count: 12 }, lightBlock: "torch", craft: "you carry no torch", ...extra });
const withBedAndChest = (snapshot: BotSnapshot) => ({ ...snapshot, inventory: [...snapshot.inventory, { name: "white_bed", count: 1, families: ["bed"] }, { name: "chest", count: 1, families: vanillaItemFamilies("chest") }] });

test("the light lines show at the neutral weight and hide at 0.5 (the area line 0.45 * 0.5 is under the show threshold), and take no place of the cap", () => {
  const area = lightOf({ areaUncovered: 4 });
  const base = withBedAndChest(equipped());
  assert.deepEqual(caringNeeds(homedWith(base, { chest: null, homeLight: area }), 1).filter((n) => n.kind === "home_light").map((n) => [n.shown, n.weighted]), [[true, 0.45]]);
  assert.deepEqual(caringNeeds(homedWith(base, { chest: null, homeLight: area }), 0.5).filter((n) => n.kind === "home_light").map((n) => n.shown), [false], "0.225 < 0.4");
  assert.deepEqual(caringNeeds(homedWith(base, { chest: null, homeLight: lightOf({ interiorUncovered: 2 }) }), 0.5).filter((n) => n.kind === "home_light").map((n) => n.shown), [false], "0.275 < 0.4");
  // home_light is a house kind (HOME_KINDS): the bed, the chest and the inside light share the house lines and take no place.
  const crowded = caringNeeds(homedWith(equipped(), { homeLight: lightOf({ interiorUncovered: 2 }) }), 1);
  assert.deepEqual(crowded.map((n) => [n.kind, n.shown]), [["bed", true], ["chest", true], ["home_light", true]]);
  assert.equal(caringHints(caringNeeds(homedWith(base, { chest: null, homeLight: area }), 1)).length, 1, "a hint for the line");
});

test("the 8 recorded calls show the inside light in every one, with the other needs the house line and the cap of two leave", () => {
  const shownAfter = [
    ["bed", "chest", "tool_wear", "tool_upgrade", "home_light"],
    ["bed", "chest", "tool_wear", "tool_upgrade", "home_light"],
    ["chest", "tool_wear", "tool_upgrade", "home_light"],
    ["chest", "tool_upgrade", "home_light"],
    ["chest", "tool_wear", "tool_upgrade", "home_light"],
    ["chest", "tool_wear", "tool_wear", "home_light"],
    ["tool_wear", "tool_wear", "home_light"],
    ["tool_wear", "tool_wear", "home_light"],
  ];
  RECORDED_CALLS.forEach((call, index) => {
    const shown = chooseShown(call, 1).filter((need) => need.shown).map((need) => need.kind);
    assert.deepEqual(shown, shownAfter[index], `recorded call ${index + 1}`);
  });
});

test("a gained container answers the chest need only while that need is in the needs", () => {
  const before = equipped();
  const after = { inventory: [{ name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }] };
  assert.equal(caringAnswer(before, after, false, true, new Set(["barrel"]), undefined, chestOf()), true);
  assert.equal(caringAnswer(before, after, false, true, new Set(["barrel"]), undefined, null), false, "no chest need");
  assert.equal(caringAnswer(before, after, false, true, new Set(["barrel"]), undefined, { ...chestOf(), homeChests: 1 }), false, "a chest at home");
});

// Red on the old code: ANSWERED_BY.chest read the family container, so a gained hopper answered the need (D3.6: it is no chest).
test("a gained hopper does not answer the chest need; a gained chest does", () => {
  const before = equipped();
  const gained = (name: string) => ({ inventory: [{ name, count: 1, families: vanillaItemFamilies(name) }] });
  assert.equal(caringAnswer(before, gained("hopper"), false, true, new Set(["hopper"]), undefined, chestOf()), false, "a hopper is no chest");
  assert.equal(caringAnswer(before, gained("chest"), false, true, new Set(["chest"]), undefined, chestOf()), true, "a chest answers it");
});

const HOME_BOX: HomeRecord = { name: "the small medieval house you built", door: { x: 0, y: 64, z: 2 }, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 }, house: { size: "small", style: "medieval", facing: "north", door: { x: 0, y: 64, z: 2 }, materials: {}, dimension: "overworld" } };
const chestInBox = (): KnownContainer => ({ x: 0, y: 64, z: 4, blockName: "chest", slotCount: 27, usedSlots: 3 });

/** The chest need's text as `caringFor` builds it for a bot at its home (`home`) that carries `inventory` with `chestItem`, the home's `containers` read and a craft lookup `craft`. */
async function chestNeedText(inventory: BotSnapshot["inventory"], chestItem: string | null | undefined, options: { home?: boolean; containers?: KnownContainer[]; craft?: () => Promise<CraftingNeeds>; failRead?: boolean } = {}): Promise<string | undefined> {
  const runtime = new FakeRuntime();
  runtime.containers = options.containers ?? [];
  if (options.failRead) runtime.knownContainers = async () => { throw new Error("bot data is busy"); };
  runtime.craftingNeeds = options.craft ?? (async () => ({ status: "ready", missing: [], inputs: [] }));
  const snapshot = { ...snapshotWith(inventory), dimension: "overworld", position: { x: 40, y: 64, z: 2 }, chestItem };
  runtime.snapshot = snapshot;
  const source = caringSource(runtime);
  if (options.home !== false) source.memory.setHome(HOME_BOX);
  const { needs } = await caringFor(source, snapshot, 1);
  return needs.find((need) => need.kind === "chest")?.text;
}
const CHEST_TEXT = "you have no chest at home: what you cannot carry gets buried; a chest keeps it with store_items";

test("caringFor names the chest item from the status's chestItem, and gives no chest need without one", async () => {
  assert.equal(await chestNeedText([], "barrel"), `${CHEST_TEXT}; get_items barrel makes one from what you carry`);
  for (const chestItem of [null, undefined] as const) assert.equal(await chestNeedText([], chestItem), undefined, `no chestItem (${chestItem === null ? "null" : "an older status"}): no fact, no line`);
});

test("caringFor gives the chest need no fact without a home, a chest at home, a carried storage container or a craft answer", async () => {
  assert.equal(await chestNeedText([], "barrel", { home: false }), undefined, "no home: no fact, the home is not set");
  assert.equal(await chestNeedText([], "barrel", { failRead: true }), undefined, "a home whose first read failed: homeStoreRoom is null, no fact");
  assert.equal(await chestNeedText([], "barrel", { containers: [chestInBox()] }), undefined, "a chest inside the home box");
  assert.equal(await chestNeedText([{ name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }], "barrel"), undefined, "a carried storage container");
  assert.equal(await chestNeedText([], "barrel", { craft: async () => { throw new Error("planner down"); } }), undefined, "a failed craft lookup: no fact");
});

// Red on the old code: chestFor read the family container, so a carried hopper silenced the need (D3.6: a hopper is no chest).
test("caringFor: a carried hopper is no chest, so the chest need stays", async () => {
  assert.equal(await chestNeedText([{ name: "hopper", count: 1, families: vanillaItemFamilies("hopper") }], "barrel"), `${CHEST_TEXT}; get_items barrel makes one from what you carry`);
});

test("a chest stored into the home box is in the next goal call's read inside 30 s: no chest need after the store", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.craftingNeeds = async () => ({ status: "ready", missing: [], inputs: [] });
  const source = caringSource(runtime);
  source.memory.setHome(HOME_BOX);
  const carrying = { ...snapshotWith([{ name: "chest", count: 1, families: vanillaItemFamilies("chest") }]), dimension: "overworld", position: { x: 40, y: 64, z: 2 }, chestItem: "chest" };
  // The goal call with the chest carried: no need, and the home is read with its box empty.
  assert.equal((await caringFor(source, carrying, 1)).needs.find((need) => need.kind === "chest"), undefined);
  // store_items puts the chest into the box: it leaves the inventory, and the box now holds it.
  runtime.containers = [chestInBox()];
  await clock.advance(5_000, 1_000);
  const stored = { ...carrying, inventory: [] };
  assert.equal((await caringFor(source, stored, 1)).needs.find((need) => need.kind === "chest"), undefined, "the box holds a chest: the need is not told as untrue");
});

test("caringFor offers the craft's missing materials and says it cannot make one for any other status", async () => {
  assert.equal(await chestNeedText([], "chest", { craft: async () => ({ status: "missing_materials", missing: [{ item: "oak_planks", count: 8 }], inputs: [] }) }), `${CHEST_TEXT}; one chest takes 8 oak_planks`);
  assert.equal(await chestNeedText([], "chest", { craft: async () => ({ status: "planner_failed", missing: [], inputs: [] }) }), `${CHEST_TEXT}; you cannot make one now`);
});

const need = (kind: CaringKind, urgency: number): CaringNeed => ({ kind, urgency, text: kind, basic: false });

test("house kinds never take a place of the cap: bed, chest and the inside light show beside two other needs, a third other need is hidden", () => {
  const shown = chooseShown([need("home_light", 0.55), need("bed", 0.75), need("chest", 0.7), need("tool_wear", 0.6), need("tool_wear", 0.6), need("tool_wear", 0.6)], 1);
  assert.deepEqual(shown.map((n) => [n.kind, n.shown]), [["bed", true], ["chest", true], ["tool_wear", true], ["tool_wear", true], ["tool_wear", false], ["home_light", true]]);
});

test("each house need keeps its threshold: at weight 0.5 the bed (0.375), the chest (0.35) and the inside light (0.275) are hidden", () => {
  const needs = caringNeeds(homedWith(equipped(), { homeLight: lightOf({ interiorUncovered: 2 }) }), 0.5);
  assert.deepEqual(needs.map((n) => [n.kind, n.shown]), [["bed", false], ["chest", false], ["home_light", false]]);
});

test("at weight 0.8 the inside light (0.44) shows and the area line (0.36) is hidden; at 0.9 the area line (0.405) shows", () => {
  const withLight = (homeLight: HomeLightFacts) => homedWith(withBedAndChest(equipped()), { chest: null, homeLight });
  assert.deepEqual(caringNeeds(withLight(lightOf({ interiorUncovered: 2 })), 0.8).filter((n) => n.kind === "home_light").map((n) => n.shown), [true]);
  assert.deepEqual(caringNeeds(withLight(lightOf({ areaUncovered: 4 })), 0.8).filter((n) => n.kind === "home_light").map((n) => n.shown), [false]);
  assert.deepEqual(caringNeeds(withLight(lightOf({ areaUncovered: 4 })), 0.9).filter((n) => n.kind === "home_light").map((n) => n.shown), [true]);
});

test("the shown house kinds form one hint: bed, chest and the inside light texts joined in the sorted order, and a lone light its own text", () => {
  const needs = caringNeeds(homedWith(equipped(), { homeLight: lightOf({ interiorUncovered: 2 }) }), 1);
  const houseNeeds = needs.filter((n) => n.shown && ["bed", "chest", "home_light"].includes(n.kind));
  assert.deepEqual(caringHints(needs).filter((hint) => hint.text.includes("; ")).map((hint) => hint.text), [houseNeeds.map((n) => n.text).join("; ")]);
  const alone = caringNeeds(homedWith(equipped(), { chest: null, homeLight: lightOf({ interiorUncovered: 2 }) }), 1).filter((n) => n.kind === "home_light");
  assert.equal(caringHints(alone).length, 1);
  assert.equal(caringHints(alone)[0]?.text, alone[0]?.text);
  assert.deepEqual(caringHints(needs).map((hint) => ({ activities: hint.activities, pressing: hint.pressing })), [{ activities: ["caring"], pressing: true }]);
});
