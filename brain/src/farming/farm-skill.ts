import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { askerWay } from "../asker-words.ts";
import { z } from "zod";
import { FARM_RANGE, type Step } from "../actions.ts";
import { describeMaterials } from "../building/blueprint.ts";
import type { FarmState, KnownFarm } from "../memory.ts";
import type { BotSnapshot, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { nearestClearSpot, SITE_SEARCH } from "../building/house-site.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { firstOfOwnSeed } from "../gathering/how-to-get.ts";
import { areaBoxes, claimsOver, claimsToKeepOff, describeClaimBlocker, describeOverlaps, everyArea, ignoreClaimsClause, overlapsOf } from "../protected-areas.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { levelZone } from "../skills/level-zone.ts";
import { findPlayer } from "../skills/positions.ts";
import { releaseArea } from "../skills/protect-area.ts";
import { noteArea } from "../skills/protected-areas.ts";
import { houseReserve, walkKeeping } from "../walks.ts";
import { cropStage, describeStage, nextPace } from "./growth.ts";
import { farmBox, farmPlot, plotBehind, type FarmPlot, type FarmSize } from "./plot.ts";
import { chooseSite, farmStandsOnSoil, type TillFacts } from "./site.ts";

/** Farther than this from a new farm's middle, she walks there before leveling it. */
const WALK_RANGE = 8;
/** Seeds suggested when she carries none: enough to start, the farm grows from its own harvests. */
const STARTING_SEEDS = 16;

/** What `tend_crops` reports of the plot afterwards (src/actions/tend-crops/contract.ts). */
const tendedSchema = z.object({
  tended: z.object({
    // Each of these but `crops` and `emptyFarmland` is optional: an older runtime reports none of them.
    after: z.object({
      crops: z.record(z.string(), z.number()),
      emptyFarmland: z.number(),
      dryFarmland: z.number().optional(),
      /** The age at which each crop block standing is ripe. */
      ripeAge: z.record(z.string(), z.number()).optional(),
    }),
    /** The plot as the tend found it, before it harvested (the pace measure reads it). */
    before: z.object({ crops: z.record(z.string(), z.number()) }).optional(),
    harvested: z.number().optional(),
    planted: z.number().optional(),
    skipped: z.record(z.string(), z.array(z.unknown())).optional(),
    tilledSoil: z.record(z.string(), z.number()).optional(),
    untillable: z.record(z.string(), z.array(z.unknown())).optional(),
  }),
});

/**
 * Cells `tend_crops` left as they were, counted by reason ("6 not tillable (cobblestone)"); null when none. Live
 * 2026-10-03: told only "11 cells could not be farmed; see skipped" (a list the model never sees), she guessed she
 * needed a hoe, fetched one, dropped both she carried and fetched them again.
 */
function skippedCells(skipped: Readonly<Record<string, readonly unknown[]>> | undefined): string | null {
  const reasons = Object.entries(skipped ?? {}).filter(([, cells]) => cells.length > 0);
  if (reasons.length === 0) return null;
  const total = reasons.reduce((sum, [, cells]) => sum + cells.length, 0);
  return `${total} cell${total === 1 ? "" : "s"} left as they were: ${reasons.map(([reason, cells]) => `${cells.length} ${reason}`).join(", ")}`;
}

function carried(snapshot: BotSnapshot, item: string): number {
  return snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
}

/**
 * The item a farm of `crop` is planted from, read from the runtime's drop data (no list): an item that is the seed of
 * one of its planted sources is planted as it is (wheat_seeds, carrot, potato); one that only grows on a planted
 * source (wheat) is the harvest, and its source's seed is planted instead (2026-10-03: "bring me bread" farmed `wheat`
 * and planted nothing that takes). An item with no planted source is no crop at all.
 */
export async function plantingItem(runtime: SkillContext["runtime"], crop: string): Promise<{ item: string; note: string } | { failure: string }> {
  const planted = ((await runtime.blockSources([crop]))[crop] ?? []).filter((source) => source.planted);
  if (planted.some((source) => source.seed === crop)) return { item: crop, note: "" };
  const seed = planted.find((source) => source.seed !== undefined)?.seed;
  if (seed !== undefined) return { item: seed, note: `${crop} is the harvest: planted ${seed}` };
  return { failure: `${crop} grows on no crop: a farm is planted with what a crop drops whatever its age (its seed)` };
}

/** A done result with a note appended to its detail; other results as they are. */
function withNote(result: SkillResult, note: string): SkillResult {
  return result.status === "done" && note !== "" ? { ...result, detail: `${result.detail}; ${note}` } : result;
}

/**
 * The first of these remembered farms whose ground is still soil. One whose ground is no soil any more (a plot made
 * on stone) is skipped: it is not tended again and does not shadow a farm made since (run 13 review).
 */
async function farmOnSoil(context: SkillContext, candidates: readonly KnownFarm[]): Promise<KnownFarm | undefined> {
  for (const candidate of candidates) {
    if (await farmStandsOnSoil(context.runtime, farmPlot(candidate.centre, candidate.size as FarmSize), context.soil)) return candidate;
  }
  return undefined;
}

function horizontal(a: Position, b: Position): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/**
 * Makes a crop farm the way a player starts one, or tends one she made (ADR-014): near a farm she knows (within
 * {@link FARM_RANGE} of its middle) the plot is tended, so ripe crops are harvested and replanted; elsewhere a new
 * square of soil is protected, leveled, watered in its middle from a bucket, tilled and planted. When to farm, where
 * and what to plant are the model's choices (Rule #0).
 */
export async function farm(context: SkillContext, step: Extract<Step, { skill: "farm" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  const at = step.x !== undefined && step.y !== undefined && step.z !== undefined ? { x: step.x, y: step.y, z: step.z } : null;
  const centre = at ?? snapshot.position;
  const known = await farmOnSoil(context, (context.farms ?? []).filter((candidate) => horizontal(candidate.centre, centre) <= FARM_RANGE));
  if (known !== undefined) return tendKnown(context, snapshot, known, step.crop);
  const crop = step.crop;
  if (crop === undefined) return { status: "failed", detail: "a new farm needs a crop to plant: say which item (wheat_seeds, carrot, potato, beetroot_seeds)" };
  const toward = context.requester === undefined ? null : findPlayer(snapshot, context.requester)?.position ?? null;
  const plot = at === null ? plotBehind(snapshot.position, toward, step.size) : farmPlot({ x: at.x, y: at.y - 1, z: at.z }, step.size);
  // The ground there must be tillable under the open sky; if not, the nearest plot that is, else a refusal that says why.
  // Every bot's protected areas are kept clear of, the other bots' too (plan 2026-11-25-sign-claims-a3 T14).
  const areas = await everyArea(context.runtime, plot.water);
  const claims = claimsToKeepOff(context, step.ignore_claims);
  const site = await chooseSite(context.runtime, plot, context.soil, areas, claims);
  if ("refusal" in site) {
    if (site.overlaps === undefined && site.claimed === undefined) return { status: "failed", detail: site.refusal };
    const keptOff = { areas, claims, blocked: site.overlaps ?? [], claimed: site.claimed ?? [] };
    return { status: "failed", detail: keptOffRefusal(context, plot, `a ${plot.size}x${plot.size} ${crop} farm`, keptOff) };
  }
  return makeFarm(context, snapshot, site.plot, crop, step.ignore_claims);
}

/** What a farm's site keeps off (`areas`, `claims`) and what of it is in the way (`blocked`, `claimed`). */
interface KeptOff {
  readonly areas: readonly ProtectedArea[];
  readonly claims: readonly SignClaimFact[];
  readonly blocked: readonly ProtectedArea[];
  readonly claimed: readonly SignClaimFact[];
}

/**
 * Why a farm's site is refused over protected areas or others' sign claims, and where the nearest plot clear of them
 * lies (live 2026-10-10: a farm protected over her own house, then leveling failed, and the house was undone). Claims
 * alone in the way name `ignore_claims` (spec 2026-11-25-sign-claims D6).
 */
function keptOffRefusal(context: SkillContext, plot: FarmPlot, what: string, { areas, claims, blocked, claimed }: KeptOff): string {
  const { water } = plot;
  const clear = nearestClearSpot([...areaBoxes(areas), ...claims], water, (spot) => farmBox(farmPlot(spot, plot.size)));
  const clearOf = `protected areas${claims.length === 0 ? "" : " and claimed places"}`;
  const where = clear === null
    ? `no plot clear of ${clearOf} within ${SITE_SEARCH} blocks: ${context.requester ? `${askerWay(context.requester)}, or ` : ""}farm somewhere else`
    : `the nearest plot clear of them has its middle ${describeWay(water, clear)} of this plot's middle, at ${clear.x} ${clear.y + 1} ${clear.z} (clear of ${clearOf}; its ground is checked when you farm there): farm there with those coordinates, or if that fails for its ground, farm somewhere else`;
  const overlaps = [...(blocked.length === 0 ? [] : [describeOverlaps(context, blocked)]), ...(claimed.length === 0 ? [] : [`overlaps ${claimed.map(describeClaimBlocker).join("; ")}`])].join(" and ");
  return `the site of ${what} (middle at ${water.x} ${water.y + 1} ${water.z}) ${overlaps}; ${where}${blocked.length === 0 ? ignoreClaimsClause("farm here") : ""}`;
}

async function makeFarm(context: SkillContext, snapshot: BotSnapshot, plot: FarmPlot, asked: string, ignoreClaims: boolean | undefined): Promise<SkillResult> {
  const planting = await plantingItem(context.runtime, asked);
  if ("failure" in planting) return { status: "failed", detail: planting.failure };
  const crop = planting.item;
  const what = `a ${plot.size}x${plot.size} ${crop} farm`;
  const { water } = plot;
  const waterKey = `${water.x},${water.y},${water.z}`;
  const middleBefore = (await context.runtime.blocksIn(water, water)).blocks.get(waterKey);
  const hasHoe = snapshot.inventory.some((stack) => stack.name.endsWith("_hoe"));
  const needsBucket = middleBefore !== "water" && carried(snapshot, "water_bucket") === 0 && carried(snapshot, "bucket") === 0;
  const missing = [
    ...(hasHoe ? [] : [{ item: "wooden_hoe", count: 1 }]),
    ...(needsBucket ? [{ item: "bucket", count: 1 }] : []),
    ...(carried(snapshot, crop) === 0 ? [{ item: crop, count: STARTING_SEEDS }] : []),
  ];
  // A crop that is its own seed cannot be fetched by get_items (no block drops it, and it says "farm it"): say where a first one comes from.
  if (carried(snapshot, crop) === 0) {
    const first = await firstOfOwnSeed(context.runtime, crop);
    if (first !== null) return { status: "failed", detail: `${what} needs one ${crop} to plant, and ${first}` };
  }
  // Named as the step that fetches them, as a build does: get_items adds to what she carries.
  if (missing.length > 0) return { status: "failed", detail: `${what} needs ${describeMaterials(missing)} (not carried): fetch exactly those with get_items, then farm again` };

  if (horizontal(snapshot.position, water) > WALK_RANGE) {
    context.progress?.(`walking to the site of ${what} at ${water.x} ${water.y} ${water.z}`);
    // An unfinished house's blocks are kept on the way: the walk may lay a spare, never what its walls and roof still take.
    const { keep, bill } = await houseReserve(context);
    const there = await walkKeeping(context, { x: water.x, y: water.y + 1, z: water.z }, `Walk to the site of ${what}.`, keep, bill, 3);
    if (context.signal.aborted) return { status: "stopped" };
    if (there.status !== "succeeded") return { status: "failed", detail: `could not reach the site of ${what}: ${there.error ?? there.status}` };
  }
  // A plot clear of every protected area and others' claims before anything is protected or dug, and if not, where the
  // nearest clear one is (live 2026-10-10: a farm protected over her own house, then leveling failed, and the house was undone).
  const areas = await everyArea(context.runtime, plot.water);
  const claims = claimsToKeepOff(context, ignoreClaims);
  const box = farmBox(plot);
  const keptOff = { areas, claims, blocked: overlapsOf(areas, box), claimed: claimsOver(claims, box) };
  if (keptOff.blocked.length > 0 || keptOff.claimed.length > 0) return { status: "failed", detail: keptOffRefusal(context, plot, what, keptOff) };
  // Protected before the first change, ring included: her own gathering never digs or tramples into it (ADR-012).
  const protection = await context.runtime.protectRegion({
    ...box,
    label: `farm ${crop}`,
    reason: `Keep my own digging out of the ${crop} farm I am making.`,
  });
  if (protection.status === "failed") return { status: "failed", detail: `could not protect the site of ${what}: ${protection.error}` };
  noteArea(context, protection.area);
  // A farm that cannot be finished gives its plot back (live 2026-10-03: a worn-out shovel stopped the leveling, the
  // plot stayed protected, and every new try from a step aside was refused over it).
  let result: SkillResult = { status: "stopped" };
  try {
    result = await prepareAndPlant(context, plot, crop, what, protection.area.regionId);
    return withNote(result, planting.note);
  } finally {
    if (result.status !== "done") await releaseArea(context, protection.area.regionId);
  }
}

/** A protected new plot leveled, watered in its middle, tilled and planted. */
async function prepareAndPlant(context: SkillContext, plot: FarmPlot, crop: string, what: string, regionId: number): Promise<SkillResult> {
  const { water } = plot;
  const waterKey = `${water.x},${water.y},${water.z}`;
  context.progress?.(`making ${what}: leveling its ground`);
  // The middle cell is left as it is: water already there stays, the hole for the water is dug next.
  const leveled = await levelZone(context, { minX: plot.min.x, maxX: plot.max.x, minZ: plot.min.z, maxZ: plot.max.z }, water.y + 1, `the site of ${what}`, {
    below: 1,
    placedLater: new Set([waterKey]),
    // Soil a hoe can till (live 2026-10-03: hollows filled with spare cobblestone were "not tillable").
    fillWith: "dirt",
  }, [], [regionId]);
  if (leveled.status !== "done") return leveled.status === "stopped" ? leveled : { status: "failed", detail: `could not level the site of ${what}: ${leveled.detail}` };

  const middle = (await context.runtime.blocksIn(water, water)).blocks.get(waterKey);
  if (middle !== "water") {
    if (middle !== undefined && middle !== "air") {
      // An air cell of build_structure, which works inside her own farm region (live 2026-10-03: collect_block refused
      // the hole there, the farm being protected before it is dug).
      const hole = { blocks: [{ x: water.x, y: water.y, z: water.z, block_name: DIG_CLEAR_BLOCK }], remove_wrong_blocks: true };
      const dug = await context.body.act("build_structure", hole, `Dig the hole for the water of ${what}.`, { signal: context.signal });
      if (context.signal.aborted) return { status: "stopped" };
      if (dug.status !== "succeeded") return { status: "failed", detail: `could not dig the water hole of ${what}: ${dug.error ?? dug.status}` };
    }
    if (carried(await context.runtime.status(), "water_bucket") === 0) {
      context.progress?.(`making ${what}: fetching water in a bucket`);
      const filled = await context.body.act("use_bucket", { action: "fill", liquid: "water" }, `Fill a bucket with water for ${what}.`, { signal: context.signal });
      if (context.signal.aborted) return { status: "stopped" };
      if (filled.status !== "succeeded") return { status: "failed", detail: `could not fill a bucket with water for ${what}: ${filled.error ?? filled.status}` };
    }
    const poured = await context.body.act("use_bucket", { action: "pour", liquid: "water", x: water.x, y: water.y, z: water.z }, `Pour the water in the middle of ${what}.`, { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    if (poured.status !== "succeeded") return { status: "failed", detail: `could not pour the water of ${what}: ${poured.error ?? poured.status}` };
  }

  context.progress?.(`making ${what}: tilling and planting it`);
  const now = new Date().toISOString();
  return tend(context, plot, crop, crop, { madeAt: now }, `made ${what} around ${water.x} ${water.y} ${water.z}`);
}

async function tendKnown(context: SkillContext, snapshot: BotSnapshot, known: KnownFarm, asked: string | undefined): Promise<SkillResult> {
  const plot = farmPlot(known.centre, known.size as FarmPlot["size"]);
  const planting = asked === undefined ? { item: known.crop, note: "" } : await plantingItem(context.runtime, asked);
  if ("failure" in planting) return { status: "failed", detail: planting.failure };
  const wanted = planting.item;
  // Planting is asked only with the item carried: without it the harvest still replants its own cells from the drops.
  const plant = carried(snapshot, wanted) > 0 ? wanted : null;
  context.progress?.(`tending your ${known.crop} farm: harvesting what is ripe and replanting`);
  return withNote(await tend(context, plot, known.crop, plant, { madeAt: known.madeAt, previous: known }, `tended your ${known.crop} farm around ${known.centre.x} ${known.centre.y} ${known.centre.z}`), planting.note);
}

/**
 * What a tend says of the ground (SF2): each block name a hoe was used on without the block changing (`untillable`)
 * counts once against it, at this plot (all its cells of one call are one place), then each soil a till worked on
 * clears its name, so one call with both leaves the name usable. Skip reasons teach nothing: a hoe that broke or a use
 * that timed out says nothing of the block (run 14b). The facts refuse a name only on failures at different places
 * and for a while (see {@link TillFacts}).
 */
function learnSoil(soil: TillFacts | undefined, plot: FarmPlot, tended: { readonly untillable?: Readonly<Record<string, readonly unknown[]>> | undefined; readonly tilledSoil?: Readonly<Record<string, number>> | undefined } | undefined): void {
  if (soil === undefined) return;
  for (const [block, cells] of Object.entries(tended?.untillable ?? {})) {
    if (cells.length > 0) soil.failed(block, plot.water);
  }
  for (const block of Object.keys(tended?.tilledSoil ?? {})) soil.tilled(block);
}

/**
 * The block a farm's crop item is planted as (`wheat_seeds` -> `wheat`), from the runtime's drop data; null when the
 * item has no planted source or the lookup fails (the tend goes on without a stage).
 */
async function plantedBlock(runtime: SkillContext["runtime"], crop: string): Promise<string | null> {
  try {
    return ((await runtime.blockSources([crop]))[crop] ?? []).find((source) => source.planted)?.block ?? null;
  } catch {
    return null;
  }
}

/** One `tend_crops` over the plot, then the farm remembered as it stands. */
async function tend(context: SkillContext, plot: FarmPlot, crop: string, plant: string | null, made: { madeAt: string; previous?: KnownFarm }, doneDetail: string): Promise<SkillResult> {
  const input = { x1: plot.min.x, z1: plot.min.z, x2: plot.max.x, z2: plot.max.z, y: plot.water.y, ...(plant !== null && { plant }) };
  // Resolved before the tend: the farm's own crop block is what its stage is the mean age of.
  const cropBlock = await plantedBlock(context.runtime, crop);
  const near = made.previous === undefined ? null : context.nearMinutes?.(made.previous) ?? null;
  const outcome = await context.body.act("tend_crops", input, `Farm my ${crop} plot.`, { signal: context.signal });
  if (context.signal.aborted || outcome.status === "cancelled") {
    if (made.previous !== undefined) context.rememberFarm?.({ ...made.previous, paceFresh: false });
    return { status: "stopped" };
  }
  const tended = tendedSchema.safeParse(outcome.result).data?.tended;
  learnSoil(context.soil, plot, tended);
  const after = tended?.after;
  const left = skippedCells(tended?.skipped);
  const crops = Object.entries(after?.crops ?? {});
  const growth = after === undefined || cropBlock === null ? null : cropStage(after.crops, after.ripeAge?.[cropBlock], cropBlock);
  const before = tended?.before === undefined || cropBlock === null ? null : cropStage(tended.before.crops, after?.ripeAge?.[cropBlock] ?? made.previous?.state.ripeAge, cropBlock);
  const pace = nextPace(made.previous, before?.stage ?? null, near);
  const state: FarmState = {
    planted: crops.reduce((sum, [, count]) => sum + count, 0),
    ripe: crops.filter(([key]) => key.endsWith(" ripe")).reduce((sum, [, count]) => sum + count, 0),
    empty: after?.emptyFarmland ?? 0,
    ...(growth !== null && growth),
    ...(after?.dryFarmland !== undefined && { dry: after.dryFarmland }),
  };
  const snapshot = await context.runtime.status();
  if (after !== undefined) {
    context.rememberFarm?.({ crop, size: plot.size, centre: plot.water, madeAt: made.madeAt, tendedAt: new Date().toISOString(), state, dimension: snapshot.dimension, ...(pace !== undefined && { pace }), paceFresh: true });
  }
  // Why farmland stays empty, as the step that fixes it (live 2026-10-03: told only "4 farmland empty", the model
  // tended the farm three more times).
  const seeds = carried(snapshot, crop);
  // The farm is only part planted: the same step plants the rest once the seeds are carried.
  const more = state.empty > 0 && seeds === 0;
  const empty = more
    ? `${state.empty} farmland empty because you carry no ${crop}: get_items ${crop} ${state.empty}, then farm again to plant them`
    : `${state.empty} farmland empty`;
  const growing = describeStage(state);
  const summary = `${state.planted} planted, ${state.ripe} ripe, ${empty}${growing === "" ? "" : `, ${growing}`}`;
  const goesOn = more ? { goesOn: `empty ${state.empty}` } : {};
  if (outcome.status === "succeeded") return { status: "done", detail: `${doneDetail}: ${summary}`, ...goesOn };
  if (outcome.status === "partial") return { status: "done", detail: `${doneDetail}, partly: ${summary}; ${left ?? outcome.error ?? ""}`, ...goesOn };
  // Ground of air: the plot hangs in a cave or over a pit (live 2026-10-09: Ayla, in a cave at y 10, farmed "near my
  // current position" 20 times, each "25 not tillable (air)").
  const noGround = (tended?.skipped?.["not tillable (air)"]?.length ?? 0) >= plot.size * plot.size
    ? `; there is no ground at y ${plot.water.y} here (a cave or a pit): farm on grass or dirt under the open sky, at its height`
    : "";
  return { status: "failed", detail: `farming the ${crop} plot around ${plot.water.x} ${plot.water.y} ${plot.water.z} stopped: ${left === null ? (outcome.error ?? outcome.status) : `${summary}; ${left}`}${noGround}` };
}
