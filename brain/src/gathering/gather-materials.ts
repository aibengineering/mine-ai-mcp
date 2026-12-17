// Gets a bill of items into the inventory the way a player would: round after round of collect, hunt, craft and smelt.
import { EMPTY_BUCKET } from "#src/world/empty-bucket.ts";
import { describeMaterials, shortfall } from "../building/blueprint.ts";
import type { Body } from "../body.ts";
import { carriesFamily } from "../inventory-room.ts";
import { ReplacementGuard, type ReplaceFirst } from "../kept-replacement.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { heldKinds, type OwedItem } from "../relations/items.ts";
import { errorCode, type BotRuntime, type ItemCount, type Position, type SignClaimFact } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { mergedKeep, NO_KEEP, type WalkKeep } from "../walk-keep.ts";
import { act, wornOutTool } from "./gather-action.ts";
import { collectAll } from "./fetch-farther.ts";
import { huntAll } from "./hunt-drops.ts";
import { SAME_HOSTILE_LIMIT, type HostileInterruptions } from "./hostile-interruptions.ts";
import { howToGet, newKnowledge, RARE_DROP_BREAKS, rareNote, type Knowledge } from "./how-to-get.ts";
import { bagCounts, freeBag, heldWithReserve, keptWithOwed } from "./held-items.ts";
import { itemsNeeding } from "./made-from.ts";
import { planRound, readyCrafts, requiresTool, smeltNeeds, smeltReady, TABLE, type Round, type SmeltJob } from "./plan-round.ts";
import { carried, type Stacks } from "./stacks.ts";
import { craft, craftAtHome, craftReplacement, smeltAtHome, type Site } from "./stations.ts";

/** Gather/craft/smelt rounds before giving up; a house takes about five (logs, table, pickaxe, stone, crafting),
 * replacing what crafting used up of the kept items (fences eat planks, planks eat logs) a few more, and glass panes
 * about ten (sand, logs, table, pickaxe, stone, furnace and fuel, glass, panes). */
const MAX_ROUNDS = 24;

export interface GatherContext extends Pick<SkillContext, "cavePolicy" | "accepted" | "onCollectEvidence"> {
  readonly runtime: BotRuntime;
  readonly body: Body;
  readonly signal: AbortSignal;
  /** The agent's interruptions, shared across gatherings so a new step cannot restart the same hostile loop. */
  readonly hostileInterruptions: HostileInterruptions;
  /**
   * Told what it starts doing now and what for, at each phase change (gathering, crafting, smelting), so the character
   * can say it (owner, 2026-10-02: under an order, she says what she does and why).
   */
  readonly progress?: (fact: string) => void;
  /** Told where a fetch is travelling to (a place it saw the block), and null when it arrived or gave up: getting nearer counts as progress for the no-gain stop. */
  readonly heading?: (target: { readonly x: number; readonly z: number } | null) => void;
  /** Drops what the work does not need to free a slot, never the `inputs` of the craft or smelt in hand; true when a slot is free now (unset: nothing is dropped unasked). */
  readonly makeRoom?: (inputs: ReadonlySet<string>) => Promise<boolean>;
  /** See {@link SkillContext.toolsLost}. */
  readonly toolsLost?: Set<string>;
  /** See {@link SkillContext.owed}: what the gathering and its crafts and smelts never spend. */
  readonly owed?: () => readonly OwedItem[];
  /** What the walks home and to a table between crafts must not lay (`navigate` `keep_items` and `reserve_items`: a stage's scaffold, see `getItems`' `walkKeep`). */
  readonly walkKeep?: WalkKeep;
  /** What the bag held when the fetch began (`gatherMaterials` sets it): the counts a walk that kept the fetched items by name keeps instead when it finds no way (`relaxedKeep`). */
  readonly walkCounts?: readonly ItemCount[];
  /**
   * Raw or made items a fetch must not craft or burn below these counts: the unfinished house's bill (`houseReserve(...).bill`,
   * the cells still wrong), so 26 logs for walls of 23 are replaced before the planks take them. Unset: raw items are crafting
   * stock (rule of 2026-10-04); a `means` fetch ignores it (plan 2026-11-14 Task 8).
   */
  readonly reserve?: readonly ItemCount[];
  /**
   * The fetch makes the means of the work in hand (a tool, a table, the fill): a craft may use kept items when no
   * replacement is near, and says so, instead of stopping with the replacement guard's sentence (plan 2026-11-14 Task 5).
   */
  readonly means?: true;
  /** See {@link SkillContext.claims}: the places a far fetch keeps off (live, read-only). */
  readonly claims?: readonly SignClaimFact[];
  /** The step asked to gather on others' claimed places too: far places inside them are offered, and each `collect_block` takes their blocks (spec 2026-11-25-sign-claims D6). */
  readonly ignoreClaims?: boolean;
  /** Wear recorded by every action in this gathering, including its walks to workstations. */
  readonly wear?: Knowledge;
  /** Confirmed replacement crafts by class, counted separately from losses of carried spares. */
  readonly toolRemakes?: Map<string, number>;
}

