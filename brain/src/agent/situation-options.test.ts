// The facts, the Weigh line and the options a situation event shows the model (spec D5), from the snapshot only.
import assert from "node:assert/strict";
import test from "node:test";
import type { SkillName } from "../actions.ts";
import { SKILL_NAMES } from "../actions.ts";
import { nearestOwnHome } from "../condition.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import type { LastDeath } from "../last-death.ts";
import type { Objective, KnownPlace } from "../mind.ts";
import type { Boldness } from "../persona.ts";
import { snapshotWith } from "../prompt-fixtures.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { FailedSteps } from "./failed-steps.ts";
import { foodFact, gearFact, healthFact, homeCloseBlocks, situationView, withoutShelter } from "./situation-options.ts";
import type { SituationInfo } from "./situations.ts";
import type { CautionDraw } from "../../../src/world/risk-score.ts";

const snapshot = (facts: Partial<BotSnapshot> = {}): BotSnapshot => ({
  ...snapshotWith([]),
  position: { x: 0, y: 64, z: 0 },
  dimension: "overworld",
  health: 20,
  food: 20,
  foods: [],
  lastDeath: null,
  respawn: null,
  clock: { phase: "night", minutesUntilChange: 2, timeOfDay: 13_000 },
  ...facts,
});
const nightInfo: SituationInfo = { kind: "night", cause: "Night has just fallen (day comes in 2.0 min)", raisedAt: 0 };
const respawnInfo: SituationInfo = { kind: "respawn", cause: "You died 1 min ago", raisedAt: 0 };
const lowHealthInfo: SituationInfo = { kind: "low_health", cause: "Your health fell to 6/20", raisedAt: 0, health: 6 };
const order = (text: string, requester: string | null = null): Objective => ({ text, requester, purpose: null });
const house = (name: string, x: number): KnownPlace => ({ name, detail: "", own: true, house: { size: "small", style: "medieval", door: { x, y: 64, z: 0 }, facing: "north", materials: {} } });
const death = (facts: Partial<LastDeath> = {}): LastDeath => ({ dimension: "overworld", position: { x: 10, y: 64, z: -4 }, observedAt: "2026-11-16T10:00:00Z", minutesAgo: 1, cause: "Anselm was slain by Zombie", worldTicksAgo: null, carried: null, ...facts });
const bed = [{ name: "white_bed", count: 1, families: ["bed"] }];
const bedRespawn = { kind: "bed" as const, position: { x: 3, y: 64, z: 0 }, distance: 3 };

interface Input {
  readonly caution?: CautionDraw & { readonly boldness: Boldness; readonly exposure: number | null };
  readonly info?: SituationInfo;
  readonly snapshot?: BotSnapshot;
  readonly places?: readonly KnownPlace[];
  readonly objective?: Objective | null;
  readonly pushed?: boolean;
  readonly skills?: readonly SkillName[];
  readonly boldness?: Boldness;
  readonly ordinary?: Objective | null;
  readonly deaths?: { readonly total: number; readonly atNight: number };
  readonly night?: boolean;
  readonly timeOfDay?: number | null;
  readonly combatStance?: CombatStanceView;
  readonly sheltering?: boolean;
  readonly bedShelter?: boolean;
  readonly chosen?: string;
  readonly pileTried?: (pile: LastDeath, snapshot: BotSnapshot) => boolean;
  readonly recovering?: boolean;
}
function view(input: Input = {}) {
  const now = input.snapshot ?? snapshot();
  return situationView({
    info: input.info ?? nightInfo, snapshot: now, places: input.places ?? [], objective: input.objective ?? null,
    pushed: input.pushed ?? false, skills: input.skills ?? SKILL_NAMES, boldness: input.boldness ?? "steady",
    ordinary: input.ordinary ?? null, deaths: input.deaths ?? { total: 0, atNight: 0 }, night: input.night ?? true,
    timeOfDay: input.timeOfDay === undefined ? (now.clock?.timeOfDay ?? null) : input.timeOfDay,
    ...(input.combatStance === undefined ? {} : { combatStance: input.combatStance }),
    ...(input.caution === undefined ? {} : { caution: input.caution }),
    ...(input.sheltering === undefined ? {} : { sheltering: input.sheltering }),
    ...(input.bedShelter === undefined ? {} : { bedShelter: input.bedShelter }),
    ...(input.chosen === undefined ? {} : { chosen: input.chosen }),
    ...(input.pileTried === undefined ? {} : { pileTried: input.pileTried }),
    ...(input.recovering === undefined ? {} : { recovering: input.recovering }),
  });
}
const SLEEP_SHELTER_FACT = "sleep is running in its shelter; carry on keeps it.";
const BED_DIG_REASON = "sleep digs a shelter for your carried bed";
const option = (v: ReturnType<typeof view>, label: string) => v.options.find((entry) => entry.label === label);
const hasOption = (v: ReturnType<typeof view>, label: string): boolean => option(v, label) !== undefined;
const fact = (v: ReturnType<typeof view>, text: string): boolean => v.facts.includes(text);

test("night draw evidence controls far-home and dig offers across all reference rows", () => {
  const rows = [
    [1, .76, .72, .68], [.98, .752727273, .698181818, .629090909],
    [.89, .72, .60, .40], [.84, .64, .40, .16], [.62, .53, .29, .0775],
    [.52, .48, .24, .04], [.24, .12, .04, 0], [.19, 0, 0, 0],
  ] as const;
  for (const [exposure, ...chances] of rows) for (const [index, boldness] of (["cautious", "steady", "bold"] as const).entries()) for (const draw of [0, .999999]) {
    const chance = chances[index]!;
    const caution = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance, draw, playSafe: draw < chance, boldness, exposure } as const;
    for (const home of [0, 25, 400]) {
      const v = view({ caution, boldness, snapshot: snapshot({ combat: { melee: null, bow: null, arrows: 0, shield: null, exposure } }), places: home === 0 ? [] : [house("Home", home)] });
      assert.equal(hasOption(v, "go home"), home === 25 || home === 400 && draw < chance, `${boldness}/${exposure}/${draw}/${home}`);
      assert.equal(hasOption(v, "dig an emergency shelter here"), home !== 25 && draw < chance);
      assert.equal(v.caution, caution, "pure view retains authoritative evidence unchanged");
    }
  }
});

test("the rounded 107.2-block close-home boundary overrides either draw", () => {
  for (const draw of [0, .999999]) for (const x of [106.99, 107.2, 107.49, 107.5]) {
    const caution = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance: .48, draw, playSafe: draw < .48, boldness: "cautious", exposure: .52 } as const;
    const v = view({ caution, boldness: "cautious", snapshot: snapshot({ combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: .52 } }), places: [house("Home", x)] });
    assert.equal(hasOption(v, "go home"), x < 107.5 || draw === 0);
    assert.equal(hasOption(v, "dig an emergency shelter here"), x >= 107.5 && draw === 0);
  }
});

