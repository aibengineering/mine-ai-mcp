// Combat evidence preserves current exclusions and replays recordings predating policy fields.
import assert from "node:assert/strict";
import test from "node:test";
import { combatPolicySchema, DEFAULT_COMBAT_POLICY } from "./contract.js";
import { DEFAULT_MINECRAFT_VERSION } from "../../../server/config.js";
import { combatDecisionEvidence, decideCombatResponse, type CombatDecisionFacts } from "./decision.js";
import { decideFightBoundary } from "./fight-boundary.js";
import { decideHostileReflex } from "./reflex-decision.js";
import { legacyAssessment, recordedCombatPolicySchema, replayCombatDecision } from "./replay.js";
import { guardHealthRefusal } from "./health.js";

test("an old incident without the field replays with its own critical_health", () => {
  const old = { engagement: "respond_to_threats", hide: "when_recovery_possible", recover: "when_possible",
    retreat: true, melee: true, bow: true, prefer_ranged: false, shield: true, fight_margin: 1.5,
    terrain: { dig: true, place: true }, engage_min_health: 12, critical_health: 5, recover_to_health: 18,
    protected_wait_ticks: 300, quarry_wait_ticks: 600, enderman_wait_ticks: 300, volley_wait_ticks: 100,
    recovery_timeout_ms: 90_000, evade_timeout_ms: 15_000, evade_safe_range: 36,
    evade_clear_range: 16, evade_cover_range: 8 };
  const policy = recordedCombatPolicySchema.parse(old);
  assert.equal(policy.guard_min_health, null);
  assert.equal(guardHealthRefusal(5, policy), null);
  assert.notEqual(guardHealthRefusal(4.9, policy), null);
  const capture = { inputs: { policy: old, health: 5, burning: false, hideAllowed: false, recoveryAvailable: true,
    weapon: false, rangedWeapon: false, shield: true, contacts: [], fireball: null, answered: [] },
    purpose: { kind: "automatic" } };
  assert.deepEqual(replayCombatDecision(capture), replayCombatDecision({ ...capture,
    inputs: { ...capture.inputs, policy: { ...old, guard_min_health: null } } }));
});

test("old recordings inherit missing evade ranges and new recordings keep their ranges", () => {
  const old = { ...DEFAULT_COMBAT_POLICY, evade_safe_range: 36 };
  Reflect.deleteProperty(old, "evade_clear_range");
  Reflect.deleteProperty(old, "evade_cover_range");
  for (const [input, expected] of [
    [old, [36, 36]], [{ ...old, evade_clear_range: 12, evade_cover_range: 6 }, [12, 6]],
    [{ ...old, evade_clear_range: 12 }, [12, 36]],
  ] as const) {
    const parsed = recordedCombatPolicySchema.parse(input);
    assert.deepEqual([parsed.evade_clear_range, parsed.evade_cover_range], expected);
  }
});

test("recorded policies read an absent prefer_ranged as false, keep explicit values and reject invalid ones", () => {
  const withoutPreference = { ...DEFAULT_COMBAT_POLICY };
  Reflect.deleteProperty(withoutPreference, "prefer_ranged");
  assert.equal(recordedCombatPolicySchema.parse(withoutPreference).prefer_ranged, false);
  for (const value of [true, false]) {
    assert.equal(recordedCombatPolicySchema.parse({ ...withoutPreference, prefer_ranged: value }).prefer_ranged, value);
  }
  for (const value of ["true", 1, null]) {
    assert.throws(() => recordedCombatPolicySchema.parse({ ...withoutPreference, prefer_ranged: value }));
  }
  assert.throws(() => combatPolicySchema.parse(withoutPreference), "the live schema stays strict");
});