export type GatherResult =
  /** `usedOwn`: "used 3 oak_planks of what you carried" when crafts took items the character carried and none was near to replace them. */
  | { readonly status: "done"; readonly detail: string; readonly usedOwn?: string }
  | { readonly status: "failed"; readonly detail: string; readonly unavailable?: string; readonly sourceExhausted?: string; readonly sealedBlock?: string; /** The collect's receipt says it was refused for want of a carried tool (`sealed.toolRefused`): make the tool, never walk farther, unless `toolOutOfReach`: the next round could not make it without this very block. */ readonly toolRefused?: true; /** The receipt's `sealed.tools`, cheapest first, only beside `toolRefused`. */ readonly sealTools?: readonly string[]; readonly toolOutOfReach?: true }
  | { readonly status: "stopped" };

export type FailedGather = Extract<GatherResult, { readonly status: "failed" }>;

/** Told the inventory just before and just after one craft or smelt. */
export type Spent = (before: Stacks, after: Stacks) => void;

/**
 * Gets every item of `bill` into the inventory the way a player would: chop and dig the raw materials, craft a
 * crafting table to carry and the cheapest tool a block needs to drop anything (game data: a wooden pickaxe for
 * stone, a stone one for iron ore, made from the stone it digs first), smelt in a carried furnace what only a furnace
 * makes (glass from sand: input, fuel and the furnace itself are gathered or crafted first), then craft the rest
 * (the table and furnace are set down and picked up again). The runtime's crafting planner and its furnace recipes
 * (game data) pick the recipes; each round starts again from the real inventory, so a recipe that used another wood
 * than planned only costs another round. Crafting and smelting happen back at `home` (the build site: open ground),
 * except a lost tool, remade from carried stock at the work before collecting again.
 *
 * `keep`: what the character carried before and still wants afterwards. A craft that uses some of it up (the fences
 * asked for eat the planks it carried for the walls) adds it back to what is gathered, so fetching a few items never
 * leaves it short of the others. Not a smelt: carried raw iron is there to be smelted and coal to be burnt (but not what an open trade owes, raw or not: it is kept and left out of the furnace jobs) (fuel
 * burnt from the asked-for items themselves is made again like any shortfall). Food eaten or a tool worn out on the
 * way is not replaced.
 *
 * What it fetches is not scaffolding meanwhile (see {@link withMaterialsKept}).
 */
export async function gatherMaterials(
  context: GatherContext,
  bill: readonly ItemCount[],
  purpose: string,
  home: Position,
  keep: readonly ItemCount[] = [],
): Promise<GatherResult> {
  const knowledge = newKnowledge(context.toolsLost);
  const owed = context.owed?.() ?? [];
  const inventory = (await context.runtime.status()).inventory;
  const made = await madeItems(context.runtime, keep, knowledge);
  // The raw items the unfinished house's bill names are kept like made ones, up to their count (a means fetch keeps none: it makes the tool the work needs).
  const reserve = context.means === true ? [] : context.reserve ?? [];
  const kept = keptWithOwed(made, heldWithReserve(owed, reserve, inventory));
  // Off the scaffold list only a kind with no spare: 64 carried with 2 owed still bridges.
  const items = [...bill, ...made].map((entry) => entry.item).concat([...heldKinds(owed, inventory)]);
  // Every walk of the fetch keeps these by name (the runtime's fallback scaffold ignores the policy list, so `withMaterialsKept` alone does not cover it).
  const walking = { ...context, wear: knowledge, toolRemakes: new Map<string, number>(), reserve, walkKeep: mergedKeep(context.walkKeep ?? NO_KEEP, { items, reserve: [], scaffold: [] }), walkCounts: bagCounts(inventory) };
  return withMaterialsKept(context.runtime, items, () => gatherRounds(walking, bill, purpose, home, kept, knowledge));
}

/**
 * Materials being fetched are not scaffolding (live 2026-10-04: walking out of a cave, Tom's routes used 16 of the 36
 * cobblestone fetched for his house, and the build was short again): while `run` runs, those of `items` on the
 * runtime's scaffold list are taken off it, and the list is put back after (owner, 2026-10-07).
 */
export async function withMaterialsKept<T>(runtime: BotRuntime, items: readonly string[], run: () => Promise<T>): Promise<T> {
  if (items.length === 0) return run();
  const policy = (await runtime.status()).policy;
  const scaffold = policy?.scaffoldBlocks ?? [];
  const kept = scaffold.filter((block) => items.includes(block));
  if (policy === null || kept.length === 0) return run();
  if (!(await runtime.setScaffoldBlocks(scaffold.filter((block) => !kept.includes(block)), policy.revision).catch(() => false))) return run();
  try {
    return await run();
  } finally {
    // A death wipes policies (the list is back to its defaults then): putting the old one back is harmless.
    const now = (await runtime.status().catch(() => null))?.policy;
    if (now != null) await runtime.setScaffoldBlocks(scaffold, now.revision).catch(() => false);
  }
}

