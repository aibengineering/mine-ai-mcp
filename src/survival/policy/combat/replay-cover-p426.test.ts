// P4-26 part 2 T1: literal captures. An old capture (no version) keeps its recorded directive; a version-1 capture
// reads its protective permission, and an absent permission inside version 1 is false.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY } from "./contract.js";
import { replayCombatDecision } from "./replay.js";

const threat = (name: string, id: number, distance: number) => ({ id, name, position: { x: distance, y: 64, z: 0 }, distance });
const contact = (name: string, id: number, distance: number, ranged: boolean, inReach: boolean) => ({
  ...threat(name, id, distance),
  relationship: { avoid: true, defend: true, attention: "on_sight" as const },
  inContact: true, inReach, defendsOnContact: false, ranged,
  utility: { inReach, visible: true, hasHitUs: false, safeDropGround: true, distance },
});

/** Literal legacy capture: health 6, when_exposed, hide allowed, recovery unavailable, one zombie in reach. */
const legacyMelee = {
  purpose: { kind: "automatic" },
  inputs: {
    policy: { ...DEFAULT_COMBAT_POLICY, hide: "when_exposed" }, health: 6, burning: false, hideAllowed: true,
    recoveryAvailable: false, weapon: true, rangedWeapon: false, shield: false, fireball: null, answered: [],
    contacts: [contact("zombie", 8, 1, false, true)],
  },
};
const withInputs = (extra: Record<string, unknown>, contacts = legacyMelee.inputs.contacts) => ({
  ...legacyMelee, inputs: { ...legacyMelee.inputs, contacts, ...extra } });
const shooter = [contact("skeleton", 7, 12, true, false)];
const hideThreats = (name: string, id: number, distance: number) => [threat(name, id, distance)];

test("a literal legacy no-food melee capture keeps its hide/hurt directive", () => {
  assert.deepEqual(replayCombatDecision(legacyMelee),
    { kind: "hide", reason: "hurt", threats: hideThreats("zombie", 8, 1) });
});

test("a version-1 melee capture keeps the same directive (the melee flight D4 is not built)", () => {
  assert.deepEqual(replayCombatDecision(withInputs({ p426DecisionVersion: 1, protectiveHideAllowed: true })),
    { kind: "hide", reason: "hurt", threats: hideThreats("zombie", 8, 1) });
});

test("a version-1 shooter capture covers; the same facts with no version keep the old directive", () => {
  const input = { p426DecisionVersion: 1, protectiveHideAllowed: true, hideAllowed: false, health: 10 };
  assert.deepEqual(replayCombatDecision(withInputs(input, shooter)),
    { kind: "hide", reason: "cover", threats: hideThreats("skeleton", 7, 12) });
  const { p426DecisionVersion: _version, ...noVersion } = input;
  assert.equal(replayCombatDecision(withInputs(noVersion, shooter)).kind, "evade");
});

test("inside version 1 an absent or false protective permission is false", () => {
  for (const extra of [{ p426DecisionVersion: 1 }, { p426DecisionVersion: 1, protectiveHideAllowed: false }])
    assert.equal(replayCombatDecision(withInputs({ ...extra, hideAllowed: false, health: 10 }, shooter)).kind, "evade");
});

test("inside version 1 an absent permission with the healing hide allowed keeps the healing hide", () => {
  assert.deepEqual(replayCombatDecision(withInputs({ p426DecisionVersion: 1, hideAllowed: true, health: 6 }, shooter)),
    { kind: "hide", reason: "hurt", threats: hideThreats("skeleton", 7, 12) });
});

test("a version other than 1 is refused, never upgraded", () => {
  assert.throws(() => replayCombatDecision(withInputs({ p426DecisionVersion: 2 })));
});
