// The skills that are one body action: go_to, recover_items, collect_block, eat, equip, hunt, and `once`.
import { z } from "zod";
import { collectBlockResultSchema, sameNeedClause } from "#src/actions/collect-block/contract.js";
import { equipResultSchema } from "#src/actions/equip/contract.js";
import { pickUpItemsResultSchema, type PickUpItemsResult } from "#src/actions/pick-up-items/contract.js";
import type { Step } from "../actions.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { notNear } from "../gathering/fetch-farther.ts";
import { FETCH_RANGE } from "../gathering/limits.ts";
import { lostToolDetail, lostTools } from "../gathering/gather-action.ts";
import { carried } from "../gathering/stacks.ts";
import { assessHuntFailure } from "../gathering/hunt-drops.ts";
import type { ActOutcome } from "../body.ts";
import { noSpareFact } from "../relations/items.ts";
import type { BotSnapshot, ForegroundTool } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { isNoPath, walkKeepInput, walkRelaxing, type WalkKeep } from "../walk-keep.ts";
import { houseReserve, openedClauses, walkKeeping } from "../walks.ts";
import { GO_TO_RANGE } from "./positions.ts";

/**
 * Wear only newly gained gear, leaving unrelated carried gear to the model. A failed step wears what it gained too: a piece
 * crafted before the step failed is carried and is worn (plan 2026-12-13-l6fix-armour T4); only a stopped step wears nothing.
 */
