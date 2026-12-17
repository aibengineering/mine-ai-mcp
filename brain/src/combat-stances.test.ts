import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILT_IN_STANCES,
  configuredCombat,
  describeStance,
  engagementPhrase,
  findStance,
  normaliseStanceName,
  stancesOf,
  wantedCombat,
  type CombatStance,
} from "./combat-stances.ts";

/**
 * The live defaults after R2 (22 fields), a test-only literal copied from
 * `src/survival/policy/combat/contract.ts:85` (DEFAULT_COMBAT_POLICY).
 */
const DEFAULTS: Readonly<Record<string, unknown>> = {
  engagement: "respond_to_threats",
  hide: "when_recovery_possible",
  recover: "when_possible",
  retreat: true,
  melee: true,
  bow: true,
  prefer_ranged: false,
  shield: true,
  fight_margin: 1.5,
  terrain: { dig: true, place: true },
  engage_min_health: 12,
  critical_health: 8,
  recover_to_health: 18,
  quarry_wait_ticks: 600,
  protected_wait_ticks: 300,
  enderman_wait_ticks: 300,
  volley_wait_ticks: 100,
  recovery_timeout_ms: 90_000,
  evade_timeout_ms: 15_000,
  evade_safe_range: 36,
  evade_clear_range: 16,
  evade_cover_range: 8,
};

/** A deliberately older runtime literal: no `fight_margin`. */
const OLDER_DEFAULTS: Readonly<Record<string, unknown>> = Object.fromEntries(
  Object.entries(DEFAULTS).filter(([field]) => field !== "fight_margin"),
);

const stance = (name: string): CombatStance => {
  const found = findStance(BUILT_IN_STANCES, name);
  assert.ok(found, `built-in ${name}`);
  return found;
};

test("the built-ins are the spec's table, in its order", () => {
  assert.deepEqual(
    BUILT_IN_STANCES.map((built) => built.name),
    ["stand_and_fight", "balanced", "defend_and_run"],
  );
  assert.deepEqual(stance("stand_and_fight").combat, {
    engagement: "respond_to_threats",
    hide: "when_recovery_possible",
    engage_min_health: 6,
    critical_health: 4,
    recover_to_health: 12,
    prefer_ranged: false,
    fight_margin: 1.0,
  });
  assert.deepEqual(stance("balanced").combat, {
    engagement: "respond_to_threats",
    hide: "when_recovery_possible",
    engage_min_health: 12,
    critical_health: 8,
    recover_to_health: 18,
    prefer_ranged: false,
  });
  assert.deepEqual(stance("defend_and_run").combat, {
    engagement: "defend_only",
    hide: "when_exposed",
    engage_min_health: 16,
    critical_health: 12,
    recover_to_health: 20,
    prefer_ranged: true,
    fight_margin: 2.5,
  });
});

test("a persona stance of a built-in name replaces it; others are appended", () => {
  const names = stancesOf({
    combatStances: { balanced: { critical_health: 5 }, archer: { prefer_ranged: true } },
  });
  assert.deepEqual(
    names.map((named) => named.name),
    ["stand_and_fight", "balanced", "defend_and_run", "archer"],
  );
  assert.deepEqual(names[1]?.combat, { critical_health: 5 });
  assert.deepEqual(names[3]?.combat, { prefer_ranged: true });
  assert.equal(stancesOf({}).length, BUILT_IN_STANCES.length);
});

test("findStance matches exactly, then by normalised name", () => {
  assert.equal(findStance(BUILT_IN_STANCES, "defend_and_run")?.name, "defend_and_run");
  assert.equal(findStance(BUILT_IN_STANCES, "Defend-And-Run")?.name, "defend_and_run");
  assert.equal(findStance(BUILT_IN_STANCES, "defendandrun")?.name, "defend_and_run");
  assert.equal(findStance(BUILT_IN_STANCES, "run"), undefined);
  const longName = "a".repeat(23) + "b";
  const withLong = stancesOf({ combatStances: { [longName]: { prefer_ranged: true } } });
  assert.equal(findStance(withLong, longName.toUpperCase().replace(/B$/u, "-b"))?.name, longName);
  assert.equal(normaliseStanceName("Defend_And-Run 2"), "defendandrun2");
  assert.equal(normaliseStanceName("__"), "");
});

