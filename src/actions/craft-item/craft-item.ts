import { craftCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import type { SeenSource } from "../../runtime/frontier.js";
import { observeInventoryProgress } from "../progress.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import {
  planCraftingFromInventory,
  type CraftPlanOptions,
  type CraftPreparation,
  type CraftTarget,
} from "../../utils/craft-plan.js";
import type { Position3 } from "../../utils/index.js";
import type { ObserveRequest } from "../../session/request.js";
import {
  executeCraftPlan,
  newPendingNativeCrafts,
  settlePendingNativeCrafts,
  type CraftExecution,
  type PendingNativeCrafts,
} from "../../world/crafting.js";
import { recipesFor } from "../../world/smelting.js";
import { carriedCount, settledNow, settleInventoryMinimum, startOwnPlacement, type SettledInventoryCount } from "../../world/index.js";
import type { WorldBlock } from "../../world/placement.js";
import { unknownItemAnswer } from "../../world/mob-drops.js";
import { defineAction, type ActionContext } from "../action.js";
import { markdownCodeBlock, unconfirmedCount } from "../markdown.js";
import {
  formatWorkstation,
  useTemporaryWorkstation,
  workstationOperations,
  type WorkstationOperations,
} from "../temporary-workstation.js";
import {
  craftItemAnnotations,
  craftItemOutcomes,
  parseCraftItemRequest,
  CRAFT_ITEM,
  CRAFT_ITEM_DESCRIPTION,
  craftItemInputSchema,
  craftItemResultSchema,
  type CraftEvidence,
  type CraftItemRequest,
  type CraftItemResult,
} from "./contract.js";
import { CRAFTING_TABLE_ITEM, placedTableAt, prepareCraftingStation, reachCraftingTable, startTableHold, type TableHold } from "./crafting-station.js";

/** A result that stopped short of the request. */
type ShortCraftResult = Exclude<CraftItemResult, { readonly status: "succeeded" }>;

type FailedCraftPreparation = Exclude<CraftPreparation, { readonly kind: "ready" }>;

interface ResolvedCraftItem extends CraftTarget {
  readonly inventoryBefore: number;
}

interface CraftItemObservation {
  readonly item: string;
  readonly requested: number;
  readonly inventoryBefore: number;
  /** Omitted only when no preparation or crafting changed inventory. */
  readonly after?: SettledInventoryCount;
  readonly usedForWorkstation?: number;
  /** What this request's own craft calls made of the item: the most its `gained` can show. */
  readonly crafted: number;
}

interface CraftEvidenceInput {
  readonly items: readonly CraftItemObservation[];
  readonly completedSteps?: number;
  readonly preparation?: CraftPreparation;
  readonly craftingTablePlaced?: Position3;
}

function craftEvidence({
  items,
  completedSteps = 0,
  preparation,
  craftingTablePlaced,
}: CraftEvidenceInput): CraftEvidence {
  return {
    ...(craftingTablePlaced ? { craftingTablePlaced } : {}),
    items: items.map(
      ({
        item,
        requested,
        inventoryBefore,
        after = { count: inventoryBefore, confirmed: true },
        usedForWorkstation = 0,
        crafted,
      }) => ({
        item,
        requested,
        gained: creditedGain(after.count - inventoryBefore + usedForWorkstation, crafted),
        usedForWorkstation,
        inventoryBefore,
        inventoryAfter: after.count,
        confirmed: after.confirmed,
      }),
    ),
    completedSteps,
    plan: preparation?.plan,
  };
}

/** What of an item the request made and still carries: the carried change, capped by what its own crafts produced. */
function creditedGain(carriedChange: number, crafted: number): number {
  return Math.max(0, Math.min(carriedChange, crafted));
}

/** A failure after earlier attempts crafted part of the request is partial: that work is kept, the error is unchanged. */
function failureAfterEarlierCrafts(result: ShortCraftResult): ShortCraftResult {
  const kept = result.status === "failed" && result.craft.items.some(({ gained }) => gained > 0);
  return kept ? { ...result, status: "partial" } : result;
}

