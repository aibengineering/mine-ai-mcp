// Getting items like a player (get_items): the known chests first, then the gathering engine, then the walk back to where it started.
import { describeMaterials } from "../building/blueprint.ts";
import { chestNote, chestsHolding, planChestStops, takeFromChests, type ChestStop, type HeldStock } from "../gathering/chest-stock.ts";
import { gatherMaterials, withMaterialsKept } from "../gathering/gather-materials.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { CHEST_FETCH_RANGE, MAX_CHEST_STOPS } from "../gathering/limits.ts";
import { carried } from "../gathering/stacks.ts";
import { isWetSite } from "../gathering/stations.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot, ItemCount, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { mergedKeep, NO_KEEP, walkKeepInput, walkRelaxing, type WalkKeep } from "../walk-keep.ts";
import { awayFrom, backStep, failedFetchNote, houseScaffoldKeep } from "../walks.ts";
import { makeRoom } from "./drop-items.ts";
import { GO_TO_RANGE, navigateInput } from "./positions.ts";
import { once, wearGained } from "./single-action.ts";

/** What a fetch is asked beyond its items: why, what its walks keep, what its crafts and burns never spend, and whether it makes the means of the work in hand. */
interface GetItemsOptions {
  readonly purpose?: string;
  readonly walkKeep?: WalkKeep;
  readonly reserve?: readonly ItemCount[];
  readonly means?: true;
  /** The step's `ignore_claims`: gather on others' claimed places too (spec 2026-11-25-sign-claims D6); `context.claims` are kept off otherwise. */
  readonly ignoreClaims?: boolean;
  /** The model's own step only: a known chest within {@link CHEST_FETCH_RANGE} holding an item is emptied into the inventory first. */
  readonly fromChests?: boolean;
}

/** What `get_items` asks for: that many more of each item. */
type Asked = readonly { readonly item: string; readonly count: number }[];

/**
 * Gets `count` more of each item like a player, then comes back to where it started: fetching is a basic function; when
 * and what to fetch is the model's choice (ADR-011). With `fromChests` (the model's step only) a known chest within
 * {@link CHEST_FETCH_RANGE} holding an item is emptied into the inventory first, and one beyond it is noted in the result;
 * what is still missing is gathered (`gathering/`).
 */
