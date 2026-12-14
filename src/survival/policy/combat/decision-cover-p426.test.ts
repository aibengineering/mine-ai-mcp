// P4-26 part 2 T1 (spike disposition "D3 only"): a bot that cannot heal closes in on a shooter (`cover`);
// a melee contact keeps the preserved pre-P4-26 order, so those cases are literal old-output controls.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "./contract.js";
import { decideCombatResponse, type CombatContact, type CombatDecisionFacts, type CombatPurpose } from "./decision.js";
import { decideHostileReflex } from "./reflex-decision.js";

/** The brain's real parser; loaded by URL because `src`'s tsconfig `rootDir` excludes `brain/` from static imports. */
const { parseHostileContact } = await import(new URL("../../../../brain/src/gathering/hostile-interruptions.ts", import.meta.url).href) as {
  parseHostileContact(detail: string): { response: string; mobs: { name: string; id: number; cell: string }[] } | null;
};

const CRITICAL = 8;
const ENGAGE = 12;
/** Under `critical_health` and between `critical_health` and `engage_min_health`. */
const BANDS = [{ band: "below critical", health: 6 }, { band: "between critical and engage", health: 10 }] as const;

type Choice = { kind: string; reason: string | undefined };
const COVER: Choice = { kind: "hide", reason: "cover" };
// Literal outputs of the order before P4-26 for the facts below (hand-read from decision.ts as of base 76e0a3d2,
// never produced by running the changed function): critical health hides to heal or withdraws, then the margin rule.
const oldHurtHide = (health: number): Choice => health < CRITICAL
  ? { kind: "hide", reason: "hurt" } : { kind: "evade", reason: "outmatched" };
const oldWithdrawal = (health: number): Choice => health < CRITICAL
  ? { kind: "evade", reason: "hurt" } : { kind: "evade", reason: "outmatched" };

/** A skeleton at 12 is in contact when its bow is aimed at us (`bowDrawAimedAtBot`, observation.ts) or it has hit us. */
function contact(name: string, id: number, over: Partial<CombatContact> = {}): CombatContact {
  return {
    id, name, position: { x: 12, y: 64, z: 0 }, distance: 12,
    relationship: { avoid: true, defend: true, attention: "on_sight" },
    inContact: true, inReach: false, defendsOnContact: false, ranged: name === "skeleton",
    utility: { inReach: false, visible: true, hasHitUs: false, safeDropGround: true, distance: 12 }, ...over,
  };
}
const skeleton = (over: Partial<CombatContact> = {}) => contact("skeleton", 7, over);
const zombie = (over: Partial<CombatContact> = {}) => contact("zombie", 8, { distance: 1, inReach: true, ...over });

/** Hand-priced, outmatched (margin 0.5 under fight_margin 1.5), no recovery source, protective cover permitted. */
function facts(over: Partial<CombatDecisionFacts> & { hide?: CombatPolicy["hide"] } = {}): CombatDecisionFacts {
  const { hide = "when_exposed", ...rest } = over;
  const contacts = rest.contacts ?? [skeleton()];
  return {
    policy: { ...DEFAULT_COMBAT_POLICY, engage_min_health: ENGAGE, critical_health: CRITICAL, fight_margin: 1.5,
      recover: "when_possible", hide, bow: false },
    health: 10, burning: false,
    // The healing hide's permission: with no recovery source only `when_exposed` gives it.
    hideAllowed: hide === "when_exposed", protectiveHideAllowed: hide !== "never", p426DecisionVersion: 1,
    recoveryAvailable: false, weapon: false, rangedWeapon: false, shield: false, contacts, fireball: null,
    answeredFights: new Map(), answered: new Set(), a2DecisionVersion: 1, a3DecisionVersion: 1,
    assessment: {
      bot: { effectiveHealth: 10, armor: 0, toughness: 0 },
      weapon: { item: null, damage: 1, intervalTicks: 10 },
      contacts: contacts.map((entry) => ({ id: entry.id, species: entry.name, damagePerHit: 3, damageSource: "attribute" as const,
        unknownMelee: false, hitIntervalTicks: 20, health: 20, hitsToKill: 20, ticksToKill: 200, hitsToKillBot: 4,
        explosion: null, inContact: entry.inContact })),
      ticksToDie: 60, ticksToClear: 200, healthLostToClear: 30, margin: 0.5,
      source: { version: "1.21.4", measured: true },
    },
    ...rest,
  };
}

const automatic: CombatPurpose = { kind: "automatic" };
const decide = (input: CombatDecisionFacts, purpose: CombatPurpose = automatic) => decideCombatResponse(input, purpose);
function choice(input: CombatDecisionFacts, purpose?: CombatPurpose): Choice {
  const result = decide(input, purpose);
  return { kind: result.kind, reason: "reason" in result ? result.reason : undefined };
}