// Raw materials she carries are what crafting uses, as a player's would (except what an open trade owes: keptWithOwed, and
// what an unfinished house's bill names: `GatherContext.reserve`): only what was made (planks, stairs, glass)
// is kept from the crafts (live 2026-10-04: Tom's 24 logs, gathered for his house, were "used up" by its planks and
// gathered again 24 rounds in a row; the furnace was planned from deepslate past his 20 cobblestone). An item the
// game data does not know (a modded one, named "unknown") cannot be made again either (live 2026-10-07: "unknown is
// not a Minecraft item id").
async function madeItems(runtime: BotRuntime, keep: readonly ItemCount[], knowledge: Knowledge): Promise<ItemCount[]> {
  return (await Promise.all(keep.map(async (entry) => {
    const how = await howToGet(runtime, entry.item, knowledge);
    return how === null || how === "gather" ? null : entry;
  })))
    .filter((entry): entry is ItemCount => entry !== null);
}

/** What one round's step works from. `guard`: the kept items a craft is waiting on (short now, raised in `wanted`): only their own crafts run until they are carried. */
interface RoundInput {
  readonly context: GatherContext;
  readonly plan: Round;
  readonly inventory: Stacks;
  readonly missing: readonly ItemCount[];
  readonly purpose: string;
  readonly site: Site;
  readonly knowledge: Knowledge;
  readonly spent: Spent;
  readonly guard: ReplacementGuard;
}

/** The result and whether this step actually attempted a replacement craft or its table prerequisite. */
interface RoundStep {
  readonly result: GatherResult | ReplaceFirst | string | null;
  readonly replacement?: "table" | "tool";
}

/** Checks the wear cap before replacing a tool or doing the round's ordinary work. */
async function roundStep(input: RoundInput): Promise<RoundStep> {
  const worn = wornOutTool(input.knowledge, input.context.toolRemakes);
  if (worn !== null) return { result: { status: "failed", detail: `${worn}: stopping here` } };
  return await replaceLostTool(input) ?? { result: input.missing.length === 0 ? null : await workRound(input) };
}

/** A replacement uses only carried stock, including its table; table spending is followed by fresh planning. */
async function replaceLostTool(input: RoundInput): Promise<RoundStep | null> {
  const { context, plan, inventory, purpose, site, knowledge, spent } = input;
  const replacement = plan.replacement;
  if (replacement === null) return null;
  if (replacement.tool === null) {
    if (!replacement.required) return null;
    const need = replacement.candidate === null ? "no suitable replacement is known"
      : `another ${replacement.candidate} needs ${describeMaterials(replacement.need)}`;
    return { result: { status: "failed", detail: `${brokenToolDetail(replacement.kind, inventory, knowledge)}; ${need}` } };
  }
  if (plan.tableFirst) {
    const needs = await context.runtime.craftingNeeds([TABLE]);
    if (needs.status !== "ready") {
      if (!replacement.required) return null;
      return { result: { status: "failed", detail: `${brokenToolDetail(replacement.kind, inventory, knowledge)}; ${TABLE.item} needs ${describeMaterials(needs.missing)}` } };
    }
    return { result: await craft(context, [TABLE], purpose, false, spent), replacement: "table" };
  }
  return { result: await craftReplacement(context, replacement.tool, purpose, site, countToolRemake(input, replacement.tool, replacement.kind)), replacement: "tool" };
}

/** Says only the broken item actually observed, and distinguishes an unsuitable carried spare from no spare. */
function brokenToolDetail(kind: string, inventory: Stacks, knowledge: Knowledge): string {
  const item = knowledge.lostItems.get(kind);
  const broken = item === undefined ? `a ${kind} broke earlier (item unknown)` : `${item} broke`;
  return `${broken} and no ${carriesFamily(inventory, kind) ? "suitable " : ""}${kind} remains`;
}

