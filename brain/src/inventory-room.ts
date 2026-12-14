import { stackSizeOf } from "./newest-registry.ts";
import type { BotRuntime, BotSnapshot, CarriedStack, KnownContainer } from "./runtime-client.ts";

/** The player inventory's main slots (hotbar included). */
export const INVENTORY_SLOTS = 36;
/** How far a remembered own chest may be for a drop to walk to it instead of burying (drop-items). */
export const CHEST_REACH = 32;

/** The families (tool classes, bed, boat) of which the last one carried is never dropped on its own. */
export const KEPT_KINDS = ["pickaxe", "axe", "shovel", "hoe", "sword", "bed", "boat"] as const;
/** The kept family of a carried stack as the runtime reports its `families` (an older runtime reports none: null). */
export const kindOf = (stack: Pick<CarriedStack, "name" | "families">): (typeof KEPT_KINDS)[number] | null => KEPT_KINDS.find((kind) => stack.families?.includes(kind)) ?? null;

/** Whether any carried stack has the family (a boat, a shovel...) as the runtime reports it; a name says nothing. */
export const carriesFamily = (inventory: readonly Pick<CarriedStack, "families">[], family: string): boolean => inventory.some((stack) => stack.families?.includes(family) === true);

/**
 * The stack to keep among stacks of one tool class: the largest `durability.maximum` (the game's own tier ladder, as the
 * runtime reports it), then the most durability left; a stack reporting none (an older runtime) ranks last, the first
 * carried among those.
 */
export function bestTool<Stack extends CarriedStack>(stacks: readonly Stack[]): Stack | undefined {
  const rank = ({ durability }: Stack) => [durability?.maximum ?? -1, durability?.remaining ?? -1] as const;
  return stacks.reduce<Stack | undefined>((best, stack) => {
    if (best === undefined) return stack;
    const [bestMaximum, bestRemaining] = rank(best);
    const [maximum, remaining] = rank(stack);
    return maximum > bestMaximum || (maximum === bestMaximum && remaining > bestRemaining) ? stack : best;
  }, undefined);
}

/** The failures of a full inventory: a workstation or a craft without room, a pickup or a collect with no free slot. */
export const FULL_INVENTORY = /WORKSTATION_NO_ROOM|INVENTORY_FULL|no free inventory slot|needs inventory room/u;

/**
 * The family of a carried item that stores items: a chest, a barrel, a shulker box (data: `item-families/minecraft.json`). Every
 * reader of "a carried container" reads it, never `container`, which also holds the hopper, the dropper and the dispenser, none
 * of which the bot places to store in (owner 2026-12-12, spec D3.6).
 */
export const STORAGE_FAMILY = "storage";

/** The families of a carried item the work always needs: the four armour slots, the crafting stations and a storage container (a chest the bot carries to place at home is never buried). */
const ALWAYS_NEEDED_FAMILIES = ["helmet", "chestplate", "leggings", "boots", "station", STORAGE_FAMILY];

/** What the work in hand needs besides what the inventory shows. */
export interface RoomFacts {
  /** The items of the unfinished house's bill of materials. */
  readonly houseBill?: readonly string[];
  /** The items the objective's steps are out to obtain (get_items, hunt, craft_item) and the blocks its collect_block steps mine. */
  readonly wanted?: ReadonlySet<string>;
  /** The objective's text: any carried item it names (an id such as `cobblestone` in "Mine cobblestone") is what it gathers. */
  readonly objective?: string;
  /** The light block the home's raised light need offers, kept while some point of the home's room or area has no light (`AgentMemory.lightBlockKept`). */
  readonly lightBlock?: string;
}

/**
 * The carried items the work needs: tools, a bed, a boat, armour, a crafting table, a furnace, the foods, the unfinished
 * house's materials and what the objective's steps are out to get (live 2026-10-10/11: the model dropped its house
 * planks and logs to free a slot, and 18 of 238 snowballs at a time).
 */
