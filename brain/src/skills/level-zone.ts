// Making a zone flat at a walking level: the protection of its margin, the plan, the tools and fill, the batches.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { askerWay } from "../asker-words.ts";
import { SUPPORT_REACH, levelBox, levelPlan, partPlanFor, type LevelOptions, type TerrainCell, type Zone } from "../building/terrain.ts";
import { lostToolClass, remadeClause, ToolLosses, toolToMake } from "../building/tool-loss.ts";
import type { Stacks } from "../gathering/stacks.ts";
import { carriesFamily } from "../inventory-room.ts";
import { heldCounts, spareCounter } from "../relations/items.ts";
import { areaKey, errorCode, type BotRuntime, type ItemCount, type SignClaimFact } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { getItems } from "./get-items.ts";
import { releaseArea } from "./protect-area.ts";
import { describeOverlaps, LEVELING_LABEL, noteArea, overlapsOf } from "./protected-areas.ts";
import { claimsOver, describeClaimBlocker, everyArea, ignoreClaimsClause, ownLevelingOver } from "../protected-areas.ts";
import { auditSuffix, onlyRefused } from "./structure-audit.ts";

/** Tools a leveling job replaces when they wear out before it gives up (in all, and of one class). */
const LEVEL_TOOL_LOSSES = { perClass: 6, total: 6 };
/** Blocks around a leveling zone where she never digs her fill, and how deep under its level. */
const FILL_MARGIN = 4;
export const FILL_MARGIN_BELOW = 8;

/**
 * What a leveling that ended `done` changed: the blocks it moved, and the cells it left because it may not dig them.
 * When it leveled only a `part` of the zone, `rest` is about the blocks the zone's plan still moves outside it.
 */
export interface LevelCounts {
  readonly moved: number;
  readonly left: number;
  readonly rest?: number;
  readonly part?: Zone;
}

/**
 * How a zone is leveled: `fillWith` the block asked for the holes; `claims` others' sign claims the zone keeps off
 * (spec 2026-11-25-sign-claims D6: only a `level_area` step without `ignore_claims` passes them; a house or a farm
 * checked its own site already, and their `ignore_claims` must not be undone here); `report` hears the counts of a
 * `done` (a tile that moved nothing is level: plan 2026-11-29-build-scale); `part`: over the `budget`, level a part of
 * the zone that fits it instead of refusing (plan 2026-11-29-build-scale-a1; only `level_area` asks).
 */
type LevelZoneOptions = LevelOptions & { readonly fillWith?: string; readonly claims?: readonly SignClaimFact[]; readonly report?: (counts: LevelCounts) => void; readonly part?: boolean };

/**
 * Makes `zone` flat with its walking level at `level` (feet height), the way a player would: carries the right tool
 * for every kind of block to dig (owner, 2026-10-02: "ALWAYS use tools, the corresponding best one available"), fills
 * the liquid above the level, digs from the top down, then fills the holes from the bottom up with what the dig
 * brought, fetching only what is still short (`terrain.ts`).
 */
export async function levelZone(context: SkillContext, zone: Zone, level: number, what: string, options: LevelZoneOptions = {}, reserved: readonly { readonly item: string; readonly count: number }[] = [], ownRegions: readonly number[] = []): Promise<SkillResult> {
  const { min, max } = levelBox(zone, level);
  const blocked = await levelBlockers(context, zone, level, what, options, ownRegions);
  if (blocked !== null) return blocked;
  // Her own region while she works, with a margin: fill is dug a safe distance away, never at the zone's edge or
  // under it (owner, 2026-10-02: she dug right below the zone she was leveling). A house site gets it too.
  const margin = await context.runtime.protectRegion({
    min: { x: min.x - FILL_MARGIN, y: level - FILL_MARGIN_BELOW, z: min.z - FILL_MARGIN },
    max: { x: max.x + FILL_MARGIN, y: max.y, z: max.z + FILL_MARGIN },
    label: `${LEVELING_LABEL}${zone.maxX - zone.minX + 1}x${zone.maxZ - zone.minZ + 1}`,
    reason: "Keep my own digging for fill away from the zone I am leveling.",
  });
  if (margin.status === "failed") return { status: "failed", detail: `could not set the zone aside: ${margin.error}` };
  noteArea(context, margin.area);
  try {
    return await levelInside(context, zone, level, what, options, reserved, { min, max });
  } finally {
    await releaseArea(context, margin.area.regionId);
  }
}

/**
 * What keeps `zone` from being leveled: the areas over it (hers, except `ownRegions`, and the other bots') and the
 * claims of `options.claims`; the failure that says so, or null. Her stale leveling areas over it are released first,
 * except those in `ownRegions` (a zone held while its tiles are leveled, plan 2026-11-29-build-scale).
 */
