// Combat a3 Task 3 (pure decision): a spent ranged evade takes cover or its one second flight before stand-down.
// Version a3v2 only; the pure decision reads no clock, so each case runs once. Every contact is a hand-priced literal.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "./contract.js";
import {
  combatDecisionEvidence, combatResponseExclusions, decideCombatResponse, type CombatContact, type CombatDecisionFacts,
  type CombatPurpose,
} from "./decision.js";
import { choice, contact, type Choice } from "./decision-fixture-a3.test.js";

const ENGAGE = 12;
const CRITICAL = 8;

/** A shooter 12 blocks off: aimed at us (in contact by its draw), out of reach, authorized to defend against. */
const skeleton = (over: Partial<CombatContact> = {}) => contact("skeleton", 7, {
  distance: 12, inReach: false, ranged: true, position: { x: 12, y: 64, z: 0 }, ...over });
const zombie = (over: Partial<CombatContact> = {}) => contact("zombie", 8, over);

/** Ivan-shaped: below critical health, no recovery, the first flight answered by the spent clock, D3's protective cover permitted. */
function facts(over: Omit<Partial<CombatDecisionFacts>, "policy"> & { policy?: Partial<CombatPolicy> } = {}): CombatDecisionFacts {
  const { policy = {}, ...rest } = over;
  const contacts = rest.contacts ?? [skeleton()];
  return {
    policy: { ...DEFAULT_COMBAT_POLICY, engage_min_health: ENGAGE, critical_health: CRITICAL, fight_margin: 1.5, bow: false, ...policy },
    health: 5, burning: false, hideAllowed: false, protectiveHideAllowed: true, recoveryAvailable: false,
    weapon: true, rangedWeapon: false, shield: false, contacts, fireball: null,
    answeredFights: new Map(), a2DecisionVersion: 2, a3DecisionVersion: 2, p426DecisionVersion: 1,
    answered: new Set(["evade"]), answeredEvade: "flight_ran_out",
    assessment: {
      bot: { effectiveHealth: 5, armor: 0, toughness: 0 },
      weapon: { item: "iron_sword", damage: 6, intervalTicks: 12 },
      contacts: contacts.map((entry) => ({ id: entry.id, species: entry.name, damagePerHit: 3, damageSource: "attribute" as const,
        unknownMelee: false, hitIntervalTicks: 20, health: 20, hitsToKill: 4, ticksToKill: 48, hitsToKillBot: 5,
        explosion: null, inContact: entry.inContact })),
      ticksToDie: 100, ticksToClear: 48, healthLostToClear: 12, margin: 0.5,
      source: { version: "1.21.4", measured: true },
    },
    ...rest,
  };
}

const automatic: CombatPurpose = { kind: "automatic" };
const SECOND: Choice = { kind: "evade", reason: "second_flight" };
const COVER: Choice = { kind: "hide", reason: "cover" };
const CONSTRAINED: Choice = { kind: "constrained" };
const FIGHT: Choice = { kind: "fight" };

/**
 * The cover case a bare shooter never needs `withdraw` for (a hurt bot below critical health takes cover before any
 * flight): the zombie that does not defend has its fight answered out of reach, so no candidate is left and the
 * helper's own eligibility (every candidate defended) is not met; the spent flight must still find cover.
 */
const mixed = (over: Parameters<typeof facts>[0] = {}) => facts({
  health: 10, contacts: [zombie({ inReach: false, distance: 4, relationship: { avoid: true, defend: false, attention: "on_sight" } }), skeleton()],
  answeredFights: new Map([[8, 3], [7, 4]]), ...over });

test("cover: a spent first flight, a shooter out of reach and no healing source close in on cover", () => {
  assert.deepEqual(choice(mixed()), COVER);
  assert.deepEqual(choice(mixed({ a2DecisionVersion: 2, answered: new Set(["evade", "recovery"]), recoveryAvailable: true })), COVER,
    "an answered recovery is no healing source (a2v2)");
});

