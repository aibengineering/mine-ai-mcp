// Combat a3 Task 1 (pure helper): a ranged contact that joined an on-foot evade may lead it to a permitted hide.
// The helper reads no clock, so each case runs once. Every contact is a hand-priced literal; replay cases write their
// expected values out instead of calling the changed function.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "./contract.js";
import { combatDecisionEvidence, type CombatContact, type CombatDecisionFacts, type CombatPurpose } from "./decision.js";
import { contact } from "./decision-fixture-a3.test.js";
import { decideEvadeReconsideration } from "./evade-reconsider-a3.js";
import { replayCombatDecision } from "./replay.js";

const ENGAGE = 12;
const CRITICAL = 8;
const automatic = { kind: "automatic" } as const satisfies CombatPurpose;

/** The shooter the evade began with, 12 blocks off; the joiner is a second one that came into view later. */
const skeleton = (id: number, over: Partial<CombatContact> = {}) => contact("skeleton", id, {
  distance: 12, inReach: false, ranged: true, position: { x: 12, y: 64, z: 0 }, ...over });
const SELECTED = 7;
const JOINER = 9;

/** Ivan-shaped: below critical health, no recovery source, dry supported ground, D3's protective cover permitted. */
function facts(over: Omit<Partial<CombatDecisionFacts>, "policy"> & { policy?: Partial<CombatPolicy> } = {}): CombatDecisionFacts {
  const { policy = {}, ...rest } = over;
  const contacts = rest.contacts ?? [skeleton(SELECTED), skeleton(JOINER)];
  return {
    policy: { ...DEFAULT_COMBAT_POLICY, engage_min_health: ENGAGE, critical_health: CRITICAL, fight_margin: 1.5, bow: false, ...policy },
    health: 5, burning: false, hideAllowed: false, protectiveHideAllowed: true, recoveryAvailable: false,
    weapon: true, rangedWeapon: false, shield: false, contacts, fireball: null,
    answeredFights: new Map(), a2DecisionVersion: 2, a3DecisionVersion: 2, p426DecisionVersion: 1,
    answered: new Set(), answeredEvade: null,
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

const threatsOf = (...contacts: CombatContact[]) => contacts.map(({ id, name, position, distance }) => ({ id, name, position, distance }));

test("a fresh ranged contact outside the selection leads a bot with no recovery source to cover", () => {
  assert.deepEqual(decideEvadeReconsideration(facts(), automatic, [SELECTED]),
    { kind: "hide", reason: "cover", threats: threatsOf(skeleton(SELECTED), skeleton(JOINER)) });
});

test("an answered recovery with a recovery source takes cover under a2 version 2; a healing source takes the healing hide", () => {
  const answered = facts({ recoveryAvailable: true, answered: new Set(["recovery"]) });
  assert.equal(decideEvadeReconsideration(answered, automatic, [SELECTED])?.reason, "cover");
  const healing = facts({ recoveryAvailable: true, hideAllowed: true });
  assert.equal(decideEvadeReconsideration(healing, automatic, [SELECTED])?.reason, "hurt",
    "the helper returns whichever hide the decision picks, never a new permission");
});

test("the selected contact alone, the same contacts reordered, or only a new melee contact are no reconsideration", () => {
  assert.equal(decideEvadeReconsideration(facts({ contacts: [skeleton(SELECTED)] }), automatic, [SELECTED]), null);
  assert.equal(decideEvadeReconsideration(facts({ contacts: [skeleton(JOINER), skeleton(SELECTED)] }), automatic, [JOINER, SELECTED]), null,
    "order of the contacts or of the selected ids changes nothing");
  assert.equal(decideEvadeReconsideration(facts({ contacts: [skeleton(SELECTED), contact("zombie", 8, { distance: 3 })] }), automatic, [SELECTED]), null,
    "a new melee contact is not ranged");
  assert.equal(decideEvadeReconsideration(facts({ contacts: [skeleton(SELECTED), skeleton(JOINER, { relationship: { avoid: false, defend: true, attention: "on_sight" } })] }),
    automatic, [SELECTED]), null, "a ranged contact the bot is not to avoid does not lead it anywhere");
});

test("every refusal of the decision is a null: water, hide never or answered, no protective permission, a melee contact in reach", () => {
  assert.equal(decideEvadeReconsideration(facts({ protectiveHideAllowed: false }), automatic, [SELECTED]), null, "water or lava, or hide never");
  assert.equal(decideEvadeReconsideration(facts({ answered: new Set(["hide"]) }), automatic, [SELECTED]), null, "the cover is answered");
  const inReach = facts({ contacts: [skeleton(SELECTED), skeleton(JOINER), contact("zombie", 8, { distance: 1 })] });
  assert.equal(decideEvadeReconsideration(inReach, automatic, [SELECTED]), null, "a melee contact in reach is the rejected D4 class");
  assert.equal(decideEvadeReconsideration(facts({ health: 20 }), automatic, [SELECTED]), null, "healthy: no hide is selected");
});

test("an unselected shooter that a first veto kept out stays reconsiderable once its facts change", () => {
  const vetoed = facts({ protectiveHideAllowed: false });
  assert.equal(decideEvadeReconsideration(vetoed, automatic, [SELECTED]), null);
  assert.equal(decideEvadeReconsideration({ ...vetoed, protectiveHideAllowed: true }, automatic, [SELECTED])?.reason, "cover",
    "selected ids are the request's, not a joined set the first look would have filled");
});

test("an explosive escape with no hide to take is null: the bot flees the blast, the decision keeps its order", () => {
  const input = facts();
  const creeper = contact("creeper", 8, { distance: 2, position: { x: 2, y: 64, z: 0 } });
  const explosive = facts({ contacts: [skeleton(SELECTED), skeleton(JOINER), creeper], assessment: { ...input.assessment,
    weapon: { item: null, damage: 1, intervalTicks: 12 },
    contacts: [...input.assessment.contacts, { id: 8, species: "creeper", damagePerHit: null, damageSource: "none" as const, unknownMelee: false,
      hitIntervalTicks: 20, health: 20, hitsToKill: 20, ticksToKill: 240, hitsToKillBot: null, inContact: true,
      explosion: { radius: 3, fuseTicks: 30, fuseRemainingTicks: 20, damageAtReach: 10 } }] } });
  assert.equal(decideEvadeReconsideration(explosive, automatic, [SELECTED]), null);
  assert.equal(decideEvadeReconsideration({ ...explosive, assessment: input.assessment, contacts: input.contacts }, automatic, [SELECTED])?.reason,
    "cover", "the same bot with no explosive in contact takes the cover");
});

test("below critical health a hunted species cannot hold the bot out of cover: the critical override is the decision's", () => {
  assert.equal(decideEvadeReconsideration(facts(), { kind: "automatic", quarry: ["skeleton"] }, [SELECTED])?.reason, "cover");
});

test("between critical and engage health a hunted species is no cover, the same facts with no quarry are", () => {
  const input = facts({ health: 10 });
  assert.equal(decideEvadeReconsideration(input, automatic, [SELECTED])?.reason, "cover");
  assert.equal(decideEvadeReconsideration(input, { kind: "automatic", quarry: ["skeleton"] }, [SELECTED]), null,
    "the quarry exclusion stays the decision's; the helper adds none of its own");
});

// A recording of the helper's boundary replays through the same function with the captured automatic purpose.
const wire = (input: CombatDecisionFacts, selectedIds: readonly number[], over: Record<string, unknown> = {}) => ({
  boundary: "evade_reconsider",
  selection: combatDecisionEvidence(input, automatic, { kind: "none" }),
  selectedIds,
  ...over,
});

test("an evade_reconsider capture replays to the hide, to null for the selection alone, and a capture without the boundary is untouched", () => {
  const cover = { kind: "hide", reason: "cover", threats: threatsOf(skeleton(SELECTED), skeleton(JOINER)) };
  const captured = JSON.parse(JSON.stringify(wire(facts(), [SELECTED])));
  assert.deepEqual(replayCombatDecision(captured), cover);
  assert.deepEqual(replayCombatDecision(JSON.parse(JSON.stringify(wire(facts(), [SELECTED, JOINER])))), { kind: "none" });
  // The old capture shape (no boundary) replays through decideCombatResponse exactly as before.
  const { selection } = JSON.parse(JSON.stringify(wire(facts(), [SELECTED])));
  assert.deepEqual(replayCombatDecision(selection), cover);
});

test("an evade_reconsider capture replays with its quarry and refuses a requested purpose", () => {
  const input = facts({ health: 10 });
  const hunted = JSON.parse(JSON.stringify({ ...wire(input, [SELECTED]),
    selection: combatDecisionEvidence(input, { kind: "automatic", quarry: ["skeleton"] }, { kind: "none" }) }));
  assert.deepEqual(hunted.selection.purpose, { kind: "automatic", quarry: ["skeleton"] });
  assert.deepEqual(replayCombatDecision(hunted), { kind: "none" }, "the captured quarry is part of the replayed purpose");
  assert.equal((replayCombatDecision(JSON.parse(JSON.stringify(wire(input, [SELECTED]))) as unknown) as { reason: string }).reason, "cover");
  const requested = JSON.parse(JSON.stringify({ ...wire(facts(), [SELECTED]),
    selection: combatDecisionEvidence(facts(), { kind: "handoff" }, { kind: "none" }) }));
  assert.throws(() => replayCombatDecision(requested), /automatic/);
});
