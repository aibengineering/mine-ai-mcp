import assert from "node:assert/strict";
import test from "node:test";
import type { KnownFarm } from "./memory.ts";
import { describeOpportunities, findOpportunities, type OpportunityFacts } from "./opportunities.ts";
import type { BotSnapshot } from "./runtime-client.ts";
import { caringNeeds, chooseShown, type WeightedNeed } from "./caring.ts";
import { RECORDED_CALLS } from "./fixtures/caring-home-light-live.test.ts";

const NOW = Date.parse("2026-10-03T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const snapshot = (overrides: Partial<BotSnapshot> = {}): BotSnapshot => ({
  position: { x: 0, y: 64, z: 0 }, dimension: "minecraft:overworld", health: 20, food: 20, inventory: [], foods: [], mobs: [], players: [], policy: null, ...overrides,
});

const farm = (overrides: Partial<KnownFarm> = {}): KnownFarm => ({
  crop: "wheat_seeds", size: 9, centre: { x: 10, y: 63, z: -5 }, madeAt: minutesAgo(120), tendedAt: minutesAgo(40),
  state: { planted: 80, ripe: 0, empty: 0 }, ...overrides,
});

/** A sword, a pickaxe and an axe: no tool missing. */
const TOOLS = [{ name: "iron_sword", count: 1 }, { name: "iron_pickaxe", count: 1 }, { name: "iron_axe", count: 1 }];

/** A character with everything in order: a home, a bed, food, tools, a farm tended just now, nothing worn out. */
const settled = (overrides: Partial<OpportunityFacts> = {}): OpportunityFacts => ({
  now: NOW,
  snapshot: snapshot({
    inventory: [{ name: "bread", count: 8 }, { name: "red_bed", count: 1 }, ...TOOLS],
    foods: [{ name: "bread", count: 8, points: 5, saturation: 6 }],
  }),
  farms: [farm({ tendedAt: minutesAgo(5) })],
  unfinished: null,
  ownHome: true,
  houseShortfall: [],
  smallHouse: [],
  carriedBlocks: [],
  temporaryHouse: null,
  ...overrides,
});

const texts = (facts: OpportunityFacts) => findOpportunities(facts).map((found) => `(${found.activities.join(", ")}) ${found.text}`);

test("shown caring needs precede drawn hints and suppress gear for missing tools", () => {
  const needs: WeightedNeed[] = [
    { kind: "tools", urgency: 0.5, weighted: 0.5, basic: true, shown: true, text: "need tools" },
    { kind: "weapon", urgency: 0.7, weighted: 0.7, basic: true, shown: false, text: "need weapon" },
  ];
  const facts = settled({ farms: [], snapshot: { ...settled().snapshot, gear: { tools: [{ class: "sword", item: "stone_sword" }], armour: [] } } });
  const found = findOpportunities(facts, ["farming"], needs);
  assert.equal(found[0]?.text, "need tools");
  assert.equal(found[0]?.pressing, true);
  assert.ok(found.slice(1).every((hint) => !hint.pressing));
  for (const kind of ["weapon", "ranged", "tools", "bed"] as const) {
    const need: WeightedNeed = { ...needs[0]!, kind, shown: false };
    assert.equal(findOpportunities(facts, [], [need]).some((hint) => hint.text.startsWith("your gear:")), kind === "bed");
  }
  assert.ok(findOpportunities(facts, [], []).some((hint) => hint.text.startsWith("your gear:")));
  assert.deepEqual(findOpportunities(settled({ snapshot: snapshot() })), []);
});

test("nothing to do when everything is in order", () => {
  assert.deepEqual(findOpportunities(settled()), []);
});

test("a farm tended a while ago, or left with ripe crops, could be harvested; one tended just now not yet", () => {
  assert.deepEqual(texts(settled({ farms: [farm()] })), ["(farming) your wheat_seeds farm around 10 63 -5, 11 blocks away, was tended 40 min ago (0 ripe then)"]);
  assert.deepEqual(texts(settled({ farms: [farm({ tendedAt: minutesAgo(5), state: { planted: 70, ripe: 10, empty: 0 } })] })), ["(farming) your wheat_seeds farm around 10 63 -5, 11 blocks away, was tended 5 min ago (10 ripe then)"]);
  assert.deepEqual(texts(settled({ farms: [farm({ tendedAt: minutesAgo(5) })] })), []);
});

