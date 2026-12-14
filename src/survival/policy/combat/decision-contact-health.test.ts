// A contact-defence fight below critical_health takes the reflex's own hide or evade when one is open, and fights on
// when none is (plan 2026-12-13-l6fix-fight-health Task 1; spec D1, D3). The pure decision reads no clock: each case runs once.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "./contract.js";
import {
  combatDecisionEvidence, decideCombatResponse, isHealthHandover, type CombatDecisionFacts, type CombatPurpose,
} from "./decision.js";
import { contact } from "./decision-fixture-a3.test.js";
import { decideFightBoundary, type FightProtection } from "./fight-boundary.js";
import { replayCombatDecision } from "./replay.js";
import { combatDecisionFacts } from "../../../test-support/combat.js";

const CRITICAL = DEFAULT_COMBAT_POLICY.critical_health;
const defence: CombatPurpose = { kind: "contact_defence", targetId: 7 };
const automatic: CombatPurpose = { kind: "automatic" };
const noRefuge: FightProtection = { returnable: false, atProtection: false, foodLow: false, foodAvailable: false };

/** A zombie (id 7) in contact and in reach that defends on contact; the facts `observeCombatDecision` records. */
function facts(over: Omit<Partial<CombatDecisionFacts>, "policy"> & { policy?: Partial<CombatPolicy> } = {}): CombatDecisionFacts {
  const { policy = {}, ...rest } = over;
  return combatDecisionFacts({
    policy: { ...DEFAULT_COMBAT_POLICY, ...policy },
    health: 7, burning: false, hideAllowed: true, recoveryAvailable: true, weapon: true, rangedWeapon: false, shield: false,
    contacts: [contact("zombie", 7, { defendsOnContact: true })],
    fireball: null, answeredFights: new Map(), answered: new Set(),
    shelter: { path: "enclosed", capBlocks: 4, shaftCells: 0, closes: true, digTicks: null, why: null },
    a2DecisionVersion: 3, a3DecisionVersion: 2, p426DecisionVersion: 1, contactHealthVersion: 1,
    ...rest,
  });
}

const kindOf = (input: CombatDecisionFacts, purpose: CombatPurpose = defence) => decideCombatResponse(input, purpose);

test("(a) health 7 with a hide open: the contact defence answers hide hurt, and the fight boundary responds with it", () => {
  const hide = kindOf(facts());
  assert.equal(hide.kind, "hide");
  assert.equal(hide.kind === "hide" ? hide.reason : null, "hurt");
  assert.deepEqual(decideFightBoundary(facts(), defence, noRefuge), { kind: "respond", response: hide });
});

test("(b) health 7 with no hide allowed: the contact defence answers evade hurt", () => {
  const evade = kindOf(facts({ hideAllowed: false }));
  assert.equal(evade.kind, "evade");
  assert.equal(evade.kind === "evade" ? evade.reason : null, "hurt");
});

test("(c) health 7 cornered (retreat prohibited, no hide, or both answered): the contact defence fights on", () => {
  const cornered = facts({ policy: { retreat: false }, hideAllowed: false });
  const fight = kindOf(cornered);
  assert.equal(fight.kind, "fight");
  assert.equal(fight.kind === "fight" ? fight.targetId : null, 7);
  assert.equal(kindOf(facts({ answered: new Set(["evade", "hide"]) })).kind, "fight");
  assert.deepEqual(decideFightBoundary(cornered, defence, noRefuge), { kind: "fight" });
});

test("(d) health at critical_health (8), in the 8-12 band (10) and 20: the contact defence fights", () => {
  for (const health of [CRITICAL, 10, 20]) assert.equal(kindOf(facts({ health })).kind, "fight", `health ${health}`);
  // Each side of the bound: the largest health under it hands over.
  assert.equal(kindOf(facts({ health: CRITICAL - 0.5 })).kind, "hide");
  assert.equal(kindOf(facts({ health: CRITICAL - 1 })).kind, "hide");
});

test("(e) health 7 in a record written before this change (no contactHealthVersion): the contact defence fights", () => {
  assert.equal(kindOf(facts({ contactHealthVersion: undefined })).kind, "fight");
});

test("(f) health 7 with an incoming fireball and melee allowed: deflect stays first", () => {
  const fireball = { id: 9, name: "fireball", position: { x: 3, y: 64, z: 0 }, distance: 3 };
  assert.equal(kindOf(facts({ fireball })).kind, "deflect");
});

test("(g) health 7 with the target's fight answered: the unchanged evade unreachable", () => {
  const answered = kindOf(facts({ answeredFights: new Map([[7, 1]]) }));
  assert.equal(answered.kind, "evade");
  assert.equal(answered.kind === "evade" ? answered.reason : null, "unreachable");
});

test("(h) agreement: below critical_health the contact defence fights exactly when the automatic answer is neither hide nor evade", () => {
  const answeredSets = [[], ["evade"], ["hide"], ["evade", "hide"]];
  let cases = 0;
  let handovers = 0;
  for (let health = 1; health < CRITICAL; health++)
    for (const hideAllowed of [true, false])
      for (const retreat of [true, false])
        for (const answered of answeredSets) {
          const input = facts({ health, hideAllowed, policy: { retreat }, answered: new Set(answered) });
          const auto = kindOf(input, automatic);
          const got = kindOf(input);
          const label = `health ${health} hideAllowed ${hideAllowed} retreat ${retreat} answered ${answered.join("+")}`;
          cases++;
          if (auto.kind === "hide" || auto.kind === "evade") {
            handovers++;
            assert.deepEqual(got, auto, label);
          } else assert.equal(got.kind, "fight", label);
        }
  assert.equal(cases, 7 * 2 * 2 * 4);
  assert.ok(handovers > 0 && handovers < cases, "the grid holds both answers");
});

test("(i) the decision replays from its serialized record; a record with no version replays to fight", () => {
  const observed = facts();
  const directive = kindOf(observed);
  assert.equal(directive.kind, "hide");
  const record = JSON.parse(JSON.stringify(combatDecisionEvidence(observed, defence, directive)));
  assert.deepEqual(replayCombatDecision(record), directive);
  delete record.inputs.contactHealthVersion;
  assert.equal(replayCombatDecision(record).kind, "fight");
});

test("(j) isHealthHandover: a contact-defence hide or evade, not an unreachable evade, not another purpose", () => {
  const hide = kindOf(facts());
  const evade = kindOf(facts({ hideAllowed: false }));
  const unreachable = kindOf(facts({ answeredFights: new Map([[7, 1]]) }));
  assert.equal(isHealthHandover(defence, hide), true);
  assert.equal(isHealthHandover(defence, evade), true);
  assert.equal(isHealthHandover(defence, unreachable), false);
  for (const other of [automatic, { kind: "pursuit", targetId: 7, minimumHealth: 12 }] as const) {
    assert.equal(isHealthHandover(other, hide), false);
    assert.equal(isHealthHandover(other, evade), false);
  }
});
