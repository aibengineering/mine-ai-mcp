// Combat a2 T5 (T4's arms: R and M both went, spike D3 passed): at `a2DecisionVersion` 3 the no-recovery helper's cover
// class also holds a shooter in reach (every contact in reach a shooter: arm R) and a melee contact in reach beside a
// shooter in contact (arm M); a hurt bot with a recovery source takes the healing hide past a shooter in reach. The 56
// run 52 claims are the real inputs: `recorded` (the old code's answer) is asserted before any changed answer.
import assert from "node:assert/strict";
import test from "node:test";
import { replayCombatDecision } from "./replay.js";
import claims from "./run52-second-arrow-claims.fixture.json" with { type: "json" };

type Entry = (typeof claims)[number];
type Inputs = Record<string, unknown>;
type Contact = Entry["selection"]["inputs"]["contacts"][number];

const byCase = new Map<string, Entry>(claims.map((claim) => [claim.case, claim]));
const entry = (name: string): Entry => byCase.get(name) ?? assert.fail(`fixture lacks ${name}`);
/** The inputs production emits since P4-26 part 2: the version and the protective permission. */
const P426: Inputs = { p426DecisionVersion: 1, protectiveHideAllowed: true };
const withVersion = (version: number): Inputs => ({ ...P426, a2DecisionVersion: version });
const v1 = withVersion(1);
const v2 = withVersion(2);
const v3 = withVersion(3);
function choose(claim: Entry, extra: Inputs, purpose?: unknown) {
  const result = replayCombatDecision({ ...claim.selection, ...(purpose ? { purpose } : {}),
    inputs: { ...claim.selection.inputs, ...extra } } as typeof claim.selection);
  return { kind: result.kind, reason: "reason" in result ? result.reason : undefined };
}
const COVER = { kind: "hide", reason: "cover" };
const HEAL = { kind: "hide", reason: "hurt" };
/** What the old code answered, as the claim recorded it. */
const recordedOf = (claim: Entry) => ({ kind: claim.recorded.kind, reason: "reason" in claim.recorded ? claim.recorded.reason : undefined });

// Run 52's in-reach claims, by T4's arms (plan "Coverage"): R = every contact in reach a shooter (12), M = a melee contact
// in reach beside a shooter in contact (3). Theo (the shooter at 15.4 is no contact) and Ayla-033359 (a creeper in reach)
// are the plan's open choice O3: no rule reaches them.
const ARM_R = ["r52-Nora-010157", "r52-Brea-013926", "r52b-Finn-024052", "r52e-Ayla-110834", "r52j-Mira-184048",
  "r52n-Tom-012424", "r52p-Ayla-081149", "r52u-Finn-154510", "r52u-Yuki-160315", "r52v-Yuki-182114",
  "r52aa-Dara-015957", "r52ac-Ayla-051424"];
const ARM_M = ["r52d-Finn-055331", "r52s-Finn-131320", "r52w-Cleo-192109"];
const EXCLUDED = ["r52v-Theo-172037", "r52ab-Ayla-033359"];
const YUKI = entry("r52aa-Yuki-022445");
const DARA_REACH = entry("r52aa-Dara-015957");
const NORA = entry("r52-Nora-010157");

test("every claim replays to its recorded directive before any a2 field changes it", () => {
  assert.equal(claims.length, 56);
  for (const claim of claims) assert.deepEqual(replayCombatDecision(claim.selection), claim.recorded, claim.case);
});

test("arm R (12) and arm M (3) cover at v3 and answer as recorded at v2; Theo and Ayla-033359 keep their P4-26 answer at v3", () => {
  assert.deepEqual([ARM_R.length, ARM_M.length, EXCLUDED.length], [12, 3, 2]);
  const table: [string[], boolean][] = [[ARM_R, true], [ARM_M, true], [EXCLUDED, false]];
  for (const [names, covers] of table) for (const name of names) {
    const claim = entry(name);
    assert.deepEqual(choose(claim, v2), recordedOf(claim), `${name} at a2 v2`);
    assert.deepEqual(choose(claim, v3), covers ? COVER : recordedOf(claim), `${name} at a2 v3`);
  }
});

/** Production emits `protectiveHideAllowed: false` in a liquid (no shelter there): the water claims of run 52 (CMB-01). */
const IN_LIQUID = new Set([...claims.filter((claim) => claim.group === "b-water").map((claim) => claim.case), "r52ac-Vex-053801"]);