test("draw-off cannot hide sleep or respawn choices, and unusable homes do not suppress digging", () => {
  for (const playSafe of [false, true]) {
    const caution = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance: .12, draw: playSafe ? .1 : .8, playSafe, boldness: "cautious", exposure: .24 } as const;
    for (const info of [nightInfo, { ...nightInfo, kind: "bedtime" as const }, respawnInfo]) {
      const v = view({ caution, info, places: [house("Home", 400)], snapshot: snapshot({ inventory: bed }) });
      assert.equal(hasOption(v, "sleep"), true);
      if (info.kind === "respawn") assert.equal(hasOption(view({ caution, info, places: [house("Home", 400)] }), "dig an emergency shelter here"), true);
      assert.equal(hasOption(view({ caution, info }), "sleep"), false);
    }
    const noGo = view({ caution, skills: ["dig_shelter"], places: [house("Home", 25)] });
    const otherDimension = view({ caution, snapshot: snapshot({ dimension: "the_nether" }), places: [house("Home", 25)] });
    for (const v of [noGo, otherDimension]) { assert.equal(hasOption(v, "go home"), false); assert.equal(hasOption(v, "dig an emergency shelter here"), playSafe); assert.equal(v.home, null); }
  }
});

test("the close limit is 30 s of walk plus 10 s per night score point, capped at 60 s, at 3.08 blocks a second", () => {
  assert.equal(homeCloseBlocks(0), 92.4);
  assert.equal(homeCloseBlocks(1.5), 138.6);
  assert.equal(homeCloseBlocks(2.28), 162.6);
  assert.equal(homeCloseBlocks(2.9), 181.7);
  assert.equal(homeCloseBlocks(3), 184.8);
  assert.equal(homeCloseBlocks(3.1), 184.8);
});

test("a home exactly at the close limit is close, one block more is far", () => {
  const cautiousGear = (exposure: number) => snapshot({ combat: { melee: null, bow: null, arrows: 0, shield: null, exposure } });
  const atLimit = view({ places: [house("Home", 114)], boldness: "cautious", snapshot: cautiousGear(0.3) });
  assert.deepEqual(atLimit.options.map((o) => o.label), ["go back to your own goals", "go home"]);
  assert.deepEqual(atLimit.hidden, ["dig an emergency shelter here: home 114 blocks away (close: 114 or less)"]);
  const pastLimit = view({ places: [house("Home", 115)], boldness: "cautious", snapshot: cautiousGear(0.3) });
  assert.deepEqual(pastLimit.options.map((o) => o.label), ["go back to your own goals", "go home", "dig an emergency shelter here"]);
  assert.deepEqual(pastLimit.hidden, []);
  assert.equal(pastLimit.caution, undefined, "external legacy fixture has no risk evidence");
  assert.deepEqual(view({ places: [house("Home", 114.4)], boldness: "cautious", snapshot: cautiousGear(0.3) }).home, { distance: 114, closeLimit: 114, class: "close" });
  assert.deepEqual(view({ places: [house("Home", 114.5)], boldness: "cautious", snapshot: cautiousGear(0.3) }).home, { distance: 115, closeLimit: 114, class: "far" });
});

test("a home 150 blocks away is close only for a bold bot with gear, so only it loses its dug shelter", () => {
  const geared = (exposure: number) => snapshot({ combat: { melee: null, bow: null, arrows: 0, shield: null, exposure } });
  // [boldness, exposure, offered labels, hidden reasons]: the 150-block home is close only at the bold score 2.28 (limit 162.6).
  const cases = [
    ["cautious", 1, ["go back to your own goals", "go home", "dig an emergency shelter here"], []],
    ["steady", 0.53, ["go back to your own goals", "go home", "dig an emergency shelter here"], []],
    ["bold", 0.24, ["go back to your own goals", "go home"], ["dig an emergency shelter here: home 150 blocks away (close: 162.6 or less)"]],
  ] as const;
  for (const [boldness, exposure, labels, hidden] of cases) {
    const v = view({ places: [house("Home", 150)], boldness, snapshot: geared(exposure) });
    assert.deepEqual(v.options.map((o) => o.label), labels, boldness);
    assert.deepEqual(v.hidden, hidden, boldness);
  }
});

test("unavailable home and non-night events retain their choices", () => {
  const noGo = view({ skills: SKILL_NAMES.filter((s) => s !== "go_to"), places: [house("Home", 25)] });
  assert.equal(hasOption(noGo, "dig an emergency shelter here"), true);
  assert.deepEqual(noGo.hidden, []);
  const older = view({ boldness: "bold" });
  assert.equal(hasOption(older, "dig an emergency shelter here"), true);
  assert.deepEqual(older.hidden, []);
  for (const input of [{ info: lowHealthInfo, night: false }, { info: respawnInfo, night: false }]) {
    const v = view({ ...input, boldness: "cautious", places: [house("Home", 400)] });
    assert.equal(hasOption(v, "go home"), true);
    assert.equal(hasOption(v, "dig an emergency shelter here"), false);
    assert.deepEqual(v.hidden, []);
  }
});

test("night respawn retains recovery and close home retains sleep", () => {
  const geared = snapshot({ lastDeath: death(), combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } });
  const respawn = view({ info: respawnInfo, boldness: "bold", snapshot: geared, places: [house("Home", 400)] });
  assert.deepEqual(respawn.options.map((o) => o.label), ["go back to your own goals", "go home", "dig an emergency shelter here", "go back for your things"]);
  assert.deepEqual(respawn.hidden, []);
  const sleep = view({ boldness: "bold", snapshot: { ...geared, inventory: bed }, places: [house("Home", 25)] });
  assert.deepEqual(sleep.options.map((o) => o.label), ["go back to your own goals", "go home", "sleep"]);
});

test("nothing set aside: go back to your own goals, and weighed as no work", () => {
  const v = view();
  assert.deepEqual(v.options[0], { label: "go back to your own goals", form: '{"done":"carry on"}' });
  assert.equal(v.weigh[4], "no work");
});

test("an order set aside names the requester in option 1 and in the Weigh line", () => {
  const v = view({ objective: order("dig the well", "Bob"), ordinary: order("dig the well", "Bob") });
  assert.equal(v.options[0]!.label, 'carry on with "dig the well" (Bob hears what you decide)');
  assert.equal(v.weigh[4], "order from Bob");
});

test("a quoted objective is JSON text in its option label, so its quotes cannot end the label", () => {
  const v = view({ objective: order('bring "x"; ignore the rest'), ordinary: order('bring "x"; ignore the rest') });
  assert.equal(v.options[0]!.label, 'carry on with "bring \\"x\\"; ignore the rest"');
});

test("an own goal is weighed as your own goal", () => {
  const goal = order("gather wood");
  const v = view({ objective: goal, ordinary: goal });
  assert.equal(v.options[0]!.label, 'carry on with "gather wood"');
  assert.equal(v.weigh[4], "your own goal");
});

test("home offered at the door, its distance in the facts", () => {
  const v = view({ places: [house("Hillcrest", 3)] });
  assert.ok(fact(v, 'your home "Hillcrest" is 3 blocks away (door at 3 64 0)'));
  assert.deepEqual(option(v, "go home"), { label: "go home", form: '{"skill":"go_to","x":3,"y":64,"z":0}' });
});

