// Combat a3 T1: an on-foot evade reads the combat decision again when a ranged contact joins, to hand the body to a hide.
import { decideCombatResponse, type CombatDecisionFacts, type CombatPurpose } from "./decision.js";
import type { HostileDirective } from "./response.js";

export type ReconsideredHide = Extract<HostileDirective, { kind: "hide" }>;

/** What an evade asks for at each look: the hide its caller's fresh reading selects now, or null. */
export type EvadeReconsideration = () => ReconsideredHide | null;

/** An evade request; only the hostile reflex's on-foot evade carries a `reconsider`, every other caller keeps none. */
export type ReconsiderableEvade = Extract<HostileDirective, { kind: "evade" }> & { readonly reconsider?: EvadeReconsideration };

/**
 * The hide the unchanged decision picks once a ranged contact the evade did not begin with is among the exposed contacts.
 * `selectedIds` are the request's own threat ids (not the evade's mutable joined set), so a contact an earlier veto
 * (water, an answered hide) kept out is judged again as soon as its facts change. It grants no hide permission and asks
 * for no second flight: only the decision's own hide comes back, everything else is null.
 */
export function decideEvadeReconsideration(facts: CombatDecisionFacts, purpose: Extract<CombatPurpose, { kind: "automatic" }>,
  selectedIds: readonly number[]): ReconsideredHide | null {
  const selected = new Set(selectedIds);
  if (!facts.contacts.some((contact) => contact.ranged && contact.relationship.avoid && !selected.has(contact.id))) return null;
  const directive = decideCombatResponse(facts, purpose);
  return directive.kind === "hide" ? directive : null;
}