test("v3 changes exactly arm R, arm M and Yuki against v2, and nothing without the P4-26 version", () => {
  const production = (claim: Entry, base: Inputs): Inputs => ({ ...base, protectiveHideAllowed: !IN_LIQUID.has(claim.case) });
  assert.equal(IN_LIQUID.size, 10);
  const changed = claims.filter((claim) => JSON.stringify(choose(claim, production(claim, v3))) !==
    JSON.stringify(choose(claim, production(claim, v2)))).map((claim) => claim.case);
  assert.deepEqual(changed.sort(), [...ARM_R, ...ARM_M, YUKI.case].sort());
  // Without P4-26 v1 no cover exists: only Yuki's healing hide (the a2 healing path) can differ.
  const bare = (version: number) => ({ a2DecisionVersion: version });
  const withoutP426 = claims.filter((claim) => JSON.stringify(choose(claim, bare(3))) !== JSON.stringify(choose(claim, bare(2))))
    .map((claim) => claim.case);
  assert.deepEqual(withoutP426, [YUKI.case]);
});

test("Yuki: health 9.5, recovery source, two shooters in reach: the healing hide at v3, the old `outmatched` evade before", () => {
  assert.deepEqual(choose(YUKI, {}), { kind: "evade", reason: "outmatched" }, "recorded");
  assert.deepEqual(choose(YUKI, v1), { kind: "evade", reason: "outmatched" });
  assert.deepEqual(choose(YUKI, v2), { kind: "evade", reason: "outmatched" });
  assert.deepEqual(choose(YUKI, v3), HEAL);
  assert.deepEqual(choose(YUKI, { a2DecisionVersion: 3 }), HEAL, "the healing hide needs no P4-26 field");
});

test("Yuki controls at v3: the healing hide keeps every guard of its version-1 branch", () => {
  const evaded = { kind: "evade", reason: "outmatched" };
  const controls: [string, Inputs][] = [
    ["hide answered", { answered: ["hide"] }],
    ["hide not allowed", { hideAllowed: false }],
    ["a shield raised and not burning", { shield: true }],
    ["health at engage_min_health", { health: 12 }],
  ];
  for (const [name, extra] of controls) {
    const result = choose(YUKI, { ...v3, ...extra });
    assert.notDeepEqual(result, HEAL, name);
    // `shield` lets the bot fight at its margin: only the shielded case is not the outmatched evade.
    if (name !== "a shield raised and not burning") assert.deepEqual(result.kind, "evade", name);
  }
  // An answered recovery is no source (T2's reading): the helper's cover, never the healing hide.
  assert.deepEqual(choose(YUKI, { ...v3, answered: ["recovery"] }), COVER);
  assert.deepEqual(choose(YUKI, { ...v2, answered: ["recovery"] }), evaded);
  const zombie: Contact = { ...YUKI.selection.inputs.contacts[0]!, id: 9101, name: "zombie", ranged: false };
  assert.deepEqual(choose(YUKI, { ...v3, contacts: [zombie, ...YUKI.selection.inputs.contacts] }), evaded,
    "a melee contact beside the shooters is no all-shooter exposure");
  assert.deepEqual(choose(YUKI, { a2DecisionVersion: 3, recoveryAvailable: false }), evaded, "no recovery source, no P4-26: the old order");
  assert.deepEqual(choose(YUKI, { ...v3, recoveryAvailable: false }), COVER, "no recovery source with P4-26: cover (arm R)");
});

test("an unanswered recovery with a source stays the healing hide's business: no cover in reach (arm R input, source added)", () => {
  assert.deepEqual(choose(NORA, { ...v3, recoveryAvailable: true }), recordedOf(NORA));
  // The answered recovery is no source (T2's reading): cover.
  assert.deepEqual(choose(NORA, { ...v3, recoveryAvailable: true, answered: ["recovery"] }), COVER);
  assert.deepEqual(choose(NORA, { ...v2, recoveryAvailable: true, answered: ["recovery"] }), recordedOf(NORA), "T2's reading alone is out of reach");
});

test("controls at v3: permission, an answered hide and the P4-26 version each leave the old answer", () => {
  const controls: [string, Inputs][] = [
    ["protective permission off", { protectiveHideAllowed: false }],
    ["permission absent", { protectiveHideAllowed: undefined }],
    ["hide answered", { answered: ["hide"] }],
    ["P4-26 version absent", { p426DecisionVersion: undefined }],
  ];
  for (const [name, extra] of controls) assert.deepEqual(choose(NORA, { ...v3, ...extra }), recordedOf(NORA), name);
});

