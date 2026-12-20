// Test inputs of the brain's prompts at measured sizes: the median fixtures (golden texts) and the worst case per tier.
import minecraftData from "minecraft-data";
import { smeltingData } from "#src/world/smelting.ts";
import { SKILL_NAMES } from "./actions.ts";
import { caringHints, caringNeeds, chooseShown } from "./caring.ts";
import { situationView, withoutShelter } from "./agent/situation-options.ts";
import { describeNoSpot } from "./shelter/spot.ts";
import { deathCause, type HitFact, type SituationInfo } from "./agent/situations.ts";
import type { CombatStanceView } from "./combat-stances.ts";
import type { LastDeath } from "./last-death.ts";
import { summariseFights, type FightRecord } from "./fight-record.ts";
import type { ChatLine, ChatInput, EarlierFailure, GoalInput, HomeRecord, KnownPlace, NarrateInput, Objective, StepRecord, WorkInput } from "./mind.ts";
import { junkHint } from "./inventory-room.ts";
import { homeDetail } from "./agent/home-view.ts";
import { findOpportunities, type Opportunity } from "./opportunities.ts";
import type { OrderCheckInput } from "./order-end-check.ts";
import { AgentMemory } from "./agent/agent-memory.ts";
import { Body, INSTANT_TYPING } from "./body.ts";
import type { Boldness } from "./persona.ts";
import { sideText } from "./relations/items.ts";
import { describeRelation, heldWindow, newRelation, withEndedTrade, withSaid, withTrade } from "./relations/record.ts";
import { withScoreEvent } from "./relations/score.ts";
import { agreeTrade, endedByPartner, failTrade } from "./relations/trade.ts";
import type { GiveProgress, Trade } from "./relations/types.ts";
import type { BotSnapshot, ProtectedArea, SignClaimFact } from "./runtime-client.ts";
import { FakeRuntime, testPersona, testScoring, untrustingPersona } from "./testing.ts";

/**
 * The stance of the worst cases (spec D3, D5-D7): a 24-character name and a 120-character refusal; eight fights of
 * eight distinct 24-character stances, each fight losing the most health a fight can (20 to 0), through `summariseFights`.
 * `unknownLast` gives the oldest fight a revision the lookup does not know: the variant that reads "other stance".
 */
export function stanceWorst(unknownLast = false): CombatStanceView {
  const stances: Record<string, string> = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`rev-${index}`, filler(24, `stance-${index}`)]));
  const records = Array.from({ length: 8 }, (_, index): FightRecord => ({
    at: "2026-11-27T10:00:00Z", response: "fight", outcome: index === 0 ? "bot_died" : "target_died", threats: ["zombie"],
    healthBefore: 20, healthAfter: 0, policyRevision: unknownLast && index === 7 ? "unknown" : `rev-${index}`, killedTargetIds: [],
  }));
  return {
    name: filler(24, "stance-0"), inForce: false, refused: filler(120, "refusal"),
    configured: { engagement: "defend_only", engage_min_health: 16, critical_health: 12, recover_to_health: 20, prefer_ranged: true },
    fights: summariseFights(records, (revision) => stances[revision] ?? null),
  };
}

/**
 * Inputs of the brain's prompts at the sizes the runs measured (spec 2026-11-06-p4-02a-prompt-budget, "Measured" and D5),
 * for the tests of the prompt budget: the golden texts of today's prompts, and the worst case of every tier. Test-only.
 */

/** A filler of exactly `length` characters made of words, so a cut text still reads as text. */
export function filler(length: number, seed = "detail"): string {
  let text = "";
  while (text.length < length) text += `${seed} ${text.length} `;
  return text.slice(0, length).trimEnd().padEnd(length, ".");
}

/** A snapshot with the given inventory stacks and players around the origin. */
export function snapshotWith(inventory: BotSnapshot["inventory"], players: BotSnapshot["players"] = []): BotSnapshot {
  return { ...new FakeRuntime().snapshot, inventory, players };
}

/** `count` players: the n-th at n * 10 blocks east of the origin, except every 7th, which is out of sight. */
export function players(count: number): BotSnapshot["players"] {
  return Array.from({ length: count }, (_, index) => ({
    username: `Player${index + 1}`,
    position: (index + 1) % 7 === 0 ? null : { x: (index + 1) * 10, y: 64, z: 5 },
  }));
}

/** `count` distinct items. */
export function distinctItems(count: number): BotSnapshot["inventory"] {
  return Array.from({ length: count }, (_, index) => ({ name: `item_number_${index + 1}`, count: index + 1 }));
}

/** A protected area, `size` blocks wide, whose corner is `east` blocks east of the origin. */
export function area(regionId: number, east: number, size = 8): ProtectedArea {
  return { regionId, label: `area ${regionId}`, owner: "Steve", min: { x: east, y: 60, z: 0 }, max: { x: east + size, y: 80, z: size } };
}