function preparationFailureResult(
  preparation: FailedCraftPreparation,
  evidence: CraftEvidenceInput,
  version: string,
): ShortCraftResult {
  let error: string;

  switch (preparation.kind) {
    case "uncraftable": {
      // What a furnace makes is said, from the game's recipes (live 2026-10-10: "craft cooked_beef" sent 18 times).
      const smelted = preparation.items.flatMap((item) => {
        const from = [...new Set(recipesFor(item, version).flatMap((recipe) => recipe.inputs))];
        return from.length === 0 ? [] : [{ item, from: from.slice(0, 3) }];
      });
      error = craftItemOutcomes.uncraftable(preparation.items, smelted);
      break;
    }
    case "missing_materials":
      error = craftItemOutcomes.missingMaterials(preparation.plan.missingMaterials);
      break;
    case "planner_failed":
      error = craftItemOutcomes.plannerFailed(preparation.items);
      break;
  }

  return failureAfterEarlierCrafts({
    status: "failed",
    error,
    craft: craftEvidence({ ...evidence, preparation }),
  });
}

/** What one craft request has done so far, kept across the attempts a reflex splits it into. */
interface CraftProgress {
  /** Carried counts when the request began, per target: every attempt measures its gains against these. */
  readonly baselines: Map<string, number>;
  /** The table the request set down (not a temporary one) and the carried tables it used. */
  readonly table: TableHold;
  /** What this request's own craft calls produced, by item id: carried items it did not craft are never credited. */
  readonly crafted: Map<number, number>;
  /** Native craft calls an aborted attempt left running: the next attempt waits for them before it plans. */
  readonly pending: PendingNativeCrafts;
}

function newCraftProgress(): CraftProgress {
  return { baselines: new Map(), table: startTableHold(), crafted: new Map(), pending: newPendingNativeCrafts() };
}

/** The recorder every craft call of the request reports to, so an aborted attempt still leaves its credit. */
function recordCrafted(progress: CraftProgress) {
  return ({ id, count }: { readonly id: number; readonly count: number }): void => {
    progress.crafted.set(id, (progress.crafted.get(id) ?? 0) + count);
  };
}

/** Tables the request put down, as part of the carried change of a requested table. */
function tablesUsedFor(name: string, progress: CraftProgress): number {
  return name === CRAFTING_TABLE_ITEM ? progress.table.usedCarried : 0;
}

/**
 * What of `item` this request made and still carries now: the carried change since the begin baseline (plus tables it
 * set down), capped by what its own craft calls produced.
 */
function creditedCraft(bot: Bot, { id, name, inventoryBefore }: ResolvedCraftItem, progress: CraftProgress): number {
  return creditedGain(carriedCount(bot, name) - inventoryBefore + tablesUsedFor(name, progress), progress.crafted.get(id) ?? 0);
}

/** One requested item as the evidence shows it; `after` is the settled count when the caller waited for the server. */
function observeItem(item: ResolvedCraftItem, progress: CraftProgress, after?: SettledInventoryCount): CraftItemObservation {
  const { id, name, count, inventoryBefore } = item;
  return {
    item: name,
    requested: count,
    inventoryBefore,
    ...(after && { after }),
    usedForWorkstation: tablesUsedFor(name, progress),
    crafted: progress.crafted.get(id) ?? 0,
  };
}

interface CraftTargets {
  readonly items: ResolvedCraftItem[];
  readonly requestedItems: CraftItemObservation[];
  readonly unknownItems: string[];
}

