// Combat a3 Task 3: literal captures of a spent ranged evade. A capture with no a3 field, or a3 version 1, keeps the old
// constrained decision; a version-2 capture selects the cover or the second flight. Expected values are written out,
// never derived by calling the changed function.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY } from "./contract.js";
import { replayCombatDecision } from "./replay.js";

const contactBase = {
  relationship: { avoid: true, defend: true, attention: "on_sight" as const },
  inContact: true, inReach: false, defendsOnContact: false, ranged: true,
  utility: { inReach: false, visible: true, hasHitUs: false, safeDropGround: true, distance: 12 },
};
const skeleton = { ...contactBase, id: 7, name: "skeleton", position: { x: 12, y: 64, z: 0 }, distance: 12 };
const zombie = { ...contactBase, id: 8, name: "zombie", position: { x: 4, y: 64, z: 0 }, distance: 4, ranged: false,
  relationship: { avoid: true, defend: false, attention: "on_sight" as const },
  utility: { ...contactBase.utility, distance: 4 } };
const skeletonThreat = { id: 7, name: "skeleton", position: { x: 12, y: 64, z: 0 }, distance: 12 };

/** Ivan-shaped: health 5 under critical 8, no recovery, a shooter out of reach, the first flight answered flight_ran_out. */
const capture = (extra: Record<string, unknown> = {}) => ({
  purpose: { kind: "automatic" },
  inputs: {
    policy: DEFAULT_COMBAT_POLICY, health: 5, burning: false, hideAllowed: false, recoveryAvailable: false, weapon: true,
    rangedWeapon: false, shield: false, fireball: null, answered: ["evade"], contacts: [skeleton],
    a2DecisionVersion: 2, p426DecisionVersion: 1, answeredEvade: "flight_ran_out", ...extra,
  },
});
const SECOND = { kind: "evade", reason: "second_flight", safeRange: DEFAULT_COMBAT_POLICY.evade_safe_range, threats: [skeletonThreat] };
const CONSTRAINED = { kind: "constrained",
  reason: "[COMBAT_CONSTRAINED] No permitted response can progress. Retreat answered; no authorized immediate defence." };

test("a version-2 capture with no cover permitted takes the second flight; no a3 field or version 1 stays constrained", () => {
  assert.deepEqual(replayCombatDecision(capture({ a3DecisionVersion: 2, protectiveHideAllowed: false })), SECOND);
  assert.deepEqual(replayCombatDecision(capture({ protectiveHideAllowed: false })), CONSTRAINED);
  assert.deepEqual(replayCombatDecision(capture({ a3DecisionVersion: 1, protectiveHideAllowed: false })), CONSTRAINED);
});

test("a version-2 capture whose cover is permitted keeps the D3 cover; the old version-1 capture does too", () => {
  const cover = { kind: "hide", reason: "cover", threats: [skeletonThreat] };
  assert.deepEqual(replayCombatDecision(capture({ a3DecisionVersion: 2, protectiveHideAllowed: true })), cover);
  assert.deepEqual(replayCombatDecision(capture({ a3DecisionVersion: 1, protectiveHideAllowed: true })), cover);
});

test("a version-2 capture with no candidate left and cover permitted takes cover in the spent flight; version 1 is constrained", () => {
  const mixed = (extra: Record<string, unknown>) => capture({ health: 10, contacts: [zombie, skeleton],
    answeredFights: [[8, 3], [7, 4]], protectiveHideAllowed: true, ...extra });
  const threats = [{ id: 8, name: "zombie", position: { x: 4, y: 64, z: 0 }, distance: 4 }, skeletonThreat];
  assert.deepEqual(replayCombatDecision(mixed({ a3DecisionVersion: 2 })), { kind: "hide", reason: "cover", threats });
  assert.deepEqual(replayCombatDecision(mixed({ a3DecisionVersion: 1 })), CONSTRAINED);
  assert.deepEqual(replayCombatDecision(mixed({})), CONSTRAINED);
});

test("a spent second flight at its endpoint stays constrained under version 2, with or without the first-flight answer", () => {
  const spent = { a3DecisionVersion: 2, protectiveHideAllowed: false, answered: ["evade_second"], answeredEvade: null };
  assert.deepEqual(replayCombatDecision(capture(spent)), CONSTRAINED);
  assert.deepEqual(replayCombatDecision(capture({ ...spent, answered: ["evade", "evade_second"], answeredEvade: "flight_ran_out" })), CONSTRAINED);
});

test("a recorded receipt of the second flight round-trips through the hostile reflex as a respond", () => {
  const recorded = { selection: capture({ a3DecisionVersion: 2, protectiveHideAllowed: false }),
    settling: false, combatOwnsBody: false, activeCombatTargetId: null, entries: [{ response: "evade", entry: 3 }] };
  const replayed = replayCombatDecision(recorded) as { kind: string; response?: { reason?: string } };
  assert.equal(replayed.kind, "respond");
  assert.equal(replayed.response?.reason, "second_flight");
});

// A legacy outer record (an ordinary evade entry only) keeps its entry: `decision-spent-ranged-a3.test.ts`, the evidence case.
test("the outer stand-down names the second entry and no first entry", () => {
  const replayed = replayCombatDecision({
    selection: capture({ a3DecisionVersion: 2, protectiveHideAllowed: false, answered: ["evade_second"], answeredEvade: null }),
    settling: false, combatOwnsBody: false, activeCombatTargetId: null, entries: [{ response: "evade_second", entry: 11 }] }) as
    { kind: string; candidates?: { response: string; excluded: unknown }[] };
  assert.equal(replayed.kind, "stand_down");
  assert.deepEqual(replayed.candidates?.find(({ response }) => response === "evade")?.excluded, { kind: "answered", entry: 11 });
});

test("version 3 or a non-literal a3 version is refused by the schema", () => {
  assert.throws(() => replayCombatDecision(capture({ a3DecisionVersion: 3 })));
  assert.throws(() => replayCombatDecision(capture({ a3DecisionVersion: "2" })));
});
