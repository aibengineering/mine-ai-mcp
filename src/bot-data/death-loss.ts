/**
 * Which death's pile a recovery trip can still reach (spec `2026-12-07-l4b-respawn-trip` D1-D6). Pure: the pickup
 * action, the brain's respawn text and facts all read this one answer, so they cannot disagree about the pile.
 */

/** The pickup scan circle around one pile (`pick-up-items.ts`); a distance between piles is `PILE_TRIP_LIMIT_BLOCKS`. */
export const PILE_SCAN_RADIUS = 16;
/** The farthest earlier pile a trip goes to, measured from the bot (owner 2026-12-07). The last death has no limit. */
export const PILE_TRIP_LIMIT_BLOCKS = 800;

/** A death the bot recorded: where it happened, when it was seen, and what it carried. */
export interface DeathRecord {
  readonly dimension: string;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly observedAt: string;
  readonly worldTicksAgo: number | null;
  /** What the bot carried at death; null or absent when the death's cause packet did not record it. */
  readonly carried?: readonly { readonly item: string; readonly count: number }[] | null;
  /** A recovery visit has already looked at this death's site (`death_pile_checked`). */
  readonly pileChecked?: boolean;
}

interface InventoryStack {
  readonly name: string;
  readonly count: number;
}

/** Why a death left no pile: it carried nothing, everything is back in the inventory, or its site was already checked. */
export type NothingLostReason = "carried_nothing" | "came_back" | "checked";

/**
 * The kinds the death carried that the inventory no longer holds in full, most missing first. Null when the carried
 * list was not recorded: the answer is unknown, not "nothing lost".
 */
export function itemsLostAtDeath(
  carried: DeathRecord["carried"],
  inventory: readonly InventoryStack[],
): [string, number][] | null {
  if (carried === null || carried === undefined) return null;
  const totals = new Map<string, number>();
  for (const stack of carried) totals.set(stack.item, (totals.get(stack.item) ?? 0) + stack.count);
  for (const stack of inventory) {
    if (totals.has(stack.name)) totals.set(stack.name, Math.max(0, totals.get(stack.name)! - stack.count));
  }
  return [...totals].filter(([, missing]) => missing > 0).sort((a, b) => b[1] - a[1]);
}

/** Why this death left no pile to recover, or null when it may still have left one. */
export function nothingLostReason(last: DeathRecord, inventory: readonly InventoryStack[]): NothingLostReason | null {
  if (last.carried?.length === 0) return "carried_nothing";
  const lost = itemsLostAtDeath(last.carried, inventory);
  if (lost !== null && lost.length === 0) return "came_back";
  if (last.pileChecked) return "checked";
  return null;
}

/**
 * The pile a trip goes to. The last death when it may have left one (no distance limit). Otherwise the newest
 * earlier death in `recent` (newest first, as `readRecentDeaths` returns them) that may have left a pile, lies in
 * this dimension and within the trip limit of `from`. `beyond` is the newest earlier candidate past the limit, named
 * in the refusal; it is null when a pile was found.
 */
export function pileToRecover<T extends DeathRecord>(
  last: T,
  recent: readonly T[],
  inventory: readonly InventoryStack[],
  from: DeathRecord["position"],
  dimension: string,
): { readonly pile: T | null; readonly beyond: T | null } {
  if (nothingLostReason(last, inventory) === null) return { pile: last, beyond: null };
  let beyond: T | null = null;
  for (const death of recent) {
    if (death.observedAt === last.observedAt || !isEarlierPileCandidate(death, inventory, dimension)) continue;
    if (distanceBlocks(death.position, from) <= PILE_TRIP_LIMIT_BLOCKS) return { pile: death, beyond: null };
    beyond ??= death;
  }
  return { pile: null, beyond };
}

/** Whether an earlier death may still lie in this dimension, with its site not yet checked. */
function isEarlierPileCandidate(death: DeathRecord, inventory: readonly InventoryStack[], dimension: string): boolean {
  return normalizeDimension(death.dimension) === normalizeDimension(dimension)
    && nothingLostReason(death, inventory) === null;
}

/** The dimension name without its namespace: `minecraft:overworld` and `overworld` are the same place. */
function normalizeDimension(name: string): string {
  const namespace = "minecraft:";
  return name.startsWith(namespace) ? name.slice(namespace.length) : name;
}

/** Straight-line distance in blocks over all three axes. */
function distanceBlocks(a: DeathRecord["position"], b: DeathRecord["position"]): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