test("a farm with a pace shows once it can be ripe; without pace it keeps the 20-minute fallback", () => {
  const known = farm({ centre: { x: 40, y: 63, z: 0 }, tendedAt: minutesAgo(30), pace: 1, state: { planted: 8, ripe: 0, empty: 0, stage: 2, ripeAge: 7 } });
  const facts = settled({ farms: [known], nearMinutes: () => ({ near: 6, unknown: 0, since: 30 }) });
  assert.deepEqual(texts(facts), ["(farming) your wheat_seeds farm 40 blocks away: ripe by now at seen pace (stage 2.0/7; tend 30 min ago; near 6 min)"]);
  assert.deepEqual(texts({ ...facts, nearMinutes: () => ({ near: 4, unknown: 0, since: 30 }) }), []);
  assert.deepEqual(texts({ ...facts, nearMinutes: () => null }), [], "a restart cannot estimate ripe from elapsed wall time");
  assert.deepEqual(texts({ ...facts, farms: [{ ...known, pace: undefined }] }), ["(farming) your wheat_seeds farm 40 blocks away was tended 30 min ago (0 ripe then; stage 2.0 of 7; no pace known yet)"]);
  assert.deepEqual(texts({ ...facts, farms: [{ ...known, pace: undefined, tendedAt: minutesAgo(19) }] }), []);
  assert.ok(texts({ ...facts, farms: [{ ...known, tendedAt: minutesAgo(1), state: { ...known.state, ripe: 2 } }], nearMinutes: () => null })[0]?.includes("2 ripe then"));
  const ripe = texts({ ...facts, farms: [{ ...known, pace: 0.1, state: { ...known.state, ripe: 2 } }] })[0]!;
  assert.ok(ripe.includes("near 6 min"));
  assert.ok(!ripe.includes("near time unknown"), "a known near tally must not be called unknown");
});

test("empty farmland with no crop item carried is a farming opportunity (the seeds are for the farm)", () => {
  const found = texts(settled({ farms: [farm({ tendedAt: minutesAgo(5), state: { planted: 60, ripe: 0, empty: 20 } })] }));
  assert.deepEqual(found, ["(farming) your wheat_seeds farm around 10 63 -5, 11 blocks away, has 20 empty farmland and you carry no wheat_seeds"]);
});

test("no farm yet says what a new one takes and which of the hoe and the bucket are not carried", () => {
  const none = texts(settled({ farms: [] }));
  assert.deepEqual(none, ["(farming) you have no farm yet: a new one takes a hoe, a bucket for its water and seeds to plant (wheat_seeds come from breaking grass); you carry no hoe, no bucket; get_items fetches what is missing, then farm"]);
  const ready = settled({ farms: [] });
  const inventory = [...ready.snapshot.inventory, { name: "stone_hoe", count: 1 }, { name: "water_bucket", count: 1 }];
  assert.match(texts({ ...ready, snapshot: { ...ready.snapshot, inventory } })[0]!, /seeds to plant \(wheat_seeds come from breaking grass\); get_items/u);
});

test("caring lines come first, then the drawn activity's lines, at most six", () => {
  const needs: WeightedNeed[] = ["weapon", "tools"].map((kind) => ({ kind: kind as "weapon" | "tools", urgency: 0.7, weighted: 0.7, basic: true, shown: true, text: kind }));
  for (const farmCount of [3, 4]) {
    const facts = settled({ farms: Array.from({ length: farmCount }, (_, index) => farm({ centre: { x: index * 30, y: 63, z: 0 } })), unfinished: { kind: "small house", site: { door: { x: 4, y: 64, z: 2 }, facing: "north" }, part: 1 } });
    const found = findOpportunities(facts, ["building"], needs);
    assert.equal(found.length, 6);
    assert.deepEqual(found.slice(0, 3).map((hint) => hint.text), ["weapon", "tools", "your unfinished small house, door at 4 64 2"]);
    assert.equal(found.filter((hint) => hint.activities.includes("farming")).length, 3);
  }
  const homeless = settled({ ownHome: false, farms: Array.from({ length: 8 }, (_, index) => farm({ centre: { x: index * 30, y: 63, z: 0 } })), snapshot: snapshot() });
  const homeNeeds = caringNeeds({ snapshot: homeless.snapshot, ownHome: false, unfinished: false, smallHouse: [], carriedBlocks: [], ranged: null }, 1);
  const found = findOpportunities(homeless, ["farming"], homeNeeds);
  assert.equal(found.length, 6);
  assert.equal(found[0]?.text, homeNeeds.filter((need) => need.kind === "home" || need.kind === "bed").map((need) => need.text).join("; "));
  assert.equal(found[0]?.pressing, true);
});

test("the recorded call 1 of the light need: the house line first, two other needs, the drawn farm line behind them", () => {
  // Plan 2026-12-11-l6-light-at-home-a1 Task 10 test 7: bed .75, chest .7, tool_wear .6, tool_upgrade .55, home_light .55 at weight 1.
  const named = RECORDED_CALLS[0]!.map((need) => ({ ...need, text: need.kind, basic: true }));
  const needs = chooseShown(named, 1);
  const found = findOpportunities(settled({ farms: [farm()] }), ["farming"], needs);
  assert.deepEqual(found.slice(0, 3).map((hint) => ({ text: hint.text, pressing: hint.pressing })), [
    { text: "bed; chest; home_light", pressing: true },
    { text: "tool_wear", pressing: true },
    { text: "tool_upgrade", pressing: true },
  ]);
  assert.equal(found[3]?.text.startsWith("your wheat_seeds farm"), true, "the drawn activity's line follows the caring lines");
  assert.equal(found.length, 4);
});