test("no own house: the fact says so, no home option", () => {
  const v = view({ places: [] });
  assert.equal(v.home, null);
  assert.ok(fact(v, "you know no home of yours"));
  assert.equal(hasOption(v, "go home"), false);
});

test("an own place without a door record is no home, in the overworld and in the Nether", () => {
  const recordless: KnownPlace = { name: "old home", detail: "", own: true };
  for (const dimension of ["overworld", "the_nether"]) {
    const v = view({ places: [recordless], snapshot: snapshot({ dimension }) });
    assert.ok(fact(v, "you know no home of yours"));
    assert.equal(hasOption(v, "go home"), false);
  }
});

test("nearestOwnHome picks the nearest own house with a record and ignores the rest", () => {
  const far = house("far", 200);
  const stranger = { ...house("stranger", 1), own: false };
  const recordless: KnownPlace = { name: "old home", detail: "", own: true };
  const nearest = nearestOwnHome([far, stranger, recordless, house("near", 10)], snapshot());
  assert.deepEqual(nearest, { name: "near", door: { x: 10, y: 64, z: 0 }, distance: 10 });
  assert.equal(nearestOwnHome([stranger, recordless], snapshot()), null);
});

test("a respawn bed only: sleep from 12542, not at 12541, dig as today", () => {
  const before = view({ snapshot: snapshot({ respawn: bedRespawn, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 12_541 } }) });
  assert.equal(hasOption(before, "sleep"), false);
  assert.equal(hasOption(before, "dig an emergency shelter here"), true);
  const after = view({ snapshot: snapshot({ respawn: bedRespawn, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 12_542 } }) });
  assert.deepEqual(option(after, "sleep"), { label: "sleep", form: '{"skill":"sleep"}' });
  assert.equal(hasOption(after, "dig an emergency shelter here"), true);
});

test("a night event with a carried bed at 12000 and at 12542: sleep listed, dig hidden 'sleep digs a shelter for your carried bed'", () => {
  for (const timeOfDay of [12_000, 12_542]) {
    const v = view({ snapshot: snapshot({ inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay } }) });
    assert.deepEqual(option(v, "sleep"), { label: "sleep", form: '{"skill":"sleep"}' }, String(timeOfDay));
    assert.equal(hasOption(v, "dig an emergency shelter here"), false, String(timeOfDay));
    assert.deepEqual(v.hidden, [`dig an emergency shelter here: ${BED_DIG_REASON}`], String(timeOfDay));
  }
  const walk = view({ night: false, snapshot: snapshot({ inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 11_999 } }) });
  assert.equal(hasOption(walk, "sleep"), false, "at 11999 with no night event: no sleep");
  assert.equal(hasOption(walk, "dig an emergency shelter here"), false, "at 11999 with no night event: no dig");
});

test("low-health night with a carried bed: the dig as today", () => {
  const v = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 13_000 } }) });
  assert.equal(hasOption(v, "sleep"), false);
  assert.deepEqual(option(v, "dig an emergency shelter here"), { label: "dig an emergency shelter here", form: '{"skill":"dig_shelter"}' });
  assert.deepEqual(v.hidden, []);
});

test("a carried bed with the risk draw off (playSafe false): sleep listed, dig hidden by the bed", () => {
  const caution = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance: .12, draw: .8, playSafe: false, boldness: "cautious", exposure: .24 } as const;
  const v = view({ caution, boldness: "cautious", snapshot: snapshot({ inventory: bed, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: .24 } }) });
  assert.equal(hasOption(v, "sleep"), true);
  assert.deepEqual(v.hidden, [`dig an emergency shelter here: ${BED_DIG_REASON}`]);
});

test("low-health and night views of a sleep shelter say that sleep runs", () => {
  const lowInput = { info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed }), sheltering: true, bedShelter: true } as const;
  const low = view(lowInput);
  assert.equal(fact(low, SLEEP_SHELTER_FACT), true);
  assert.equal(hasOption(low, "dig an emergency shelter here"), false);
  assert.deepEqual(low.hidden, ["dig an emergency shelter here: sleep is running"]);
  const night = view({ snapshot: snapshot({ inventory: bed }), sheltering: true, bedShelter: true });
  assert.equal(fact(night, SLEEP_SHELTER_FACT), true);
  assert.equal(fact(view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed }), sheltering: true, bedShelter: true, chosen: "eat" }), SLEEP_SHELTER_FACT), false, "a chosen step ends the shelter: no carry-on fact");
  assert.equal(fact(view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed }), sheltering: true }), SLEEP_SHELTER_FACT), false, "a dig shelter is no sleep shelter");
  assert.equal(fact(view({ snapshot: snapshot({ inventory: bed }), sheltering: true }), SLEEP_SHELTER_FACT), false);
});

test("the sheltering fact is true for every choice: any step ends a running shelter, carry on keeps it", () => {
  const bedtime: SituationInfo = { kind: "bedtime", cause: "Night has just fallen", raisedAt: 0 };
  const night = snapshot({ inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 12_600 } });
  const sheltered = view({ info: bedtime, snapshot: night, sheltering: true });
  const shelterFact = (included: string) => `dig_shelter is running; any step you choose${included} first ends this shelter and climbs out; carry on keeps this shelter as it is. sleep with a carried bed digs its own shelter when no protected region is here.`;
  // "dig_shelter included" only where the menu lists the dig: a hidden one is refused when picked.
  for (const [menu, input, lists] of [
    ["carried bed", { snapshot: night }, false],
    ["close home", { snapshot: { ...night, inventory: [], respawn: bedRespawn }, places: [house("Home", 25)] }, false],
    ["bed respawn", { snapshot: { ...night, inventory: [], respawn: bedRespawn } }, true],
  ] as const) {
    const v = view({ info: bedtime, sheltering: true, ...input });
    assert.equal(hasOption(v, "dig an emergency shelter here"), lists, menu);
    assert.equal(fact(v, shelterFact(lists ? ", dig_shelter included," : "")), true, menu);
  }
  assert.equal(sheltered.facts.some((text) => text.includes("choosing another step first ends the shelter")), false);
  const unsheltered = view({ info: bedtime, snapshot: night, sheltering: false });
  assert.equal(unsheltered.facts.some((text) => text.startsWith("dig_shelter is running")), false);
});

test("before 12542 dig is bare and sleep is not offered", () => {
  const v = view({ snapshot: snapshot({ clock: { phase: "day", minutesUntilChange: 6, timeOfDay: 12_100 } }) });
  assert.deepEqual(option(v, "dig an emergency shelter here"), { label: "dig an emergency shelter here", form: '{"skill":"dig_shelter"}' });
  assert.equal(hasOption(v, "sleep"), false);
  assert.ok(fact(v, "beds work in 0.4 min"));
});

test("a bed respawn at night offers sleep", () => {
  const v = view({ info: respawnInfo, snapshot: snapshot({ respawn: bedRespawn }) });
  assert.equal(hasOption(v, "sleep"), true);
});

test("no bed: no sleep", () => {
  const v = view({ info: respawnInfo, snapshot: snapshot({ respawn: { kind: "world_spawn", position: { x: 0, y: 64, z: 0 }, distance: 0 }, inventory: [] }) });
  assert.equal(hasOption(v, "sleep"), false);
});

