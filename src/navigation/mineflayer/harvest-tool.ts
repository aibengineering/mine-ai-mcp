// Which carried tool breaks a block fastest, and what that break then costs a route.
import type { Bot } from "mineflayer";
import { enchantmentsOf } from "../../world/enchantments.js";
import type { ToolSelection } from "../movements/policy.js";

type WorldBlock = NonNullable<ReturnType<Bot["blockAt"]>>;
type InventoryItem = ReturnType<Bot["inventory"]["items"]>[number];

function dryGroundedDigTime(bot: Bot, block: WorldBlock, item: InventoryItem | null): number {
  return block.digTime(
    item?.type ?? null,
    bot.game.gameMode === "creative",
    false,
    false,
    enchantmentsOf(bot, item),
    Object.values(bot.entity.effects ?? {}),
  );
}

/** Select the carried item that Mineflayer says breaks this block fastest. */
export function selectHarvestTool(bot: Bot, block: WorldBlock): InventoryItem | null {
  let best: InventoryItem | null = null;
  let fastest = dryGroundedDigTime(bot, block, null);
  for (const item of bot.inventory.items()) {
    const milliseconds = dryGroundedDigTime(bot, block, item);
    if (milliseconds >= fastest) continue;
    fastest = milliseconds;
    best = item;
  }
  return best;
}

/** The break of this block with this tool as a route prices it: the item held and the ticks of a dry, grounded dig. */
export function toolSelection(bot: Bot, block: WorldBlock, tool: InventoryItem | null): ToolSelection {
  return {
    itemType: tool?.type ?? null,
    expectedTicks: Math.max(1, dryGroundedDigTime(bot, block, tool) / 50),
  };
}