/** The registry item of each requested name, with the carried count the request began from. */
function resolveCraftTargets(bot: Bot, request: CraftItemRequest, progress: CraftProgress): CraftTargets {
  const items: ResolvedCraftItem[] = [];
  const requestedItems: CraftItemObservation[] = [];
  const unknownItems: string[] = [];
  for (const requested of request.items) {
    const target = bot.registry.itemsByName[requested.itemName];
    if (!target) {
      unknownItems.push(unknownItemAnswer(requested.itemName, Object.keys(bot.registry.itemsByName), bot.registry.entitiesByName, bot.version));
      requestedItems.push({ item: requested.itemName, requested: requested.count, inventoryBefore: 0, crafted: 0 });
      continue;
    }
    const inventoryBefore = progress.baselines.get(target.name) ?? carriedCount(bot, target.name);
    progress.baselines.set(target.name, inventoryBefore);
    const resolved = { id: target.id, name: target.name, count: requested.count, inventoryBefore };
    items.push(resolved);
    requestedItems.push(observeItem(resolved, progress, settledNow(bot, target.name)));
  }
  return { items, requestedItems, unknownItems };
}

/**
 * The targets still short of the request, each with the count left. What earlier attempts crafted is credited by
 * `creditedCraft`: planks picked up from the ground or a hunger reflex's meal are not crafting (review 2026-10-19).
 */
function stillToCraft(bot: Bot, items: readonly ResolvedCraftItem[], progress: CraftProgress): CraftTarget[] {
  return items.flatMap((item) => {
    const left = item.count - creditedCraft(bot, item, progress);
    return left > 0 ? [{ id: item.id, name: item.name, count: left }] : [];
  });
}

/** The request's inventory gains against its baselines, once the server has corrected optimistic clicks. */
async function settleCraftedGains(
  bot: Bot,
  items: readonly ResolvedCraftItem[],
  progress: CraftProgress,
  signal?: AbortSignal,
): Promise<CraftItemObservation[]> {
  return Promise.all(
    items.map(async (item) => {
      const { name, count, inventoryBefore } = item;
      const target = inventoryBefore + count - tablesUsedFor(name, progress);
      return observeItem(item, progress, await settleInventoryMinimum(bot, name, target, { signal }));
    }),
  );
}

/** The request's result once its recipes have run (or none were left to run): shortfalls make it partial. */
function craftOutcome(
  bot: Bot,
  settled: readonly CraftItemObservation[],
  execution: CraftExecution | null,
  preparation: CraftPreparation | undefined,
  progress: CraftProgress,
): CraftItemResult {
  const observed = craftEvidence({
    items: settled,
    completedSteps: execution?.completedSteps,
    preparation,
    craftingTablePlaced: placedTableAt(progress.table),
  });
  if (execution?.kind === "failed") {
    return failureAfterEarlierCrafts({
      status: execution.completedSteps > 0 ? "partial" : "failed",
      error: craftItemOutcomes.executionFailed(execution.cause, carriedCount(bot, "unknown")),
      craft: observed,
    });
  }
  const shortfalls = observed.items.filter(({ gained, requested }) => gained < requested);
  if (shortfalls.length > 0) {
    return { status: "partial", error: craftItemOutcomes.resultNotObserved(shortfalls), craft: observed };
  }
  return { status: "succeeded", craft: observed };
}

/** A table to craft on: the temporary one, the one this request put down, one in reach, or a carried one placed now. */
async function stationForBatch(
  bot: Bot,
  navigation: NavigationRuntime,
  remaining: readonly CraftTarget[],
  requiresTable: boolean,
  progress: CraftProgress,
  context: ActionContext,
  providedTable: WorldBlock | undefined,
  planOptions: CraftPlanOptions,
) {
  const station = providedTable
    ? { kind: "ready" as const, craftingTable: providedTable }
    : await prepareCraftingStation(bot, remaining, requiresTable, {
        hold: progress.table,
        signal: context.signal,
        planOptions,
        onCrafted: recordCrafted(progress),
        pending: progress.pending,
      });
  // A reflex may have moved the bot away from a table that is still ours (also the temporary one).
  if (station.kind === "ready" && station.craftingTable && (providedTable || placedTableAt(progress.table))) {
    await reachCraftingTable(bot, navigation, station.craftingTable, context.signal);
  }
  return station;
}

