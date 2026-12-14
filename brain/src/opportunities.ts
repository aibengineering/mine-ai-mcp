import { describeActivity, type Activity } from "./activities.ts";
import { caringHints, type WeightedNeed } from "./caring.ts";
import { FIRST_TOOL_FAMILIES } from "./caring-finders.ts";
import type { BlockRole } from "./building/blueprint.ts";
import type { CheapHouse } from "./building/materials.ts";
import type { KnownFarm } from "./memory.ts";
import { describeNearTend, ripeInNearMinutes, type Near } from "./farming/growth.ts";
import { HINTS } from "./prompt-budget.ts";
import type { BotSnapshot, Position } from "./runtime-client.ts";
import type { UnfinishedHouse } from "./skills.ts";

/**
 * The tasks a character looks for (spec 2026-10-03-specialisations-preferences, section 4): code perceives, the model
 * chooses. Each finder is a pure function over what the brain already knows and states a fact worth acting on, tagged
 * with the kind of work it is; the goal tier sees them beside its tastes and may ignore them all (Rule #0: nothing here
 * decides what to do).
 */
export interface Opportunity {
  /** The kinds of work it would take; several when there are several ways (food: farming, hunting or cooking). */
  readonly activities: readonly Activity[];
  readonly text: string;
  /** A shown caring need: never dropped when the prompt budget shrinks the hint list. */
  readonly pressing?: boolean;
}

/** A material a house of her own still needs, and the work that gets it (as `get_items` would). */
export interface Shortfall {
  readonly item: string;
  readonly count: number;
  readonly activity: Activity;
}

export type { CheapHouse } from "./building/materials.ts";

export interface OpportunityFacts {
  readonly now: number;
  readonly snapshot: BotSnapshot;
  readonly farms: readonly KnownFarm[];
  readonly nearMinutes?: (farm: KnownFarm) => Near | null;
  readonly unfinished: UnfinishedHouse | null;
  /** Whether she knows a house she built for herself. */
  readonly ownHome: boolean;
  /** What her style's small house needs beyond what she carries; looked up only while she has no home. */
  readonly houseShortfall: readonly Shortfall[];
  /** The cells per role of her style's small house (air excluded); looked up only while she has no home. */
  readonly smallHouse: readonly { readonly role: BlockRole; readonly count: number }[];
  /** Carried blocks that fill a whole cell, most first, at most five: what `build` may use for a part; looked up only while she has no home. */
  readonly carriedBlocks: readonly { readonly name: string; readonly count: number }[];
  /**
   * The cheap house, read only while she has no home: the shortest most-carried-first list of full, non-falling blocks
   * that covers every structural part of the small house (and whether a door is carried), else the biggest part, what it
   * takes and the most carried full block. Absent for a caller that does not look it up.
   */
  readonly cheapHouse?: CheapHouse;
  /** Her own house built with other blocks than her style's (it counts as her home), and what improving it needs. */
  readonly temporaryHouse: {
    readonly door: Position;
    readonly roles: readonly { readonly role: BlockRole; readonly block: string; readonly style: string }[];
    readonly shortfall: readonly Shortfall[];
  } | null;
}

/** Shown to the goal tier at most: more is a list to read, not a hint (the one cap on hints, `prompt-budget.ts`). */
export const MAX_OPPORTUNITIES = HINTS.lines;
/** Fallback while no pace is measured (spec 2026-11-07-p4-08b-crops, open choice 3); measured r35 growth: reports/2026-11-08-p4-08b-crop-growth.md. */
const FARM_RECHECK_MINUTES = 20;

function minutesSince(iso: string, now: number): number {
  return Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
}

/** The farm and how far it is: what tending it costs is in front of the model (live 2026-10-04: one 200 blocks off). */
function where(farm: KnownFarm, facts: OpportunityFacts): string {
  const { x, z } = facts.snapshot.position;
  const away = Math.round(Math.hypot(farm.centre.x - x, farm.centre.z - z));
  return `your ${farm.crop} farm around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z}, ${away} blocks away,`;
}

/** Farms with ripe crops observed, a ripe estimate from near time, or the no-pace fallback. */
function farmsToHarvest(facts: OpportunityFacts): Opportunity[] {
  return facts.farms.flatMap((farm) => farmToHarvest(farm, facts));
}

