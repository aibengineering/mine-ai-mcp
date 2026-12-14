// Shared literals of the combat a3 decision tests: a hand-written contact and the directive reduced to what a case asserts.
import { decideCombatResponse, type CombatContact, type CombatDecisionFacts, type CombatPurpose } from "./decision.js";

/** A contact in melee reach that we may defend against; a case overrides only what it is about. */
const IN_REACH_DEFAULTS = {
  relationship: { avoid: true, defend: true, attention: "on_sight" },
  inContact: true, inReach: true, defendsOnContact: false, ranged: false,
  utility: { inReach: true, visible: true, hasHitUs: false, safeDropGround: true, distance: 1 },
} as const satisfies Partial<CombatContact>;

export const contact = (name: string, id: number, over: Partial<CombatContact> = {}): CombatContact =>
  ({ id, name, position: { x: 1, y: 64, z: 0 }, distance: 1, ...IN_REACH_DEFAULTS, ...over });

export type Choice = { kind: string; reason?: string };

/** The kind of a decision and, for a response, its reason; a constrained decision keeps only its kind. */
export function choice(input: CombatDecisionFacts, purpose: CombatPurpose = { kind: "automatic" }): Choice {
  const result = decideCombatResponse(input, purpose);
  return "reason" in result && result.kind !== "constrained" ? { kind: result.kind, reason: result.reason } : { kind: result.kind };
}