/** Collects, hunts, crafts or smelts once replacement and its prerequisites have been settled. */
async function workRound(input: RoundInput): Promise<GatherResult | ReplaceFirst | string | null> {
  const { context, plan, inventory, missing, purpose, site, knowledge, spent, guard } = input;
  const replacement = plan.replacement;
  const ungated = [...plan.collect].filter(([, entry]) => !requiresTool(entry.block, inventory, knowledge));
  const gated = [...plan.collect].filter(([, entry]) => requiresTool(entry.block, inventory, knowledge));
  if (ungated.length > 0) return collectAll(context, ungated, purpose, knowledge, plan.forItems);
  if (plan.hunt.size > 0) return huntAll(context, plan.hunt, purpose, knowledge);
  if (plan.tableFirst) return craft(context, [TABLE], purpose, false, spent);
  // A harvest tool short of an input a carried furnace job makes (raw iron for the ingots) waits: the crafts and the
  // furnace job below make that input, and the gated collects need the tool (plan 2026-12-13-l6fix-armour T1).
  let toolWaits = false;
  if (plan.toolFirst !== null && plan.toolFirstKind !== replacement?.kind) {
    const item = plan.toolFirst;
    const kind = plan.toolFirstKind;
    toolWaits = (await context.runtime.craftingNeeds([{ item, count: 1 }])).status !== "ready";
    if (!toolWaits) return craftAtHome(context, [{ item, count: 1 }], purpose, site, countToolRemake(input, item, kind));
  }
  if (gated.length > 0 && !toolWaits) return collectAll(context, gated, purpose, knowledge, plan.forItems);
  const ready = await readyCrafts(context.runtime, plan.craft);
  const job = plan.smelt.find((candidate) => smeltReady(candidate, freeBag(context, inventory)));
  // A kept item is replaced before the craft that uses it: the replacement alone, then the asked items (a single batch
  // would plan the asked item from the stock carried again). Tables and tools above keep their own path: a tool is the means to fetch.
  // A fetch that is itself the means of the work in hand (`means`) uses kept items when none can be got, and says so (`afterFailedRound`).
  const crafts = guard.allowed(ready);
  if (crafts.length > 0) return (context.means === true ? null : await guard.replaceFirst(context.runtime, crafts, inventory)) ?? craftAtHome(context, crafts, purpose, site, spent);
  if (job !== undefined) return smeltAtHome(context, job, purpose, site);
  // Nothing supplies the waiting tool's inputs: the round stalls with the tool's own reason, as it did before.
  if (toolWaits) return null;
  return `cannot work out how to get ${describeMaterials(missing)}: nothing left to gather, craft or smelt`;
}

/** Keeps T4a's remake count tied to inventory gains, separately from carried spares lost along the way. */
function countToolRemake(input: RoundInput, item: string, kind: string | null): Spent {
  return (before, after) => {
    input.spent(before, after);
    if (kind !== null && input.knowledge.losses.has(kind) && carried(after, item) > carried(before, item)) {
      input.context.toolRemakes?.set(kind, (input.context.toolRemakes.get(kind) ?? 0) + 1);
    }
  };
}

async function gatherRounds(
  context: GatherContext,
  bill: readonly ItemCount[],
  purpose: string,
  home: Position,
  keep: readonly ItemCount[],
  knowledge: Knowledge,
): Promise<GatherResult> {
  const state: RoundState = { wanted: [...bill], usedOwn: [], actions: [], guard: new ReplacementGuard(bill, keep) };
  return failing(context, state, await runRounds(context, state, bill, purpose, { home }, keep, knowledge));
}