/**
 * Another bot's area as the peer read gives it (regionId -1, no id shown): a label of 40 characters, an owner and a holder
 * of 16 characters (the longest Minecraft names), the box as `area` makes it.
 */
export function peerArea(index: number, east: number, size = 8): ProtectedArea {
  return { ...area(-1, east, size), label: `peer_area_${index}`.padEnd(40, "x"), owner: "Owner".padEnd(16, "x"), holder: "Holder".padEnd(16, "x") };
}

/** The sign-claims worst case (spec 2026-11-25-sign-claims D7): the 200 one read brings, owner and four lines of 45 characters. */
function fullClaims(): SignClaimFact[] {
  const text = (seed: string) => seed.repeat(45);
  return Array.from({ length: 200 }, (_, index) => ({
    owner: text("W"), kind: "structure", pending: false, dimension: "overworld",
    min: { x: 8 + index, y: 64, z: -2 }, max: { x: 12 + index, y: 70, z: 2 }, sign: { x: 7 + index, y: 65, z: 0 },
    lines: [text("W"), text("x"), text("y"), text("z")],
  }));
}

export function stepRecords(count: number, detailLength: number): StepRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    step: `get ${index + 1} oak_log`,
    outcome: index % 3 === 2 ? "failed" as const : "done" as const,
    detail: filler(detailLength, `step${index + 1}`),
  }));
}

/** `count` earlier failures of the objective `objective`, the first `refused` of them failed twice (marked refused in the prompt). */
export function failures(count: number, refused: number, detailLength: number, objective: string): EarlierFailure[] {
  return Array.from({ length: count }, (_, index) => ({
    step: `craft ${index + 1} cooked_beef`,
    key: `craft:${index + 1}`,
    detail: filler(detailLength, `failure${index + 1}`),
    objective,
    minutesAgo: index + 1,
    count: index < refused ? 2 : 1,
    changed: false,
  }));
}

export function historyLines(count: number, textLength: number): ChatLine[] {
  return Array.from({ length: count }, (_, index) => ({
    speaker: index % 2 === 0 ? "Steve" : "Ayla",
    text: filler(textLength, `line${index + 1}`),
    ...(index % 2 === 1 && { to: ["Steve"] }),
  }));
}

const places: KnownPlace[] = [
  { name: "the small medieval house you built for yourself", detail: "door -1204 76 803 facing north", own: true },
  { name: "a farm of wheat", detail: "around 40 64 -20" },
  { name: "note: iron seen", detail: "at 300 20 -45" },
];

/** Opportunities as the goal tier prints them; the first `pressing` ones are marked pressing when the marker exists. */
export function hints(count: number, pressing: number, textLength: number): Opportunity[] {
  return Array.from({ length: count }, (_, index) => ({
    activities: [index % 2 === 0 ? "building" as const : "farming" as const],
    text: filler(textLength, `hint${index + 1}`),
    ...(index < pressing && { pressing: true }),
  }));
}

/** The work tier at the measured median: 4 steps, 2 earlier failures, 3 players, 1 area. */
export function workP50(): WorkInput {
  return {
    persona: testPersona(),
    objective: { text: "build a small house next to the river", requester: "Player2", purpose: null },
    snapshot: snapshotWith(distinctItems(3), players(3)),
    places,
    areas: [area(1, 20)],
    steps: stepRecords(4, 140),
    made: { gained: [{ item: "oak_log", count: 12 }, { item: "cooked_beef", count: 3 }], used: [{ item: "coal", count: 2 }], doneSteps: 2, doneLabels: ["get 3 cooked_beef", "eat cooked_beef"], stepsTaken: 4, minutes: 5 },
    paused: [{ text: "feed the chickens", requester: null, purpose: null }],
    earlierFailures: failures(2, 1, 220, "build a small house next to the river"),
  };
}

/** The work tier large: 10 steps, 8 failures (2 refused), 20 players, 1 area. */
export function workLarge(): WorkInput {
  return {
    ...workP50(),
    snapshot: snapshotWith(distinctItems(20), players(20)),
    steps: stepRecords(10, 320),
    earlierFailures: failures(8, 2, 320, "build a small house next to the river"),
  };
}

/** The goal tier at the measured median: 5 lately lines, 4 hints, 3 players, 1 area. */
export function goalP50(): GoalInput {
  return {
    persona: testPersona({ goal: "build yourself a base" }),
    snapshot: snapshotWith(distinctItems(2), players(3)),
    places,
    areas: [area(1, 20)],
    lately: Array.from({ length: 5 }, (_, index) => filler(160, `lately${index + 1}`)),
    opportunities: hints(4, 1, 260),
    time: [{ activity: "building", minutes: 30 }, { activity: "farming", minutes: 12.4 }],
    drawn: ["building", "farming"],
    chances: [{ activity: "building", chance: 0.6 }, { activity: "farming", chance: 0.4 }],
  };
}