export async function wearGained(context: SkillContext, before: BotSnapshot, result: SkillResult): Promise<SkillResult> {
  if (result.status === "stopped" || context.signal.aborted) return result;
  let after: BotSnapshot;
  try {
    after = await context.runtime.status();
  } catch (error) {
    console.warn("Could not read status after gaining items:", error);
    return result;
  }
  if (context.signal.aborted || after.health <= 0) return result;
  const gained = (after.gearBetter ?? []).filter(({ item, sourceSlot }) => sourceSlot !== null && carried(after.inventory, item) > carried(before.inventory, item));
  if (gained.length === 0) return result;
  const names = gained.map(({ item }) => item).join(", ");
  let outcome;
  try {
    outcome = await context.body.act("equip", { items: gained.map(({ item, sourceSlot }) => ({ item_name: item, source_slot: sourceSlot })) }, "Wear the gear just gained.", { signal: context.signal });
  } catch (error) {
    if (context.signal.aborted) return result;
    return { ...result, detail: `${result.detail}; could not wear ${names}: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (context.signal.aborted || outcome.status === "cancelled") return result;
  const detail = outcome.status === "succeeded" ? `wore ${names}` : `could not wear ${names}: ${outcome.error ?? outcome.status}`;
  return { ...result, detail: `${result.detail}; ${detail}` };
}

/** `doneDetail` is a fixed text, or a function of the action's result for an action whose answer says what happened. */
export async function once(context: SkillContext, tool: ForegroundTool, input: Record<string, unknown>, rationale: string, doneDetail: string | ((result: unknown) => string), extra?: (result: unknown) => readonly string[]): Promise<SkillResult> {
  const outcome = await context.body.act(tool, input, rationale, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  return resultOf(tool, outcome, doneDetail, extra);
}

/** The step result of one settled action of a step that was not stopped, worded as {@link once} words it. */
export function resultOf(tool: ForegroundTool, outcome: ActOutcome, doneDetail: string | ((result: unknown) => string), extra?: (result: unknown) => readonly string[]): SkillResult {
  const parts = extra?.(outcome.result) ?? [];
  if (outcome.status === "succeeded") return { status: "done", detail: [typeof doneDetail === "function" ? doneDetail(outcome.result) : doneDetail, ...parts].join("; ") };
  return { status: "failed", detail: [outcome.error ?? `${tool} ${outcome.status}`, ...parts].join("; ") };
}

/** The end of a walk as `navigate` reports it (`navigationEvidenceSchema.end`, src/actions/navigate/contract.ts:115); loose, as gather-action.ts `navigationLossSchema`. */
const navigationEndSchema = z.object({ navigation: z.object({ end: z.object({ x: z.number(), y: z.number(), z: z.number() }) }) });

/**
 * A go_to with y walks to that block. Without y (spec D1) it walks to the open floor at x z (`open_floor`: never a cave floor
 * under it; `near_y`, the bot's own height, only picks among the open floors, say a roof or the ground under it), which is
 * read first: the status read is the only place the height comes from, so a failed or stopped read sends no walk.
 * The model's own walk keeps an unfinished house's blocks (`houseReserve`), and on no path is walked once more by the one
 * retry rule (plan 2026-11-14 Task 7b, spec open choice 4). What the walks opened to leave protected areas is said after
 * the result, once per area even when both walks saw it (plan 2026-11-29-destructive-orders-rest-a1 T6).
 */
export async function goTo(context: SkillContext, step: Extract<Step, { skill: "go_to" }>, why: string): Promise<SkillResult> {
  // What the walks opened to leave protected areas (once per area) and the tools they lost are said after the result.
  const opened = new Set<string>();
  const lost = new Set<string>();
  const seen = (outcome: ActOutcome) => {
    for (const clause of openedClauses(outcome)) opened.add(clause);
    for (const loss of lostTools(outcome.result)) lost.add(`; ${lostToolDetail(loss)}`);
  };
  const words = () => `${[...opened].join("")}${[...lost].join("")}`;
  if (step.y !== undefined) {
    const outcome = await walkKeeping(context, { x: step.x, y: step.y, z: step.z }, why, (await houseReserve(context)).keep, [], GO_TO_RANGE, seen);
    if (context.signal.aborted) return { status: "stopped" };
    if (outcome.status === "succeeded") return { status: "done", detail: `reached ${step.x} ${step.y} ${step.z}${words()}` };
    const failed = `${outcome.error ?? `navigate ${outcome.status}`}${words()}`;
    // No footing at y: name the same x z without y, the walk that goes to the ground there (spec D1). The outcome's code
    // decides, never its text (as claim-sign.ts `signOutcome`).
    if (outcome.code !== "NAVIGATION_TARGET_UNSUPPORTED") return { status: "failed", detail: failed };
    return { status: "failed", detail: `${failed}; {"skill":"go_to","x":${step.x},"z":${step.z}} (no "y") walks to the open floor there` };
  }
  let here: BotSnapshot;
  try {
    here = await context.runtime.status();
  } catch (error) {
    if (context.signal.aborted) return { status: "stopped" };
    return { status: "failed", detail: `could not read where you stand: ${error instanceof Error ? error.message : String(error)}` };
  }
  // A stop during the read sends no walk. Body.act would also refuse an aborted call; this line keeps the rule at the step.
  if (context.signal.aborted) return { status: "stopped" };
  const walk = async (kept: WalkKeep) => {
    const outcome = await context.body.act("navigate", { x: step.x, z: step.z, near_y: Math.floor(here.position.y), open_floor: true, range: GO_TO_RANGE, ...walkKeepInput(kept) }, why, { signal: context.signal });
    seen(outcome);
    return outcome;
  };
  // The house's blocks are read after the status read: a failed or stopped read sends no walk and asks nothing else.
  const outcome = await walkRelaxing(context, (await houseReserve(context)).keep, [], walk, isNoPath);
  if (context.signal.aborted) return { status: "stopped" };
  if (outcome.status !== "succeeded") return { status: "failed", detail: `${outcome.error ?? `navigate ${outcome.status}`}${words()}` };
  const end = navigationEndSchema.safeParse(outcome.result);
  const reached = end.success ? `reached ${Math.floor(end.data.navigation.end.x)} ${Math.floor(end.data.navigation.end.y)} ${Math.floor(end.data.navigation.end.z)}` : `reached the ground at ${step.x} ${step.z}`;
  return { status: "done", detail: `${reached}${words()}` };
}

/**
 * Recover at the runtime's retained death site. The detail is one line the model's prompt can cut: a failure starts with its
 * error code and reason, then the gains and the counts (a cut keeps the start, prompt-parts.ts).
 * The first trip to a pile is never refused; a repeat from the same place with the same things carried, after a trip that
 * found no route or ended in a death, fails at once with no body action (`FailedSteps.pileTripRefusal`). A status that cannot
 * be read sends the trip as it was: the runtime decides, and no trip is recorded.
 */
export async function recoverItems(context: SkillContext, why: string): Promise<SkillResult> {
  // The status before the pickup tells which gear the pickup gained (a piece picked up is worn, even when the pickup is incomplete).
  const before = await context.runtime.status().catch(() => null);
  if (context.pileTrips !== undefined) {
    if (context.signal.aborted) return { status: "stopped" };
    if (before !== null) {
      const refusal = context.pileTrips.pileTripRefusal(before);
      if (refusal !== null) return { status: "failed", detail: refusal };
      context.pileTrips.beginPileTrip(before);
    }
  }
  const outcome = await context.body.act("pick_up_items", { recover_death_items: true }, why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  const result = pickUpItemsResultSchema.safeParse(outcome.result);
  const picked: SkillResult = outcome.status === "succeeded"
    ? { status: "done", detail: result.success ? recoveryLine(result.data.pickup, "recovered") : "recovery completed; pickup counts were not reported" }
    : { status: "failed", detail: `${outcome.error ?? `pick_up_items ${outcome.status}`}${result.success ? `; ${recoveryLine(result.data.pickup, "gained")}` : ""}` };
  return before === null ? picked : wearGained(context, before, picked);
}

/** `gained` or `recovered` the confirmed items (`nothing` or `none` when none), then the observed and collected counts. */
function recoveryLine(pickup: PickUpItemsResult["pickup"], verb: "recovered" | "gained"): string {
  const gains = Object.entries(pickup.gainedByItem).map(([item, count]) => `${item} +${count}`).join(", ");
  const empty = verb === "recovered" ? "nothing" : "none";
  return `${verb} ${gains || empty}; observed ${pickup.observed}, collected ${pickup.collected}`;
}

export async function collectBlock(context: SkillContext, step: Extract<Step, { skill: "collect_block" }>, why: string): Promise<SkillResult> {
  // Within the fetch range, like get_items: a trip is a go_to of its own (spec 2026-10-03 fetch-range).
  // Others' sign claims are passed over by the tool unless the step says otherwise (spec 2026-11-25-sign-claims D6).
  const ignoreClaims = step.ignore_claims === true;
  const policy = context.cavePolicy;
  const caveInput = policy === undefined ? {} : policy.caveBoldness === undefined ? { cave_caution: policy.caveCaution } : { cave_boldness: policy.caveBoldness };
  const outcome = await context.body.act("collect_block", { block_name: step.block, count: step.count, max_distance: FETCH_RANGE, ...(ignoreClaims && { ignore_claims: true }), ...caveInput }, why, { signal: context.signal });
  context.onCollectEvidence?.(outcome.result);
  if (context.signal.aborted) return { status: "stopped" };
  const detail = collectDetail(outcome.result, outcome.status === "succeeded");
  if (outcome.status === "succeeded") return { status: "done", detail: detail ?? `collected ${step.count} ${step.block}` };
  const failure = [outcome.error ?? `collect_block ${outcome.status}`, ...(detail === null ? [] : [detail])].join("; ");
  return { status: "failed", detail: await notNear({ ...context, ignoreClaims }, step.block, failure) };
}

/** Describe confirmed gains on substitution or interruption, without renaming the requested block's ordinary success. */
function collectDetail(result: unknown, succeeded: boolean): string | null {
  const collected = collectBlockResultSchema.safeParse(result).data?.collected;
  if (collected === undefined) return null;
  const sameNeed = collected.caves?.sameNeed;
  if (succeeded && !sameNeed) return null;
  const gains = Object.entries(collected.gainedByItem).filter(([, count]) => count > 0).map(([item, count]) => ({ item, count }));
  if (gains.length === 0) return null;
  const gain = `collected ${describeMaterials(gains)}`;
  if (!sameNeed) return gain;
  const recipe = sameNeed.forItem === null ? "" : ` (${sameNeed.forItem})`;
  return `${gain}; ${sameNeedClause(sameNeed, recipe)}`;
}

/** Eats the named food, unless an agreed trade owes, or a trade that ended holds, all of what is carried of it. */
export async function eat(context: SkillContext, step: Extract<Step, { skill: "eat" }>, why: string): Promise<SkillResult> {
  const owed = context.owed?.() ?? [];
  const fact = owed.length === 0 ? null : noSpareFact(owed, (await context.runtime.status()).inventory, step.food);
  // No refusal from the bar here: golden apples and chorus fruit are edible when it is full, so the game answers.
  return fact === null ? await once(context, "eat_food", { food_name: step.food }, why, `ate ${step.food}`) : { status: "failed", detail: fact };
}

export async function equip(context: SkillContext, step: Extract<Step, { skill: "equip" }>, why: string): Promise<SkillResult> {
  if (step.best) return await equipBest(context, why);
  return await once(context, "equip", { items: [{ item_name: step.item }] }, why, `equipped ${step.item}`);
}

/**
 * `equip best` says what it wore, or that nothing better was carried. A partial or failed run keeps its failed status
 * and its error, then names the items it did wear or refuse (the runtime answers `partial` for a mix, `equip.ts:253-259`).
 */
async function equipBest(context: SkillContext, why: string): Promise<SkillResult> {
  const outcome = await context.body.act("equip", { best: true }, why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  const parts = bestParts(outcome.result);
  if (outcome.status === "succeeded") return { status: "done", detail: parts === null ? "wore the best carried gear" : parts.length === 0 ? "nothing better is carried" : parts.join("; ") };
  return { status: "failed", detail: [outcome.error ?? `equip ${outcome.status}`, ...(parts ?? [])].join("; ") };
}

/** What the equip evidence says per item, or null when the result does not parse (an older runtime). */
function bestParts(result: unknown): string[] | null {
  const parsed = equipResultSchema.safeParse(result);
  if (!parsed.success) return null;
  const entries = parsed.data.equip.equipped;
  const worn = entries.filter((entry) => entry.equipped).map((entry) => entry.item);
  const refused = entries.filter((entry) => !entry.equipped).map((entry) => `could not wear ${entry.item}: ${entry.error ?? "refused"}`);
  return [...(worn.length === 0 ? [] : [`wore ${worn.join(", ")}`]), ...refused];
}

export async function hunt(context: SkillContext, step: Extract<Step, { skill: "hunt" }>, why: string): Promise<SkillResult> {
  const result = await once(context, "collect_mob_drop", { mob_name: step.mob, drop_name: step.drop, count: step.count }, why, `got ${step.count} ${step.drop} from ${step.mob}`);
  return result.status === "failed" ? await assessHuntFailure(context, step.drop, step.mob, result) : result;
}