test("an unfinished house comes before having no home; a home's materials are one building line, by the work that gets them", () => {
  const unfinished = { kind: "small medieval house", site: { door: { x: 4, y: 64, z: 2 }, facing: "north" as const }, part: 3 };
  assert.deepEqual(texts(settled({ ownHome: false, unfinished })), ["(building) your unfinished small medieval house, door at 4 64 2"]);
  const shortfall = [
    { item: "oak_log", count: 22, activity: "woodcutting" as const },
    { item: "cobblestone", count: 16, activity: "mining" as const },
    { item: "spruce_stairs", count: 42, activity: "crafting" as const },
    { item: "glass_pane", count: 3, activity: "crafting" as const },
  ];
  assert.deepEqual(texts(settled({ ownHome: false, houseShortfall: shortfall })), [
    "(building) a house of your own needs 22 more oak_log (cutting wood); 16 more cobblestone (mining); 42 more spruce_stairs, 3 more glass_pane (crafting)",
  ]);
});

test("the gear hint names tools only and omits empty gear", () => {
  // Owner, 2026-10-07: Vex carried 100 raw iron and a stone sword, never thinking of better gear.
  const gear = {
    tools: [{ class: "pickaxe", item: "stone_pickaxe" }, { class: "axe", item: null }, { class: "sword", item: "stone_sword" }, { class: "shovel", item: null }],
    armour: [{ class: "helmet", item: null }, { class: "chestplate", item: "leather_chestplate" }, { class: "leggings", item: null }, { class: "boots", item: null }],
  };
  assert.deepEqual(texts(settled({ snapshot: { ...settled().snapshot, gear } })), [
    "(crafting) your gear: stone_pickaxe, no axe, stone_sword (better tools are crafted from what you mine and smelt)",
  ]);
  const bare = { ...gear, tools: gear.tools.map((entry) => ({ ...entry, item: null })) };
  assert.equal(texts(settled({ snapshot: { ...settled().snapshot, gear: bare } })).length, 0);
});

test("opportunities read as one line each for the goal tier", () => {
  assert.equal(describeOpportunities([]), "none that you know of");
  assert.equal(describeOpportunities([{ activities: ["crafting"], text: "you carry no bed" }, { activities: ["farming", "hunting"], text: "x" }]), "\n- (crafting) you carry no bed\n- (farming, hunting) x");
});

test("house shortfall stays guarded by own and unfinished houses", () => {
  const smallHouse = [{ role: "foundation" as const, count: 16 }, { role: "floor" as const, count: 25 }, { role: "wall" as const, count: 34 }];
  const carriedBlocks = [{ name: "dirt", count: 150 }, { name: "cobblestone", count: 64 }];
  const houseShortfall = [{ item: "oak_planks", count: 34, activity: "woodcutting" as const }];
  assert.deepEqual(texts(settled({ ownHome: false, smallHouse, carriedBlocks, houseShortfall })), [
    "(building) a house of your own needs 34 more oak_planks (cutting wood)",
  ]);
  assert.deepEqual(texts(settled({ ownHome: false, smallHouse })), []);
  assert.deepEqual(texts(settled({ ownHome: true, houseShortfall })), []);
  assert.deepEqual(texts(settled({ ownHome: false, houseShortfall, unfinished: { kind: "small house", site: { door: { x: 0, y: 64, z: 0 }, facing: "north" }, part: 1 } })), ["(building) your unfinished small house, door at 0 64 0"]);
});

test("a temporary house is a home: its temporary parts and what improving it needs are said, by work", () => {
  const temporaryHouse = {
    door: { x: 4, y: 64, z: 2 },
    roles: [{ role: "wall" as const, block: "dirt", style: "oak_planks" }, { role: "roof" as const, block: "dirt", style: "spruce_planks" }],
    shortfall: [{ item: "oak_planks", count: 34, activity: "woodcutting" as const }, { item: "spruce_stairs", count: 42, activity: "crafting" as const }],
  };
  assert.deepEqual(texts(settled({ temporaryHouse })), [
    "(building) your house at door 4 64 2 is temporary: wall dirt, roof dirt (your style: oak_planks, spruce_planks)",
    "(building) improving your house needs 34 more oak_planks (cutting wood); 42 more spruce_stairs (crafting)",
  ]);
  assert.deepEqual(texts(settled({ temporaryHouse: { ...temporaryHouse, roles: [] } })), []);
});