/** Round after round until the bill is carried, or nothing can get nearer to it. */
async function runRounds(
  context: GatherContext,
  state: RoundState,
  bill: readonly ItemCount[],
  purpose: string,
  site: Site,
  keep: readonly ItemCount[],
  knowledge: Knowledge,
): Promise<GatherResult> {
  for (let round = 0, finishing = 0; finishing < MAX_ROUNDS;) {
    if (context.signal.aborted) return { status: "stopped" };
    const { inventory, foods } = await context.runtime.status();
    state.wanted = state.guard.release(state.wanted, inventory);
    const missing = shortfall(state.wanted, inventory);
    const mark = roundMark(inventory, state.wanted, knowledge);
    // Completing carried-stock replacements has its own bound; it never grants another material round (D5, 2026-12-05).
    if (missing.length === 0) finishing += 1;
    else {
      if (round >= MAX_ROUNDS) break;
      round += 1;
    }
    if (missing.length === 0 && knowledge.lost.size === 0) return finished(state, state.actions.length === 0 ? "had everything" : state.actions.join(", "));
    // A full bucket is no drop and no craft: a bucket (made like any item) filled at the liquid.
    const liquids = await context.runtime.toolEnum("use_bucket", "liquid");
    const filling = missing.find((entry) => bucketLiquid(entry.item, liquids) !== null);
    if (filling !== undefined && carried(inventory, EMPTY_BUCKET) > 0) {
      const refused = await fillBucketRound(context, bucketLiquid(filling.item, liquids)!, state, purpose);
      if (refused !== null) return refused;
      continue;
    }
    const facts = { asked: new Set(state.wanted.map(({ item }) => item)), foods: new Set(foods.map(({ name }) => name)) };
    const plan = await planRound(context.runtime, missing.map((entry) => entry === filling ? { item: EMPTY_BUCKET, count: entry.count } : entry), inventory, knowledge, facts, freeBag(context, inventory));
    if (typeof plan === "string") return failedWithProgress(context, state, bill, planningFailure(plan, state), knowledge);
    if (missing.length === 0 && plan.replacement?.tool == null) return finished(state, state.actions.length === 0 ? "had everything" : state.actions.join(", "));

    // Only the craft itself counts as using kept items up: dirt spent as scaffold on the walk back home
    // is not fetched again (observed live 2026-10-01: a detour to collect 11 dirt).
    const spent: Spent = (before, after) => {
      state.wanted = keepWhatCraftingUsed(state.wanted, keep, before, after);
    };
    const lossesBefore = toolLossCount(knowledge);
    const work = await roundStep({ context, plan, inventory, missing, purpose, site, knowledge, spent, guard: state.guard });
    const stepped = work.result;
    if (stepped === null) {
      // No action and nothing planning reads changed: the next round would plan and skip the same work (run 53).
      if (roundMark((await context.runtime.status()).inventory, state.wanted, knowledge) !== mark) continue;
      return stalled(context, state, bill, plan, inventory, missing, knowledge);
    }
    // Nothing can act, an input's source having refused earlier: that refusal is why, also for a craft waiting on it.
    if (typeof stepped === "string") {
      return plan.refused === undefined ? failedWithProgress(context, state, bill, { status: "failed", detail: stepped }, knowledge)
        : failedAtRefusal(context, state, bill, plan.refused, knowledge);
    }
    if (stepped.status === "stopped") return stepped;
    if (stepped.status === "replace_first") {
      // The craft would take kept items below their count: they are fetched first (raised, and the crafts held to
      // them until carried), then the craft runs on the spare. Raised already and still taken: the replacement's own craft uses them too.
      const raised = state.guard.raise(state.wanted, stepped);
      state.wanted = raised.wanted;
      if (!raised.raised) return { status: "failed", detail: `the craft that makes ${stepped.items.map((entry) => entry.item).join(", ")} takes some of it again` };
      continue;
    }
    const next = await afterFailedRound({ context, step: stepped, plan, state, bill, keep, missing, knowledge, lossesBefore, replacementStep: work.replacement });
    if (next === "continue") {
      // Slow progress needs a new decision even when this round gained items (P4-02c T3b, 2026-11-08).
      if (stepped.status === "failed" && errorCode(stepped.detail) === "NAVIGATION_SLOW" && toolLossCount(knowledge) === lossesBefore) {
        const now = (await context.runtime.status()).inventory;
        const carriedNow = describeMaterials(bill.map((entry) => ({ item: entry.item, count: carried(now, entry.item) })).filter((entry) => entry.count > 0));
        return { status: "failed", detail: `${stepped.detail} (carried now: ${carriedNow || "none of the requested items"}).` };
      }
      continue;
    }
    if (next !== null) return next;
    delete state.lastRefusal;
    state.actions.push(stepped.detail);
  }
  const left = shortfall(state.wanted, (await context.runtime.status()).inventory);
  const refusal = state.lastRefusal === undefined ? "" : `; last refusal: ${state.lastRefusal.detail}`;
  if (left.length > 0) return { status: "failed", detail: `still missing ${describeMaterials(left)} after ${MAX_ROUNDS} rounds of gathering${refusal}` };
  return knowledge.lost.size === 0 ? finished(state, state.actions.join(", "))
    : { status: "failed", detail: `could not finish replacing lost tools after ${MAX_ROUNDS} replacement rounds: check carried materials and try again` };
}

/** What the rounds of one gathering have settled so far. */
interface RoundState {
  /** What the gathering still has to reach: the bill, raised back by what crafting used of the kept items. */
  wanted: ItemCount[];
  /** Her own items a craft used and that were not replaced, none being near. */
  readonly usedOwn: ItemCount[];
  actions: string[];
  /** The kept items a craft waits on while they are short (see {@link RoundInput.guard}). */
  readonly guard: ReplacementGuard;
  /** Last exhausted source, retained when the next planner cannot find a usable recipe. */
  sourceFailure?: FailedGather;
  /** Why the world last refused a round the gathering went on from; a round that succeeds clears it. */
  lastRefusal?: FailedGather;
}

/** A fight or a broken tool tier is survival as usual: at the generic setback, not why a source is refused. */
const SURVIVAL_SETBACKS: readonly string[] = ["HOSTILE_CONTACT", "TOOL_TIER_LOST"];

/** Notes a failed round the gathering goes on from; its refusal heads a later failure, a hostile contact's never does. */
function setback(state: RoundState, step: FailedGather, push = true, refused = errorCode(step.detail) !== "HOSTILE_CONTACT"): void {
  if (push) state.actions.push(`setback (${step.detail})`);
  if (refused) state.lastRefusal = step;
}

/**
 * What planning reads that a round can change: carried stacks, what is wanted, the tools lost. Not where she stands: a
 * walk alone gives the next round no material it lacked (spec D1, 2026-12-07).
 */
function roundMark(inventory: Stacks, wanted: readonly ItemCount[], knowledge: Knowledge): string {
  return JSON.stringify([
    inventory.map(({ name, count }) => `${name}:${count}`).sort(),
    wanted.map(({ item, count }) => `${item}:${count}`).sort(),
    [...knowledge.lost].sort(),
  ]);
}