export function neededItems(snapshot: Pick<BotSnapshot, "inventory" | "foods">, facts: RoomFacts = {}): Set<string> {
  const needed = new Set<string>([...(facts.houseBill ?? []), ...(facts.wanted ?? []), ...snapshot.foods.map((food) => food.name)]);
  if (facts.lightBlock !== undefined) needed.add(facts.lightBlock);
  const named = new Set(facts.objective?.toLowerCase().match(/[a-z][a-z0-9_]*/gu) ?? []);
  // One tool of each class (and one bed, one boat) is needed: the best one carried ({@link bestTool}); the others are spare (run 15 N5).
  for (const kind of KEPT_KINDS) {
    const best = bestTool(snapshot.inventory.filter((stack) => kindOf(stack) === kind));
    if (best !== undefined) needed.add(best.name);
  }
  for (const { name, families } of snapshot.inventory) {
    if (families?.some((family) => ALWAYS_NEEDED_FAMILIES.includes(family)) || named.has(name)) needed.add(name);
  }
  return needed;
}

const MOST_SHOWN = 6;

/** A carried kind nothing in the work needs: its whole count, the stacks it takes and the count of each, in inventory order. */
export interface JunkStack {
  readonly name: string;
  readonly count: number;
  readonly slots: number;
  readonly stacks: readonly number[];
}

/**
 * The carried kinds not in `needed`, most stacks first, then the biggest count, then by name. The stacks of a needed tool
 * (bed, boat) beyond the first are junk too: one is kept, the copies can go (`drop_item` gives up the most worn copy first,
 * so the best one stays whichever the brain names).
 */