/**
 * The persona of the worst cases: a description long enough for a `personaPrompt` of 1800 characters or more, and no
 * trusted list of its own, so its prompt carries the trust line (`describeTrust`) as a shipped persona's does.
 */
function bigPersona() {
  return untrustingPersona({ goal: "build yourself a base", description: filler(1900, "persona") });
}

/** Four farms through the real place and hint renderers; all six hints measure 567 chars (2026-11-09). */
export function farmPromptFacts() {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  const now = new Date().toISOString();
  for (let index = 0; index < 4; index++) memory.learnFarm({
    crop: "wheat_seeds", size: 9, centre: { x: index * 30, y: 63, z: -20 }, madeAt: now,
    tendedAt: new Date(Date.parse(now) - 30 * 60_000).toISOString(), dimension: runtime.snapshot.dimension,
    state: { planted: 80, ripe: 0, empty: 0, stage: 2, ripeAge: 7, dry: 2 }, pace: 1,
  });
  // A fixture's known 6 near-minutes of 30; production samples are covered by agent-memory.test.ts.
  const nearMinutes = () => ({ near: 6, unknown: 0, since: 30 });
  memory.nearMinutes = nearMinutes;
  const facts = {
    now: Date.parse(now), snapshot: { ...runtime.snapshot, inventory: ["iron_sword", "iron_pickaxe", "iron_axe"].map((name) => ({ name, count: 1 })), foods: [{ name: "bread", count: 8, points: 5, saturation: 6 }] },
    farms: memory.farms, nearMinutes, unfinished: { kind: "small medieval house", site: { door: { x: 5, y: 64, z: 5 }, facing: "north" as const }, part: 1 }, ownHome: false,
    houseShortfall: [], smallHouse: [], carriedBlocks: [], temporaryHouse: null,
  };
  const families = ["sword", "pickaxe", "axe"];
  const snapshot = { ...facts.snapshot, inventory: facts.snapshot.inventory.map((stack, index) => ({ ...stack, families: [families[index]!] })) };
  const opportunities = findOpportunities({ ...facts, snapshot }, ["farming"], caringNeeds({ snapshot, ownHome: false, unfinished: true, smallHouse: [], carriedBlocks: [], ranged: null }, 1));
  return { places: memory.knownPlaces(), opportunities };
}

/**
 * The home place at its longest (plan 2026-12-11-l6-storage-stock Task 4, the claimed P4-13 row): its temporary part, its bed,
 * and four inside chests holding six kinds of 30-character names with five-digit counts, so the clause names four and `, 2 more kinds`
 * through the real `homeDetail`.
 */
function homePlaceWorst(): KnownPlace {
  const door = { x: 400, y: 64, z: 0 };
  const house = { size: "small" as const, style: "medieval", door, facing: "north" as const, materials: { wall: "temporary_block".padEnd(30, "x") }, dimension: "overworld" };
  const home: HomeRecord = { name: "the small medieval house you built", door, facing: "north", dimension: "overworld", min: { x: 397, y: 63, z: -3 }, max: { x: 403, y: 70, z: 3 }, house };
  const kinds = Array.from({ length: 6 }, (_, index) => ({ item: `stored_kind_${index}`.padEnd(30, "x"), count: 99_999 - index }));
  const chests = Array.from({ length: 4 }, (_, index) => ({ x: 398 + index, y: 64, z: 2, blockName: "container_block", slotCount: 27, usedSlots: 27, items: kinds.slice(index === 0 ? 0 : 1) }));
  const respawn: BotSnapshot["respawn"] = { kind: "bed", position: { x: 399, y: 64, z: 1 }, distance: 400 };
  return { name: `your home: ${home.name}`, detail: homeDetail(home, respawn, chests), own: true, home: true, house };
}

/** The home, 2 own places, 6 notes, 4 real farm descriptions and 1 unfinished house. */
function manyPlaces(): KnownPlace[] {
  return [
    homePlaceWorst(),
    { name: "own house", detail: "door 1 76 3 facing north", own: true },
    { name: "house for Tom", detail: "door 9 70 3 facing east" },
    ...Array.from({ length: 6 }, (_, index) => ({ name: `note ${index + 1}`, detail: `iron at ${index * 40} 20 -45` })),
    ...farmPromptFacts().places,
    { name: "unfinished house", detail: "door 5 64 5" },
  ];
}