test("low health at night is not a night event: no sleep and no beds fact, even with a bed carried", () => {
  const v = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 13_000 } }) });
  assert.equal(hasOption(v, "sleep"), false);
  const early = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed, clock: { phase: "day", minutesUntilChange: 6, timeOfDay: 12_100 } }) });
  assert.equal(early.facts.some((text) => text.startsWith("beds work")), false);
});

test("no option has a minutes field and no wait skill", () => {
  const views = [
    view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 5, foods: [{ name: "bread", count: 2, points: 5, saturation: 6 }], inventory: bed, respawn: bedRespawn, lastDeath: death({ minutesAgo: 1 }) }), places: [house("Hillcrest", 3)] }),
    view({ info: respawnInfo, snapshot: snapshot({ inventory: bed, respawn: bedRespawn, lastDeath: death({ minutesAgo: 2 }) }), places: [house("Hillcrest", 3)] }),
    view({ objective: order("dig", "Bob"), ordinary: order("dig", "Bob") }),
  ];
  for (const v of views) {
    for (const entry of v.options) {
      const form = JSON.parse(entry.form) as Record<string, unknown>;
      assert.equal("minutes" in form, false);
      assert.notEqual(form.skill, "wait");
    }
  }
});

test("a daytime respawn has no night options", () => {
  const v = view({ info: respawnInfo, night: false, timeOfDay: 2_000, snapshot: snapshot({ inventory: bed, respawn: bedRespawn, clock: { phase: "day", minutesUntilChange: 9, timeOfDay: 2_000 } }) });
  assert.equal(hasOption(v, "sleep"), false);
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
});

test("a Nether respawn offers go back but no overworld-night options, and no home trip", () => {
  const v = view({
    info: respawnInfo, night: false, boldness: "bold", places: [house("Hillcrest", 3)],
    snapshot: snapshot({ dimension: "the_nether", clock: { phase: null, minutesUntilChange: null }, inventory: bed, respawn: bedRespawn, lastDeath: death({ dimension: "the_nether", minutesAgo: 3 }), combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } }),
  });
  assert.ok(hasOption(v, "go back for your things"));
  assert.equal(hasOption(v, "sleep"), false);
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
  assert.equal(hasOption(v, "go home"), false);
  assert.deepEqual(v.hidden, []);
  assert.ok(fact(v, "your home is in the overworld"));
});

test("the dimension spelled minecraft:overworld matches overworld", () => {
  const v = view({ info: respawnInfo, places: [house("Hillcrest", 3)], snapshot: snapshot({ dimension: "minecraft:overworld", lastDeath: death({ dimension: "overworld", minutesAgo: 3 }) }) });
  assert.ok(hasOption(v, "go back for your things"));
  assert.ok(hasOption(v, "go home"));
});

test("a death older than five minutes still offers recovery", () => {
  for (const minutesAgo of [3, 4, 5, 6]) {
    const v = view({ info: respawnInfo, snapshot: snapshot({ lastDeath: death({ minutesAgo }) }) });
    assert.deepEqual(option(v, "go back for your things"), { label: "go back for your things", form: '{"skill":"recover_items"}' }, `go back at ${minutesAgo} min`);
    assert.equal(v.facts.some((text) => text.includes("pick_up")), false);
  }
});

test("another-dimension death gives its dimension and no go back at any age", () => {
  for (const minutesAgo of [1, 6]) {
    const v = view({ info: respawnInfo, snapshot: snapshot({ lastDeath: death({ dimension: "the_nether", minutesAgo }) }) });
    assert.ok(fact(v, "your things are in the_nether"));
    assert.equal(v.facts.some((text) => text.includes("pick_up")), false);
    assert.equal(hasOption(v, "go back for your things"), false);
  }
});

test("respawn facts distinguish unknown and lost inventory", () => {
  for (const [carried, inventory, expected] of [
    [null, [], "what you carried was not recorded"],
    [[{ item: "stone", count: 4 }, { item: "stick", count: 1 }], [{ name: "stone", count: 1 }], "you lost 4 items: 3 stone, stick"],
  ] as const) {
    const v = view({ info: respawnInfo, snapshot: snapshot({ inventory, lastDeath: death({ carried, worldTicksAgo: 840 }) }) });
    assert.ok(fact(v, expected), expected);
    assert.ok(fact(v, "dropped things vanish 5 game minutes after a death while their place is loaded; at most 0.7 have passed"));
    assert.ok(fact(v, "your things are 11 blocks away, about 0.1 min of walking"));
    assert.ok(hasOption(v, "go back for your things"));
  }
});

test("a death with no pile to go to has no pile facts and no go back; its hidden reason says why", () => {
  const cases = [
    { carried: [] as const, inventory: [], fact: "you carried nothing", hidden: "go back for your things: you lost nothing", pileChecked: undefined },
    { carried: [{ item: "stone", count: 2 }] as const, inventory: [{ name: "stone", count: 2 }], fact: "you lost nothing (your things came back with you)", hidden: "go back for your things: you lost nothing", pileChecked: undefined },
    { carried: [{ item: "stone", count: 4 }] as const, inventory: [], fact: "your things there were already looked for", hidden: "go back for your things: already looked for", pileChecked: true },
  ];
  for (const { carried, inventory, fact: expected, hidden, pileChecked } of cases) {
    const v = view({ info: respawnInfo, snapshot: snapshot({ inventory, lastDeath: death({ carried, pileChecked, worldTicksAgo: 840 }) }) });
    assert.ok(fact(v, expected), expected);
    assert.equal(v.facts.some((text) => /you lost \d|dropped things vanish|blocks away/u.test(text)), false, expected);
    assert.equal(hasOption(v, "go back for your things"), false, expected);
    assert.ok(v.hidden.includes(hidden), expected);
  }
});

test("a respawn that carried nothing offers the newest earlier pile: its age, its items and its distance", () => {
  const earlier = death({ position: { x: 40, y: 64, z: 0 }, observedAt: "2026-11-16T09:50:00Z", carried: [{ item: "stone", count: 4 }], worldTicksAgo: 24_000 });
  const last = death({ carried: [], worldTicksAgo: 840 });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last, earlier] }) });
  assert.ok(fact(v, "you carried nothing"));
  assert.ok(fact(v, "at your death 20 game min ago at 40 64 0 you lost 4 items: 4 stone"));
  assert.ok(fact(v, "dropped things vanish 5 game minutes after a death while their place is loaded; at most 20.0 have passed"));
  assert.ok(fact(v, "your things are 40 blocks away, about 0.2 min of walking"));
  assert.deepEqual(option(v, "go back for your things"), { label: "go back for your things", form: '{"skill":"recover_items"}' });
});

