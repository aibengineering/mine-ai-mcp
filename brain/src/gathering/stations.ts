// Crafting and smelting at the site's workstations: walking to a placed table or furnace, or setting a carried one down.
import { z } from "zod";
import type { ActOutcome } from "../body.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { MOSTLY_WATER } from "../bot-data-sql.ts";
import type { FoundBlock, ItemCount, Position, BotRuntime } from "../runtime-client.ts";
import { act } from "./gather-action.ts";
import type { GatherContext, GatherResult, Spent } from "./gather-materials.ts";
import { MAX_SMELT, readyCrafts, smeltReady, TABLE, type SmeltJob } from "./plan-round.ts";
import { carried, type Stacks } from "./stacks.ts";

/** Farther than this from home, the bot walks back before setting its crafting table or furnace down. */
const HOME_RANGE = 3;

/** Feet or floor holding water makes a wet site; an unloaded feet cell uses the explored chunk's share. */
export async function isWetSite(runtime: BotRuntime, position: Position): Promise<boolean> {
  try {
    const feet = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
    const cells = await runtime.cellsAt([feet, { ...feet, y: feet.y - 1 }]);
    if (cells.some((cell) => cell.holdsWater)) return true;
    return cells[0]?.loaded === false && (await runtime.chunkWater(position) ?? 0) > MOSTLY_WATER;
  } catch {
    return false;
  }
}

/** Walks back to a distant site, or moves a wet site onto the dry ground reached by gathering. */
async function goHome(context: GatherContext, site: Site, purpose: string, work: string): Promise<GatherResult | null> {
  const home = site.home;
  const here = (await context.runtime.status()).position;
  if (Math.hypot(here.x - home.x, here.y - home.y, here.z - home.z) <= HOME_RANGE) return null;
  if (await isWetSite(context.runtime, home) && !await isWetSite(context.runtime, here)) {
    context.progress?.("the site where this step started is in water: crafting here");
    site.home = here;
    return null;
  }
  const target = { x: Math.floor(home.x), y: Math.floor(home.y), z: Math.floor(home.z), range: 1 };
  return act(context, "navigate", target, `Go back to the site to ${work} for ${purpose}.`);
}

/** Where crafting and smelting happen: `home` at first, the dry ground she moved to when no workstation fit there. */
export interface Site {
  home: Position;
}

/** Crafts with the carried table set down near the site's home, walking back there first when needed. */
export async function craftAtHome(context: GatherContext, items: readonly ItemCount[], purpose: string, site: Site, spent: Spent): Promise<GatherResult | null> {
  // A table close by is used where it stands, as a player would (owner, 2026-10-02: "check first if one is close").
  if ((await walkToStation(context, "crafting_table")) !== null) return craft(context, items, purpose, false, spent);
  const back = await goHome(context, site, purpose, "craft");
  if (back !== null) return back;
  // Back at the site, a table close to it counts too (live 2026-10-02: one 6 blocks from the site went unused
  // because she looked from where the logs were).
  if ((await walkToStation(context, "crafting_table")) !== null) return craft(context, items, purpose, false, spent);
  return withRoomForStation(context, site, () => craft(context, items, purpose, true, spent));
}

/** Settled craft evidence distinguishes an empty placement refusal from a table placed or crafting already done. */
const craftProgressSchema = z.object({
  craft: z.object({ completedSteps: z.number(), craftingTablePlaced: z.unknown().optional() }),
  workstation: z.unknown().optional(),
});