export async function levelBlockers(context: SkillContext, zone: Zone, level: number, what: string, options: Pick<LevelZoneOptions, "claims">, ownRegions: readonly number[] = []): Promise<SkillResult | null> {
  const { min, max } = levelBox(zone, level);
  // Leveling digs inside her own regions too (it runs as a build): never over an area she protects, her other houses
  // included, except the house being prepared (live 2026-10-02: a zone "between the oak_log markers" reached her house).
  // The other bots' areas too (plan 2026-11-25-sign-claims-a3 T14): the runtime refuses leveling inside them.
  const regions = await everyArea(context.runtime, { x: Math.floor((min.x + max.x) / 2), y: level, z: Math.floor((min.z + max.z) / 2) });
  // Her own leveling margins an earlier leveling left over the zone (its release in `finally` throws with a body that is down: run 17b) go first.
  const stale = ownLevelingOver(context, regions, { min, max }).filter((area) => !ownRegions.includes(area.regionId));
  for (const area of stale) await releaseArea(context, area.regionId);
  const overlapping = overlapsOf(regions, { min, max }, ownRegions);
  const claimed = claimsOver(options.claims ?? [], { min, max });
  if (overlapping.length === 0 && claimed.length === 0) return null;
  const blockers = [...(overlapping.length === 0 ? [] : [describeOverlaps(context, overlapping)]), ...(claimed.length === 0 ? [] : [`overlaps ${claimed.map(describeClaimBlocker).join("; ")}`])].join(" and ");
  const override = overlapping.length === 0 ? ignoreClaimsClause("level it") : "";
  const asker = context.requester ? `, or ${askerWay(context.requester)}` : "";
  return { status: "failed", detail: `${what} ${blockers}: choose another zone clear of ${overlapping.length + claimed.length === 1 ? "it" : "them"}${asker}${override}` };
}

/** {@link levelZone}'s work, once the zone and its margin are set aside. */
async function levelInside(context: SkillContext, zone: Zone, level: number, what: string, options: LevelZoneOptions, reserved: Reserved, box: LevelBox): Promise<SkillResult> {
  let inventory = (await context.runtime.status()).inventory;
  const keep = new Set(options.keep);
  const planOf = (target: Zone, area: LevelArea) => planWithFill(target, level, area, { ...options, keep }, spareOf(context, inventory, reserved));
  const whole = await grounded(context, box, await readLevelArea(context, box.min, box.max, 0), (read) => chooseGo(zone, read, undefined, planOf));
  if (whole.plan.floating) return floatingRefusal(what);
  if (whole.plan.batches.length === 0) {
    options.report?.({ moved: 0, left: 0 });
    return { status: "done", detail: `${what} is already level` };
  }
  // A pit is told whatever the count (run 13: a cellar dug by repeated small levels passed silently under the budget),
  // by the whole zone's plan: the far wall of a part is the zone still to level.
  const pitNote = whole.plan.pit > 0 ? ` (this digs a pit ${whole.plan.pit} deep)` : "";
  const toolLosses = new ToolLosses(LEVEL_TOOL_LOSSES);
  const remadeNotes: LevelRun["remadeNotes"] = [];
  let area = whole.area;
  let leftInAll = 0;
  // One go, but for a part of which she may not dig a single cell: the next one then, in the same step.
  for (;;) {
    const go = await grounded(context, box, area, (read) => chooseGo(zone, read, options.part ? options.budget : undefined, planOf));
    if (go.plan.floating) return floatingRefusal(what);
    const named = go.part === undefined ? what : `${what}, part x ${go.part.zone.minX}..${go.part.zone.maxX} z ${go.part.zone.minZ}..${go.part.zone.maxZ}`;
    const moves = go.plan.dug + go.plan.filled;
    if (options.budget !== undefined && moves > options.budget) return overBudget(named, go.plan, pitNote, moves, options.budget);
    const levelRun: LevelRun = { context, what: named, plan: go.plan, area: go.area, reserved, toolLosses, counts: { left: 0, done: 0 }, remadeNotes };
    const ended = await runLevelPlan(levelRun, inventory, options.fillWith);
    if (ended !== null) return ended;
    const { left } = levelRun.counts;
    leftInAll += left;
    if (go.part !== undefined && left > 0 && left >= moves) {
      // Nothing of it moved: the next step would choose the same part again, for ever. Its cells are set aside.
      for (const cell of go.plan.batches.flat()) keep.add(areaKey(cell.x, cell.y, cell.z));
      inventory = (await context.runtime.status()).inventory;
      area = go.area;
      continue;
    }
    options.report?.({ moved: go.plan.dug - left + go.plan.filled, left: leftInAll, ...(go.part !== undefined && { rest: go.part.rest, part: go.part.zone }) });
    return { status: "done", detail: `${leveledDetail(named, go.plan, left, leftInAll)}${pitNote}${remadeClause(remadeNotes)}` };
  }
}