/** 36 distinct items, 20 players with positions (Player4 is the requester, the 4th nearest), 30 areas, 13 places. */
function crowdedSnapshotAndAreas() {
  const item = (index: number) => `long_item_${index}`.padEnd(20, "x");
  const foods = minecraftData("1.21.4").foodsByName;
  const cookable = (smeltingData("1.21.4")?.recipes ?? []).flatMap((recipe) => recipe.inputs.flatMap((name) => {
    const raw = foods[name], cooked = foods[recipe.output];
    return raw && cooked && cooked.foodPoints > raw.foodPoints
      ? [{ name, count: 2, points: raw.foodPoints, saturation: raw.saturation, cooksInto: { name: recipe.output, points: cooked.foodPoints } }]
      : [];
  })).sort((a, b) => (b.name.length + b.cooksInto.name.length) - (a.name.length + a.cooksInto.name.length)).slice(0, 6);
  const snapshot: BotSnapshot = {
    ...snapshotWith(distinctItems(36), players(20)),
    health: 2.7, food: 12, saturation: 0.5,
    foods: [
      { name: "food", count: 3, points: 6, saturation: 1 },
      ...cookable,
    ],
    armourPoints: 20, armourToughness: 8, burn: { ticks: 70, hp: 3 },
    armour: {
      worn: ["head", "torso", "legs", "feet"].map((slot, index) => ({ slot, item: item(index) })),
      carried: Array.from({ length: 12 }, (_, index) => ({ item: item(index), count: 2 })),
    },
    gearBetter: ["head", "torso", "legs", "feet", "off-hand"].map((slot, index) => ({ slot: slot as "head" | "torso" | "legs" | "feet" | "off-hand", item: item(index), sourceSlot: index })),
    gearCraftable: (["head", "torso", "legs", "feet", "off-hand", "hand"] as const).map((slot, index) => ({ slot, item: item(index), table: true })),
    combat: { melee: item(0), bow: item(1), arrows: 128, shield: item(2) },
    clock: { phase: "day", minutesUntilChange: 4.2 },
    light: { sky: 0, block: 0, openSkyAbove: 85 },
    gear: { tools: Array.from({ length: 12 }, (_, index) => ({ class: `class_${index}`, item: item(index) })), armour: [] },
    respawn: { kind: "world_spawn", position: { x: 912, y: 64, z: 0 }, distance: 912 },
    lastDeath: { dimension: "the_nether", position: { x: -645, y: 53, z: -27 }, observedAt: "2026-11-07T10:00:00Z", minutesAgo: 12, cause: filler(120, "death"), worldTicksAgo: null, carried: null },
    recentDeaths: [0, 0, 40, 40].map((x, index) => ({ dimension: "overworld", position: { x, y: 64, z: 0 }, observedAt: "2026-11-07T10:00:00Z", minutesAgo: 1, worldTicksAgo: 1000 + index, carried: null, cause: filler(60, `death${index}`) })),
  };
  // Half her own areas, half other bots' (the peer read): the worst case of the list the model reads.
  const areas = Array.from({ length: 30 }, (_, index) => (index % 2 === 0 ? area(index + 1, 30 + index * 50) : peerArea(index, 30 + index * 50)));
  return { snapshot, areas, places: manyPlaces(), claims: fullClaims() };
}

/**
 * A night respawn's four-option event (spec D5): a home 40 characters long, home, deaths and bed facts,
 * the gear at its longest, an order of 300 characters with commas and quotes, requested by
 * a 16-character name, that the running step works on (the order is on top, so the carry-on option names it and the
 * requester hears the answer).
 */
