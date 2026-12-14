// Requested combat only handles safety contacts belonging to its active target.
import assert from "node:assert/strict";
import test from "node:test";
import { combatDecisionFacts } from "../../../test-support/combat.js";
import { DEFAULT_COMBAT_POLICY } from "./contract.js";
import type { CombatContact } from "./decision.js";
import { decideHostileReflex, type HostileDecisionFacts } from "./reflex-decision.js";
import type { HostileDirective } from "./response.js";

const shooter: CombatContact = {
  id: 8, name: "skeleton", position: { x: 5, y: 64, z: 0 }, distance: 5,
  relationship: { avoid: true, defend: true, attention: "on_sight" },
  inContact: true, inReach: false, defendsOnContact: true, ranged: true,
  utility: { inReach: false, visible: true, hasHitUs: false, safeDropGround: true, distance: 5 },
};
const fireball = { id: 9, name: "fireball", position: { x: 4, y: 65, z: 0 }, distance: 4 };

function observation(directive: HostileDirective): HostileDecisionFacts {
  return {
    facts: combatDecisionFacts({ policy: DEFAULT_COMBAT_POLICY, health: 6, burning: false,
      hideAllowed: true, recoveryAvailable: true, weapon: true, rangedWeapon: false, shield: false,
      contacts: [shooter], fireball, answeredFights: new Map(), answered: new Set(), a3DecisionVersion: 1 }),
    directive, settling: false, combatOwnsBody: true, activeCombatTargetId: 7, entries: [],
  };
}

for (const directive of [
  { kind: "hide", reason: "hurt", threats: [shooter] },
  { kind: "evade", reason: "hurt", safeRange: 24, threats: [shooter] },
  { kind: "deflect", reason: "incoming_fireball", targetId: 9, threats: [fireball] },
] satisfies HostileDirective[]) {
  test(`unrelated requested combat yields to selected ${directive.kind}`, () => {
    const observed = observation(directive);
    const result = decideHostileReflex(observed);
    assert.equal(result.kind, "respond", "unrelated shooter suppressed by combat");
    if (result.kind === "respond") assert.deepEqual(result.response, directive);
  });
}

test("only captured, authorized, unrelated ranged safety responses bypass combat", () => {
  const observed = observation({ kind: "hide", reason: "hurt", threats: [shooter] });
  const controls: HostileDecisionFacts[] = [
    { ...observed, activeCombatTargetId: 8 },
    { ...observed, activeCombatTargetId: undefined },
    { ...observed, activeCombatTargetId: null },
    { ...observed, facts: { ...observed.facts, a3DecisionVersion: undefined } },
    { ...observed, facts: { ...observed.facts, contacts: [] } },
    { ...observed, facts: { ...observed.facts, contacts: [{ ...shooter, ranged: false }] } },
    { ...observed, facts: { ...observed.facts, contacts: [{ ...shooter, relationship: { ...shooter.relationship, defend: false } }] } },
    { ...observed, directive: { kind: "hide", reason: "hurt", threats: [{ ...shooter, id: 7 }] } },
    { ...observed, directive: { kind: "evade", reason: "hurt", safeRange: 24, threats: [] } },
    { ...observed, directive: { kind: "deflect", reason: "incoming_fireball", targetId: 7, threats: [fireball] } },
    { ...observed, activeCombatTargetId: 9,
      directive: { kind: "deflect", reason: "incoming_fireball", targetId: 9, threats: [fireball] } },
    { ...observed, facts: { ...observed.facts, fireball: null },
      directive: { kind: "deflect", reason: "incoming_fireball", targetId: 9, threats: [fireball] } },
    { ...observed, facts: { ...observed.facts, fireball: { ...fireball, id: 10 } },
      directive: { kind: "deflect", reason: "incoming_fireball", targetId: 9, threats: [fireball] } },
    { ...observed, directive: { kind: "fight", targetId: 8, threats: [shooter] } },
    { ...observed, directive: { kind: "none" } },
    { ...observed, directive: { kind: "constrained", reason: "no permitted response" } },
  ];
  for (const control of controls) assert.deepEqual(decideHostileReflex(control), { kind: "handled", by: "combat" });
  assert.deepEqual(decideHostileReflex({ ...observed, settling: true }), { kind: "handled", by: "policy_settlement" });
  assert.equal(decideHostileReflex({ ...observed, facts: { ...observed.facts, a3DecisionVersion: 2 } }).kind, "respond");
  assert.equal(decideHostileReflex({ ...observed, combatOwnsBody: false }).kind, "respond");
});