test("second flight: no cover permitted, the spent first flight and a defended shooter out of reach flee once more", () => {
  const input = facts();
  assert.deepEqual(decideCombatResponse({ ...input, protectiveHideAllowed: false }, automatic), {
    kind: "evade", reason: "second_flight", safeRange: DEFAULT_COMBAT_POLICY.evade_safe_range,
    threats: [{ id: 7, name: "skeleton", position: { x: 12, y: 64, z: 0 }, distance: 12 }] });
  assert.deepEqual(choice(facts({ protectiveHideAllowed: false })), SECOND, "below critical, hide not permitted");
  assert.deepEqual(choice(facts({ answered: new Set(["evade", "hide"]) })), SECOND, "cover answered");
  assert.deepEqual(choice(mixed({ protectiveHideAllowed: false })), SECOND, "no candidate left, cover not permitted");
  assert.deepEqual(choice(facts({ health: 10, protectiveHideAllowed: false })), SECOND, "between critical and engage health");
  assert.deepEqual(choice(facts({ health: 5, hideAllowed: false, protectiveHideAllowed: false, answered: new Set(["evade", "recovery"]), recoveryAvailable: true })),
    SECOND, "answered recovery with a2v2");
});

test("the second flight takes a ranged contact the P4-26 melee second flight refused", () => {
  // Same shape as the P4-26 control "a ranged contact among the contacts is contact defence": that is a3 absent or 1.
  const input = facts({ protectiveHideAllowed: false, contacts: [zombie({ inReach: false, distance: 4 }), skeleton()] });
  assert.deepEqual(choice(input), SECOND);
  assert.deepEqual(choice({ ...input, a3DecisionVersion: 1 }), CONSTRAINED);
});

test("version absent or 1 keeps the constrained decision and the P4-26 order", () => {
  for (const version of [undefined, 1] as const)
    assert.deepEqual(choice({ ...facts({ protectiveHideAllowed: false }), a3DecisionVersion: version }), CONSTRAINED, String(version));
  for (const version of [undefined, 1] as const)
    assert.deepEqual(choice({ ...mixed(), a3DecisionVersion: version }), CONSTRAINED, `cover arm ${version}`);
  assert.deepEqual(choice({ ...facts({ protectiveHideAllowed: false }), p426DecisionVersion: undefined }), CONSTRAINED);
});

test("a spent second flight at its endpoint is never a third flight and never cover", () => {
  // Endpoint B: the second flight is answered there, no first-flight answer exists at B.
  const atB = facts({ protectiveHideAllowed: false, answered: new Set(["evade_second"]), answeredEvade: null });
  assert.deepEqual(choice(atB), CONSTRAINED);
  assert.deepEqual(choice(mixed({ answered: new Set(["evade", "evade_second"]) })), CONSTRAINED);
  // With both answered and a contact in reach the old contact defence is kept.
  assert.deepEqual(choice(facts({ answered: new Set(["evade", "evade_second"]), contacts: [zombie(), skeleton()] })), FIGHT);
});

test("controls: hide never, retreat false and the other failure kinds add no flight", () => {
  assert.deepEqual(choice(facts({ protectiveHideAllowed: false, policy: { hide: "never" } })), SECOND,
    "hide never is no cover: it is only the flight, which retreat still permits");
  assert.deepEqual(choice(facts({ protectiveHideAllowed: false, policy: { retreat: false } })), CONSTRAINED, "retreat false is no flight");
  assert.deepEqual(choice(mixed({ policy: { retreat: false } })), COVER, "retreat false does not close cover");
  for (const kind of ["exhausted", "failed", "reflex_limit", "flight_wall_expired", "second_flight_spent"])
    assert.deepEqual(choice(facts({ protectiveHideAllowed: false, answeredEvade: kind })), CONSTRAINED, kind);
  assert.deepEqual(choice(facts({ protectiveHideAllowed: false, answeredEvade: null })), CONSTRAINED, "the first flight answered by no record");
  assert.deepEqual(choice(facts({ protectiveHideAllowed: false, answered: new Set() })), { kind: "evade", reason: "hurt" },
    "unanswered first flight: the ordinary first flight, unchanged");
});

test("controls: a shooter the policy does not authorize us to defend against gets no flight", () => {
  const unauthorized = skeleton({ relationship: { avoid: true, defend: false, attention: "on_sight" } });
  assert.deepEqual(choice(facts({ protectiveHideAllowed: false, contacts: [unauthorized] })), CONSTRAINED);
});