export function situationWorst(combatStance?: CombatStanceView): NonNullable<WorkInput["situation"]> {
  const order: Objective = { text: `bring "the iron", the coal and the bread to the farm, ${filler(280, "order")}`, requester: "Requester".padEnd(16, "x"), purpose: null };
  const home: KnownPlace = { name: filler(40, "home"), detail: "", own: true, house: { size: "small", style: "medieval", door: { x: 400, y: 64, z: 0 }, facing: "north", materials: {} } };
  // The longest gear of spec D5: melee, bow and shield ids of 30 characters; exposure 1 gives the longest risk suffix (100%).
  const item30 = (index: number) => `long_gear_item_${index}`.padEnd(30, "x");
  // The death-danger facts at their longest (plan 2026-12-11-l5-death-trips T2): four species of 30 characters at the pile's
  // place and now, and the same on the death at x 40 that lies on the way home (its mobs now name the way fact).
  const species = Array.from({ length: 4 }, (_, index) => ({ name: `hostile_mob_${index}`.padEnd(30, "x"), count: 4 - index, nearest: 3 + index }));
  const crowded = crowdedSnapshotAndAreas().snapshot;
  const recentDeaths = (crowded.recentDeaths ?? []).map((death) => (death.position.x === 40 ? { ...death, place: { inCave: true, surfaceY: 59, hostiles: species }, hostilesNow: species } : death));
  // No melee and no arrows: the weapon fact (spec D3) at its full length; the bow and shield ids keep their 30 characters.
  const lastDeath: LastDeath = { dimension: "overworld", position: { x: -645, y: 53, z: -27 }, observedAt: "2026-11-07T10:00:00Z", minutesAgo: 1, cause: filler(120, "death"), worldTicksAgo: null, carried: null, place: { inCave: true, surfaceY: 59, hostiles: species }, hostilesNow: species };
  const snapshot: BotSnapshot = { ...crowded, recentDeaths, lastDeath, combat: { melee: null, bow: item30(1), arrows: 0, shield: item30(2), exposure: 1 } };
  // The respawn cause is the real `deathCause` text (plan 2026-12-11-l5-death-trips T2 step 3), not a hand-written string.
  const info: SituationInfo = { kind: "respawn", cause: deathCause(lastDeath, snapshot, true, [home]), raisedAt: 0 };
  const view = situationView({
    info, snapshot, places: [home], objective: order, pushed: false, skills: SKILL_NAMES, boldness: "bold", ordinary: order,
    deaths: { total: 2, atNight: 1 }, night: true, timeOfDay: 12_100, combatStance,
  });
  return { info, view, objective: order, running: "get_items", deciding: true };
}

/**
 * {@link situationWorst} asked again after its longest hidden pick: the ground read found no spot (every reason a dig's
 * search can give) and the model picked the dig all the same, so the options line carries that text twice.
 */
export function askedAgainWorst(combatStance?: CombatStanceView): NonNullable<WorkInput["situation"]> {
  const situation = situationWorst(combatStance);
  const noGround = describeNoSpot({ spots: [], columns: 169, reasons: { open_walls: 22, open_floor: 21, too_hard: 21, unknown_cells: 21, protected: 21, occupied: 21, no_support: 21, no_room: 21, no_bed_room: 0 } });
  const view = withoutShelter(situation.view, noGround);
  return { ...situation, view, refused: { pick: '{"skill":"dig_shelter","minutes":15}', reason: view.hidden.at(-1)! } };
}

/** A long stay's shared envelope, with six tried steps and result details past the prompt's character cap. */
function stayWorst(): NonNullable<WorkInput["stay"]> {
  return { x: -144.6, y: 76, z: 96.5, minutes: 23, objectives: 7, tried: Array.from({ length: 6 }, (_, index) => ({
    step: `explore direction ${index}`, count: 10, done: 5, failed: 5, unchanged: 5,
    lastUnchangedDetail: "north is water as far as you have seen".repeat(3), codes: { NAVIGATION_DEEP_WATER: 5 },
  })) };
}

/** Ten animal kinds from the game data (spec D2's worst case), with two-digit counts and distances; all passive. */
function animalsWorst(): BotSnapshot["mobs"] {
  return minecraftData("1.21.4").entitiesArray.filter((entity) => entity.type === "animal").slice(0, 10).map((entity, index) => ({
    name: entity.name, kind: "animal" as const, hostile: false, count: 10 + index, distance: 10 + index * 8,
  }));
}

/**
 * The last step of the work worst case: a failed mine whose full-inventory hint is the longest store hint (six junk kinds of
 * 30-character names, a home 99999 blocks away, the home's chests holding 1 to 5 of the kinds a full stack: the first split of
 * the longest hint is kept, 2 held (1024 characters; 2 to 5 held tie, 1 held is 1022), a detail the prompt never cuts.
 */
function fullInventoryStep(): StepRecord {
  const junk = Array.from({ length: 6 }, (_, index) => ({ name: `junk_kind_${index}`.padEnd(30, "x"), count: 99_999, families: [] as string[] }));
  const hints = [1, 2, 3, 4, 5].map((held) => junkHint({ inventory: junk }, new Set(), { distance: 99_999, room: true, chestItem: "container_item", held: new Set(junk.slice(0, held).map(({ name }) => name)) }));
  const hint = hints.reduce((longest, next) => (next.length > longest.length ? next : longest));
  return { step: "collect 5 stone", outcome: "failed", detail: `[INVENTORY_FULL] no free inventory slot; ${hint}` };
}

