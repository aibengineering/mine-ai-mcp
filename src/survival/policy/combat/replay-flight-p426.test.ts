// P4-26 part 2 T5: literal captures of the second flight. An old capture (no version) keeps contact defence; a version-1
// capture reads the answered first-flight kind, and an absent answer inside version 1 is null.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY } from "./contract.js";
import { replayCombatDecision } from "./replay.js";

const zombie = {
  id: 8, name: "zombie", position: { x: 1, y: 64, z: 0 }, distance: 1,
  relationship: { avoid: true, defend: true, attention: "on_sight" as const },
  inContact: true, inReach: true, defendsOnContact: false, ranged: false,
  utility: { inReach: true, visible: true, hasHitUs: false, safeDropGround: true, distance: 1 },
};
const threats = [{ id: 8, name: "zombie", position: { x: 1, y: 64, z: 0 }, distance: 1 }];

/** A literal capture: health 10 (under engage_min_health 12, over critical 8), a zombie in reach, the first flight answered. */
const capture = (extra: Record<string, unknown> = {}) => ({
  purpose: { kind: "automatic" },
  inputs: {
    policy: DEFAULT_COMBAT_POLICY, health: 10, burning: false, hideAllowed: false, recoveryAvailable: false, weapon: true,
    rangedWeapon: false, shield: false, fireball: null, answered: ["evade"], contacts: [zombie], ...extra,
  },
});
const SECOND = { kind: "evade", reason: "second_flight", safeRange: DEFAULT_COMBAT_POLICY.evade_safe_range, threats };
const DEFENCE = { kind: "fight", targetId: 8, threats };

test("an old capture with an answered first flight keeps contact defence, whatever answeredEvade says", () => {
  assert.deepEqual(replayCombatDecision(capture()), DEFENCE);
  assert.deepEqual(replayCombatDecision(capture({ answeredEvade: "flight_ran_out" })), DEFENCE);
});

test("a version-1 capture whose first flight ran out takes the second flight", () => {
  assert.deepEqual(replayCombatDecision(capture({ p426DecisionVersion: 1, answeredEvade: "flight_ran_out" })), SECOND);
});

test("inside version 1 an absent or null answeredEvade is null: contact defence", () => {
  assert.deepEqual(replayCombatDecision(capture({ p426DecisionVersion: 1 })), DEFENCE);
  assert.deepEqual(replayCombatDecision(capture({ p426DecisionVersion: 1, answeredEvade: null })), DEFENCE);
});

test("a recorded receipt round-trips: the replayed decision of a captured second flight is the recorded one", () => {
  const recorded = { selection: capture({ p426DecisionVersion: 1, answeredEvade: "flight_ran_out" }),
    settling: false, combatOwnsBody: false, activeCombatTargetId: null, entries: [{ response: "evade", entry: 3 }] };
  const replayed = replayCombatDecision(recorded) as { kind: string; response?: { reason?: string } };
  assert.equal(replayed.kind, "respond");
  assert.equal(replayed.response?.reason, "second_flight");
});

test("a non-string answeredEvade is refused by the schema", () => {
  assert.throws(() => replayCombatDecision(capture({ p426DecisionVersion: 1, answeredEvade: 3 })));
});