test("a shooter out of contact in M: the melee contact in reach with no shooter in contact keeps the old answer", () => {
  const finn = entry("r52d-Finn-055331");
  const noContact = finn.selection.inputs.contacts.map((contact) => (contact.ranged ? { ...contact, inContact: false } : contact));
  assert.deepEqual(choose(finn, { ...v3, contacts: noContact }), recordedOf(finn));
  // Both sides of the bound: the shooter in contact again covers.
  assert.deepEqual(choose(finn, v3), COVER);
});

test("arm R by reach alone: a shooter in reach that is not flagged in contact still covers; a melee contact in reach then does not", () => {
  const skeleton = NORA.selection.inputs.contacts.find((contact) => contact.ranged)!;
  const reachOnly = { ...skeleton, inContact: false, inReach: true };
  assert.deepEqual(choose(NORA, { ...v3, contacts: [reachOnly] }), COVER);
  assert.deepEqual(choose(NORA, { ...v2, contacts: [reachOnly] }), recordedOf(NORA));
  const zombie: Contact = { ...skeleton, id: 9103, name: "zombie", ranged: false, inContact: false, inReach: true };
  assert.deepEqual(choose(NORA, { ...v3, contacts: [reachOnly, zombie] }), recordedOf(NORA),
    "a melee contact in reach and no shooter in contact: the rejected melee class");
});

test("a3's spent ranged flight: cover reaches a shooter in reach at v3, the second flight before; a melee contact in reach keeps its answer", () => {
  const spent = { answered: ["evade"], answeredEvade: "flight_ran_out", a3DecisionVersion: 2 };
  assert.deepEqual(choose(NORA, { ...v2, ...spent }), { kind: "evade", reason: "second_flight" });
  assert.deepEqual(choose(NORA, { ...v3, ...spent }), COVER);
  const skeleton = NORA.selection.inputs.contacts.find((contact) => contact.ranged)!;
  const zombie: Contact = { ...skeleton, id: 9104, name: "zombie", ranged: false, inContact: true, inReach: true };
  const meleeInReach = { contacts: [{ ...skeleton, inContact: false, inReach: false }, zombie] };
  // No shooter in contact: the rejected melee class. `spentRangedFlight` yields to contact defence of the zombie in reach.
  assert.deepEqual(choose(NORA, { ...v3, ...spent, ...meleeInReach }), { kind: "fight", reason: undefined });
  assert.deepEqual(choose(NORA, { ...v2, ...spent, ...meleeInReach }), { kind: "fight", reason: undefined });
});

test("an explosive escape keeps its evade at v3, in the critical branch and in the margin branch", () => {
  const skeleton = NORA.selection.inputs.contacts.find((contact) => contact.ranged)!;
  const creeper: Contact = { ...skeleton, id: 9102, name: "creeper", ranged: false, distance: 1, inReach: true,
    utility: { ...skeleton.utility, distance: 1, inReach: true } };
  const assessment = NORA.selection.inputs.assessment!;
  const explosive = { ...assessment.contacts[0]!, id: 9102, species: "creeper", inContact: true,
    explosion: { radius: 3, fuseTicks: 30, fuseRemainingTicks: null, damageAtReach: 8 } };
  const bareHand = { contacts: [skeleton, creeper], assessment: { ...assessment, contacts: [...assessment.contacts, explosive],
    weapon: { ...assessment.weapon, damage: 1 } } };
  assert.deepEqual(choose(NORA, { ...v3, ...bareHand }), { kind: "evade", reason: "hurt" }, "critical branch: an explosive never takes cover");
  assert.deepEqual(choose(DARA_REACH, { ...v3, ...bareHand }), { kind: "evade", reason: "explosive" }, "margin branch");
});

test("a hunted quarry keeps its old answer between critical and engage, and the boundaries hold", () => {
  const engage = DARA_REACH.selection.inputs.policy.engage_min_health;
  assert.equal(engage, 12);
  assert.deepEqual(choose(DARA_REACH, { ...v3, health: engage - 0.01 }), COVER);
  assert.deepEqual(choose(DARA_REACH, { ...v3, health: engage }), { kind: "evade", reason: "outmatched" });
  assert.deepEqual(choose(DARA_REACH, v3, { kind: "automatic", quarry: ["skeleton"] }), { kind: "evade", reason: "hurt" });
});

test("the base class stays at v3: a shooter out of contact (Brea) and a lone shooter out of reach (Dara) cover as at v2", () => {
  const brea = entry("r52t-Brea-143410");
  assert.deepEqual(choose(brea, v3), COVER);
  const dara = entry("r52-Dara-021539");
  assert.deepEqual(choose(dara, v3), choose(dara, v2));
  assert.deepEqual(choose(dara, v3), COVER);
});