/** The work tier's worst case (spec D5): 10 steps and 8 failures (2 refused) of 700 characters, 4 paused, a night event. */
export function workWorst(): WorkInput {
  const objective = "build a small house next to the river";
  const crowd = crowdedSnapshotAndAreas();
  return {
    persona: bigPersona(),
    objective: { text: objective, requester: "Player4", purpose: null },
    ...crowd,
    snapshot: { ...crowd.snapshot, mobs: animalsWorst() },
    steps: [...stepRecords(9, 700), fullInventoryStep()],
    made: {
      gained: Array.from({ length: 36 }, (_, index) => ({ item: filler(20, `gained${index}`).replaceAll(" ", "_"), count: 64 })),
      used: Array.from({ length: 36 }, (_, index) => ({ item: filler(20, `used${index}`).replaceAll(" ", "_"), count: 64 })),
      doneSteps: 40, doneLabels: Array.from({ length: 20 }, (_, index) => filler(100, `step${index}`)), stepsTaken: 40, minutes: 120,
    },
    paused: ["a", "b", "c", "d"].map((name) => ({ text: `set aside objective ${name}: ${filler(80, name)}`, requester: null, purpose: null })),
    earlierFailures: failures(8, 2, 700, objective),
    ownsTemporaryHouse: true,
    hasHome: true,
    situation: askedAgainWorst(),
    stay: stayWorst(),
  };
}

/** The goal prompt's caring hints at their worst, shared by goalWorst and goalWorstApart (the bench measures both, plus goalWorstSafety, in `fixturePrompts` of .agent/bench/prompt-cases.ts): the home, bed, chest and light needs, armour, craftable gear. */
function worstCaring() {
  const home = caringNeeds({
    snapshot: goalP50().snapshot, ownHome: false, unfinished: false, ranged: null,
    smallHouse: (["foundation", "floor", "wall", "roof"] as const).map((role) => ({ role, count: 999 })),
    carriedBlocks: Array.from({ length: 5 }, (_, index) => ({ name: filler(24, `block${index}`), count: 999 })),
  }, 2);
  // The gear hints at their worst: four better worn-slot entries, four craftable entries needing a table (one per slot,
  // the hand left to the weapon need), and the first armour piece once its raw iron is smelted (the feet, empty; 327
  // characters against 225 for the old six-entry list, which named two slots twice and so could take no piece).
  // The names are fillers of a real item name's length (16 characters), not game names: the length is what the ledger measures.
  const gearName = (seed: string) => filler(16, seed).replaceAll(" ", "_");
  const gearSnapshot = {
    ...goalP50().snapshot,
    armourNext: [{ slot: "feet" as const, item: gearName("piece"), table: true, missing: [], smelt: [{ item: gearName("raw"), count: 8 }] }],
    gearBetter: [
      { slot: "head" as const, item: gearName("better0"), sourceSlot: 3 },
      { slot: "torso" as const, item: gearName("better1"), sourceSlot: 4 },
      { slot: "legs" as const, item: gearName("better2"), sourceSlot: 5 },
      { slot: "feet" as const, item: gearName("better3"), sourceSlot: 6 },
    ],
    gearCraftable: [
      { slot: "head" as const, item: gearName("craft0"), table: true },
      { slot: "torso" as const, item: gearName("craft1"), table: true },
      { slot: "legs" as const, item: gearName("craft2"), table: true },
      { slot: "off-hand" as const, item: gearName("craft3"), table: true },
    ],
  };
  const gear = caringNeeds({ snapshot: gearSnapshot, ownHome: true, unfinished: false, ranged: null, smallHouse: [], carriedBlocks: [] }, 1);
  const armour = gear.find((need) => need.kind === "armour_unworn")!;
  const craftable = gear.find((need) => need.kind === "gear_craftable")!;
  // The chest need at its worst: an own home with no chest in its box, and the longest craft clause (three missing items,
  // fillers of a real item name's length: the length is what the ledger measures).
  const chest = caringNeeds({
    snapshot: goalP50().snapshot, ownHome: true, unfinished: false, ranged: null, smallHouse: [], carriedBlocks: [],
    chest: { item: gearName("chest0"), homeChests: 0, craft: { status: "missing_materials", missing: [0, 1, 2].map((index) => ({ item: gearName(`plank${index}`), count: 8 })) } },
  }, 1).find((need) => need.kind === "chest")!;
  // The inside light at its worst: no torch carried, the craft clause with three missing items (fillers, as the chest's).
  const light = caringNeeds({
    snapshot: goalP50().snapshot, ownHome: true, unfinished: false, ranged: null, smallHouse: [], carriedBlocks: [],
    homeLight: { interiorUncovered: 3, areaUncovered: null, block: null, lightBlock: "torch", craft: `{"skill":"get_items","items":[{"item":"torch","count":8}]} gets the ${[0, 1, 2].map((index) => `8 ${gearName(`stick${index}`)}`).join(", ")} and makes them` },
  }, 1).find((need) => need.kind === "home_light")!;
  return { home: home.filter((need) => need.kind === "home" || need.kind === "bed"), armour, craftable, chest, light, gearName };
}

/** Four drawn activity hints of 230 characters each. */
const farmHints = () => Array.from({ length: 4 }, (_, index) => ({ activities: ["farming" as const], text: filler(230, `farm${index}`) }));