/** Ends a gathering whose round could do nothing, headed by the refusal that led there (spec D3, 2026-12-07). */
async function stalled(context: GatherContext, state: RoundState, bill: readonly ItemCount[], plan: Round, inventory: Stacks, missing: readonly ItemCount[], knowledge: Knowledge): Promise<GatherResult> {
  const reason = await stallReason(context.runtime, plan, inventory);
  if (context.signal.aborted) return { status: "stopped" };
  if (missing.length === 0) return { status: "failed", detail: `could not finish replacing lost tools: ${reason}` };
  const refusal = state.lastRefusal;
  if (refusal === undefined) return failedWithProgress(context, state, bill, { status: "failed", detail: `cannot go on gathering ${describeMaterials(missing)}: ${reason}` }, knowledge);
  return failedAtRefusal(context, state, bill, refusal, knowledge, `${refusal.detail}; then no round could act: ${reason}`);
}

/** Ends a gathering at a refusal it went on from: it heads the text, so it is not listed again among the setbacks. */
async function failedAtRefusal(context: GatherContext, state: RoundState, bill: readonly ItemCount[], refusal: FailedGather, knowledge: Knowledge, detail = refusal.detail): Promise<GatherResult> {
  state.actions = state.actions.filter((action) => action !== `setback (${refusal.detail})`);
  return failedWithProgress(context, state, bill, { ...refusal, detail }, knowledge);
}

/** What the round tried and could not do, in the order {@link roundStep} tries it, from the runtime's planner. */
export async function stallReason(runtime: BotRuntime, plan: Round, inventory: Stacks): Promise<string> {
  const first = firstCraft(plan);
  if (first !== null) return await craftGap(runtime, first) ?? `${first.item} was not ready to craft when tried`;
  for (const entry of plan.craft) {
    const gap = await craftGap(runtime, entry);
    if (gap !== null) return gap;
  }
  const job = plan.smelt.find((candidate) => smeltReady(candidate, inventory)) ?? plan.smelt[0];
  return job === undefined ? `${plan.craft[0]!.item} was not ready to craft when tried` : smeltGap(job, inventory);
}

/** The one item a round crafts before its ordinary work: a table, a replacement tool, or a harvest tool; else null. */
function firstCraft({ tableFirst, replacement, toolFirst, toolFirstKind }: Round): ItemCount | null {
  if (tableFirst) return TABLE;
  if (replacement?.tool != null) return { item: replacement.tool, count: 1 };
  return toolFirst !== null && toolFirstKind !== replacement?.kind ? { item: toolFirst, count: 1 } : null;
}

/** `<item> needs <materials>` when the planner lists what a craft lacks; null when it lists nothing. */
async function craftGap(runtime: BotRuntime, entry: ItemCount): Promise<string | null> {
  const needs = await runtime.craftingNeeds([entry]);
  return needs.status === "ready" || needs.missing.length === 0 ? null : `${entry.item} needs ${describeMaterials(needs.missing)}`;
}

/** What the furnace job's next load lacks, as {@link smeltReady} counts it. */
function smeltGap(job: SmeltJob, inventory: Stacks): string {
  const lacks = shortfall(smeltNeeds(job), inventory);
  return lacks.length === 0 ? `smelting ${job.output} was not ready when tried` : `smelting ${job.output} needs ${describeMaterials(lacks)}`;
}

/** Planning failure keeps the last source's explanation and requested-item context. */
function planningFailure(detail: string, state: RoundState): FailedGather {
  const source = state.sourceFailure;
  return { status: "failed", detail: source === undefined ? detail : `${detail}; ${source.detail}`, ...(source?.unavailable !== undefined && { unavailable: source.unavailable }) };
}

/** The gathering's result when it got everything, saying which of her own items it used up. */
function finished(state: RoundState, detail: string): GatherResult {
  const { usedOwn } = state;
  if (usedOwn.length === 0) return { status: "done", detail };
  const used = `used ${describeMaterials(usedOwn)} of what you carried`;
  return { status: "done", detail: `${detail}; ${used} (none near to replace it)`, usedOwn: used };
}

/** A failure while a kept item is still short says what the asked craft would take first, the failure's own words as the reason. */
async function failing(context: GatherContext, state: RoundState, result: GatherResult): Promise<GatherResult> {
  if (result.status !== "failed" || !state.guard.active) return result;
  state.wanted = state.guard.release(state.wanted, (await context.runtime.status()).inventory);
  const detail = state.guard.failure(result.detail);
  return detail === null ? result : { ...result, detail };
}

/** Fills the carried bucket at `liquid`; null when filled (the next round goes on), else the result that ends the gathering. */
async function fillBucketRound(context: GatherContext, liquid: string, state: RoundState, purpose: string): Promise<GatherResult | null> {
  context.progress?.(`filling a bucket with ${liquid}, for ${purpose}`);
  const filled = await act(context, "use_bucket", { action: "fill", liquid }, `Fill a bucket with ${liquid}, for ${purpose}.`);
  if (filled !== null) return filled.status === "failed" && state.actions.length > 0 ? { status: "failed", detail: `got ${state.actions.join(", ")} so far; ${filled.detail}` } : filled;
  delete state.lastRefusal;
  state.actions.push(`filled a bucket with ${liquid}`);
  return null;
}

