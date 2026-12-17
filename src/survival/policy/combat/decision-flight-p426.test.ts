// P4-26 part 2 T5 (D5 b): a first flight that ran out of clock or route gets one more flight before contact defence.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "./contract.js";
import {
  combatDecisionEvidence, decideCombatResponse, type CombatContact, type CombatDecisionFacts, type CombatPurpose,
} from "./decision.js";

const FIGHT_MARGIN = 1.5;
const ENGAGE = 12;

function contact(name: string, id: number, over: Partial<CombatContact> = {}): CombatContact {
  return {
    id, name, position: { x: 1, y: 64, z: 0 }, distance: 1,
    relationship: { avoid: true, defend: true, attention: "on_sight" },
    inContact: true, inReach: true, defendsOnContact: false, ranged: false,
    utility: { inReach: true, visible: true, hasHitUs: false, safeDropGround: true, distance: 1 }, ...over,
  };
}
const zombie = (over: Partial<CombatContact> = {}) => contact("zombie", 8, over);
const skeleton = () => contact("skeleton", 7, { distance: 12, inReach: false, ranged: true, position: { x: 12, y: 64, z: 0 } });

/** A hand-priced zombie fight the bot would lose (margin 0.5 under fight_margin 1.5); no shelter, evade answered by a spent clock. */
function facts(over: Omit<Partial<CombatDecisionFacts>, "policy"> & { policy?: Partial<CombatPolicy>; margin?: number | null } = {}): CombatDecisionFacts {
  const { policy = {}, margin = 0.5, ...rest } = over;
  const contacts = rest.contacts ?? [zombie()];
  return {
    policy: { ...DEFAULT_COMBAT_POLICY, engage_min_health: ENGAGE, critical_health: 8, fight_margin: FIGHT_MARGIN, bow: false, ...policy },
    health: 15, burning: false, hideAllowed: false, protectiveHideAllowed: false, recoveryAvailable: false,
    weapon: true, rangedWeapon: false, shield: false, contacts, fireball: null,
    answeredFights: new Map(), a2DecisionVersion: 2, a3DecisionVersion: 1, p426DecisionVersion: 1,
    answered: new Set(["evade"]), answeredEvade: "flight_ran_out",
    assessment: {
      bot: { effectiveHealth: 15, armor: 0, toughness: 0 },
      weapon: { item: "iron_sword", damage: 6, intervalTicks: 12 },
      contacts: contacts.map((entry) => ({ id: entry.id, species: entry.name, damagePerHit: 3, damageSource: "attribute" as const,
        unknownMelee: false, hitIntervalTicks: 20, health: 20, hitsToKill: 4, ticksToKill: 48, hitsToKillBot: 5,
        explosion: null, inContact: entry.inContact })),
      ticksToDie: 100, ticksToClear: 48, healthLostToClear: 12, margin,
      source: { version: "1.21.4", measured: true },
    },
    ...rest,
  };
}

type Choice = { kind: string; reason?: string };
const automatic: CombatPurpose = { kind: "automatic" };
function choice(input: CombatDecisionFacts, purpose: CombatPurpose = automatic): Choice {
  const result = decideCombatResponse(input, purpose);
  return "reason" in result && result.kind !== "constrained" ? { kind: result.kind, reason: result.reason } : { kind: result.kind };
}
const SECOND: Choice = { kind: "evade", reason: "second_flight" };
const DEFENCE: Choice = { kind: "fight" };

test("a flight that ran out of clock, a zombie in reach and a margin under fight_margin flee once more: second_flight", () => {
  const input = facts();
  assert.deepEqual(decideCombatResponse(input, automatic), { kind: "evade", reason: "second_flight",
    safeRange: DEFAULT_COMBAT_POLICY.evade_safe_range, threats: [{ id: 8, name: "zombie", position: { x: 1, y: 64, z: 0 }, distance: 1 }] });
  // An unknown margin never withdraws as outmatched; the hurt withdrawal (health under engage_min_health) does; below critical too.
  assert.deepEqual(choice(facts({ margin: null, health: 10 })), SECOND);
  assert.deepEqual(choice(facts({ health: 6 })), SECOND);
  // The evidence of the decision carries the retained first-flight kind and the version that reads it.
  const evidence = combatDecisionEvidence(input, automatic, decideCombatResponse(input, automatic)) as
    { inputs: { answeredEvade: unknown; p426DecisionVersion: unknown } };
  assert.equal(evidence.inputs.answeredEvade, "flight_ran_out");
  assert.equal(evidence.inputs.p426DecisionVersion, 1);
});

test("an answered second flight is contact defence, whatever the first flight's answer", () => {
  assert.deepEqual(choice(facts({ answered: new Set(["evade", "evade_second"]) })), DEFENCE);
  // Second endpoint with no first-flight answer: no new flight either.
  assert.deepEqual(choice(facts({ answered: new Set(["evade_second"]), answeredEvade: null })), DEFENCE);
});

test("a first flight that was stopped (exhausted, failed) or whose wall ran out goes to contact defence", () => {
  for (const kind of ["exhausted", "failed", "flight_wall_expired", "second_flight_spent"])
    assert.deepEqual(choice(facts({ answeredEvade: kind })), DEFENCE, kind);
});

test("margin at or above fight_margin is contact defence, just under is the second flight", () => {
  const hurtWithMargin = (margin: number) => facts({ health: 10, margin });
  assert.deepEqual(choice(hurtWithMargin(FIGHT_MARGIN)), DEFENCE);
  assert.deepEqual(choice(hurtWithMargin(FIGHT_MARGIN + 0.5)), DEFENCE);
  assert.deepEqual(choice(hurtWithMargin(FIGHT_MARGIN - 0.01)), SECOND);
});

test("a ranged contact among the contacts is contact defence", () => {
  assert.deepEqual(choice(facts({ contacts: [zombie(), skeleton()] })), DEFENCE);
});

test("retreat prohibited leaves the decision unchanged: contact defence", () => {
  assert.deepEqual(choice(facts({ policy: { retreat: false } })), DEFENCE);
});

// The old order (no P4-26 version, or an absent or null `answeredEvade`) is asserted with literal captures in `replay-flight-p426.test.ts`.
test("a requested purpose never takes the second flight: its spent withdrawal stays constrained", () => {
  const input = facts({ answered: new Set(["evade", "fight"]) });
  assert.deepEqual(choice(input, { kind: "pursuit", targetId: 8, minimumHealth: 4 }), { kind: "constrained" });
  assert.deepEqual(choice(input, { kind: "contact_defence", targetId: 8 }), { kind: "constrained" });
  assert.deepEqual(choice(facts({ recoveryAvailable: true }), { kind: "recovery", targetId: null }), { kind: "constrained" });
  assert.deepEqual(choice(facts(), { kind: "handoff" }), { kind: "constrained" });
});