/** Replaces a worn tool at the work, returning home only when local placement failed before anything changed. */
export async function craftReplacement(context: GatherContext, tool: string, purpose: string, site: Site, spent: Spent): Promise<GatherResult | null> {
  const items = [{ item: tool, count: 1 }];
  const { inventory } = await context.runtime.status();
  const before = carried(inventory, tool);
  const station = await placedStation(context.runtime, TABLE.item, stationRange(inventory, TABLE.item));
  if (station !== undefined) {
    const { x, y, z } = station;
    const moved = await act(context, "navigate", { x, y, z, range: 2 }, "Walk to the crafting table close by to use it.");
    if (moved !== null) return moved;
  }
  let changed = false;
  const result = await craft(context, items, purpose, station === undefined, spent, (outcome) => {
    const progress = craftProgressSchema.safeParse(outcome.result).data;
    changed = progress !== undefined && (progress.craft.completedSteps > 0 || progress.craft.craftingTablePlaced !== undefined || progress.workstation !== undefined);
  });
  if (result === null || result.status !== "failed" || !result.detail.includes("[WORKSTATION_PLACEMENT_FAILED]")) return result;
  if (changed || carried((await context.runtime.status()).inventory, tool) > before) return result;
  return craftAtHome(context, items, purpose, site, spent);
}

/**
 * A carried workstation needs a dry, clear cell with something solid under it within reach; in water, or in a crowded
 * tunnel, none is free (live 2026-10-02, and 2026-10-07 at the water's edge: "crafting_table: no_cell", and the boat
 * she needed was never crafted). A player steps onto dry ground first: she walks to the nearest land she has seen and
 * sets it down there, once; that ground is home for the rest of the gathering.
 */
async function withRoomForStation(context: GatherContext, site: Site, run: () => Promise<GatherResult | null>): Promise<GatherResult | null> {
  const first = await run();
  if (first === null || first.status !== "failed" || !/\[WORKSTATION_PLACEMENT_FAILED\] \S+: no_cell/u.test(first.detail)) return first;
  const here = (await context.runtime.status()).position;
  const land = await context.runtime.nearestLand(here).catch(() => null);
  if (land === null) return first;
  const why = "Step onto dry, open ground to set the workstation down.";
  const moved = await act(context, "navigate", { x: land.x, z: land.z, near_y: Math.floor(here.y), range: 4 }, why);
  if (moved !== null) return first;
  site.home = (await context.runtime.status()).position;
  return run();
}

/**
 * Smelts (at most one furnace load) in a furnace close by, else in the carried furnace set down near `home`, walking
 * back there first when needed.
 */
export async function smeltAtHome(context: GatherContext, job: SmeltJob, purpose: string, site: Site): Promise<GatherResult | null> {
  const furnace = await walkToStation(context, "furnace");
  // A furnace still holding someone's items refuses the load: then her own, as if there were none.
  if (furnace !== null) {
    const first = await smeltNow(context, job, purpose, furnace);
    if (first === null || first.status !== "failed") return first;
  }
  if (context.signal.aborted) return { status: "stopped" };
  const back = await goHome(context, site, purpose, "smelt");
  if (back !== null) return back;
  const atHome = furnace === null ? await walkToStation(context, "furnace") : null;
  if (atHome !== null) {
    const next = await smeltNow(context, job, purpose, atHome);
    if (next === null || next.status !== "failed") return next;
  }
  if (context.signal.aborted) return { status: "stopped" };
  return withRoomForStation(context, site, () => smeltNow(context, job, purpose, { temporary_workstation: true }));
}

/** Reads the materials again at the workstation; null means nothing to load: the gathering replans only if the round changed what planning reads, else it ends. */
async function loadNow(context: GatherContext, job: SmeltJob): Promise<{ readonly inventory: Stacks; readonly load: number } | null>;
async function loadNow(context: GatherContext, job: readonly ItemCount[]): Promise<{ readonly inventory: Stacks; readonly load: readonly ItemCount[] } | null>;
async function loadNow(context: GatherContext, job: SmeltJob | readonly ItemCount[]): Promise<{ readonly inventory: Stacks; readonly load: number | readonly ItemCount[] } | null> {
  if (context.signal.aborted) return null;
  const { inventory } = await context.runtime.status();
  if (context.signal.aborted) return null;
  if ("input" in job) {
    const load = Math.min(job.count, MAX_SMELT, carried(inventory, job.input));
    return load > 0 && smeltReady({ ...job, count: load }, inventory) ? { inventory, load } : null;
  }
  const load = await readyCrafts(context.runtime, job);
  return !context.signal.aborted && load.length > 0 ? { inventory, load } : null;
}

