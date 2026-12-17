import type { Bot } from "mineflayer";

/** The hotbar's first and last window slots (`simple_inventory.js` QUICK_BAR_START and the nine after it). */
const HOTBAR_START = 36;
const HOTBAR_SLOTS = 9;

/**
 * Whether `bot.unequip("hand")` keeps the held stack: true when a hotbar slot is empty or the bag has a free slot,
 * false when Mineflayer's `equipEmpty` would toss the stack (`simple_inventory.js:62-72`).
 */
export function handEmptiesWithoutToss(bot: Bot): boolean {
  const hotbarHasFreeSlot = Array.from({ length: HOTBAR_SLOTS }, (_, index) => HOTBAR_START + index).some((slot) => !bot.inventory.slots[slot]);
  return hotbarHasFreeSlot || (bot.inventory.firstEmptyInventorySlot() ?? null) !== null;
}

/** Empty the hand only when Mineflayer will keep the stack (simple_inventory.js:62-72). */
export async function emptyHandWithoutToss(bot: Bot): Promise<boolean> {
  if (!bot.heldItem) return true;
  if (!handEmptiesWithoutToss(bot)) return false;
  await bot.unequip("hand");
  return true;
}

/** Whether at least one named item can enter a free slot or a non-full stack. */
export function hasInventorySpaceFor(inventory: Bot["inventory"], itemNames: ReadonlySet<string>): boolean {
  return (
    inventory.emptySlotCount() > 0 ||
    inventory.items().some((item) => itemNames.has(item.name) && item.count < item.stackSize)
  );
}