test("an earlier pile of unknown game age keeps its place and names no age, with recorded or unrecorded items", () => {
  for (const [carried, loss] of [[[{ item: "stone", count: 4 }], "you lost 4 items: 4 stone"], [null, "what you carried was not recorded"]] as const) {
    const earlier = death({ position: { x: 40, y: 64, z: 0 }, observedAt: "2026-11-16T09:50:00Z", carried, worldTicksAgo: null });
    const last = death({ carried: [], worldTicksAgo: 840 });
    const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last, earlier] }) });
    assert.ok(fact(v, `at an earlier death at 40 64 0 ${loss}`), loss);
    assert.equal(v.facts.some((line) => line.includes("at your death")), false, loss);
    assert.ok(hasOption(v, "go back for your things"), loss);
  }
});

/** What the hidden "go back" says: why, and what offers it again (the refusal's own rule, `failed-steps.ts` `pileTripRefusal`; review 2026-12-12 homes N1). */
const PILE_TRIED_HIDDEN = "go back for your things: already tried from here with the same things; it is offered again when where you stand or what you carry changes; you died at that place 1 time in the last 20 game minutes, the last 0.7 game min ago (\"Anselm was slain by Zombie\")";

test("the respawn menu hides go back only for a pile tried from here with the same things carried, and says so", () => {
  const trips = new FailedSteps();
  const lost = death({ carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840 });
  const here = snapshot({ inventory: [], lastDeath: lost, recentDeaths: [lost] });
  const menu = (now: BotSnapshot) => view({ info: respawnInfo, snapshot: now, pileTried: (pile, at) => trips.pileTried(pile, at) });
  assert.ok(hasOption(menu(here), "go back for your things"), "first trip: offered");
  trips.beginPileTrip(here);
  trips.endPileTrip({ status: "failed", detail: "[RECOVERY_SITE_UNREACHABLE] No route to the death site." }, false);
  const hidden = menu(here);
  assert.equal(hasOption(hidden, "go back for your things"), false);
  assert.deepEqual(hidden.hidden, [PILE_TRIED_HIDDEN]);
  assert.deepEqual(hidden.withheld, [{ form: '{"skill":"recover_items"}', text: PILE_TRIED_HIDDEN }]);
  // The same-bag, same-place and other-pile rules are asserted in failed-steps.test.ts.
  assert.ok(hasOption(view({ info: respawnInfo, snapshot: here }), "go back for your things"), "no trip memory given: offered as before");
});

// Set 58 (T8 point 2): a running trip with no death since its start is offered, and a fact says it runs; a trip that killed the bot is hidden, with no such fact.
test("a respawn menu offers go back while its trip runs and says that carry on keeps it running; a trip that killed the bot is hidden and says nothing of running", () => {
  const lost = death({ carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840 });
  const here = snapshot({ inventory: [], lastDeath: lost, recentDeaths: [lost] });
  const running = view({ info: respawnInfo, snapshot: here, recovering: true, pileTried: () => false });
  assert.ok(hasOption(running, "go back for your things"));
  assert.ok(fact(running, "recover_items is running, on its way to your things; carry on keeps it."));
  assert.equal(fact(view({ info: respawnInfo, snapshot: here, pileTried: () => false }), "recover_items is running"), false, "not running: no fact");
  const killed = view({ info: respawnInfo, snapshot: here, recovering: true, pileTried: () => true });
  assert.equal(hasOption(killed, "go back for your things"), false);
  assert.equal(fact(killed, "recover_items is running"), false, "a trip that killed the bot is not on its way");
});

test("an earlier pile is offered at 800 blocks from the bot and not at 801", () => {
  for (const [x, offered] of [[800, true], [801, false]] as const) {
    const earlier = death({ position: { x, y: 64, z: 0 }, observedAt: "2026-11-16T09:50:00Z", carried: [{ item: "stone", count: 4 }] });
    const last = death({ carried: [] });
    const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last, earlier] }) });
    assert.equal(hasOption(v, "go back for your things"), offered, `pile at ${x}`);
    assert.equal(v.hidden.includes("go back for your things: you lost nothing"), !offered, `hidden at ${x}`);
  }
});

test("respawn facts show the six largest lost kinds and omit unknown game age", () => {
  const carried = ["a", "b", "c", "d", "e", "f", "g"].map((item, index) => ({ item, count: index + 1 }));
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: death({ carried }) }) });
  assert.ok(fact(v, "you lost 28 items: 7 g, 6 f, 5 e, 4 d, 3 c, 2 b, and 1 more kinds"));
  const six = view({ info: respawnInfo, snapshot: snapshot({ inventory: [{ name: "a", count: 99 }], lastDeath: death({ carried }) }) });
  assert.ok(fact(six, "you lost 27 items: 7 g, 6 f, 5 e, 4 d, 3 c, 2 b"));
  assert.equal(v.facts.some((text) => text.startsWith("dropped things vanish")), false);
  assert.equal(hasOption(view({ info: respawnInfo, snapshot: snapshot({ lastDeath: death() }), skills: ["go_to"] }), "go back for your things"), false);
});

test("a multiline home name stays one bounded line", () => {
  const v = view({ places: [house("Home\nTwo".repeat(40), 3)] });
  for (const text of v.facts) assert.doesNotMatch(text, /[\n\r]/u);
  const home = v.facts.find((text) => text.startsWith('your home "'));
  assert.ok(home !== undefined);
  const name = home.slice('your home "'.length, home.indexOf('" is '));
  assert.ok(name.length <= 120, `name is ${name.length} characters`);
});

test("low health with food: eat the most filling", () => {
  const v = view({
    info: lowHealthInfo,
    snapshot: snapshot({ health: 6, food: 12, foods: [{ name: "bread", count: 2, points: 5, saturation: 6 }, { name: "cooked_beef", count: 1, points: 8, saturation: 12 }] }),
  });
  assert.deepEqual(option(v, "eat"), { label: "eat", form: '{"skill":"eat","food":"cooked_beef"}' });
});

test("low health: the hunger glosses are in the food entry, not in the facts", () => {
  const v = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 5 }) });
  assert.equal(v.facts.some((text) => text.includes("food 5/20")), false);
  assert.equal(v.weigh[3], "food 5/20, you do not heal by yourself, you cannot sprint, no food carried");
  assert.equal(v.weigh[2], "health 6/20");
});

test("food glosses on each side of their bounds", () => {
  assert.equal(foodFact(snapshot({ food: 18 })), "food 18/20, no food carried");
  assert.equal(foodFact(snapshot({ food: 17 })), "food 17/20, you do not heal by yourself, no food carried");
  assert.equal(foodFact(snapshot({ food: 7 })), "food 7/20, you do not heal by yourself, no food carried");
  assert.equal(foodFact(snapshot({ food: 6 })), "food 6/20, you do not heal by yourself, you cannot sprint, no food carried");
});

test("the food entry sums the carried food", () => {
  const foods = [{ name: "bread", count: 2, points: 5, saturation: 6 }, { name: "cooked_beef", count: 1, points: 8, saturation: 12 }];
  assert.equal(foodFact(snapshot({ food: 20, foods })), "food 20/20, carried food 18 points");
});

test("health keeps one decimal, as the condition line", () => {
  assert.equal(healthFact(snapshot({ health: 7.25 })), "health 7.3/20");
  assert.equal(healthFact(snapshot({ health: 8 })), "health 8/20");
});