export async function getItems(context: SkillContext, items: Asked, options: GetItemsOptions = {}): Promise<SkillResult> {
  const before = await context.runtime.status();
  const stock = options.fromChests === true ? await chestsHolding(context.runtime, items.map(({ item }) => item), before.position, before.dimension) : [];
  const { stops } = planChestStops(items, stock, CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  const fetch = () => fetchAndReturn(context, before, items, options, stock, stops);
  // What the chests give is not scaffolding either, on the way there and back (the gather keeps its own items likewise).
  return stops.length === 0 ? fetch() : withMaterialsKept(context.runtime, items.map(({ item }) => item), fetch);
}

async function fetchAndReturn(context: SkillContext, before: BotSnapshot, items: Asked, options: GetItemsOptions, stock: readonly HeldStock[], stops: readonly ChestStop[]): Promise<SkillResult> {
  const { purpose, reserve, means, ignoreClaims, walkKeep = means === true ? await houseScaffoldKeep(context) : NO_KEEP } = options; // a means fetch keeps no bill; its walks keep the house's scaffold
  const { position: start, inventory, dimension: startDimension } = before;
  const targets = items.map(({ item, count }) => ({ item, count: carried(inventory, item) + count }));
  // What it carried stays carried: crafting the new items must not quietly use up the others (the planks for the walls).
  const keep = [...new Set(inventory.map((stack) => stack.name))].map((item) => ({ item, count: carried(inventory, item) }));
  const taking = await takeFromChests(context, stops);
  if (taking.stopped) return { status: "stopped" };
  const note = chestNote(await chestsLeftBehind(context, stock, targets));
  const took = taking.clauses.map((clause) => `${clause}; `).join("");
  // What was taken leads the detail and the chest left behind ends it, whatever else the step says between.
  const told = (result: SkillResult, away = ""): SkillResult => result.status === "stopped" ? result : { ...result, detail: `${took}${result.detail}${away}${note}` };
  // A fetch for a purpose leaves wearing to its caller; a fetch for its own items wears what it gained, done or failed (plan 2026-12-13-l6fix-armour T4).
  const wear = (result: SkillResult) => purpose === undefined ? wearGained(context, before, result) : Promise.resolve(result);
  const finish = async (result: SkillResult) => told(await wear(result));
  // What it is all for, so a line in chat says why (live 2026-10-02: "Gather 21 dirt for getting 1 stone_shovel, 21 dirt").
  const hostileInterruptions = context.hostileInterruptions ?? new HostileInterruptions(monotonicNow);
  const gathered = await gatherMaterials({ ...context, hostileInterruptions, makeRoom: (inputs) => makeRoom(context, inputs), walkKeep, ...(reserve !== undefined && { reserve }), ...(means !== undefined && { means }), ...(ignoreClaims === true && { ignoreClaims }) }, targets, purpose ?? `getting ${describeMaterials(items)}`, start, keep);
  const after = await context.runtime.status();
  if (gathered.status === "failed") return told(await wear(gathered), failedFetchNote(start, startDimension, after));
  if (gathered.status !== "done") return gathered;
  const detail = `got ${describeMaterials(items)}, now carrying ${describeMaterials(targets)} (${gathered.detail})`;
  const usedOwn = gathered.usedOwn !== undefined ? { usedOwn: gathered.usedOwn } : {};
  if (awayFrom(start, after.position)) {
    const stayDry = await isWetSite(context.runtime, start) && !await isWetSite(context.runtime, after.position);
    if (context.signal.aborted) return { status: "stopped" };
    if (stayDry) return finish({ status: "done", detail: `${detail}; stayed on dry land: where the fetch started is in water`, ...usedOwn });
    const kept = mergedKeep(walkKeep, { items: items.map(({ item }) => item), reserve: [], scaffold: [] });
    const back = await walkBack(context, start, stops.length > 0, kept, keep);
    if (back.status === "stopped") return back;
    // The items are carried: that is the fetch done; the next step walks where it needs to (live 2026-10-10 run 10: a failed fetch looped the explore).
    if (back.status === "failed") return finish({ status: "done", detail: `got ${describeMaterials(items)}; could not walk back: ${back.detail}; ${backStep(start)} tries again`, ...usedOwn });
  }
  return finish({ status: "done", detail, ...usedOwn });
}

/**
 * The walk back to where the step began. After a chest stop the no-gain watch is told where it heads, as for the walk to
 * a chest (the leg can be up to twice the chest range and gains no item); after a gather alone it is not, as before.
 * The fetched items are kept by name; one retry rule (`relaxedKeep`) when that leaves no way: what was carried before the fetch stays kept by count.
 */
async function walkBack(context: SkillContext, start: Position, afterChestStop: boolean, kept: WalkKeep, countsBefore: readonly ItemCount[]): Promise<SkillResult> {
  if (afterChestStop) context.heading?.({ x: start.x, z: start.z });
  try {
    const walk = (walkKept: WalkKeep) => once(context, "navigate", { ...navigateInput(start, GO_TO_RANGE), ...walkKeepInput(walkKept) }, "Come back to where I started fetching.", "back");
    return await walkRelaxing(context, kept, countsBefore, walk, (result) => result.status === "failed" && result.detail.startsWith("[NAVIGATION_STOPPED]"));
  } finally {
    if (afterChestStop) context.heading?.(null);
  }
}

/** The nearest chest beyond the range for each item still short after the chest stops (a read of the inventory, only when a chest was known). */
async function chestsLeftBehind(context: SkillContext, stock: readonly HeldStock[], targets: Asked): Promise<readonly HeldStock[]> {
  if (stock.length === 0) return [];
  const { inventory } = await context.runtime.status();
  const short = targets.map(({ item, count }) => ({ item, count: count - carried(inventory, item) }));
  return planChestStops(short, stock, CHEST_FETCH_RANGE, 0).farther;
}