/** "leveled X: dug N, filled M", with the support column built and the cells left (`leftInAll`; `left` of them in this plan). */
function leveledDetail(what: string, plan: LevelPlan, left: number, leftInAll: number): string {
  const around = leftInAll === 0 ? "" : ` (left ${leftInAll} cell${leftInAll === 1 ? "" : "s"} it may not dig, leveled around)`;
  const column = plan.support === 0 ? "" : ` (${plan.support} of them a support column up from the ground)`;
  return `leveled ${what}: dug ${plan.dug - left}, filled ${plan.filled}${column}${around}`;
}

/** What one go of a leveling builds: the whole zone's plan, or a part of it with the blocks the zone's plan moves outside the part. */
interface LevelGo {
  readonly area: LevelArea;
  readonly plan: LevelPlan;
  readonly part?: { readonly zone: Zone; readonly rest: number };
}

/** The whole zone's plan from `area`; over `partBudget` (none: never), the part of it `partPlanFor` gives. */
function chooseGo(zone: Zone, area: LevelArea, partBudget: number | undefined, planOf: (target: Zone, area: LevelArea) => LevelPlan): LevelGo {
  const whole = planOf(zone, area);
  const chosen = partBudget === undefined ? null : partPlanFor(zone, whole, partBudget, (part) => planOf(part, area));
  if (chosen === null) return { area, plan: whole };
  const { minX, maxX, minZ, maxZ } = chosen.part;
  // Counted cell by cell: the part's plan may hold a support column the zone's plan has not.
  const rest = whole.batches.flat().filter(({ x, z }) => x < minX || x > maxX || z < minZ || z > maxZ).length;
  return { area, plan: chosen.plan, part: { zone: chosen.part, rest } };
}

/** `choose` from `area`; when its plan floats, again from a deeper read: the ground its support column stands on is further down. */
async function grounded(context: SkillContext, { min, max }: LevelBox, area: LevelArea, choose: (area: LevelArea) => LevelGo): Promise<LevelGo> {
  const go = choose(area);
  return go.plan.floating ? choose(await readLevelArea(context, min, max, SUPPORT_REACH)) : go;
}

/** `target` planned with the fill the stacks allow ({@link fillBlockFor}). */
function planWithFill(target: Zone, level: number, area: LevelArea, options: LevelZoneOptions, has: (item: string) => number): LevelPlan {
  // How many liquid cells there are does not depend on the block: counted first with the fill of none, then planned.
  const liquid = cellCount(levelPlan(target, level, area, fillBlockFor(0, has, options.fillWith), options).phases.fillFirst);
  return levelPlan(target, level, area, fillBlockFor(liquid, has, options.fillWith), options);
}

/** The refusal of a fill with nothing to stand on. */
function floatingRefusal(what: string): SkillResult {
  return { status: "failed", detail: `leveling ${what} would build a platform in the air with no solid ground within ${SUPPORT_REACH} blocks under it: choose a nearer height` };
}

/**
 * One plan's work: its tools and first fill fetched, the liquid filled and the dig, then the holes. Null when it all
 * went through. Cells it may not touch (someone's crafting table, a block under water) are left and counted, as a
 * player would level around them (live 2026-10-02: one table on a treetop stopped a whole site).
 */
async function runLevelPlan(levelRun: LevelRun, inventory: Stacks, fillWith: string | undefined): Promise<SkillResult | null> {
  const { context, what, plan, reserved } = levelRun;
  const spare = spareOf(context, inventory, reserved);
  const needs = toolsMissing(context, plan, inventory, reserved);
  const first = cellCount(plan.phases.fillFirst);
  const firstFill = plan.phases.fillFirst[0]?.[0]?.block;
  if (firstFill !== undefined && spare(firstFill) < first) needs.push({ item: firstFill, count: first - Math.max(0, spare(firstFill)) });
  if (needs.length > 0) {
    const got = await getItems(context, needs, { purpose: `the tools${firstFill === undefined ? "" : " and fill"} to level ${what}`, means: true });
    if (got.status !== "done") return got;
  }
  const run = (batches: Batches) => buildLevelBatches(levelRun, batches);
  context.progress?.(`leveling ${what}: ${plan.dug > 0 ? "digging what stands above it" : "filling it"}`);
  const dug = await run([...plan.phases.fillFirst, ...plan.phases.dig]);
  if (dug !== null) return dug;
  const holes = cellCount(plan.phases.fillAfter);
  if (holes === 0) return null;
  return fillHoles(context, what, plan.phases.fillAfter, holes, (stacks) => spareOf(context, stacks, reserved), (count, has) => fillBlockFor(count, has, fillWith), run);
}