/** What {@link afterFailedRound} judges: the round's step and what it ran on. */
interface RoundOutcome {
  readonly context: GatherContext;
  readonly step: Exclude<GatherResult, { readonly status: "stopped" }>;
  readonly plan: Round;
  readonly state: RoundState;
  readonly bill: readonly ItemCount[];
  readonly keep: readonly ItemCount[];
  readonly missing: readonly ItemCount[];
  readonly knowledge: Knowledge;
  readonly lossesBefore: number;
  readonly replacementStep: RoundStep["replacement"];
}

/**
 * What the gathering does after a round's step: "continue" with the next round (a setback was noted), a result that
 * ends it, or null when the step is simply done and its detail is the next action.
 */
async function afterFailedRound(outcome: RoundOutcome): Promise<"continue" | GatherResult | null> {
  const { context, step, plan, state, bill, keep, missing, knowledge } = outcome;
  const hostile = step.status === "failed" ? context.hostileInterruptions.note(step.detail) : null;
  if (hostile !== null && hostile.count >= SAME_HOSTILE_LIMIT) {
    const minutes = Math.round((monotonicNow() - hostile.firstAt) / 60_000);
    const detail = `stopped: ${hostile.name}#${hostile.id} at ${hostile.cell} interrupted gathering ${hostile.count} times in ${minutes} min and ${hostile.moved ? "keeps coming back" : "has not moved"}`;
    return failedWithProgress(context, state, bill, { status: "failed", detail }, knowledge);
  }
  const worn = wornOutTool(knowledge, context.toolRemakes);
  if (worn !== null && shortfall(state.wanted, (await context.runtime.status()).inventory).length > 0) {
    return { status: "failed", detail: `${worn}: stopping here; ${step.detail}` };
  }
  if (step.status === "failed" && step.sealedBlock !== undefined) {
    const seal = knowledge.sealedBy.get(step.sealedBlock);
    const inventory = (await context.runtime.status()).inventory;
    if (seal !== undefined && !seal.retried && !seal.tools.some((tool) => carried(inventory, tool) > 0)) {
      setback(state, step);
      return "continue";
    }
    return failedWithProgress(context, state, bill, step, knowledge);
  }
  if (step.status === "failed" && toolLossCount(knowledge) > outcome.lossesBefore) {
    setback(state, step);
    return "continue";
  }
  if (outcome.replacementStep !== undefined) {
    const now = (await context.runtime.status()).inventory;
    if (outcome.replacementStep === "tool" && plan.replacement?.tool != null && carried(now, plan.replacement.tool) > 0) {
      knowledge.lost.delete(plan.replacement.kind);
      knowledge.lostItems.delete(plan.replacement.kind);
    }
    if (step.status === "failed") return step;
  }
  const fruitless = rareFruitless(knowledge, (await context.runtime.status()).inventory);
  if (fruitless !== null) return { status: "failed", detail: fruitless };
  // What a craft took from her own items is replaced only from what is near: when the replacement is out of range,
  // she goes on with what was asked for and says what she used (live 2026-10-03: a wooden pickaxe used one of Vex's
  // own dark oak logs, and replacing it walked 700 blocks; with the range, it ended the fetch instead).
  // A kept item still short before a craft that would use it (guarded) is no craft's loss yet: that ends below, naming the craft.
  if (!state.guard.active && step.status === "failed" && /^no \S+ within /u.test(step.detail)) {
    const used = shortfall(keep, (await context.runtime.status()).inventory);
    if (used.length > 0 && state.wanted.some((entry) => !bill.some((asked) => asked.item === entry.item && asked.count >= entry.count))) {
      state.wanted = [...bill];
      state.usedOwn.push(...used);
      setback(state, step, false);
      return "continue";
    }
  }
  if (replanUnavailableSource(outcome)) return "continue";
  if (step.status !== "failed") return null;
  // A setback that still got something (a pickaxe that broke after 15 of 16 stones) or a fight that interrupted
  // the work is survival as usual: the next round sees what is missing now, a new pickaxe included. Failing
  // without progress for any other reason ends the gathering, unless a carried furnace input is left to smelt.
  const now = (await context.runtime.status()).inventory;
  const after = shortfall(state.wanted, now);
  // A tool that broke on the way (live 2026-10-04: Tom underground, his pickaxe gone) is a setback too: the next
  // round goes on without it, or makes another.
  const survival = SURVIVAL_SETBACKS.includes(errorCode(step.detail) ?? "");
  if (units(after) >= units(missing) && !survival) {
    return keepInputRefusal(outcome, now) ? "continue" : failedWithProgress(context, state, bill, step, knowledge);
  }
  setback(state, step, true, !survival);
  return "continue";
}

/**
 * A planned furnace input's source refused while some of that input is carried: the refusal is kept for the gathering
 * and the round is a setback, so the next rounds smelt what is carried (live 2026-12-09: 4 raw beef, no cow for a
 * fifth, none cooked). Never for an input the gathering itself asks for, nor twice for one input.
 */
