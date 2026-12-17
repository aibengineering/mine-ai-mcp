// Combat a2 T2 (spike disposition "D3 only"): P4-26 part 2 T1's no-recovery helper also answers the no-candidate
// return (every candidate's fight answered) and a recovery source whose recovery is answered. The 56 run 52 claims
// are the real inputs: `recorded` is the old code's answer, asserted before any changed answer.
import assert from "node:assert/strict";
import test from "node:test";
import { replayCombatDecision } from "./replay.js";
import claims from "./run52-second-arrow-claims.fixture.json" with { type: "json" };

type Entry = (typeof claims)[number];
type Inputs = Record<string, unknown>;

const entry = (name: string): Entry => {
  const found = claims.find((claim) => claim.case === name);
  assert.ok(found, `fixture has ${name}`);
  return found;
};
/** The inputs production emits since P4-26 part 2: the version and the protective permission (`when_recovery_possible` permits it). */
const P426: Inputs = { p426DecisionVersion: 1, protectiveHideAllowed: true };
const selectionWith = (claim: Entry, extra: Inputs, purpose?: unknown) => ({
  ...claim.selection, ...(purpose ? { purpose } : {}), inputs: { ...claim.selection.inputs, ...extra } });
/** Replay a claim with extra inputs and reduce the answer to what the consumer reads. */
function choose(claim: Entry, extra: Inputs, purpose?: unknown) {
  const result = replayCombatDecision(selectionWith(claim, extra, purpose));
  return { kind: result.kind, reason: "reason" in result ? result.reason : undefined };
}
const COVER = { kind: "hide", reason: "cover" };
const UNREACHABLE = { kind: "evade", reason: "unreachable" };
const v1 = { ...P426, a2DecisionVersion: 1 };
const v2 = { ...P426, a2DecisionVersion: 2 };
const claimsOf = (group: string) => claims.filter((claim) => claim.group === group);
/** The in-contact skeleton of a no-candidate claim, as the claim recorded it. */
type Contact = (typeof claims)[number]["selection"]["inputs"]["contacts"][number];
const DARA = entry("r52-Dara-021539");
const shooterContact = (claim: Entry): Contact => claim.selection.inputs.contacts.find((contact) => contact.ranged)!;
const hasShooter = (claim: Entry) => claim.selection.inputs.contacts.some((contact) => contact.ranged);

test("every claim replays to its recorded directive before any a2 field changes it", () => {
  assert.equal(claims.length, 56);
  for (const claim of claims) assert.deepEqual(replayCombatDecision(claim.selection), claim.recorded, claim.case);
});

test("no candidate between critical and engage: a ranged contact covers at v2, a witch and a spider still evade (the old answer)", () => {
  const group = claimsOf("b-no-candidate");
  assert.equal(group.length, 12);
  for (const claim of group) {
    assert.equal(claim.recorded.kind, "evade", `${claim.case} recorded`);
    assert.deepEqual(choose(claim, v1), UNREACHABLE, `${claim.case} at a2 v1 and P4-26 v1 (the P4-26 answer)`);
    assert.deepEqual(choose(claim, v2), hasShooter(claim) ? COVER : UNREACHABLE, claim.case);
  }
  assert.equal(group.filter((claim) => !hasShooter(claim)).map((claim) => claim.case).join(), "r52i-Kenji-172134");
});

test("Brea: health 1.17, recovery available but answered, a shooter observed out of contact: cover at v2, the healing hide while the recovery is unanswered, the old evade at v1", () => {
  const brea = entry("r52t-Brea-143410");
  assert.deepEqual(choose(brea, {}), { kind: "evade", reason: "hurt" }, "recorded");
  assert.deepEqual(choose(brea, v1), { kind: "evade", reason: "hurt" });
  assert.deepEqual(choose(brea, v2), COVER);
  assert.deepEqual(choose(brea, { ...v2, answered: [] }), { kind: "hide", reason: "hurt" });
  assert.ok(brea.selection.inputs.recoveryAvailable && (brea.selection.inputs.answered as string[]).includes("recovery"));
});

test("the hunted quarry of r53-Vex-075825 is part 2 T1's critical branch: cover already at P4-26 v1, with or without a2", () => {
  const vex = entry("r53-Vex-075825");
  assert.deepEqual(choose(vex, {}), { kind: "evade", reason: "hurt" }, "recorded");
  for (const extra of [P426, v1, v2]) assert.deepEqual(choose(vex, extra), COVER);
  assert.ok(vex.selection.inputs.health < vex.selection.inputs.policy.critical_health);
});

test("health boundary: cover below engage_min_health, the old evade at it and above", () => {
  const engage = DARA.selection.inputs.policy.engage_min_health;
  assert.equal(engage, 12);
  assert.deepEqual(choose(DARA, { ...v2, health: engage - 0.01 }), COVER);
  assert.deepEqual(choose(DARA, { ...v2, health: engage }), UNREACHABLE);
  assert.deepEqual(choose(DARA, { ...v2, health: 20 }), UNREACHABLE);
});