/** Plan what is left of the request against what is carried now, craft it, and settle every requested gain. */
async function craftBatch(
  bot: Bot,
  navigation: NavigationRuntime,
  request: CraftItemRequest,
  context: ActionContext,
  progress: CraftProgress,
  providedTable?: WorldBlock,
  seen?: (item: string) => SeenSource,
): Promise<CraftItemResult> {
  context.signal?.throwIfAborted();
  // After the reflex released the body (this runs in the resumed attempt): what an earlier attempt's abandoned call
  // proves or returns is carried before the gains are read; this attempt's own signal interrupts the wait.
  await settlePendingNativeCrafts(bot, progress.pending, context.signal);
  const { items, requestedItems, unknownItems } = resolveCraftTargets(bot, request, progress);
  if (unknownItems.length > 0) {
    return { status: "failed", error: craftItemOutcomes.unknownItems(unknownItems), craft: craftEvidence({ items: requestedItems }) };
  }
  const remaining = stillToCraft(bot, items, progress);
  if (remaining.length === 0) {
    return craftOutcome(bot, await settleCraftedGains(bot, items, progress, context.signal), null, undefined, progress);
  }

  const planOptions = seen ? { seen } : {};
  const initialPlan = planCraftingFromInventory(bot, remaining, planOptions);
  if (initialPlan.kind !== "ready") return preparationFailureResult(initialPlan, { items: requestedItems }, bot.version);
  const station = await stationForBatch(bot, navigation, remaining, initialPlan.plan.requiresCraftingTable, progress, context, providedTable, planOptions);
  if (station.kind === "plan_failed") {
    const failure = preparationFailureResult(station.preparation, { items: requestedItems }, bot.version);
    return {
      ...failure,
      error: `No crafting table is in reach or carried. Preparing one for this batch: ${failure.error}`,
    };
  }
  const unsettled = () => items.map((item) => observeItem(item, progress, settledNow(bot, item.name)));
  if (station.kind === "failed") {
    return failureAfterEarlierCrafts({
      status: "failed",
      error: station.error,
      craft: craftEvidence({ items: unsettled(), preparation: initialPlan }),
    });
  }
  // Workstation preparation can consume materials; plan the batch against what remains.
  const preparation = planCraftingFromInventory(bot, stillToCraft(bot, items, progress), planOptions);
  if (preparation.kind !== "ready") {
    return preparationFailureResult(preparation, {
      craftingTablePlaced: placedTableAt(progress.table),
      items: unsettled(),
    }, bot.version);
  }
  const execution = await executeCraftPlan(bot, preparation.applications, station.craftingTable, context.signal, recordCrafted(progress), progress.pending);
  const settled = await settleCraftedGains(bot, items, progress, context.signal);
  return craftOutcome(bot, settled, execution, preparation, progress);
}

/**
 * Start a craft request: take the baselines once and return the executor the runner calls for each attempt. A reflex
 * that takes the body mid-craft aborts an attempt; the next crafts only what is left, on the same table.
 */
export function beginCraftItem(
  bot: Bot,
  navigation: NavigationRuntime,
  request: CraftItemRequest,
  observe: ObserveRequest,
  seen?: (item: string) => SeenSource,
  operations: WorkstationOperations = workstationOperations(bot, navigation),
): (context: ActionContext) => Promise<CraftItemResult> {
  observeInventoryProgress({ observeProgress: observe }, bot, request.items, () => "crafting", "All requested net item gains are still carried after crafting and workstation cleanup.");
  const progress = newCraftProgress();
  if (!request.temporaryWorkstation) {
    return (context) => craftBatch(bot, navigation, request, context, progress, undefined, seen);
  }
  const tablesBefore = carriedCount(bot, CRAFTING_TABLE_ITEM);
  const hold = startOwnPlacement();
  return async (context) => {
    const result = await useTemporaryWorkstation(
      bot,
      CRAFTING_TABLE_ITEM,
      context,
      operations,
      (table) => craftBatch(bot, navigation, request, context, progress, table, seen),
      (error) =>
        failureAfterEarlierCrafts({
          status: "failed",
          error,
          craft: craftEvidence({ items: resolveCraftTargets(bot, request, progress).requestedItems }),
        }),
      hold,
    );
    // The batch's baseline was taken after placement. Restore the caller's baseline
    // and final count without counting the recovered table as newly crafted output.
    if (result.workstation) {
      for (const item of result.craft.items) {
        if (item.item !== result.workstation.block) continue;
        item.inventoryBefore = tablesBefore;
        item.inventoryAfter = carriedCount(bot, item.item);
        item.usedForWorkstation = result.workstation.recovered ? 0 : 1;
      }
      result.craft.craftingTablePlaced = result.workstation.position;
    }
    return result;
  };
}