/** One farm worth checking, using its observed ripe cells or measured growth; no pace keeps the old fallback. */
function farmToHarvest(farm: KnownFarm, facts: OpportunityFacts): Opportunity[] {
  const minutes = minutesSince(farm.tendedAt, facts.now);
  const near = facts.nearMinutes?.(farm) ?? null;
  const remaining = ripeInNearMinutes(farm, near);
  const estimatedRipe = remaining !== null && remaining <= 0;
  if (farm.state.ripe === 0 && !estimatedRipe && (farm.pace !== undefined || minutes < FARM_RECHECK_MINUTES)) return [];
  const distance = Math.round(Math.hypot(farm.centre.x - facts.snapshot.position.x, farm.centre.z - facts.snapshot.position.z));
  const shortWhere = `your ${farm.crop} farm ${distance} blocks away`;
  if (estimatedRipe) return [{ activities: ["farming"], text: `${shortWhere}: ripe by now at seen pace (${describeNearTend(farm, minutes, near)})` }];
  if (farm.pace !== undefined) return [{ activities: ["farming"], text: `${shortWhere} was tended ${minutes} min ago (${farm.state.ripe} ripe then; ${describeNearTend(farm, minutes, near)})` }];
  const { stage, ripeAge } = farm.state;
  if (stage !== undefined && ripeAge !== undefined) return [{ activities: ["farming"], text: `${shortWhere} was tended ${minutes} min ago (${farm.state.ripe} ripe then; stage ${stage.toFixed(1)} of ${ripeAge}; no pace known yet)` }];
  return [{ activities: ["farming"], text: `${where(farm, facts)} was tended ${minutes} min ago (${farm.state.ripe} ripe then)` }];
}

function farmsToSow(facts: OpportunityFacts): Opportunity[] {
  const carries = (item: string) => facts.snapshot.inventory.some((stack) => stack.name === item);
  // Seeds gathered for a farm are time for farming (run 11, 2026-10-14: what a thing is for is its activity).
  return facts.farms.flatMap((farm) => farm.state.empty === 0 || carries(farm.crop)
    ? []
    : [{ activities: ["farming"], text: `${where(farm, facts)} has ${farm.state.empty} empty farmland and you carry no ${farm.crop}` }]);
}

/**
 * No farm yet, and what a new one takes that she does not carry (the `farm` skill's own needs: a hoe, a bucket for its
 * water, something to plant). Run 11 (2026-10-14): the farming lovers never learnt what a farm needs until a `farm` step
 * was refused, and some never tried one.
 */
function noFarm(facts: OpportunityFacts): Opportunity[] {
  if (facts.farms.length > 0) return [];
  const inventory = facts.snapshot.inventory;
  const missing = [
    ...(inventory.some((stack) => stack.name.endsWith("_hoe")) ? [] : ["no hoe"]),
    ...(inventory.some((stack) => stack.name === "bucket" || stack.name === "water_bucket") ? [] : ["no bucket"]),
  ];
  const carried = missing.length === 0 ? "" : `; you carry ${missing.join(", ")}`;
  return [{ activities: ["farming"], text: `you have no farm yet: a new one takes a hoe, a bucket for its water and seeds to plant (wheat_seeds come from breaking grass)${carried}; get_items fetches what is missing, then farm` }];
}

function unfinishedHouse(facts: OpportunityFacts): Opportunity[] {
  const house = facts.unfinished;
  if (house === null) return [];
  const { x, y, z } = house.site.door;
  return [{ activities: ["building"], text: `your unfinished ${house.kind}, door at ${x} ${y} ${z}` }];
}

/**
 * The missing materials of a house as one building line, grouped by the work that gets them: `<what> needs 22 more
 * oak_log (cutting wood); 16 more cobblestone (mining)`. A house's materials are time *for* building, whatever work
 * fetches them (run 11, 2026-10-14: tagged by that work, "a house needs 16 more cobblestone" was chosen as mining).
 */