/** Sends only the load still carried after this walk or placement retry, and describes that load on success. */
async function smeltNow(context: GatherContext, job: SmeltJob, purpose: string, station: Position | { readonly temporary_workstation: true }): Promise<GatherResult | null> {
  const now = await loadNow(context, job);
  if (context.signal.aborted) return { status: "stopped" };
  if (now === null) return null;
  const count = now.load;
  context.progress?.(`smelting ${count} ${job.input} into ${job.output} for ${purpose}`);
  const result = await act(context, "smelt_item", { item_name: job.input, count, fuel_item_name: job.fuel, ...station }, `Smelt ${count} ${job.input} into ${job.output} for ${purpose}.`);
  return result ?? { status: "done", detail: `smelted ${count} ${job.output} from ${job.input} with ${job.fuel}` };
}

/** Within this many blocks, a placed crafting table or furnace is walked to and used instead of setting one down. */
const STATION_RANGE = 16;
/**
 * Without one of her own, a placed one is walked to from farther: making one costs materials, not just a few steps
 * (owner, 2026-10-07).
 */
export const STATION_RANGE_NONE_CARRIED = 48;

/** How far to walk to a placed station, depending on whether one is carried. */
export function stationRange(inventory: Stacks, block: "crafting_table" | "furnace"): number {
  return inventory.some((stack) => stack.name === block) ? STATION_RANGE : STATION_RANGE_NONE_CARRIED;
}

/**
 * Walks up to the nearest placed `block` when one is within {@link STATION_RANGE} (or
 * {@link STATION_RANGE_NONE_CARRIED} when she carries none); where it stands, or null when none is that close or the
 * way there fails (then a carried one is set down as before).
 */
export async function walkToStation(context: Pick<GatherContext, "runtime" | "body" | "signal" | "wear">, block: "crafting_table" | "furnace"): Promise<Position | null> {
  const { inventory } = await context.runtime.status();
  const found = await placedStation(context.runtime, block, stationRange(inventory, block));
  if (found === undefined) return null;
  // Coordinates only: the result is spread into `navigate` and `smelt_item` inputs, which refuse unknown keys (live
  // 2026-10-03: the block's `name` made every walk to a crafting table fail validation).
  const station = { x: found.x, y: found.y, z: found.z };
  const refused = await act(context, "navigate", { ...station, range: 2 }, `Walk to the ${block.replaceAll("_", " ")} close by to use it.`);
  return refused === null ? station : null;
}

/** The nearest placed `block` within `range` blocks of her; undefined when none is that close. */
export async function placedStation(runtime: BotRuntime, block: string, range: number): Promise<FoundBlock | undefined> {
  const here = (await runtime.status()).position;
  const found = (await runtime.findBlocks(block, 1))[0];
  return found !== undefined && Math.hypot(found.x - here.x, found.y - here.y, found.z - here.z) <= range ? found : undefined;
}

/** `withTable`: set the carried crafting table down for this batch and pick it up again. */
export async function craft(context: GatherContext, items: readonly ItemCount[], purpose: string, withTable: boolean, spent: Spent, observe?: (outcome: ActOutcome) => void): Promise<GatherResult | null> {
  const now = await loadNow(context, items);
  if (context.signal.aborted) return { status: "stopped" };
  if (now === null) return null;
  const input = { items: now.load.map(({ item, count }) => ({ item_name: item, count })), ...(withTable && { temporary_workstation: true }) };
  const before = now.inventory;
  const materials = describeMaterials(now.load);
  context.progress?.(`crafting ${materials} for ${purpose}`);
  const step = await act(context, "craft_item", input, `Craft ${materials} for ${purpose}.`, undefined, observe);
  if (step?.status !== "stopped") spent(before, (await context.runtime.status()).inventory);
  return step ?? { status: "done", detail: `crafted ${materials}` };
}
