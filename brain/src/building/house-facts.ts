// What the agent tells the model about its houses, read from the templates: an unfinished house's bill, its own small house, a temporary house's roles.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import type { KnownPlace } from "../mind.ts";
import type { OpportunityFacts } from "../opportunities.ts";
import type { Position } from "../runtime-client.ts";
import type { UnfinishedHouse } from "../skills.ts";
import { BUILD_ROLES, shortfall, type MaterialCount, type Variants } from "./blueprint.ts";
import { improvement, temporaryRoles } from "./materials.ts";
import { chooseSite, planTemplate, type HousePlan, type Materials, type Site } from "./plan.ts";
import { classicTemplate, templateOfHouse, TEMPLATES, type Template } from "./templates.ts";

type Inventory = readonly { readonly name: string; readonly count: number }[];

/** What the plan of an unfinished house reads from its record: which template, and the materials and substitute shapes it is built with. */
export interface UnfinishedHouseRecord {
  readonly template?: string;
  readonly kind?: string;
  readonly style?: string;
  readonly size?: string;
  readonly site: Site;
  readonly materials?: Materials;
  readonly shapes?: Variants;
}

/**
 * How the texts name the unfinished build: "your unfinished <kind>", then "for <player>" when it was built for another
 * player (`owner` set and not `self`, case-insensitive). An owner with no `self` to compare is said: `build` records
 * one then only as the asker (`build-house.ts:103`). A build of its own, or an older record with no owner: no name.
 */
export function unfinishedName(house: Pick<UnfinishedHouse, "kind" | "owner">, self: string | undefined): string {
  const forOther = house.owner !== undefined && house.owner.toLowerCase() !== self?.toLowerCase();
  return `your unfinished ${house.kind}${forOther ? ` for ${house.owner}` : ""}`;
}

/**
 * The plan of an unfinished house as `build` plans it: its template (by `templateOfHouse`), at its site, with the materials and
 * the substitute shapes saved in its record; null for a house nobody has a template for any more. Every reader of an unfinished
 * house (its bill, its reserve, its claim, the resume box) plans it here, so none bills full blocks for cells built as stairs or slabs.
 */
export function unfinishedHousePlan(house: UnfinishedHouseRecord, templates: ReadonlyMap<string, Template> = TEMPLATES): HousePlan | null {
  const template = templateOfHouse(house, templates);
  return template === undefined ? null : planTemplate(template, house.site, house.materials ?? {}, house.shapes ?? {});
}

/** The item kinds an unfinished house is built of; none for a house nobody has a template for any more (never throws: read every step). */
export function houseBillItems(house: UnfinishedHouseRecord | null): string[] {
  return (house === null ? null : unfinishedHousePlan(house))?.bill.map((entry) => entry.item) ?? [];
}

/** The persona's own small house: its classic template at the style it likes (none shipped: no small house to tell about). */
export function ownSmallHouse(style: string | undefined, position: Position): HousePlan | null {
  const template = classicTemplate(style, "small");
  return template === undefined ? null : planTemplate(template, chooseSite(position, null));
}

/** What a house is made of: its cells per role (air excluded), in the order of the roles. */
export function rolesOf(plan: HousePlan | null): OpportunityFacts["smallHouse"] {
  const cells = plan?.cells ?? [];
  return BUILD_ROLES.map((role) => ({ role, count: cells.filter((cell) => cell.role === role && cell.block !== DIG_CLEAR_BLOCK).length })).filter((entry) => entry.count > 0);
}

/** A temporary house's door, its temporary roles and what improving them needs beyond `inventory`; null for a house nobody has a template for any more (nothing to swap back). */
export function temporaryHouseLack(house: NonNullable<KnownPlace["house"]>, inventory: Inventory): { door: Position; roles: NonNullable<OpportunityFacts["temporaryHouse"]>["roles"]; missing: MaterialCount[] } | null {
  const template = templateOfHouse(house);
  if (template === undefined) return null;
  const roles = temporaryRoles(house.materials, template, house.plainRoles);
  return {
    door: house.door,
    // A plain part with the template's own block (a house from a list of blocks) is the template's stairs or slabs later.
    roles: roles.map((role) => house.materials[role] === undefined
      ? { role, block: template.palette[role]!, own: template.variants[role]?.stairs ?? template.palette[role]! }
      : { role, block: house.materials[role]!, own: template.palette[role]! }),
    missing: shortfall(improvement(template, house, roles).bill, inventory),
  };
}