type LevelPlan = ReturnType<typeof levelPlan>;
type LevelArea = Awaited<ReturnType<typeof readLevelArea>>;
type LevelBox = ReturnType<typeof levelBox>;
type Reserved = readonly { readonly item: string; readonly count: number }[];
type Batches = readonly (readonly TerrainCell[])[];

/** The zone's box read from the runtime, with the game's tags on every kind of block. */
async function readLevelArea(context: SkillContext, min: LevelBox["min"], max: LevelBox["max"], below: number) {
  // One column past the zone on every side: what a layer can be placed against, and the ground around it (a pit's walls).
  const area = await context.runtime.blocksIn({ x: min.x - 1, y: min.y - below, z: min.z - 1 }, { x: max.x + 1, y: max.y, z: max.z + 1 });
  // A box read names no block tags; the game's tags tell a tree (a pit wall stops at it) from planks or a chest. A lookup that fails leaves them untagged.
  const tagged = await context.runtime.blockKinds(Object.keys(area.kinds)).catch(() => ({}) as Awaited<ReturnType<BotRuntime["blockKinds"]>>);
  return { ...area, kinds: Object.fromEntries(Object.entries(area.kinds).map(([name, kind]) => [name, { ...kind, tags: tagged[name]?.tags ?? [] }])) };
}

/** How many of an item the stacks hold beyond the blocks reserved for what comes next. */
function spareOf(context: SkillContext, stacks: Stacks, reserved: Reserved): (item: string) => number {
  // What it may spend: never the blocks reserved for what comes next (the house's own cobblestone), nor what an open trade owes.
  return spareCounter(reserved, heldCounts(context.owed?.() ?? [], stacks))(stacks);
}

/** The block that fills `count` holes: the one the request names, else cobblestone when enough is spare, else dirt. */
function fillBlockFor(count: number, has: (item: string) => number, fillWith: string | undefined): string {
  // Dirt is the fill: quick to dig with a shovel and everywhere. Cobblestone only when enough of it is spare already;
  // fetching it means mining stone (live 2026-10-02: a 42-block fill sent her mining for half an hour).
  // A fill the request names (owner, 2026-10-02: "tell her with what materials to fill") is always used.
  return fillWith ?? (has("cobblestone") >= count && has("cobblestone") > has("dirt") ? "cobblestone" : "dirt");
}

function cellCount(batches: Batches): number {
  return batches.reduce((sum, batch) => sum + batch.length, 0);
}

/** The tool of each class the plan's dig needs and the stacks do not hold: stone when the cobblestone is spare, else wood. */
function toolsMissing(context: SkillContext, plan: LevelPlan, stacks: Stacks, reserved: Reserved): { item: string; count: number }[] {
  const has = spareOf(context, stacks, reserved);
  return plan.tools
    .filter((tool) => !carriesFamily(stacks, tool))
    .map((tool) => ({ item: toolToMake(tool, has), count: 1 }));
}

/** The tool classes (game data: what each block is mined with) of the cells these batches dig clear. */
function toolsDug(area: LevelArea, batches: Batches): Set<string | null | undefined> {
  return new Set(batches.flat().filter((cell) => cell.block === DIG_CLEAR_BLOCK).map((cell) => area.kinds[area.blocks.get(areaKey(cell.x, cell.y, cell.z)) ?? ""]?.tool).filter((tool) => tool !== null && tool !== undefined));
}

/** What the batches of one leveling work from; `counts` runs on across its dig and its fill. */
interface LevelRun {
  readonly context: SkillContext;
  readonly what: string;
  readonly plan: LevelPlan;
  readonly area: LevelArea;
  readonly reserved: Reserved;
  readonly toolLosses: ToolLosses;
  /** The cells left undug because they may not be touched, and the batches sent so far. */
  readonly counts: { left: number; done: number };
  /** The tools made again from carried items (none near to replace them) in this leveling: said at the end of its result (`remadeClause`). */
  readonly remadeNotes: { readonly item: string; readonly note: string }[];
}

