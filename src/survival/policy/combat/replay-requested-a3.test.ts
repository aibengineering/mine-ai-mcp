// Literal outer admission captures retain the requested-combat version boundary.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY } from "./contract.js";
import { replayCombatDecision } from "./replay.js";

const record = {
  selection: {
    purpose: { kind: "automatic", quarry: ["pig"] },
    inputs: {
      policy: DEFAULT_COMBAT_POLICY, health: 6, burning: false, hideAllowed: true,
      recoveryAvailable: true, weapon: true, rangedWeapon: false, shield: false,
      fireball: null, answered: [], a3DecisionVersion: 1,
      contacts: [{ id: 8, name: "skeleton", position: { x: 5, y: 64, z: 0 }, distance: 5,
        relationship: { avoid: true, defend: true, attention: "on_sight" },
        inContact: true, inReach: false, defendsOnContact: true, ranged: true,
        utility: { inReach: false, visible: true, hasHitUs: false, safeDropGround: true, distance: 5 } }],
    },
  },
  settling: false, combatOwnsBody: true, activeCombatTargetId: 7, entries: [],
};

test("a3 captured requested combat yields; absent version or target retains handled", () => {
  assert.equal(replayCombatDecision(JSON.parse(JSON.stringify(record))).kind, "respond");
  for (const activeCombatTargetId of [undefined, null, 8]) {
    assert.deepEqual(replayCombatDecision({ ...record, activeCombatTargetId }), { kind: "handled", by: "combat" });
  }
  assert.deepEqual(replayCombatDecision({ ...record, selection: { ...record.selection,
    inputs: { ...record.selection.inputs, a3DecisionVersion: undefined } } }), { kind: "handled", by: "combat" });
  assert.deepEqual(replayCombatDecision({ ...record, settling: true }), { kind: "handled", by: "policy_settlement" });
});

test("direct selections and fight boundaries keep their literal decisions across a2 versions", () => {
  for (const a2DecisionVersion of [undefined, 1, 2, 3]) {
    const selection = { ...record.selection, inputs: { ...record.selection.inputs, a2DecisionVersion } };
    assert.deepEqual(replayCombatDecision(selection), { kind: "hide", reason: "hurt", threats: [
      { id: 8, name: "skeleton", position: { x: 5, y: 64, z: 0 }, distance: 5 },
    ] });
    assert.deepEqual(replayCombatDecision({ boundary: "fight", selection: { ...selection,
      purpose: { kind: "pursuit", targetId: 7, minimumHealth: 12 } },
      protection: { returnable: true, atProtection: false, foodLow: false, foodAvailable: false } }),
    { kind: "recover", health: 18 });
  }
});