test("a pre-field recording replays exactly as the same recording with prefer_ranged false", () => {
  const contact = { id: 7, name: "zombie", position: { x: 2, y: 64, z: 0 }, distance: 2,
    relationship: { avoid: true, defend: true, attention: "on_sight" }, inContact: true, inReach: true,
    defendsOnContact: false, ranged: false,
    utility: { inReach: true, visible: true, hasHitUs: false, safeDropGround: true, distance: 2 } };
  // Literal snapshot of a recording made before prefer_ranged existed: no spread of current defaults.
  const policy = { engagement: "respond_to_threats", hide: "when_recovery_possible", recover: "when_possible",
    retreat: true, melee: true, bow: true, shield: true, fight_margin: 1.5, terrain: { dig: true, place: true },
    engage_min_health: 12, critical_health: 8, recover_to_health: 18, protected_wait_ticks: 300,
    quarry_wait_ticks: 600, enderman_wait_ticks: 300, volley_wait_ticks: 100, recovery_timeout_ms: 90_000,
    evade_timeout_ms: 15_000, evade_safe_range: 36 };
  const inputs = { policy, health: 20, burning: false, hideAllowed: false, recoveryAvailable: true,
    weapon: true, rangedWeapon: false, shield: false, contacts: [contact], fireball: null, answered: [] };
  const replayed = replayCombatDecision({ inputs, purpose: { kind: "automatic" } });
  const explicit = replayCombatDecision({ inputs: { ...inputs, policy: { ...policy, prefer_ranged: false } },
    purpose: { kind: "automatic" } });
  assert.equal(replayed.kind, "fight");
  assert.deepEqual(replayed, explicit);
});

test("old incidents inherit the missing quarry policy default and replay legacy decisions", () => {
  for (const name of ["creeper", "zombie"]) {
    const contact = { id: 7, name, position: { x: 2, y: 64, z: 0 }, distance: 2,
      relationship: { avoid: true, defend: true, attention: "on_sight" }, inContact: true, inReach: true,
      defendsOnContact: false, ranged: false,
      utility: { inReach: true, visible: true, hasHitUs: false, safeDropGround: true, distance: 2 } };
    const policy = { ...DEFAULT_COMBAT_POLICY };
    Reflect.deleteProperty(policy, "fight_margin");
    Reflect.deleteProperty(policy, "quarry_wait_ticks");
    assert.equal(recordedCombatPolicySchema.parse(policy).quarry_wait_ticks, DEFAULT_COMBAT_POLICY.quarry_wait_ticks);
    const threats = [{ id: 7, name, position: contact.position, distance: 2 }];
    const recorded = { inputs: { policy, health: 20, burning: false, hideAllowed: false, recoveryAvailable: true,
      weapon: false, rangedWeapon: false, shield: false, contacts: [contact], fireball: null,
      unreachable: [], answered: [] }, purpose: { kind: "automatic" },
      decision: name === "creeper" ? { kind: "evade", threats, safeRange: 36, reason: "creeper" }
        : { kind: "fight", targetId: 7, threats } };
    assert.deepEqual(replayCombatDecision(recorded), name === "creeper"
      ? { ...recorded.decision, reason: "explosive" } : recorded.decision);
    assert.deepEqual(replayCombatDecision({ ...recorded, inputs: { ...recorded.inputs, weapon: true } }),
      { kind: "fight", targetId: 7, threats });
  }
});

