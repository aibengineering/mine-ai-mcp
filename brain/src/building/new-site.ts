// What a new house's site meets before anything is protected or dug: the protected areas and others' sign claims in the
// way and where the nearest clear site is, and what the new house would do to the unfinished one on record.
import { askerWay } from "../asker-words.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { areaBoxes, claimsOver, describeClaimBlocker, describeSiteBlocker, earlierProtections, ignoreClaimsClause, overlapsOf } from "../protected-areas.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import type { Facing } from "./blueprint.ts";
import { unfinishedName } from "./house-facts.ts";
import { groundedDoor, nearestClearSite, SITE_SEARCH, siteBox } from "./house-site.ts";
import type { HousePlan } from "./plan.ts";
import { STRUCTURE_WORDS } from "./structures.ts";
import type { Template } from "./templates.ts";

/**
 * What a new house's site meets: a refusal naming the protected areas and others' sign claims (`claims`: empty when the
 * step ignores them) in the way and where the nearest site clear of both is, null when it is clear. A claim is a fact
 * and a default, never a protection: when claims alone are in the way, the refusal names `ignore_claims` (spec
 * 2026-11-25-sign-claims D6).
 */
export async function siteRefusal(context: SkillContext, site: { template: Template; plan: HousePlan; what: string; areas: readonly ProtectedArea[]; claims: readonly SignClaimFact[]; unfinished: UnfinishedHouse | null | undefined; untracked: string; toward: Position | null; facing?: Facing }): Promise<SkillResult | null> {
  const { template, plan, what, areas, claims, unfinished, untracked, toward, facing } = site;
  const box = siteBox(plan);
  const { entry } = STRUCTURE_WORDS[plan.template.structure];
  const blocked = overlapsOf(areas, box);
  const claimed = claimsOver(claims, box);
  if (blocked.length === 0 && claimed.length === 0) return null;
  // The unfinished house's own area among the blockers is described with its step already (`describeSiteBlocker`): no second note.
  const ownArea = unfinished !== null && unfinished !== undefined && earlierProtections(context, unfinished.kind, unfinished.site.door, -1, blocked).length > 0;
  const found = nearestClearSite([...areaBoxes(areas), ...claims], template, plan.site, toward, facing);
  const clear = found === null ? null : await groundedDoor(context.runtime, found);
  const where = clear === null
    ? `no site clear of protected areas${claims.length === 0 ? "" : " and claimed places"} within ${SITE_SEARCH} blocks: ${context.requester ? `${askerWay(context.requester)}, or ` : ""}build somewhere else`
    : `the nearest site clear of them has its ${entry} ${describeWay(plan.site.door, clear)} of this one's ${entry}, at ${clear.x} ${clear.y} ${clear.z}: build there with those coordinates${context.requester ? `, or ${askerWay(context.requester)}` : ""}`;
  const houses = { self: context.self, unfinished, places: context.places?.() ?? [], templates: context.templates };
  const blockers = [...blocked.map((area) => describeSiteBlocker(houses, area)), ...claimed.map(describeClaimBlocker)].join("; ");
  const override = blocked.length === 0 ? ignoreClaimsClause("build here") : "";
  return { status: "failed", detail: `the site of ${what} (${entry} at ${plan.site.door.x} ${plan.site.door.y} ${plan.site.door.z}) overlaps ${blockers}${ownArea ? "" : untracked}; ${where}${override}` };
}

/** A new house replaces the record of an unfinished one: the result says so, and where the old house's area stays protected. */
export function replacedHouseNote(context: SkillContext, unfinished: UnfinishedHouse | null | undefined, areas: readonly ProtectedArea[]): string {
  if (unfinished === null || unfinished === undefined) return "";
  const { door } = unfinished.site;
  const held = earlierProtections(context, unfinished.kind, door, -1, areas).map((id) => `#${id}`);
  return `; ${unfinishedName(unfinished, context.self)} at ${door.x} ${door.y} ${door.z} is no longer tracked${held.length === 0 ? "" : `; its area ${held.join(", ")} stays protected until released (release_area)`}`;
}