test("describeStance phrases each field as the spec says", () => {
  assert.equal(
    describeStance(stance("balanced")),
    "goes after hostile mobs near it, pursues only at health 12 or more, takes cover or runs below health 8, heals to 18 before fighting again, hides to heal when it can, and from a shooter when it cannot heal, fights up close",
  );
  const runner = describeStance(stance("defend_and_run"));
  assert.ok(
    runner.startsWith("fights only what attacks it, pursues only at health 16 or more, takes cover or runs below health 12, heals to 20 before fighting again, hides as soon as it is exposed, "),
    runner,
  );
  assert.ok(
    runner.includes("shoots from a distance when it carries a bow and arrows, else fights up close"),
    runner,
  );
  assert.ok(
    runner.endsWith("takes on a mob only when its health is at least 2.5 times what the fight would cost"),
    runner,
  );
  assert.equal(describeStance({ name: "x", combat: { foo: 3 } }), "foo 3");
  assert.equal(describeStance({ name: "x", combat: { terrain: { dig: false } } }), "terrain dig false");
  assert.equal(describeStance({ name: "x", combat: { hide: "never" } }), "never hides");
  assert.equal(describeStance({ name: "x", combat: { melee: false, bow: false, shield: false } }), "no melee, no bow, no shield");
  assert.equal(describeStance({ name: "x", combat: { retreat: false, recover: "never" } }), "never backs off, never stops to heal");
  assert.equal(describeStance({ name: "x", combat: { retreat: true, recover: "when_possible", melee: true } }), "");
});

test("describeStance short form gives engagement, engage_min_health, critical_health and prefer_ranged only", () => {
  assert.equal(
    describeStance(stance("balanced"), { short: true }),
    "goes after hostile mobs near it, pursues only at health 12 or more, takes cover or runs below health 8, fights up close",
  );
});

test("engagementPhrase gives the phrase for the two engagements and null otherwise", () => {
  assert.equal(engagementPhrase("respond_to_threats"), "goes after hostile mobs near it");
  assert.equal(engagementPhrase("defend_only"), "fights only what attacks it");
  assert.equal(engagementPhrase("kite"), null);
  assert.equal(engagementPhrase(3), null);
});

test("wantedCombat merges the stance over the live defaults", () => {
  const wanted = wantedCombat(stance("defend_and_run"), DEFAULTS);
  assert.deepEqual(wanted.unknown, []);
  assert.equal(wanted.invalid, null);
  assert.equal(Object.keys(wanted.combat).length, 22);
  assert.equal(wanted.combat.engagement, "defend_only");
  assert.equal(wanted.combat.engage_min_health, 16);
  assert.equal(wanted.combat.prefer_ranged, true);
  assert.equal(wanted.combat.quarry_wait_ticks, 600);
});

test("a field the defaults lack is listed unknown and left out", () => {
  const wanted = wantedCombat(stance("defend_and_run"), OLDER_DEFAULTS);
  assert.deepEqual(wanted.unknown, ["fight_margin"]);
  assert.equal("fight_margin" in wanted.combat, false);
  assert.equal(wanted.combat.prefer_ranged, true);
});

test("terrain { dig: false } keeps place from the defaults", () => {
  const wanted = wantedCombat({ name: "digless", combat: { terrain: { dig: false } } }, DEFAULTS);
  assert.deepEqual(wanted.combat.terrain, { dig: false, place: true });
});

test("a merged recover_to_health under engage_min_health is invalid; equal is valid", () => {
  const broken = wantedCombat({ name: "eager", combat: { engage_min_health: 19 } }, DEFAULTS);
  assert.ok(broken.invalid?.includes("19") && broken.invalid.includes("18"), String(broken.invalid));
  assert.equal(wantedCombat({ name: "edge", combat: { engage_min_health: 18 } }, DEFAULTS).invalid, null);
  assert.notEqual(wantedCombat({ name: "edge", combat: { engage_min_health: 18.5 } }, DEFAULTS).invalid, null);
});

test("two dotted terrain overrides both land, in either order", () => {
  const both = configuredCombat(DEFAULTS, { "terrain.dig": false, "terrain.place": false });
  assert.deepEqual(both.terrain, { dig: false, place: false });
  const reversed = configuredCombat(DEFAULTS, { "terrain.place": false, "terrain.dig": false });
  assert.deepEqual(reversed.terrain, { dig: false, place: false });
});

test("balanced merges to the live defaults, with nothing unknown or invalid", () => {
  const wanted = wantedCombat(stance("balanced"), DEFAULTS);
  assert.deepEqual(wanted.combat, DEFAULTS);
  assert.deepEqual(wanted.unknown, []);
  assert.equal(wanted.invalid, null);
});

test("configuredCombat lays the overrides over the defaults", () => {
  const configured = configuredCombat(DEFAULTS, { "terrain.dig": false, critical_health: 4 });
  assert.deepEqual(configured.terrain, { dig: false, place: true });
  assert.equal(configured.critical_health, 4);
  assert.equal(configured.engage_min_health, 12);
  assert.equal(DEFAULTS.critical_health, 8);
});