for (const boundary of ["selection", "fight", "reflex"] as const) {
  test(`${boundary} evidence replays a reachable quarry's retained no-damage answer`, () => {
    const contacts: CombatDecisionFacts["contacts"] = [{ id: 7, name: "zombie", position: { x: 2, y: 64, z: 0 }, distance: 2,
      relationship: { avoid: true, defend: true, attention: "on_sight" }, inContact: true, inReach: true,
      defendsOnContact: false, ranged: false,
      utility: { inReach: true, visible: true, hasHitUs: false, safeDropGround: true, distance: 2 } }];
    const facts: CombatDecisionFacts = { policy: DEFAULT_COMBAT_POLICY, contacts,
      assessment: legacyAssessment(contacts, true, DEFAULT_MINECRAFT_VERSION), health: 20, burning: false, hideAllowed: false,
      recoveryAvailable: true, weapon: true, rangedWeapon: false, shield: false, fireball: null,
      answered: new Set(), answeredFights: new Map([[7, 1]]), quarryAnsweredFights: new Set([7]) };
    const purpose = { kind: "contact_defence", targetId: 7 } as const;
    const directive = decideCombatResponse(facts, purpose);
    assert.equal(directive.kind, "evade");
    const selection = combatDecisionEvidence(facts, purpose, directive);
    const protection = { returnable: false, atProtection: false, foodLow: false, foodAvailable: false };
    const reflex = { settling: false, combatOwnsBody: false, entries: [] };
    const [recorded, expected] = boundary === "fight"
      ? [{ boundary: "fight", selection, protection }, decideFightBoundary(facts, purpose, protection)]
      : boundary === "reflex"
        ? [{ selection, ...reflex }, decideHostileReflex({ facts, directive, ...reflex })]
        : [selection, directive];
    assert.deepEqual(replayCombatDecision(JSON.parse(JSON.stringify(recorded))), expected);
  });
}

test("a recorded reach-held stance replays while a record without the key keeps its decision", () => {
  const contacts: CombatDecisionFacts["contacts"] = [{ id: 7, name: "zombie", position: { x: 2, y: 64, z: 0 }, distance: 2,
    relationship: { avoid: true, defend: true, attention: "on_sight" }, inContact: true, inReach: true,
    defendsOnContact: false, ranged: false,
    utility: { inReach: true, visible: true, hasHitUs: false, safeDropGround: true, distance: 2 } }];
  const facts = { policy: DEFAULT_COMBAT_POLICY, contacts,
    assessment: legacyAssessment(contacts, true, DEFAULT_MINECRAFT_VERSION), health: 20, burning: false, hideAllowed: false,
    recoveryAvailable: true, weapon: true, rangedWeapon: false, shield: false, fireball: null,
    answered: new Set<string>(), answeredFights: new Map([[7, 1]]), reachHeldFights: new Set([7]) };
  const purpose = { kind: "contact_defence", targetId: 7 } as const;
  const threats = [{ id: 7, name: "zombie", position: contacts[0]!.position, distance: 2 }];
  const decision = { kind: "evade", threats, safeRange: 36, reason: "unreachable" } as const;
  const recorded = JSON.parse(JSON.stringify(combatDecisionEvidence(facts, purpose, decision)));
  assert.deepEqual(recorded.inputs.reachHeldFights, [7]);
  assert.deepEqual(replayCombatDecision(recorded), decision);
  const old = structuredClone(recorded);
  Reflect.deleteProperty(old.inputs, "reachHeldFights");
  old.decision = { kind: "fight", targetId: 7, threats };
  assert.deepEqual(replayCombatDecision(old), old.decision);
});

test("legacy unreachable receipt fields are optional and ignored", () => {
  const contact = { id: 7, name: "skeleton", position: { x: 6, y: 68, z: 0 }, distance: 7,
    relationship: { avoid: true, defend: true, attention: "on_sight" }, inContact: true, inReach: false,
    defendsOnContact: false, ranged: true,
    utility: { inReach: false, visible: true, hasHitUs: true, safeDropGround: true, distance: 7 } };
  const inputs = { policy: DEFAULT_COMBAT_POLICY, health: 20, burning: false, hideAllowed: false,
    recoveryAvailable: true, weapon: true, rangedWeapon: false, shield: false, contacts: [contact],
    fireball: null, answered: [] };
  for (const legacy of [{}, { unreachable: [7] }]) {
    const result = replayCombatDecision({ inputs: { ...inputs, ...legacy }, purpose: { kind: "automatic" } });
    assert.equal(result.kind, "fight");
  }
});
