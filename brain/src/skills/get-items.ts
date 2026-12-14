// Getting items like a player (get_items): the known chests first, then the gathering engine, then the walk back to where it started.
import { describeMaterials } from "../building/blueprint.ts";
import { chestNote, chestsHolding, planChestStops, takeFromChests, type ChestStop, type HeldStock } from "../gathering/chest-stock.ts";
import { gatherMaterials, withMaterialsKept } from "../gathering/gather-materials.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { CHEST_FETCH_RANGE, MAX_CHEST_STOPS } from "../gathering/limits.ts";
import { carried } from "../gathering/stacks.ts";
import { isWetSite } from "../gathering/stations.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { makeRoom } from "./drop-items.ts";
import { distanceBetween, GO_TO_RANGE, navigateInput } from "./positions.ts";
import { once, wearGained } from "./single-action.ts";

/** `get_items` walks back to where it started when it ends farther than this. */
const RETURN_RANGE = 3;

/** What `get_items` asks for: that many more of each item. */
type Asked = readonly { readonly item: string; readonly count: number }[];

/**
 * Gets `count` more of each item like a player, then comes back to where it started: fetching is a basic function; when
 * and what to fetch is the model's choice (ADR-011). With `fromChests` (the model's step only) a known chest within
 * {@link CHEST_FETCH_RANGE} holding an item is emptied into the inventory first, and one beyond it is noted in the result;
 * what is still missing is gathered (`gathering/`).
 */
export async function getItems(context: SkillContext, items: Asked, purpose?: string, options: { readonly fromChests?: boolean } = {}): Promise<SkillResult> {
  const before = await context.runtime.status();
  const stock = options.fromChests === true ? await chestsHolding(context.runtime, items.map(({ item }) => item), before.position, before.dimension) : [];
  const { stops } = planChestStops(items, stock, CHEST_FETCH_RANGE, MAX_CHEST_STOPS);
  const fetch = () => fetchAndReturn(context, before, items, purpose, stock, stops);
  // What the chests give is not scaffolding either, on the way there and back (the gather keeps its own items likewise).
  return stops.length === 0 ? fetch() : withMaterialsKept(context.runtime, items.map(({ item }) => item), fetch);
}

async function fetchAndReturn(context: SkillContext, before: BotSnapshot, items: Asked, purpose: string | undefined, stock: readonly HeldStock[], stops: readonly ChestStop[]): Promise<SkillResult> {
  const { position: start, inventory } = before;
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
  const gathered = await gatherMaterials({ ...context, hostileInterruptions, makeRoom: (inputs) => makeRoom(context, inputs) }, targets, purpose ?? `getting ${describeMaterials(items)}`, start, keep);
  if (gathered.status === "failed") {
    const worn = await wear(gathered);
    return told(worn, stops.length === 0 ? "" : await howFarFrom(context, start));
  }
  if (gathered.status !== "done") return gathered;
  const here = (await context.runtime.status()).position;
  const detail = `got ${describeMaterials(items)}, now carrying ${describeMaterials(targets)} (${gathered.detail})`;
  if (distanceBetween(here, start) > RETURN_RANGE) {
    const stayDry = await isWetSite(context.runtime, start) && !await isWetSite(context.runtime, here);
    if (context.signal.aborted) return { status: "stopped" };
    if (stayDry) return finish({ status: "done", detail: `${detail}; stayed on dry land: where the fetch started is in water` });
    const back = await walkBack(context, start, stops.length > 0);
    if (back.status === "stopped") return back;
    // The items are carried: that is the fetch done; the next step walks where it needs to (live 2026-10-10 run 10: a failed fetch looped the explore).
    if (back.status === "failed") return finish({ status: "done", detail: `got ${describeMaterials(items)}; could not walk back: ${back.detail}` });
  }
  return finish({ status: "done", detail });
}

/**
 * The walk back to where the step began. After a chest stop the no-gain watch is told where it heads, as for the walk to
 * a chest (the leg can be up to twice the chest range and gains no item); after a gather alone it is not, as before.
 */
async function walkBack(context: SkillContext, start: Position, afterChestStop: boolean): Promise<SkillResult> {
  if (afterChestStop) context.heading?.({ x: start.x, z: start.z });
  try {
    return await once(context, "navigate", navigateInput(start, GO_TO_RANGE), "Come back to where I started fetching.", "back");
  } finally {
    if (afterChestStop) context.heading?.(null);
  }
}

/** A failed gather after a chest stop, taken from or not, says where the bot stands: the walk to the chest ended far away and the failure carries no walk back. */
async function howFarFrom(context: SkillContext, start: Position): Promise<string> {
  const away = Math.round(distanceBetween((await context.runtime.status()).position, start));
  return away > RETURN_RANGE ? `; you are ${away} blocks from where the step began` : "";
}

/** The nearest chest beyond the range for each item still short after the chest stops (a read of the inventory, only when a chest was known). */
async function chestsLeftBehind(context: SkillContext, stock: readonly HeldStock[], targets: Asked): Promise<readonly HeldStock[]> {
  if (stock.length === 0) return [];
  const { inventory } = await context.runtime.status();
  const short = targets.map(({ item, count }) => ({ item, count: count - carried(inventory, item) }));
  return planChestStops(short, stock, CHEST_FETCH_RANGE, 0).farther;
}