test("controls at v2: each leaves the old no-candidate evade", () => {
  const skeleton = shooterContact(DARA);
  const controls: [string, Inputs][] = [
    ["protective permission off", { protectiveHideAllowed: false }],
    ["permission absent", { protectiveHideAllowed: undefined }],
    ["hide answered", { answered: ["hide"] }],
    ["a recovery source with the recovery unanswered (the healing hide's business)", { recoveryAvailable: true }],
    ["a shooter and a melee contact in reach", { contacts: [{ ...skeleton, inReach: true, distance: 2 }] }],
    ["an undefended candidate", { contacts: [{ ...skeleton, relationship: { ...skeleton.relationship, defend: false } }] }],
    ["a2 absent", { a2DecisionVersion: undefined }],
  ];
  for (const [name, extra] of controls) assert.deepEqual(choose(DARA, { ...v2, ...extra }), UNREACHABLE, name);
});

test("a recovery source with its recovery answered is no cover guard on the no-candidate return either (v2); at v1 it is", () => {
  const input = { ...v2, recoveryAvailable: true, answered: ["recovery"] };
  assert.deepEqual(choose(DARA, input), COVER);
  assert.deepEqual(choose(DARA, { ...input, a2DecisionVersion: 1 }), UNREACHABLE);
});

test("the selected-target site reads an answered recovery as no source too (v2 covers, v1 and no a2 evade outmatched)", () => {
  // Health 10 between critical and engage, the fight not answered, margin under fight_margin: the old `outmatched` evade.
  const input = { ...P426, health: 10, answeredFights: [], recoveryAvailable: true, answered: ["recovery"] };
  assert.deepEqual(choose(DARA, { ...input, a2DecisionVersion: 2 }), COVER);
  assert.deepEqual(choose(DARA, { ...input, a2DecisionVersion: 1 }), { kind: "evade", reason: "outmatched" });
  assert.deepEqual(choose(DARA, { ...input, a2DecisionVersion: undefined }), { kind: "evade", reason: "outmatched" });
  assert.deepEqual(choose(DARA, { ...input, a2DecisionVersion: 2, answered: [] }), { kind: "evade", reason: "outmatched" },
    "an unanswered recovery stays the healing hide's business (no hide permitted here: the old withdrawal)");
});

test("a hunted candidate keeps the old return; a hunted and a non-hunted candidate, all answered, evade as before", () => {
  const skeleton = shooterContact(DARA);
  const zombie: Contact = { ...skeleton, id: 9001, name: "zombie", ranged: false, distance: 2,
    utility: { ...skeleton.utility, distance: 2 } };
  const answeredFights = [...DARA.selection.inputs.answeredFights, [9001, 1]];
  const both = { contacts: [skeleton, zombie], answeredFights };
  assert.deepEqual(choose(DARA, { ...v2, ...both }, { kind: "automatic", quarry: ["skeleton"] }), UNREACHABLE);
  assert.deepEqual(choose(DARA, { ...v2, ...both }), COVER, "no quarry: the shooter is out of reach, the zombie is not in reach");
  // Only hunted candidates: the hunt owns giving up (the existing none), never a cover.
  assert.deepEqual(choose(DARA, v2, { kind: "automatic", quarry: ["skeleton"] }), { kind: "none", reason: undefined });
});

test("an answered explosive candidate with a bare hand: the escape keeps the old return, no cover; unanswered it evades explosive", () => {
  const skeleton = shooterContact(DARA);
  const creeper: Contact = { ...skeleton, id: 9002, name: "creeper", ranged: false, distance: 1, inReach: true,
    utility: { ...skeleton.utility, distance: 1, inReach: true } };
  const assessment = DARA.selection.inputs.assessment!;
  const explosive = { ...assessment.contacts[0]!, id: 9002, species: "creeper", inContact: true,
    explosion: { radius: 3, fuseTicks: 30, fuseRemainingTicks: null, damageAtReach: 8 } };
  const withCreeper = { contacts: [skeleton, creeper], assessment: { ...assessment, contacts: [...assessment.contacts, explosive],
    weapon: { ...assessment.weapon, damage: 1 } } };
  // In contact but out of reach, so the helper's shooter-only test passes and the escape is the guard under test.
  const farCreeper = { ...withCreeper, contacts: [skeleton, { ...creeper, inReach: false }] };
  const answeredBoth = [...DARA.selection.inputs.answeredFights, [9002, 1]];
  assert.deepEqual(choose(DARA, { ...v2, ...farCreeper, answeredFights: answeredBoth }), UNREACHABLE);
  assert.deepEqual(choose(DARA, { ...v1, ...farCreeper, answeredFights: answeredBoth }), UNREACHABLE);
  assert.deepEqual(choose(DARA, { ...v2, ...farCreeper }), { kind: "evade", reason: "explosive" });
});

test("v2 needs P4-26 v1: without it every claim answers as at a2 v1", () => {
  for (const claim of claims) {
    assert.deepEqual(choose(claim, { a2DecisionVersion: 2 }), choose(claim, { a2DecisionVersion: 1 }), `${claim.case} v2 without P4-26`);
  }
});

test("of the 56 claims v2 (with P4-26) changes exactly the no-candidate shooters and Brea against v1", () => {
  const changed = claims.filter((claim) => JSON.stringify(choose(claim, v2)) !== JSON.stringify(choose(claim, v1)))
    .map((claim) => claim.case);
  const expected = [...claimsOf("b-no-candidate").filter(hasShooter).map((claim) => claim.case), "r52t-Brea-143410"];
  assert.deepEqual(changed.sort(), expected.sort());
});