for (const { band, health } of BANDS) {
  test(`${band}: no recovery and a skeleton at 12 not in reach covers, with either protective policy and mixed contacts`, () => {
    assert.deepEqual(choice(facts({ health })), COVER);
    const input = facts({ health, hide: "when_recovery_possible" });
    assert.equal(input.hideAllowed, false);
    assert.deepEqual(choice(input), COVER);
    assert.deepEqual(choice(facts({ health, contacts: [skeleton(), zombie({ distance: 4, inReach: false })] })), COVER);
  });

  test(`${band}: cover refused (hide never, hide answered, water or lava) is the old withdrawal`, () => {
    for (const refused of [facts({ health, hide: "never" }), facts({ health, answered: new Set(["hide"]) }),
      facts({ health, hideAllowed: false, protectiveHideAllowed: false })])
      assert.deepEqual(choice(refused), oldWithdrawal(health));
  });

  test(`${band}: an answered recovery and a usable bow are no cover guard`, () => {
    assert.deepEqual(choice(facts({ health, answered: new Set(["recovery"]) })), COVER);
    assert.deepEqual(choice(facts({ health, rangedWeapon: true, weapon: true,
      policy: { ...facts().policy, bow: true } })), COVER);
  });

  test(`${band}: without the version, or without the protective permission, the old order stands`, () => {
    const input = facts({ health });
    assert.deepEqual(choice({ ...input, p426DecisionVersion: undefined }), oldHurtHide(health));
    assert.deepEqual(choice({ ...input, protectiveHideAllowed: undefined }), oldHurtHide(health));
  });

  test(`${band}: a contact in reach (melee only, a zombie beside the skeleton, the skeleton itself) keeps the old order (D4 not built)`, () => {
    for (const contacts of [[zombie()], [skeleton(), zombie()], [skeleton({ inReach: true, distance: 2 })]])
      assert.deepEqual(choice(facts({ health, contacts })), oldHurtHide(health));
  });

  test(`${band}: with a recovery source the healing hide or old withdrawal is unchanged`, () => {
    assert.deepEqual(choice(facts({ health, contacts: [zombie()], recoveryAvailable: true })), oldHurtHide(health));
    assert.deepEqual(choice(facts({ health, recoveryAvailable: true })), { kind: "hide", reason: "hurt" });
  });

  test(`${band}: unauthorized contact keeps its decision (critical covers as the old hide took any threat, otherwise observed aggression)`, () => {
    const input = facts({ health, contacts: [skeleton({ relationship: { avoid: true, defend: false, attention: "on_sight" } })] });
    assert.deepEqual(choice(input), health < CRITICAL ? COVER : { kind: "evade", reason: "observed_aggression" });
  });

  test(`${band}: a hunted quarry keeps its decision (cover while critical; otherwise the old hide for a ranged-only contact out of reach)`, () => {
    const hunted: CombatPurpose = { kind: "automatic", quarry: ["skeleton"] };
    assert.deepEqual(choice(facts({ health }), hunted), health < CRITICAL ? COVER : { kind: "hide", reason: "hurt" });
  });

  test(`${band}: an explosive escape never takes cover (critical: the old healing hide; otherwise evade explosive)`, () => {
    const creeper = contact("creeper", 9, { distance: 1, inReach: true });
    const base = facts({ health, contacts: [skeleton(), creeper] });
    const input = { ...base, assessment: { ...base.assessment, contacts: base.assessment.contacts.map((entry) =>
      entry.id === 9 ? { ...entry, explosion: { radius: 3, fuseTicks: 30, fuseRemainingTicks: null, damageAtReach: 8 } } : entry) } };
    assert.deepEqual(choice(input), health < CRITICAL ? { kind: "hide", reason: "hurt" } : { kind: "evade", reason: "explosive" });
  });
}

test("health 10, critical 8, engage 12, margin 0.5, a shooter at 12 and a protective permission reaches cover although hideAllowed is false", () => {
  const input = facts({ health: 10, hide: "when_recovery_possible" });
  assert.equal(input.hideAllowed, false);
  assert.equal(input.policy.critical_health, 8);
  assert.equal(input.policy.engage_min_health, 12);
  assert.equal(input.assessment.margin, 0.5);
  assert.deepEqual(choice(input), COVER);
  assert.deepEqual(choice({ ...input, p426DecisionVersion: undefined }), { kind: "evade", reason: "outmatched" });
});

test("cover holds at the critical threshold and just under it, and the engage threshold ends it", () => {
  assert.deepEqual(choice(facts({ health: CRITICAL - 0.01 })), COVER);
  assert.deepEqual(choice(facts({ health: CRITICAL })), COVER);
  assert.deepEqual(choice(facts({ health: ENGAGE - 0.01 })), COVER);
  assert.deepEqual(choice(facts({ health: ENGAGE })), { kind: "evade", reason: "outmatched" });
});

test("the cornered branch with the evade answered and no recovery covers from a shooter and keeps the old hide for melee", () => {
  const answered = new Set(["evade"]);
  assert.deepEqual(choice(facts({ health: 14, answered })), COVER);
  assert.deepEqual(choice(facts({ health: 14, answered, contacts: [zombie()] })), { kind: "hide", reason: "cornered" });
  // Without the permission to hide while healthy, the old order stands: the spent flight falls to contact defence,
  // which has nothing in reach to fight (a constrained answer, not a cover).
  assert.equal(choice(facts({ health: 14, answered, hide: "when_recovery_possible" })).kind, "constrained");
});

test("cover is a hide directive for the shooter, on a response the model reads as a cover header the brain parses", () => {
  const input = facts({ health: 10 });
  const directive = decide(input);
  const reflex = decideHostileReflex({ facts: input, directive, settling: false, combatOwnsBody: false, entries: [] });
  assert.equal(reflex.kind, "respond");
  if (reflex.kind !== "respond") return;
  assert.match(reflex.reason, /^\[HOSTILE_CONTACT\] hide response for skeleton#7 at 12,64,0 \(12 blocks\) \(cover: no recovery source, closing in against a shooter\)\.$/u);
  assert.deepEqual(parseHostileContact(reflex.reason), {
    response: "hide", mobs: [{ name: "skeleton", id: 7, cell: "12,64,0" }] });
  assert.deepEqual(reflex.identity, { kind: "hide", target: [7], reason: "cover" });
});