/**
 * The longest relation line the store's caps give (plan 2026-12-05-pvp-by-relationship-w2-a2 T3b step 3): three lately
 * events with the longest reason it writes (an ignored request of 200 characters), every count clause, the three ended
 * trades it keeps (each broken by the partner, still owed), one open trade part given and part paid, a payment held for
 * a give the partner did not take, and what the partner said it has and needs. Each trade side holds the four entries a
 * trade may name, of 30-character item ids. The store caps neither the said items, the held trades nor a failed give's
 * own words, so no longest line exists past these: four said of each, one held, the "did not take" words.
 */
function fullRelationLine(partner: string): string {
  const scoring = testScoring();
  const side = (seed: string, count = 64) => [1, 2, 3, 4].map((index) => ({ item: `${seed}_entry_${index}`.padEnd(30, "x"), count }));
  // An agreed trade the partner paid half of; `at` is its id, so each is a trade of its own.
  const halfPaid = (at: number): Trade => ({ ...agreeTrade(null, { self: "Ayla", partner, give: side("give"), get: side("take"), first: "me", now: at }), received: side("take", 32), receivedAt: at });
  let relation = newRelation(partner, 0, -15);
  for (let at = 0; at < 3; at += 1) relation = withEndedTrade(relation, endedByPartner({ ...halfPaid(at), state: "i_gave", gaveAt: at }, at, partner, "cancelled")!);
  const held = failTrade({ ...halfPaid(3), gaveSome: side("give", 32) }, 3, `${partner} did not take ${sideText(side("give"))} (3 tries); I kept them`);
  relation = withEndedTrade(relation, held, heldWindow(3, scoring));
  const open = halfPaid(4);
  relation = withSaid(withTrade(relation, open, heldWindow(4, scoring)), side("have"), side("need"), 4);
  const why = `did not answer when you asked for ${filler(200, "request")}`;
  for (let index = 0; index < 3; index += 1) relation = withScoreEvent(relation, { kind: "request_ignored", why }, index, scoring);
  // The longest band words ("you have no strong feeling about ...") and the gifts clause, which no trade above adds.
  relation = { ...relation, score: -15, facts: { ...relation.facts, giftsGiven: 64, giftsReceived: 64 } };
  const progress = (id: string): GiveProgress | undefined => (id === open.id ? { given: side("give", 32), waits: null, nearWithin: 16 } : undefined);
  return describeRelation(relation, partner, 5, scoring, progress);
}

/**
 * The worst hit event of the work tier (spec D7): a 16-character attacker hits the bot with a 30-character projectile,
 * three hostiles stand beside it, the health is 2.7, the attacker's relation line is the longest of
 * {@link fullRelationLine}, and the attacker is among the foes. The facts, the Weigh line and the options as the prompt
 * shows them.
 */
function hitWorstSituation(): NonNullable<WorkInput["situation"]> {
  const attacker = "Attacker".padEnd(16, "x");
  return hitSituation(attacker, fullRelationLine(attacker), ["wither_skeleton", "zombie_villager", "piglin_brute"]);
}

/**
 * A hit event (spec D7) by `attacker` with the relation line `relationLine` (null: no relations), `near` hostiles beside
 * the bot, the bot fighting the attacker at 2.7 health, and the running order of the worst case as its objective.
 */
export function hitSituation(attacker: string, relationLine: string | null, near: readonly string[], boldness: Boldness = "bold"): NonNullable<WorkInput["situation"]> {
  const hit: HitFact = { attacker, direct: "long_projectile_name".padEnd(30, "x"), kind: "arrow", near: [...near], relation: relationLine };
  const info: SituationInfo = { kind: "hit", cause: `${attacker} hit you`, raisedAt: 0, hit };
  const snapshot: BotSnapshot = { ...crowdedSnapshotAndAreas().snapshot, health: 2.7, foes: [attacker] };
  // The running order is long, so the carry-on option names its 120-character cut (the longest label it can have).
  const objective: Objective = { text: `bring "the iron", the coal and the bread to the farm, ${filler(280, "order")}`, requester: "Player4", purpose: null };
  const view = situationView({
    info, snapshot, places: [], objective, pushed: false, skills: SKILL_NAMES, boldness, ordinary: objective,
    deaths: { total: 2, atNight: 1 }, night: false, timeOfDay: 12_100,
  });
  return { info, view, objective, running: "get_items", deciding: true };
}

/** The work tier's worst hit (spec D7): the worst case of {@link workWorst} with the worst hit event in place of the respawn. */
export function workHitWorst(): WorkInput {
  return { ...workWorst(), situation: hitWorstSituation() };
}