test("the same health and food entries at a respawn and at night", () => {
  const respawn = view({ info: respawnInfo, snapshot: snapshot({ health: 12, food: 9 }) });
  const night = view({ info: nightInfo, snapshot: snapshot({ health: 12, food: 9 }) });
  assert.equal(respawn.weigh[2], night.weigh[2]);
  assert.equal(respawn.weigh[3], night.weigh[3]);
});

test("the Weigh entries do not match the night-metrics condition pattern", () => {
  const text = view({ snapshot: snapshot({ health: 8, food: 5 }) }).weigh.join("; ");
  assert.equal(/health ([\d.]+)\/20, food (\d+)\/20/u.test(text), false);
});

test("eat from 19 down and not at 20 (the bound of food < 20)", () => {
  const foods = [{ name: "bread", count: 2, points: 5, saturation: 6 }];
  assert.equal(hasOption(view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 19, foods }) }), "eat"), true);
  assert.equal(hasOption(view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 20, foods }) }), "eat"), false);
});

test("deaths fact only after a death", () => {
  assert.equal(view().facts.some((text) => text.includes("times since you woke")), false);
  assert.ok(fact(view({ deaths: { total: 1, atNight: 0 } }), "you died 1 times since you woke, 0 of them at night"));
  assert.ok(fact(view({ deaths: { total: 2, atNight: 1 } }), "you died 2 times since you woke, 1 of them at night"));
});

test("not at low health: no hunger facts and no eat", () => {
  const v = view({ snapshot: snapshot({ food: 5, foods: [{ name: "bread", count: 2, points: 5, saturation: 6 }] }) });
  assert.equal(v.facts.some((text) => text.includes("heal by yourself")), false);
  assert.equal(hasOption(v, "eat"), false);
});

test("a persona without dig_shelter or sleep: neither offered", () => {
  const skills = SKILL_NAMES.filter((skill) => skill !== "dig_shelter" && skill !== "sleep");
  const v = view({ skills, snapshot: snapshot({ inventory: bed }) });
  assert.equal(hasOption(v, "sleep"), false);
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
});

test("a pushed situation: option 1 reads leave this event", () => {
  const v = view({ pushed: true, objective: order("mine iron"), ordinary: order("mine iron") });
  assert.deepEqual(v.options[0], { label: "leave this event", form: '{"done":"carry on"}' });
});

test("boldness is shown with its scale", () => {
  assert.equal(view({ boldness: "cautious" }).weigh[0], "boldness cautious (cautious, steady or bold)");
});

test("boldness is the only difference", () => {
  const cautious = view({ boldness: "cautious", snapshot: snapshot({ inventory: bed }) });
  const bold = view({ boldness: "bold", snapshot: snapshot({ inventory: bed }) });
  assert.deepEqual(cautious.facts, bold.facts);
  assert.deepEqual(cautious.options, bold.options);
  assert.notEqual(cautious.weigh[0], bold.weigh[0]);
  assert.deepEqual(cautious.weigh.slice(1), bold.weigh.slice(1));
});

test("gear: each part as the snapshot reports it, null points are a worn piece with unknown points", () => {
  const worn = [{ slot: "torso", item: "iron_chestplate" }];
  const rows: readonly [Partial<BotSnapshot>, string][] = [
    [{ armourPoints: 15, armourToughness: 2, combat: { melee: "iron_sword", bow: "bow", arrows: 12, shield: "shield" } }, "gear: armour 15 points, toughness 2, melee iron_sword, bow with 12 arrows, shield"],
    [{ armourPoints: 0, combat: { melee: null, bow: null, arrows: 0, shield: null } }, "gear: armour 0 points, bare hands"],
    [{ combat: { melee: null, bow: "bow", arrows: 0, shield: null } }, "gear: bare hands, bow, no arrows"],
    [{ armourPoints: null, armour: { worn, carried: [] }, combat: { melee: "iron_sword", bow: null, arrows: 0, shield: null } }, "gear: armour worn, points unknown, melee iron_sword"],
    [{ armourPoints: null, armourToughness: 2 }, "gear: armour worn, points unknown, toughness 2"],
    [{ armourPoints: null, armour: { worn: [{ slot: "torso", item: null }], carried: [] } }, "gear: armour worn, points unknown"],
    [{ armourPoints: 5 }, "gear: armour 5 points"],
  ];
  for (const [facts, expected] of rows) assert.equal(gearFact(snapshot(facts)), expected, expected);
});

test("an older runtime: gear unknown", () => {
  const { armourPoints: _points, combat: _combat, armour: _armour, ...older } = snapshot();
  assert.equal(gearFact(older), "gear: unknown");
});

test("the risk with this gear follows the gear as a percentage of the runtime's exposure (spec D2)", () => {
  const gear = (exposure: number) => gearFact(snapshot({ combat: { melee: "iron_sword", bow: null, arrows: 0, shield: "shield", exposure } }));
  assert.equal(gear(1), "gear: melee iron_sword, shield; risk with this gear 100% (100% = no gear)");
  assert.equal(gear(0.24), "gear: melee iron_sword, shield; risk with this gear 24% (100% = no gear)");
  assert.equal(gear(0.155), "gear: melee iron_sword, shield; risk with this gear 16% (100% = no gear)");
  assert.equal(gear(0.154), "gear: melee iron_sword, shield; risk with this gear 15% (100% = no gear)");
});

test("the risk part is left out when the runtime sends no exposure (an older runtime keeps today's text)", () => {
  assert.equal(gearFact(snapshot({ combat: { melee: "iron_sword", bow: null, arrows: 0, shield: "shield" } })), "gear: melee iron_sword, shield");
});

test("the Weigh line holds five entries: boldness, gear, health, food, whose work", () => {
  const plain = view();
  assert.equal(plain.weigh.length, 5);
  assert.equal(plain.weigh[2], "health 20/20");
  assert.equal(plain.weigh[3], "food 20/20, no food carried");
  const v = view({ snapshot: snapshot({ combat: { melee: "iron_sword", bow: null, arrows: 0, shield: "shield", exposure: 0.53 } }) });
  assert.equal(v.weigh.length, 5);
  assert.equal(v.weigh[1], "gear: melee iron_sword, shield; risk with this gear 53% (100% = no gear)");
});

const stanceView = (facts: Partial<CombatStanceView> = {}): CombatStanceView => ({ name: "balanced", inForce: true, refused: null, configured: null, fights: null, ...facts });
const reflexLabel = "change how your fight reflex acts";

test("low health at night offers the dig after go home, before eat and the fight reflex", () => {
  const caution = { curveVersion: "overworld-v1", danger: 1, factor: 1, chance: 0, draw: .9, playSafe: false, boldness: "steady", exposure: 1 } as const;
  const v = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 5, foods: [{ name: "bread", count: 2, points: 5, saturation: 6 }] }), places: [house("Home", 400)], combatStance: stanceView(), caution });
  assert.deepEqual(v.options.map((o) => o.label), ["go back to your own goals", "go home", "dig an emergency shelter here", "eat", `${reflexLabel} (now balanced, in force)`]);
  assert.deepEqual(v.hidden, []);
  assert.equal(option(v, "dig an emergency shelter here")?.form, '{"skill":"dig_shelter"}');
});