/** A tool lost while levelling `what`: made again from what is carried (a means fetch), unless no digging left needs its class (`digging`). */
async function levelingToolLoss(context: SkillContext, toolLosses: ToolLosses, error: string | null | undefined, work: { readonly what: string; readonly reserved: readonly ItemCount[]; readonly digging: ReadonlySet<unknown> }) {
  return toolLosses.handle(error, {
    reserved: work.reserved, ...(context.owed !== undefined && { owed: context.owed }),
    inventory: async () => (await context.runtime.status()).inventory,
    getItems: (items, purpose) => getItems(context, items, { purpose: `${purpose}, leveling ${work.what}`, means: true }),
    onLost: (toolClass) => context.toolsLost?.add(toolClass),
    stillNeeded: (toolClass) => work.digging.has(toolClass),
  });
}

/** Sends the batches to the runtime one by one; null when all went through, else the result that ends the leveling. */
async function buildLevelBatches(levelRun: LevelRun, batches: Batches): Promise<SkillResult | null> {
  const { context, what, plan, area, reserved, toolLosses, counts, remadeNotes } = levelRun;
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index]!;
    counts.done += 1;
    const blocks = batch.map(({ x, y, z, block }: TerrainCell) => ({ x, y, z, block_name: block }));
    const outcome = await context.body.act("build_structure", { blocks, remove_wrong_blocks: true }, `Level ${what}, ${counts.done}/${plan.batches.length}.`, { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    if (outcome.status === "succeeded") continue;
    // A tool worn out on the way is replaced and the batch done again, as a player crafts another shovel (live
    // 2026-10-02: a worn stone axe, then the shovel, each ended the whole job).
    // Only for the digging still to do (this batch is done again): a tool that breaks with none left is not made again.
    const digging = toolsDug(area, batches.slice(index));
    const lost = await levelingToolLoss(context, toolLosses, outcome.error, { what, reserved, digging });
    if (lost.status === "stopped" || context.signal.aborted) return { status: "stopped" };
    if (lost.status === "remade" || lost.status === "unneeded") {
      if (lost.status === "remade") context.toolsLost?.delete(lostToolClass(outcome.error)!);
      if (lost.status === "remade" && lost.note !== undefined) remadeNotes.push({ item: lost.item, note: lost.note });
      counts.done -= 1;
      index -= 1;
      continue;
    }
    const refused = errorCode(outcome.error) === "BUILD_INCOMPLETE" ? onlyRefused(outcome.result) : 0;
    if (refused > 0) {
      counts.left += refused;
      continue;
    }
    const why = lost.status === "refused" || lost.status === "failed" ? `; ${lost.note}` : "";
    return { status: "failed", detail: `leveling stopped at ${counts.done}/${plan.batches.length}: ${outcome.error ?? outcome.status}${auditSuffix(outcome.error, outcome.result)}${why}${remadeClause(remadeNotes)}` };
  }
  return null;
}

/** The holes, with what the dig brought; only the rest is fetched. Null when they are filled. */
async function fillHoles(
  context: SkillContext,
  what: string,
  batches: readonly (readonly TerrainCell[])[],
  holes: number,
  spareIn: (stacks: readonly { readonly name: string; readonly count: number }[]) => (item: string) => number,
  fillFor: (count: number, has: (item: string) => number) => string,
  run: (batches: readonly (readonly TerrainCell[])[]) => Promise<SkillResult | null>,
): Promise<SkillResult | null> {
  const has = spareIn((await context.runtime.status()).inventory);
  const fill = fillFor(holes, has);
  if (has(fill) < holes) {
    const got = await getItems(context, [{ item: fill, count: holes - Math.max(0, has(fill)) }], { purpose: `filling the holes of ${what}`, means: true });
    if (got.status !== "done") return got;
  }
  context.progress?.(`filling the ${holes} holes of ${what} with ${fill}`);
  return run(batches.map((batch) => batch.map((cell) => ({ ...cell, block: fill }))));
}

/** The refusal of a level that moves more blocks than its budget. Counted before the first block goes (run 12: a 25x25 level dug 1324 blocks; a cellar dug by repeated levels). */
function overBudget(what: string, plan: ReturnType<typeof levelPlan>, pitNote: string, moved: number, budget: number): SkillResult {
  const perColumn = new Map<string, number>();
  for (const cell of plan.phases.dig.flat()) perColumn.set(`${cell.x},${cell.z}`, (perColumn.get(`${cell.x},${cell.z}`) ?? 0) + 1);
  const deepest = Math.max(0, ...perColumn.values());
  return { status: "failed", detail: `leveling ${what} means moving ${moved} blocks (${plan.dug} to dig, ${plan.filled} to fill), up to ${deepest} deep${pitNote}; at most ${budget} blocks are moved at a time: ask for a smaller area or a nearer height` };
}
