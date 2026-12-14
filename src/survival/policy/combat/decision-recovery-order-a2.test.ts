// Healing-hide order and historical combat replay for combat a2.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, itemOf } from "../../../test-support/fake-bot/index.js";
import { observeCombatDecision } from "../../control/combat/observation.js";
import { DEFAULT_COMBAT_POLICY } from "./contract.js";
import { combatDecisionEvidence, decideCombatResponse, type CombatContact, type CombatDecisionFacts } from "./decision.js";
import { replayCombatDecision } from "./replay.js";
import claims from "./run52-second-arrow-claims.fixture.json" with { type: "json" };

const KENJI = "r52k-Kenji-202213";

/** A literal contact isolates decision order from perception and damage estimation. */
function contact(name = "skeleton", ranged = true, id = 7): CombatContact {
  return {
    id, name, position: { x: 10, y: 64, z: 0 }, distance: 10,
    relationship: { avoid: true, defend: true, attention: "on_sight" },
    inContact: true, inReach: false, defendsOnContact: false, ranged,
    utility: { inReach: false, visible: true, hasHitUs: false, safeDropGround: true, distance: 10 },
  };
}

/** Hand-priced, outmatched and hurt, with healing available but no usable shield. */
function healingFacts(): CombatDecisionFacts {
  return {
    policy: { ...DEFAULT_COMBAT_POLICY, engage_min_health: 12, critical_health: 8, fight_margin: 1.5,
      recover: "when_possible", hide: "when_recovery_possible", shield: true },
    health: 10, burning: false, hideAllowed: true, recoveryAvailable: true,
    weapon: false, rangedWeapon: false, shield: false, contacts: [contact()], fireball: null,
    answeredFights: new Map(), answered: new Set(), a2DecisionVersion: 1,
    assessment: {
      bot: { effectiveHealth: 10, armor: 0, toughness: 0 },
      weapon: { item: null, damage: 1, intervalTicks: 10 },
      contacts: [{ id: 7, species: "skeleton", damagePerHit: 3, damageSource: "attribute", unknownMelee: false,
        hitIntervalTicks: 20, health: 20, hitsToKill: 20, ticksToKill: 200, hitsToKillBot: 4,
        explosion: null, inContact: true }],
      ticksToDie: 60, ticksToClear: 200, healthLostToClear: 30, margin: 0.3,
      source: { version: "1.21.4", measured: true },
    },
  };
}

/** Assert the consumer-visible choice without pinning the threat serialization. */
function assertChoice(facts: CombatDecisionFacts, kind: "hide" | "evade", reason: string, quarry?: string[]) {
  const result = decideCombatResponse(facts, { kind: "automatic", ...(quarry ? { quarry } : {}) });
  assert.equal(result.kind, kind);
  assert.equal("reason" in result && result.reason, reason);
}

for (const [name, ranged] of [["skeleton", true], ["enderman", false]] as const) {
  test(`a hurt bot hides from an outmatched ${name} only with a2 v1`, () => {
    const facts = { ...healingFacts(), contacts: [contact(name, ranged)] };
    const { a2DecisionVersion: _version, ...old } = facts;
    assertChoice(old, "evade", "outmatched");
    assertChoice(facts, "hide", "hurt");
  });
}