/** Plan the complete batch before consuming anything, then settle every requested inventory gain, in one attempt. */
export async function craftItem(
  bot: Bot,
  navigation: NavigationRuntime,
  request: CraftItemRequest,
  context: ActionContext,
  seen?: (item: string) => SeenSource,
): Promise<CraftItemResult> {
  return beginCraftItem(bot, navigation, request, context.observeProgress ?? (() => {}), seen)(context);
}


export function formatCraftItemResult(result: CraftItemResult): string {
  const { craft } = result;
  const lines = [
    ...formatWorkstation(result.workstation),
    result.status === "succeeded"
      ? `Crafted all **${craft.items.length} requested item types** from the bot's inventory.`
      : `**Observed stop:** ${result.error}`,
    ...craft.items.map(
      ({ item, requested, gained, inventoryBefore, inventoryAfter, confirmed, usedForWorkstation }) =>
        `- ${item}: gained ${gained}/${requested}; inventory ${inventoryBefore} → ${inventoryAfter}${unconfirmedCount(confirmed)}${usedForWorkstation ? `; used ${usedForWorkstation} for the workstation` : ""}`,
    ),
    `- Recipe steps completed: ${craft.completedSteps}${craft.plan ? `/${craft.plan.steps.length}` : ""}`,
    ...(craft.craftingTablePlaced
      ? [
          `- Placed a carried crafting table at \`${craft.craftingTablePlaced.x}, ${craft.craftingTablePlaced.y}, ${craft.craftingTablePlaced.z}\` for this batch`,
        ]
      : []),
  ];
  if (craft.plan) {
    lines.push(`- Crafting table required: ${craft.plan.requiresCraftingTable}`);
    lines.push(
      `- Required leaf materials: ${craft.plan.requiredMaterials.length > 0 ? craft.plan.requiredMaterials.map(({ item, count }) => `${item} ×${count}`).join(", ") : "none"}`,
    );
    lines.push(
      `- Carried leaf materials reserved: ${craft.plan.carriedMaterials.length > 0 ? craft.plan.carriedMaterials.map(({ item, count }) => `${item} ×${count}`).join(", ") : "none"}`,
    );
    if (craft.plan.missingMaterials.length > 0) {
      lines.push(
        `- Missing leaves: ${craft.plan.missingMaterials.map(({ item, count }) => `${item} ×${count}`).join(", ")}`,
      );
    }
    lines.push("", "Selected recipe paths:", "", markdownCodeBlock(craft.plan.tree));
  }
  return lines.join("\n");
}

export function createCraftItemAction(bot: Bot, navigation: NavigationRuntime, seen?: (item: string) => SeenSource) {
  return defineAction({
    checkpointSchema: craftCheckpointSchema,
    name: CRAFT_ITEM,
    description: CRAFT_ITEM_DESCRIPTION,
    inputSchema: craftItemInputSchema,
    resultSchema: craftItemResultSchema,
    formatResult: formatCraftItemResult,
    execution: { kind: "resumable_task" },
    annotations: craftItemAnnotations,
    parse: parseCraftItemRequest,
    begin: (request, _lifetime, observe) => beginCraftItem(bot, navigation, request, observe, seen),
  });
}