function shortfallLines(what: string, missing: readonly Shortfall[]): Opportunity[] {
  if (missing.length === 0) return [];
  const byActivity = new Map<Activity, Shortfall[]>();
  for (const entry of missing) byActivity.set(entry.activity, [...(byActivity.get(entry.activity) ?? []), entry]);
  const parts = [...byActivity].map(([activity, items]) => `${items.map((entry) => `${entry.count} more ${entry.item}`).join(", ")} (${describeActivity(activity)})`);
  return [{ activities: ["building"], text: `${what} needs ${parts.join("; ")}` }];
}

function houseShortfall(facts: OpportunityFacts): Opportunity[] {
  if (facts.ownHome || facts.unfinished !== null) return [];
  return shortfallLines("a house of your own", facts.houseShortfall);
}

function temporaryHouse(facts: OpportunityFacts): Opportunity[] {
  const house = facts.temporaryHouse;
  if (house === null || house.roles.length === 0) return [];
  const { x, y, z } = house.door;
  return [
    {
      activities: ["building"],
      text: `your house at door ${x} ${y} ${z} is temporary: ${house.roles.map((entry) => `${entry.role} ${entry.block}`).join(", ")} (your style: ${house.roles.map((entry) => entry.style).join(", ")})`,
    },
    ...shortfallLines("improving your house", house.shortfall),
  ];
}

/** The tools every player makes first; any tier counts (`wooden_sword`, `iron_pickaxe`, ...). */
const FIRST_TOOLS = ["sword", ...FIRST_TOOL_FAMILIES] as const;

/**
 * The gear she has, once she has tools at all (owner, 2026-10-07: Vex carried 100 raw iron and fought with a stone
 * sword, never thinking of better gear): what each first tool is, from the runtime's view of her
 * inventory; the model sees what she carries and judges whether better is within reach.
 */
function gear(facts: OpportunityFacts): Opportunity[] {
  const gearSeen = facts.snapshot.gear;
  if (gearSeen === undefined) return [];
  const tools = gearSeen.tools.filter((entry) => (FIRST_TOOLS as readonly string[]).includes(entry.class));
  if (tools.every((entry) => entry.item === null)) return [];
  const named = (entries: readonly { readonly class: string; readonly item: string | null }[]) => entries.map((entry) => entry.item ?? `no ${entry.class}`).join(", ");
  return [{
    activities: ["crafting"],
    text: `your gear: ${named(tools)} (better tools are crafted from what you mine and smelt)`,
  }];
}

/**
 * Every opportunity found, at most {@link MAX_OPPORTUNITIES}: shown caring needs first, then those of the drawn
 * activities, then the rest. Cut before the drawn ones were picked, a farming lover's
 * "no farm yet" never reached the prompt behind the house and bed lines (run 11, 2026-10-14).
 */
export function findOpportunities(facts: OpportunityFacts, drawn: readonly Activity[] = [], caring: readonly WeightedNeed[] = []): Opportunity[] {
  const rest = [farmsToHarvest, unfinishedHouse, farmsToSow, houseShortfall, temporaryHouse, noFarm].flatMap((finder) => finder(facts));
  if (!caring.some((need) => ["weapon", "ranged", "tools"].includes(need.kind))) rest.push(...gear(facts));
  return [...caringHints(caring), ...drawnFirst(rest, drawn)].slice(0, MAX_OPPORTUNITIES);
}

/** The opportunities for the drawn activities first, then the others, each group in its order: none is dropped. */
export function drawnFirst(opportunities: readonly Opportunity[], drawn: readonly Activity[]): Opportunity[] {
  const wanted = (opportunity: Opportunity) => opportunity.activities.some((activity) => drawn.includes(activity));
  return [...opportunities.filter(wanted), ...opportunities.filter((opportunity) => !wanted(opportunity))];
}

/** One line each, `- (farming) ...`, for the goal tier's situation. */
export function describeOpportunities(opportunities: readonly Opportunity[]): string {
  if (opportunities.length === 0) return "none that you know of";
  return opportunities.map((opportunity) => `\n${opportunityLine(opportunity)}`).join("");
}

/** One hint as the goal tier reads it, `- (farming) ...`; the prompt budget counts its characters from here too. */
export function opportunityLine(opportunity: Opportunity): string {
  return `- (${opportunity.activities.map(describeActivity).join(", ")}) ${opportunity.text}`;
}