const base = healingFacts();
const ranged = base.contacts[0]!;
const controls: { name: string; facts: CombatDecisionFacts }[] = [
  { name: "ranged without recovery even when exposure permits hiding", facts: { ...base,
    recoveryAvailable: false, policy: { ...base.policy, hide: "when_exposed" } } },
  { name: "Enderman without recovery even when exposure permits hiding", facts: { ...base,
    contacts: [contact("enderman", false)], recoveryAvailable: false, policy: { ...base.policy, hide: "when_exposed" } } },
  { name: "answered recovery", facts: { ...base, answered: new Set(["recovery"]) } },
  { name: "answered hide", facts: { ...base, answered: new Set(["hide"]) } },
  { name: "hide unavailable", facts: { ...base, hideAllowed: false } },
  { name: "mixed melee contact", facts: { ...base, contacts: [ranged, contact("zombie", false, 8)] } },
  { name: "ranged contact in reach", facts: { ...base, contacts: [{ ...ranged, inReach: true }] } },
  { name: "usable shield", facts: { ...base, shield: true } },
  { name: "at engage health", facts: { ...base, health: 12 } },
  { name: "above engage health", facts: { ...base, health: 13 } },
  { name: "Enderman not in contact beside a non-ranged contact", facts: { ...base,
    contacts: [{ ...contact("enderman", false), inContact: false }, contact("zombie", false, 8)] } },
];
for (const { name, facts } of controls) {
  test(`${name} retains the outmatched evade in a2 v1`, () => {
    assertChoice(facts, "evade", "outmatched");
  });
}

test("quarry, explosive escape and critical healing keep their earlier decisions", () => {
  assertChoice(base, "hide", "hurt", ["skeleton"]);
  const explosive = { ...base.assessment.contacts[0]!, species: "creeper",
    explosion: { radius: 3, fuseTicks: 30, fuseRemainingTicks: null, damageAtReach: 16.75 } };
  assertChoice({ ...base, contacts: [contact("creeper", false)],
    assessment: { ...base.assessment, contacts: [explosive] } }, "evade", "explosive");
  assertChoice({ ...base, health: 6 }, "hide", "hurt");
});

test("the critical-health boundary, burning and shield permission retain healing eligibility in a2", () => {
  assertChoice({ ...base, health: 8 }, "hide", "hurt");
  assertChoice({ ...base, shield: true, burning: true }, "hide", "hurt");
  assertChoice({ ...base, shield: true, policy: { ...base.policy, shield: false } }, "hide", "hurt");
});

test("all 56 claims keep their captured order; a2 v1 changes only Kenji to hide/hurt", () => {
  assert.equal(claims.length, 56);
  for (const entry of claims) {
    assert.deepEqual(replayCombatDecision(entry.selection), entry.recorded, `${entry.case}: captured order`);
    if (entry.case === KENJI) {
      assert.equal(entry.recorded.kind, "evade");
      assert.equal(entry.recorded.reason, "outmatched");
    }
    const selection = { ...entry.selection, inputs: { ...entry.selection.inputs, a2DecisionVersion: 1 } };
    const expected = entry.case === KENJI
      ? { kind: "hide", threats: entry.recorded.threats, reason: "hurt" }
      : entry.recorded;
    assert.deepEqual(replayCombatDecision(selection), expected, `${entry.case}: a2 v1`);
  }
});

test("live observation and its serialized evidence select the healing order", () => {
  // A cap block: the hide's shell closes, the test's subject is the order (P4-26 part 3).
  const { bot } = createFakeBot({ health: 10, carried: { cobblestone: 1 }, entities: {
    7: { name: "skeleton", position: new Vec3(5.5, 64, 0.5) },
  } });
  bot.entities[7]!.setEquipment(0, itemOf(bot.registry, "bow"));
  const facts = observeCombatDecision(bot);
  const result = decideCombatResponse(facts, { kind: "automatic" });
  assert.equal(result.kind, "hide");
  assert.equal("reason" in result && result.reason, "hurt");
  const evidence = JSON.parse(JSON.stringify(combatDecisionEvidence(facts, { kind: "automatic" }, result)));
  assert.deepEqual(replayCombatDecision(evidence), result);
});

test("a P4-26 v1 capture without a2 keeps Kenji's recorded order", () => {
  const entry = claims.find((entry) => entry.case === KENJI)!;
  const selection = { ...entry.selection, inputs: { ...entry.selection.inputs, p426DecisionVersion: 1 } };
  assert.deepEqual(replayCombatDecision(selection), entry.recorded);
});
