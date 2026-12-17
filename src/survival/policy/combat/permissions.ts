import { isDeepStrictEqual } from "node:util";
import type { FamilyIndex } from "../../../world/item-families.js";
import type { CombatPolicy } from "./contract.js";
export function permitsHide(policy: Readonly<CombatPolicy>, recoveryAvailable: boolean): boolean {
  return (
    policy.hide === "when_exposed" ||
    (policy.hide === "when_recovery_possible" && policy.recover !== "never" && recoveryAvailable)
  );
}

/**
 * A hide that protects instead of healing (reason `cover`, a bot with no recovery source): `never` forbids it,
 * the two others permit it, whatever food is carried and whatever `recover` says (owner O1(a), P4-26).
 */
export function permitsProtectiveHide(policy: Readonly<CombatPolicy>): boolean {
  return policy.hide === "when_exposed" || policy.hide === "when_recovery_possible";
}

/** Keep weapon eligibility identical in ordinary, prepared, and retreat combat. */
export function permittedCombatItems<Item extends { name: string }>(
  index: FamilyIndex,
  items: readonly Item[],
  policy: Readonly<CombatPolicy>,
): Item[] {
  return items.filter((item) => {
    const families = index.itemFamilies(item.name);
    return families.includes("bow") ? policy.bow : families.includes("shield") ? policy.shield : true;
  });
}

/** Only changed permissions consumed by this response require physical reconciliation. */
export function responsePolicyChanged(
  before: Readonly<CombatPolicy>,
  after: Readonly<CombatPolicy>,
  response: "fight" | "hide" | "evade" | "deflect",
): boolean {
  return !isDeepStrictEqual(responsePermissions(before, response), responsePermissions(after, response));
}

/** The same projection governs active settlement and failed-scope invalidation. */
export function responsePermissions(policy: Readonly<CombatPolicy>, response: "fight" | "hide" | "evade" | "deflect") {
  if (response === "deflect") return { melee: policy.melee };
  const terrain = { melee: policy.melee, dig: policy.terrain.dig, place: policy.terrain.place };
  const recovery = {
    recover: policy.recover,
    engage_min_health: policy.engage_min_health,
    recover_to_health: policy.recover_to_health,
    recovery_timeout_ms: policy.recovery_timeout_ms,
  };
  if (response === "hide") return { ...terrain, ...recovery, hide: policy.hide };
  const defence = {
    ...terrain,
    shield: policy.shield,
    retreat: policy.retreat,
    critical_health: policy.critical_health,
    guard_min_health: policy.guard_min_health,
  };
  return response === "evade"
    ? { ...defence, evade_timeout_ms: policy.evade_timeout_ms, evade_safe_range: policy.evade_safe_range,
        evade_clear_range: policy.evade_clear_range, evade_cover_range: policy.evade_cover_range }
    : {
        ...defence,
        engagement: policy.engagement,
        bow: policy.bow,
        prefer_ranged: policy.prefer_ranged,
        ...recovery,
        protected_wait_ticks: policy.protected_wait_ticks,
        quarry_wait_ticks: policy.quarry_wait_ticks,
        enderman_wait_ticks: policy.enderman_wait_ticks,
        volley_wait_ticks: policy.volley_wait_ticks,
      };
}