/** The goal prompt at its worst: the house line (bed, chest and inside light) as one hint, the armour and craftable hints, four drawn hints. */
export function goalWorst(): GoalInput {
  const { home, armour, craftable, chest, light } = worstCaring();
  const house = chooseShown([...home, chest, light].map(({ kind, urgency, basic, text }) => ({ kind, urgency, basic, text })), 1);
  return {
    ...goalP50(),
    persona: bigPersona(),
    ...crowdedSnapshotAndAreas(),
    lately: Array.from({ length: 5 }, (_, index) => filler(560, `lately${index + 1}`)),
    opportunities: [
      ...caringHints(house),
      { activities: ["caring"], pressing: true, text: armour.text },
      { activities: ["caring"], pressing: true, text: craftable.text },
      ...farmHints(),
    ],
    basics: ["a weapon", "tools", "food"],
    stay: stayWorst(),
  };
}

/** The old layout, kept as a second measured case: the bed and home line, armour, craftable, the chest line apart, four drawn hints. */
export function goalWorstApart(): GoalInput {
  const { home, armour, craftable, chest } = worstCaring();
  return {
    ...goalP50(),
    persona: bigPersona(),
    ...crowdedSnapshotAndAreas(),
    lately: Array.from({ length: 5 }, (_, index) => filler(560, `lately${index + 1}`)),
    opportunities: [
      ...caringHints(home),
      { activities: ["caring"], pressing: true, text: armour.text },
      { activities: ["caring"], pressing: true, text: craftable.text },
      { activities: ["caring"], pressing: true, text: chest.text },
      ...farmHints(),
    ],
    basics: ["a weapon", "tools", "food"],
    stay: stayWorst(),
  };
}

/** The safety arm: starving food and a night weapon (urgency 1, shown at any weight) take the two places of the cap, the house line
 * (three parts at their worst) shows beside them, and armour and craftable are not shown. The combination the old rule never reached. */
export function goalWorstSafety(): GoalInput {
  const { home, chest, light } = worstCaring();
  const starving = caringNeeds({
    snapshot: { ...goalP50().snapshot, food: 0, foods: [] }, ownHome: false, unfinished: false, ranged: null, smallHouse: [], carriedBlocks: [],
  }, 1).find((need) => need.kind === "food")!;
  // A night clock makes the weapon urgent by the finder's own rule; no urgency is forced by hand.
  const weapon = caringNeeds({ snapshot: { ...goalP50().snapshot, inventory: [], combat: undefined, clock: { phase: "night", minutesUntilChange: 8 } }, ownHome: false, unfinished: false, ranged: null, smallHouse: [], carriedBlocks: [] }, 1).find((need) => need.kind === "weapon")!;
  if (weapon.urgency !== 1) throw new Error(`night weapon urgency is ${weapon.urgency}, expected 1`);
  const needs = [starving, weapon, ...[...home, chest, light].map(({ kind, urgency, basic, text }) => ({ kind, urgency, basic, text }))];
  return {
    ...goalP50(),
    persona: bigPersona(),
    ...crowdedSnapshotAndAreas(),
    lately: Array.from({ length: 5 }, (_, index) => filler(560, `lately${index + 1}`)),
    opportunities: [...caringHints(chooseShown(needs, 1)), ...farmHints()],
    basics: ["a weapon", "tools", "food"],
    stay: stayWorst(),
  };
}

/** The chat tier's worst case: 12 history lines of 200 characters. */
export function chatWorst(): ChatInput {
  return { ...chatP50(), persona: bigPersona(), ...crowdedSnapshotAndAreas(), history: historyLines(12, 200) };
}

/** The narrate tier's worst case: 12 history lines of 200 characters and a long detail. */
export function narrateWorst(): NarrateInput {
  return { persona: bigPersona(), objective: "build a small house next to the river", outcome: "progress", detail: filler(300, "detail"), history: historyLines(12, 200) };
}

/**
 * The order check's worst case (plan 2026-12-10-order-completion-a4 T15): an order of 300 characters and 20 steps of 1200
 * characters (the longest measured over the bench journals was 1157).
 */
export function orderCheckWorst(): OrderCheckInput {
  return { persona: bigPersona(), objective: { text: filler(300, "order"), requester: "Tester", purpose: null }, steps: stepRecords(20, 1200) };
}

/** The chat tier: 12 history lines of 90 characters, 3 players, 1 area, a message that names a player. */
export function chatP50(): ChatInput {
  return {
    persona: testPersona(),
    message: { username: "Player2", channel: "chat", message: "Ayla, can you help Player3 with the fence?", addressed: true },
    history: historyLines(12, 90),
    snapshot: snapshotWith(distinctItems(2), players(3)),
    activity: "idle",
    places,
    areas: [area(1, 20)],
  };
}