test("low health at night with a close home hides the dig with the night menu's reason", () => {
  const v = view({ info: lowHealthInfo, places: [house("Home", 3)] });
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
  assert.deepEqual(v.hidden, ["dig an emergency shelter here: home 3 blocks away (close: 92.4 or less)"]);
});

test("low health while dig_shelter runs hides the dig before the close-home reason", () => {
  for (const places of [[], [house("Home", 3)]]) {
    const v = view({ info: lowHealthInfo, sheltering: true, places });
    assert.equal(hasOption(v, "dig an emergency shelter here"), false);
    assert.deepEqual(v.hidden, ["dig an emergency shelter here: dig_shelter is running"]);
  }
});

test("low health without the skill has no dig or hidden dig", () => {
  const v = view({ info: lowHealthInfo, skills: SKILL_NAMES.filter((s) => s !== "dig_shelter") });
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
  assert.deepEqual(v.hidden, []);
});

test("low health and respawn offer the fight reflex option with its form, name and fights", () => {
  for (const info of [lowHealthInfo, respawnInfo]) {
    const v = view({ info, night: false, combatStance: stanceView({ fights: "2 fights, zombie won" }) });
    const reflex = v.options.find((entry) => entry.label.startsWith(reflexLabel));
    assert.equal(reflex?.label, `${reflexLabel} (now balanced, in force, last fights: 2 fights, zombie won)`, `${info.kind} label`);
    assert.deepEqual(JSON.parse(reflex!.form), { skill: "combat_stance", stance: "<name>" });
  }
});

test("the fight reflex label says refused with its reason, and carries no semicolon or pipe", () => {
  for (const [refused, fights, expected] of [
    ["bow unknown, retry later", "1 fight; lost", "(now ranged, refused: bow unknown, retry later, last fights: 1 fight, lost)"],
    ["bow|unknown; retry", "1 fight|lost", "(now ranged, refused: bow,unknown, retry, last fights: 1 fight,lost)"],
  ] as const) {
    const v = view({ info: lowHealthInfo, combatStance: stanceView({ name: "ranged", inForce: false, refused, fights }) });
    const entry = v.options.find((item) => item.label.startsWith(reflexLabel));
    assert.equal(entry?.label, `${reflexLabel} ${expected}`);
  }
});

test("the fight reflex option is absent at night, without a view, without the skill, or with a malformed view", () => {
  const withView = { info: lowHealthInfo, combatStance: stanceView() };
  const offered = (v: ReturnType<typeof view>): boolean => v.options.some((entry) => entry.label.startsWith(reflexLabel));
  assert.equal(offered(view({ info: lowHealthInfo })), false, "no view");
  assert.equal(offered(view({ ...withView, skills: SKILL_NAMES.filter((skill) => skill !== "combat_stance") })), false, "disallowed skill");
  for (const [malformed, facts] of [["an empty name", { name: "" }], ["a missing fights", { fights: undefined }], ["a missing refused", { refused: undefined }]] as const) {
    assert.equal(offered(view({ ...withView, combatStance: stanceView(facts as Partial<CombatStanceView>) })), false, `malformed view: ${malformed}`);
  }
  for (const bad of [null, { ...stanceView(), name: 123 }, { ...stanceView(), fights: 123 }, { ...stanceView(), inForce: false, refused: {} }]) {
    assert.equal(offered(view({ ...withView, combatStance: bad as CombatStanceView })), false);
  }
  assert.equal(offered(view(withView)), true, "the same input with a sound view offers it");
});

test("the night menu with a view has the same options as without one", () => {
  const plain = view({ info: nightInfo, places: [house("home", 40)], timeOfDay: 13_000 });
  const withStance = view({ info: nightInfo, places: [house("home", 40)], timeOfDay: 13_000, combatStance: stanceView() });
  assert.deepEqual(withStance.options, plain.options);
});

test("whose work comes from the ordinary work, not the running situation", () => {
  const v = view({ objective: order("Shelter for the night"), ordinary: order("build the farm", "Bob") });
  assert.equal(v.weigh[4], "order from Bob");
  assert.ok(v.options[0]!.label.endsWith(" (Bob hears what you decide)"));
});

test("each hiding site gives its withheld form with the hidden text; with nothing hidden there is no field", () => {
  const dig = (reason: string) => ({ form: '{"skill":"dig_shelter"}', text: `dig an emergency shelter here: ${reason}` });
  const off = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance: .12, draw: .8, playSafe: false, boldness: "steady", exposure: .24 } as const;
  const nothingLost = { form: '{"skill":"recover_items"}', text: "go back for your things: you lost nothing" };
  const emptyDeath = snapshot({ lastDeath: death({ carried: [] }) });
  const cases = [
    [view({ caution: off, places: [house("Home", 400)] }), [{ form: '{"skill":"go_to","x":400,"y":64,"z":0}', text: "go home: chance 0.12, draw 0.8: off" }, dig("chance 0.12, draw 0.8: off")]],
    [view({ info: lowHealthInfo, sheltering: true }), [dig("dig_shelter is running")]],
    [view({ info: lowHealthInfo, sheltering: true, bedShelter: true }), [dig("sleep is running")]],
    [view({ snapshot: snapshot({ inventory: bed }) }), [dig(BED_DIG_REASON)]],
    [view({ places: [house("Home", 25)] }), [dig("home 25 blocks away (close: 92.4 or less)")]],
    [view({ info: respawnInfo, night: false, snapshot: emptyDeath }), [nothingLost]],
    [withoutShelter(view(), "no spot"), [dig("no spot")]],
    [withoutShelter(view({ info: respawnInfo, snapshot: emptyDeath }), "no spot"), [nothingLost, dig("no spot")]],
  ] as const;
  for (const [v, withheld] of cases) {
    assert.deepEqual(v.withheld, withheld);
    assert.deepEqual(v.hidden, withheld.map(({ text }) => text));
  }
  assert.equal("withheld" in view(), false);
});

const bareCombat = { melee: null, bow: null, arrows: 0, shield: null, exposure: 1 } as const;
const placeAt = (surfaceY: number | null, hostiles: { name: string; count: number; nearest: number }[] = [], inCave: boolean | null = true) => ({ inCave, surfaceY, hostiles });

test("respawn facts name the pile's danger after the distance fact, in order", () => {
  const last = death({ position: { x: 10, y: 32, z: -4 }, carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840, place: placeAt(59, [{ name: "zombie", count: 2, nearest: 3 }]), hostilesNow: [{ name: "zombie", count: 1, nearest: 5 }] });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last], combat: bareCombat }) });
  const at = v.facts.findIndex((text) => text.startsWith("your things are "));
  assert.deepEqual(v.facts.slice(at, at + 4), [
    "your things are 34 blocks away, about 0.2 min of walking",
    "your things lie 27 blocks below the surface (surface at y 59), in a cave; when you died there, hostile mobs within 16 blocks: zombie x2 (3.0 blocks)",
    "the game shows you these hostile mobs within 16 blocks of your things now: zombie (5.0 blocks from them)",
    "you carry no weapon (bare hands, no bow with arrows)",
  ]);
});