export function junkStacks(snapshot: Pick<BotSnapshot, "inventory">, needed: ReadonlySet<string>): JunkStack[] {
  const junk = new Map<string, number[]>();
  const keptOne = new Set<string>();
  for (const stack of snapshot.inventory) {
    const { name, count } = stack;
    const kept = needed.has(name) && kindOf(stack) !== null;
    const copy = kept && keptOne.has(name);
    if (kept) keptOne.add(name);
    if (!needed.has(name) || copy) junk.set(name, [...(junk.get(name) ?? []), count]);
  }
  return [...junk]
    .map(([name, stacks]) => ({ name, count: stacks.reduce((sum, count) => sum + count, 0), slots: stacks.length, stacks }))
    .sort((a, b) => b.slots - a.slots || b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * The kinds the given chests hold a full stack of, summed over them: a home that holds one already does not need it stored
 * (owner 2026-12-12). A chest never opened (no `items`) adds nothing; a kind with no known stack size counts as a stack of 1.
 */
export function heldKinds(chests: readonly Pick<KnownContainer, "items">[]): ReadonlySet<string> {
  const totals = new Map<string, number>();
  for (const { item, count } of chests.flatMap((chest) => chest.items ?? [])) totals.set(item, (totals.get(item) ?? 0) + count);
  return new Set([...totals].filter(([item, count]) => count >= (stackSizeOf(item) ?? 1)).map(([item]) => item));
}

/**
 * What the full-inventory hint knows of storing: the home's horizontal distance, whether a chest there (or a carried container)
 * can take items, the item that makes a chest, and the kinds the home's chests hold a full stack of (`held`).
 */
export interface StoreHint {
  readonly distance: number;
  readonly room: boolean;
  readonly chestItem: string | null;
  readonly held: ReadonlySet<string>;
  /** A `store_items` found no free cell at the home to put the carried chest on (`AgentMemory.noFreeCellKept`): the carried chest is no room; `chests` is how many chests the home has inside its box (none: there is no chest to empty). */
  readonly noFreeCell?: { readonly chests: number };
}

/**
 * The store hint of a bot with a home in its dimension (`homeStoreRoom` of the memory, or null): a carried storage container
 * (`STORAGE_FAMILY`) counts as room unless the home has `noFreeCell` (a chest of the home with room still counts), and `chestItem`
 * is the status's, the item the game crafts a chest from. Null when there is no such home.
 */
export function storeHintFor(snapshot: Pick<BotSnapshot, "inventory" | "chestItem">, home: { readonly distance: number; readonly room: boolean; readonly held: ReadonlySet<string>; readonly noFreeCell?: { readonly chests: number } } | null): StoreHint | null {
  if (home === null) return null;
  const { noFreeCell } = home;
  return { distance: home.distance, room: home.room || (noFreeCell === undefined && carriesFamily(snapshot.inventory, STORAGE_FAMILY)), chestItem: snapshot.chestItem ?? null, held: home.held, ...(noFreeCell !== undefined && { noFreeCell }) };
}

/** Why nothing can be stored yet and what changes that: the end of the hint for a home with no chest to store into. */
function noChestClause(store: StoreHint): string {
  if (store.noFreeCell !== undefined) return `your home has no free cell for the chest you carry: ${store.noFreeCell.chests > 0 ? "empty a chest there or " : ""}clear a floor cell before you store`;
  return `store_items keeps them at home once a chest is there or carried${store.chestItem === null ? "" : ` (get_items ${store.chestItem})`}`;
}

/** The JSON item list of a step: `[{"item":"<name>"}, ...]`, no counts. */
const itemsJson = (names: readonly string[]): string => JSON.stringify(names.map((name) => ({ item: name })));

/**
 * The store-first answer of a home whose chest has room (owner 2026-12-11), refined by the kinds its chests hold a full stack
 * of (owner 2026-12-12): those are dropped at once, the rest stored; with none held, today's text; with all held, a plain drop.
 */
function storeFirstHint(full: string, names: readonly string[], store: StoreHint): string {
  const held = names.filter((name) => store.held.has(name));
  const storable = names.filter((name) => !store.held.has(name));
  const home = `(your home is ${Math.round(store.distance)} blocks away)`;
  if (held.length === 0) return `${full}keep them at home first with one store_items step, without counts ({"skill":"store_items","items":${itemsJson(names)}}) ${home}; drop_item buries them only when you cannot store`;
  if (storable.length === 0) return `${full}drop them all in one drop_item step, without counts ({"skill":"drop_item","items":${itemsJson(names)}})`;
  return `${full}keep ${storable.join(", ")} at home first with one store_items step, without counts ({"skill":"store_items","items":${itemsJson(storable)}}) ${home}; your home chests already hold ${held.join(", ")}, so drop ${held.length === 1 ? "it" : "them"} with one drop_item step, without counts ({"skill":"drop_item","items":${itemsJson(held)}})`;
}

/**
 * What to drop from a full inventory: the carried items nothing in the work needs, each with its whole count and the
 * stacks it takes, most stacks first. With a home and a chest to store into, it says to store first and bury only when
 * storing cannot (owner 2026-12-11), and drops at once the kinds the home's chests hold a full stack of (owner 2026-12-12);
 * with a home and none, it says how storing becomes possible. The "everything needed" answer says "store" once.
 */
export function junkHint(snapshot: Pick<BotSnapshot, "inventory">, needed: ReadonlySet<string>, store: StoreHint | null = null): string {
  const junk = junkStacks(snapshot, needed);
  if (junk.length === 0) return `everything you carry is needed: give up something you need least${store !== null && !store.room ? `; ${noChestClause(store)}` : ", or store it"}`;
  const shown = junk.slice(0, MOST_SHOWN);
  const list = shown.map(({ name, count, slots }) => `${count} ${name} (${slots} ${slots === 1 ? "slot" : "slots"})`).join(", ");
  const names = shown.map(({ name }) => name);
  const full = `your inventory is full: nothing you are doing needs ${list}: `;
  if (store?.room === true) return storeFirstHint(full, names, store);
  return `${full}drop them all in one drop_item step, without counts ({"skill":"drop_item","items":${itemsJson(names)}})${store === null ? "" : `; ${noChestClause(store)}`}`;
}

/**
 * The items an action consumes, which making room for it must never drop: a craft's whole recipe tree (the runtime's
 * plan), a smelt's input and fuel.
 */
export async function consumedBy(runtime: Pick<BotRuntime, "craftingNeeds">, tool: string, input: Readonly<Record<string, unknown>>): Promise<Set<string>> {
  if (tool === "smelt_item") return new Set([input.item_name, input.fuel_item_name].filter((name): name is string => typeof name === "string"));
  if (tool !== "craft_item" || !Array.isArray(input.items)) return new Set();
  const items = (input.items as { item_name?: unknown; count?: unknown }[]).map((entry) => ({ item: String(entry.item_name), count: Number(entry.count ?? 1) }));
  return new Set((await runtime.craftingNeeds(items)).inputs ?? []);
}