test("controls: no ranged contact keeps P4-26's approved second flight and the old defence", () => {
  const melee = facts({ protectiveHideAllowed: false, health: 10, contacts: [zombie()] });
  assert.deepEqual(choice(melee), SECOND, "a zombie, margin under fight_margin: P4-26's own second flight");
  assert.deepEqual(choice({ ...melee, a3DecisionVersion: 1 }), SECOND, "unchanged by the a3 version");
  assert.deepEqual(choice({ ...melee, answered: new Set(["evade", "evade_second"]) }), FIGHT);
});

test("controls: a defence that can fight keeps the fight rather than adding a flight", () => {
  // In reach: contact defence is available, so the spent flight is not repeated.
  assert.deepEqual(choice(facts({ protectiveHideAllowed: false, health: 10, contacts: [zombie(), skeleton()] })), FIGHT);
  // Shield defence of a shooter in contact is permitted: the fight is kept (no new flight, no new cover).
  const shield = facts({ protectiveHideAllowed: false, shield: true, policy: { shield: true } });
  assert.deepEqual(choice(shield), FIGHT);
});

test("controls: an explosive escape keeps its precedence over cover and the second flight", () => {
  // Creeper in contact but out of reach, so the guard is the only thing between the spent flight and cover: with the
  // shooter alone it would close in on cover, with the creeper's clearance owed it keeps the old stand-down.
  const creeper = contact("creeper", 9, { distance: 4, inReach: false });
  const base = facts({ protectiveHideAllowed: true, health: 10, contacts: [creeper, skeleton()] });
  const explosive = { ...base,
    assessment: { ...base.assessment, weapon: { item: null, damage: 1, intervalTicks: 12 },
      contacts: base.assessment.contacts.map((entry) => entry.id === 9
        ? { ...entry, explosion: { radius: 3, fuseTicks: 30, fuseRemainingTicks: null, damageAtReach: 20 } } : entry) } };
  assert.deepEqual(choice(explosive), CONSTRAINED);
  const shooterAlone = facts({ protectiveHideAllowed: true, health: 10, contacts: [creeper, skeleton()] });
  assert.deepEqual(choice(shooterAlone), COVER, "the same contacts with no explosion priced take cover");
});

test("controls: a healthy bot and a hunted quarry never take the cover helper", () => {
  const healthy = facts({ health: 20, protectiveHideAllowed: true, contacts: [zombie({ inReach: false, distance: 4 }), skeleton()] });
  assert.deepEqual(choice(healthy), SECOND, "a healthy bot flees once more, it never takes cover");
  const hunted = mixed();
  assert.deepEqual(choice(hunted, { kind: "automatic", quarry: ["skeleton"] }), SECOND, "the quarry is the request's objective: no cover");
});

test("controls: every requested purpose keeps its constrained withdrawal", () => {
  const input = facts({ protectiveHideAllowed: false });
  assert.deepEqual(choice(input, { kind: "handoff" }), CONSTRAINED);
  const fightAnswered = { ...input, answered: new Set(["evade", "fight"]) };
  assert.deepEqual(choice(fightAnswered, { kind: "pursuit", targetId: 8, minimumHealth: 4 }), CONSTRAINED);
  assert.deepEqual(choice(fightAnswered, { kind: "contact_defence", targetId: 8 }), CONSTRAINED);
});

test("evidence carries the version and the answered second scope as the evade exclusion", () => {
  const input = facts({ protectiveHideAllowed: false, answered: new Set(["evade_second"]), answeredEvade: null });
  const directive = decideCombatResponse(input, automatic);
  const evidence = combatDecisionEvidence(input, automatic, directive) as { inputs: { a3DecisionVersion: unknown } };
  assert.equal(evidence.inputs.a3DecisionVersion, 2);
  const evade = (entries: ReadonlyMap<string, number>) => combatResponseExclusions(input, "constrained", entries).find(({ response }) => response === "evade")?.excluded;
  assert.deepEqual(evade(new Map([["evade_second", 11]])), { kind: "answered", entry: 11 },
    "the spent second flight is the evade exclusion when no ordinary evade entry exists");
  assert.deepEqual(evade(new Map([["evade", 5], ["evade_second", 11]])), { kind: "answered", entry: 11 },
    "the second entry is what vetoed withdrawal: it wins");
  assert.deepEqual(evade(new Map([["evade", 5]])), { kind: "answered", entry: 5 }, "legacy entries are unchanged");
  assert.deepEqual(evade(new Map()), { kind: "infeasible_now", premise: "constrained" });
});