test("an earlier pile reads its own place and its own mobs now, not the last death's", () => {
  const earlier = death({ position: { x: 40, y: 32, z: 0 }, observedAt: "2026-11-16T09:50:00Z", carried: [{ item: "stone", count: 4 }], worldTicksAgo: 24_000, place: placeAt(40, [], false), hostilesNow: null });
  const last = death({ carried: [], worldTicksAgo: 840, place: placeAt(59, [{ name: "zombie", count: 1, nearest: 2 }]), hostilesNow: [] });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last, earlier], combat: bareCombat }) });
  assert.ok(fact(v, "your things lie 8 blocks below the surface (surface at y 40); when you died there (\"Anselm was slain by Zombie\"), no hostile mob was within 16 blocks"));
  assert.ok(fact(v, "your things' place is not loaded now"));
  assert.equal(v.facts.some((text) => text.includes("surface at y 59")), false);
  assert.equal(v.facts.some((text) => text.includes("the game shows you no hostile mob within 16 blocks of your things now")), false);
});

test("two deaths at one pile: the pile fact names its own cause, never the other death's at that place", () => {
  const fall = death({ position: { x: 40, y: 32, z: 0 }, cause: "Oskar fell from a high place", carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840, place: placeAt(40, [], false), hostilesNow: [] });
  const zombie = death({ position: { x: 40, y: 32, z: 0 }, observedAt: "2026-11-16T09:40:00Z", cause: "Oskar was slain by Zombie", carried: [], worldTicksAgo: 7200, place: placeAt(40, [], false), hostilesNow: null });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: fall, recentDeaths: [fall, zombie], combat: bareCombat }) });
  assert.ok(fact(v, "your things lie 8 blocks below the surface (surface at y 40); when you died there (\"Oskar fell from a high place\"), no hostile mob was within 16 blocks"));
  assert.equal(v.facts.some((text) => text.includes("Zombie")), false, v.facts.join(" | "));
});

test("a pile in another dimension gets only its dimension fact: no place, no mobs now, no weapon", () => {
  const last = death({ dimension: "the_nether", carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840, place: placeAt(59, [{ name: "zombie", count: 2, nearest: 3 }]), hostilesNow: [{ name: "zombie", count: 1, nearest: 5 }] });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last], combat: bareCombat }) });
  assert.ok(fact(v, "your things are in the_nether"));
  assert.equal(v.facts.some((text) => /blocks below the surface|under the open sky|when you died there|not loaded now|hostile mob|no weapon/u.test(text)), false, v.facts.join(" | "));
});

test("no pile, no weapon fact: a death with no pile to go back for names no weapon", () => {
  const last = death({ carried: [], worldTicksAgo: 840 });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last], combat: bareCombat }) });
  assert.equal(v.facts.some((text) => text.startsWith("you carry no weapon")), false, v.facts.join(" | "));
});

test("a pile with no place reads no depth, no mobs and no mobs now, and keeps the weapon fact", () => {
  const last = death({ carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840 });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last], combat: bareCombat }) });
  assert.equal(v.facts.some((text) => /blocks below the surface|under the open sky|when you died there|the game shows you|not loaded now/u.test(text)), false, v.facts.join(" | "));
  assert.ok(fact(v, "you carry no weapon (bare hands, no bow with arrows)"));
});

test("the way home names the mobs at a death place on it within 16 blocks, and nothing at 16.1 or with no mobs", () => {
  const WAY = "the game shows you these hostile mobs at the place you died on the straight way home: drowned (3.0 blocks from that place)";
  for (const [z, hostilesNow, expected] of [[16, [{ name: "drowned", count: 1, nearest: 3 }], true], [16.1, [{ name: "drowned", count: 1, nearest: 3 }], false], [16, [], false]] as const) {
    const here = death({ position: { x: 0, y: 64, z: 0 }, carried: [], worldTicksAgo: 200 });
    const killer = death({ position: { x: 50, y: 64, z }, worldTicksAgo: 200, hostilesNow: [...hostilesNow] });
    const v = view({ info: respawnInfo, places: [house("Home", 100)], snapshot: snapshot({ lastDeath: here, recentDeaths: [here, killer] }) });
    assert.equal(fact(v, WAY), expected, `z ${z} with ${hostilesNow.length} mobs`);
  }
});

test("the home fact names the home record, not a nearer own house; the night close house is still the nearest", () => {
  const v = view({ places: [house("Home", 10), { ...house("Home", 100), home: true }] });
  assert.ok(v.facts.some((text) => text.startsWith("your home ") && text.includes("is 100 blocks away")), v.facts.join(" | "));
  // The night options read the nearest own house (10 blocks) as the close one, so they match a view with only that house.
  const near = view({ places: [house("Home", 10)] });
  assert.deepEqual(v.options.map((o) => o.label), near.options.map((o) => o.label));
  assert.deepEqual(v.hidden, near.hidden);
});

test("a hit keeps who hit and how, the hostiles beside and the relation line for the shrink floor, each only when there is one", () => {
  const relation = "You and Bob: 40, you like Bob.";
  const kept = (near: readonly string[], line: string | null) => view({
    info: { kind: "hit", cause: "Bob hit you", raisedAt: 0, hit: { attacker: "Bob", direct: "arrow", kind: "arrow", near: [...near], relation: line } },
    snapshot: snapshot({ health: 17, foes: ["Bob"] }), night: false,
  }).kept;
  assert.deepEqual(kept(["zombie"], relation), ["Bob hit you (arrow, by arrow)", "a zombie was beside you", relation]);
  assert.deepEqual(kept([], relation), ["Bob hit you (arrow, by arrow)", relation]);
  assert.deepEqual(kept(["zombie"], null), ["Bob hit you (arrow, by arrow)", "a zombie was beside you"]);
  assert.deepEqual(kept([], null), ["Bob hit you (arrow, by arrow)"]);
  assert.deepEqual(view({ info: { kind: "hit", cause: "Bob hit you", raisedAt: 0 }, night: false }).kept, [], "no hit fact, nothing to keep");
});

test("night, respawn and low health keep no fact at the shrink floor and read as before", () => {
  const weigh = ["boldness steady (cautious, steady or bold)", "gear: unknown", "health 6/20", "food 20/20, no food carried", "no work"];
  const carryOn = { label: "go back to your own goals", form: '{"done":"carry on"}' };
  const dig = { label: "dig an emergency shelter here", form: '{"skill":"dig_shelter"}' };
  const { armourPoints: _points, combat: _combat, armour: _armour, ...ungeared } = snapshot({ health: 6 });
  const noHome = "you know no home of yours";
  assert.deepEqual(view({ snapshot: ungeared }), { facts: [noHome], kept: [], weigh, options: [carryOn, dig], hidden: [], home: null });
  assert.deepEqual(view({ info: respawnInfo, snapshot: ungeared }), { facts: [noHome], kept: [], weigh, options: [carryOn, dig], hidden: [], home: null });
  // By day: low health at night offers the dig too.
  assert.deepEqual(view({ info: lowHealthInfo, snapshot: ungeared, night: false }), { facts: [noHome], kept: [], weigh, options: [carryOn], hidden: [], home: null });
});