export function keepInputRefusal({ step, plan, state, knowledge }: RoundOutcome, inventory: Stacks): boolean {
  if (step.status !== "failed") return false;
  const job = plan.smelt.find(({ input }) => refusedSourceOf(input, step, plan, knowledge) && carried(inventory, input) > 0
    && !knowledge.inputRefused.has(input) && !state.wanted.some(({ item }) => item === input));
  if (job === undefined) return false;
  knowledge.inputRefused.set(job.input, step);
  setback(state, step);
  return true;
}

/** Whether `step` is the refusal of `input`'s own source: its hunt's, or its block proved exhausted. */
function refusedSourceOf(input: string, step: FailedGather, plan: Round, knowledge: Knowledge): boolean {
  const hunted = knowledge.huntFailed.get(input);
  if (hunted?.status === "failed" && hunted.detail === step.detail) return true;
  return step.sourceExhausted !== undefined && step.sourceExhausted === step.unavailable
    && [...plan.collect.values()].some(({ block, drop }) => block === step.unavailable && (drop ?? block) === input);
}

/** Only complete current-search evidence and this round's recipe provenance may grow avoidance. */
function replanUnavailableSource({ step, plan, state, knowledge }: RoundOutcome): boolean {
  if (step.status !== "failed" || step.unavailable === undefined || step.sourceExhausted !== step.unavailable) return false;
  const leaves = plan.recipeLeaves.get(step.unavailable);
  if (leaves === undefined || ![...leaves].some((item) => !knowledge.avoid.has(item))) return false;
  for (const item of leaves) knowledge.avoid.add(item);
  state.sourceFailure = step;
  setback(state, step);
  return true;
}

/** Keeps the items already carried visible when a later round ends the gathering (live 2026-10-10). */
async function failedWithProgress(context: GatherContext, state: RoundState, bill: readonly ItemCount[], step: GatherResult & { readonly status: "failed" }, knowledge: Knowledge): Promise<GatherResult> {
  const detail = `${step.detail}${unavailableItemsNote(step.unavailable, bill, knowledge)}`;
  if (state.actions.length === 0) return { ...step, detail };
  const now = (await context.runtime.status()).inventory;
  const carriedNow = describeMaterials(bill.map((entry) => ({ item: entry.item, count: carried(now, entry.item) })).filter((entry) => entry.count > 0));
  return { ...step, detail: `got ${state.actions.join(", ")} so far (carried now: ${carriedNow === "" ? "none of it" : carriedNow}); still missing ${describeMaterials(shortfall(state.wanted, now))}: ${detail}` };
}

/** Connect a failed source block to the asked crafts, using the drops learned during this gathering. */
function unavailableItemsNote(block: string | undefined, bill: readonly ItemCount[], knowledge: Knowledge): string {
  if (block === undefined) return "";
  const inputs = [block, ...[...knowledge.source].filter(([, source]) => source === block).map(([item]) => item)];
  const needed = itemsNeeding(inputs, bill);
  return needed.length === 0 ? "" : `; ${block} is for ${describeMaterials(needed)}`;
}

/** `wanted`, raised back to the kept count of every kept item a craft between `before` and `after` used up. */
function keepWhatCraftingUsed(wanted: readonly ItemCount[], keep: readonly ItemCount[], before: Stacks, after: Stacks): ItemCount[] {
  const next = [...wanted];
  for (const { item, count } of keep) {
    const now = carried(after, item);
    if (now >= carried(before, item) || now >= count) continue;
    const index = next.findIndex((entry) => entry.item === item);
    if (index < 0) next.push({ item, count });
    else if (next[index]!.count < count) next[index] = { item, count };
  }
  return next;
}

/** The losses recorded before and after one round, across every tool class. */
function toolLossCount(knowledge: Knowledge): number {
  return [...knowledge.losses.values()].reduce((sum, count) => sum + count, 0);
}

function units(items: readonly ItemCount[]): number {
  return items.reduce((sum, { count }) => sum + count, 0);
}

/**
 * The liquid a full bucket `item` holds, among the `liquids` a `use_bucket` fill scoops (the contract's enum, read from
 * the runtime: a full bucket is named for its liquid); null for any other item (milk, powder snow, a fish...).
 */
function bucketLiquid(item: string, liquids: readonly string[]): string | null {
  return liquids.find((liquid) => item === `${liquid}_bucket`) ?? null;
}

/**
 * Says so once a rare drop has cost {@link RARE_DROP_BREAKS} blocks without being gained; null while it is still worth
 * trying. A gain starts the count again.
 */
function rareFruitless(knowledge: Knowledge, inventory: Stacks): string | null {
  for (const fetch of knowledge.rare.values()) {
    const now = carried(inventory, fetch.item);
    if (now > fetch.had && fetch.had >= 0) fetch.broken = 0;
    fetch.had = now;
    if (fetch.broken >= RARE_DROP_BREAKS) {
      return `broke ${fetch.broken} ${fetch.block} without gaining ${fetch.item}: it drops from ${fetch.blocks.join(", ")} but the drop is ${rareNote(fetch.chance)}, so this fetch stops here; decide whether more of it is worth the time, or do something else`;
    }
  }
  return null;
}
