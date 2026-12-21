// store_items: walk home and put items into the chests there, placing a carried container when none has room (spec 2026-12-11-l6-storage-stock D1).
import { HOME_CHEST_REACH } from "../agent/agent-memory.ts";
import { insideHome } from "../agent/home-view.ts";
import type { Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { chestSpots } from "../building/blueprint.ts";
import { templateOfHouse } from "../building/templates.ts";
import { INVENTORY_SLOTS, STORAGE_FAMILY } from "../inventory-room.ts";
import type { HomeRecord } from "../mind.ts";
import type { CarriedStack, KnownContainer, Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { keepLastOfKind } from "./drop-items.ts";
import type { ActOutcome } from "../body.ts";
import { GO_TO_RANGE, navigateInput } from "./positions.ts";

/** Spots tried for a placed container: a refusal the world read cannot see (a body in the cell, the bot's own) ends one try. */
export const CHEST_PLACE_TRIES = 3;

const NO_HOME = "you have no home: build your own house or set_home first (drop_item buries instead)";
const NO_FREE_CELL = "no free cell in your home to put the chest on: clear a floor cell (it and the cell above must be empty) or build a bigger house";

/** What the deposits moved so far, counted from the inventory read after each action, never from a request. */
interface Ledger {
  /** Each item and how many of it to store. */
  readonly target: ReadonlyMap<string, number>;
  readonly moved: Map<string, number>;
  /** The cells that took something, in order. */
  readonly into: Position[];
  inventory: readonly CarriedStack[];
  /** The error of the last deposit or placing that did not succeed. */
  lastError: string | null;
  /** An action ended `cancelled` with no abort of ours (a reflex or an event took the body): nothing more is sent. */
  interrupted: boolean;
}

/** Where a container was placed, or why none was. */
interface Placement {
  at: Position | null;
  error: string | null;
  /** The home has no free cell for the container (the world read shows none): kept by the agent for this home (`SkillResult.noFreeCell`). */
  noFreeCell?: true;
}

const carriedOf = (inventory: readonly CarriedStack[], item: string): number => inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
const cellText = ({ x, y, z }: Position): string => `${x} ${y} ${z}`;
const sameCell = (a: Position, b: Position): boolean => a.x === b.x && a.y === b.y && a.z === b.z;
const listItems = (counts: ReadonlyMap<string, number>): string => [...counts].filter(([, count]) => count > 0).map(([item, count]) => `${count} ${item}`).join(", ");

/** What the step stores, from what is carried: the last tool of a class, bed and boat stay (as for `drop_item`), an item not carried is named. */
function itemsToStore(items: readonly { item: string; count?: number | undefined }[], inventory: readonly CarriedStack[]): { target: Map<string, number>; notes: string[] } {
  const own = keepLastOfKind(items, inventory);
  const target = new Map<string, number>();
  for (const entry of own.entries) {
    const carried = carriedOf(inventory, entry.item);
    if (carried > 0) target.set(entry.item, Math.min(carried, (target.get(entry.item) ?? 0) + (entry.count ?? carried)));
  }
  const absent = [...new Set(items.map((entry) => entry.item))].filter((item) => carriedOf(inventory, item) === 0);
  return { target, notes: [...own.kept, ...(absent.length === 0 ? [] : [`you carry no ${absent.join(", ")}`])] };
}

/** What is still to store: each item's target less what went in, never more than is carried now (a placed container may be one of them). */
function remainingOf(ledger: Ledger): Map<string, number> {
  return new Map([...ledger.target].map(([item, count]) => [item, Math.min(count - (ledger.moved.get(item) ?? 0), carriedOf(ledger.inventory, item))]));
}

/** The home's chests the bot knows, those inside the home's box, nearest the door first; the ones with room (or never opened) are usable. */
async function homeChests(context: SkillContext, home: HomeRecord): Promise<{ all: KnownContainer[]; usable: KnownContainer[] }> {
  if (context.self === undefined) return { all: [], usable: [] };
  const known = await context.runtime.knownContainers(context.self, home.door, HOME_CHEST_REACH, home.dimension).catch(() => []);
  const distance = (chest: Position) => (chest.x - home.door.x) ** 2 + (chest.z - home.door.z) ** 2;
  const all = known.filter((chest) => insideHome(home, chest)).sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z);
  return { all, usable: all.filter((chest) => chest.slotCount === null || chest.usedSlots < chest.slotCount) };
}

/** Deposits what is still to store into the chest at `at`; "stopped" when the step was aborted, so nothing more is sent. */
async function depositAt(context: SkillContext, ledger: Ledger, at: Position, why: string): Promise<"stopped" | "went on"> {
  const items = [...remainingOf(ledger)].filter(([, count]) => count > 0).map(([item, count]) => ({ item_name: item, count }));
  if (items.length === 0) return "went on";
  const outcome = await context.body.act("use_container", { operation: "deposit", x: at.x, y: at.y, z: at.z, items }, why, { signal: context.signal });
  if (context.signal.aborted) return "stopped";
  const after = (await context.runtime.status()).inventory;
  let tookSome = false;
  for (const item of ledger.target.keys()) {
    const gone = Math.max(0, carriedOf(ledger.inventory, item) - carriedOf(after, item));
    ledger.moved.set(item, (ledger.moved.get(item) ?? 0) + gone);
    tookSome ||= gone > 0;
  }
  ledger.inventory = after;
  if (tookSome) ledger.into.push(at);
  if (outcome.status !== "succeeded") noteFailure(ledger, outcome, "use_container");
  return "went on";
}

/** Keeps why an action did not succeed; a `cancelled` one also ends the step, since something else holds the body. */
function noteFailure(ledger: Ledger, outcome: ActOutcome, tool: string): void {
  ledger.interrupted ||= outcome.status === "cancelled";
  const cause = outcome.error ?? `${tool} ${outcome.status}`;
  ledger.lastError = ledger.interrupted ? `${cause} (the body was taken: a reflex or an event cut it short; send store_items again when it is over)` : cause;
}

/**
 * Places the container on the first spot `chestSpots` gives (a world read of the home's door layer and the one above,
 * no spot beside a known chest or a tried one), the next on a refusal, at most {@link CHEST_PLACE_TRIES} times.
 */
async function placeContainer(context: SkillContext, home: HomeRecord, container: CarriedStack, taken: Position[], ledger: Ledger, why: string): Promise<Placement | "stopped"> {
  const area = await context.runtime.blocksIn({ x: home.min.x, y: home.door.y, z: home.min.z }, { x: home.max.x, y: home.door.y + 1, z: home.max.z });
  // A home whose template is no longer known has no spot to give: the refusal below is the same as for a full room.
  const blueprint = templateOfHouse(home.house, context.templates)?.blueprint;
  let refusal: string | null = null;
  for (let attempt = 0; attempt < CHEST_PLACE_TRIES; attempt++) {
    const [spot] = blueprint === undefined ? [] : chestSpots(blueprint, home.door, home.facing, taken, area);
    if (spot === undefined) break;
    const outcome = await context.body.act("place_block", { block_name: container.name, x: spot.x, y: spot.y, z: spot.z }, why, { signal: context.signal });
    if (context.signal.aborted) return "stopped";
    if (outcome.status === "succeeded") {
      ledger.inventory = (await context.runtime.status()).inventory;
      return { at: spot, error: null };
    }
    if (outcome.status === "cancelled") {
      noteFailure(ledger, outcome, "place_block");
      return { at: null, error: null };
    }
    refusal = outcome.error ?? `place_block ${outcome.status}`;
    taken.push(spot);
  }
  return refusal === null ? { at: null, error: NO_FREE_CELL, noFreeCell: true } : { at: null, error: `could not place a chest in your home: ${refusal}` };
}

/** The result, counted from the inventory: what went in and where, the room it made, what is still carried; a failure leads with its cause. */
function describeOutcome(ledger: Ledger, placement: Placement, notes: readonly string[]): SkillResult {
  const stored = listItems(ledger.moved);
  const left = listItems(remainingOf(ledger));
  const chests = ledger.into.length === 1 ? `in your home chest at ${cellText(ledger.into[0]!)}` : `in your home chests at ${ledger.into.map(cellText).join(", ")}`;
  const placed = placement.at !== null && ledger.into.some((cell) => sameCell(cell, placement.at!));
  const empty = placement.at !== null && !placed ? [`the chest you placed stands empty at ${cellText(placement.at)}`] : [];
  const stillCarrying = left === "" ? [] : [`still carrying ${left}`];
  if (stored === "" || placement.error !== null || ledger.interrupted) {
    const cause = placement.error ?? ledger.lastError ?? "nothing could be stored";
    return { status: "failed", detail: [cause, ...(stored === "" ? [] : [`stored ${stored} ${chests} first`]), ...empty, ...stillCarrying, ...notes].join("; "), ...(placement.noFreeCell === true && { noFreeCell: true as const }) };
  }
  const free = Math.max(0, INVENTORY_SLOTS - ledger.inventory.length);
  const room = free === 0 ? "the inventory is still full" : `the inventory has room again: ${free} of ${INVENTORY_SLOTS} slots free`;
  return { status: "done", detail: [`stored ${stored} ${chests}${placed ? "; placed it there" : ""}`, room, ...empty, ...stillCarrying, ...notes].join("; ") };
}

/**
 * Walks home and puts the items into its chests, nearest the door first; a carried container is placed inside the home
 * when no chest has room. What can be known before the walk is checked before it: no home in this dimension, nothing to
 * store, no chest with room and no container carried.
 */
export async function storeItems(context: SkillContext, step: Extract<Step, { skill: "store_items" }>, why: string): Promise<SkillResult> {
  const home = context.home?.() ?? null;
  const before = await context.runtime.status();
  if (home === null || !sameDimension(home.dimension, before.dimension)) return { status: "failed", detail: NO_HOME };
  const { target, notes } = itemsToStore(step.items, before.inventory);
  if (target.size === 0) return { status: "failed", detail: `nothing stored; ${notes.join("; ")}` };
  const chests = await homeChests(context, home);
  const container = before.inventory.find((stack) => stack.families?.includes(STORAGE_FAMILY));
  if (chests.usable.length === 0 && container === undefined) {
    return { status: "failed", detail: `no chest in your home has room and you carry none${before.chestItem ? `: get_items ${before.chestItem} makes one` : ""}` };
  }
  const walk = await context.body.act("navigate", navigateInput(home.door, GO_TO_RANGE), why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  if (walk.status !== "succeeded") return { status: "failed", detail: `could not walk to your home (door ${cellText(home.door)}): ${walk.error ?? walk.status}; go_to it, then store again` };
  const ledger: Ledger = { target, moved: new Map(), into: [], inventory: (await context.runtime.status()).inventory, lastError: null, interrupted: false };
  for (const chest of chests.usable) {
    if (await depositAt(context, ledger, chest, why) === "stopped") return { status: "stopped" };
    if (ledger.interrupted || listItems(remainingOf(ledger)) === "") break;
  }
  let placement: Placement = { at: null, error: null };
  const carried = ledger.inventory.find((stack) => stack.families?.includes(STORAGE_FAMILY));
  if (!ledger.interrupted && listItems(remainingOf(ledger)) !== "" && carried !== undefined) {
    const placed = await placeContainer(context, home, carried, chests.all.map(({ x, y, z }) => ({ x, y, z })), ledger, why);
    if (placed === "stopped") return { status: "stopped" };
    placement = placed;
    if (placed.at !== null && await depositAt(context, ledger, placed.at, why) === "stopped") return { status: "stopped" };
  }
  return describeOutcome(ledger, placement, notes);
}
