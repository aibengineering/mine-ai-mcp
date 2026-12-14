/** Harvest requirements and tool classes shared by block views and mining admission. */
import type { Bot } from "mineflayer";

/** The tool class a block is mined with, from its game-data material; null when none helps. */
export function toolClassOf(bot: Pick<Bot, "registry">, name: string): "pickaxe" | "shovel" | "axe" | "hoe" | null {
  const material = bot.registry.blocksByName[name]?.material ?? "";
  const tool = /mineable\/(pickaxe|shovel|axe|hoe)/u.exec(material)?.[1];
  return (tool as "pickaxe" | "shovel" | "axe" | "hoe" | undefined) ?? null;
}

/** Harvest-capable items in registry id order, the same order used by the block view. */
export function harvestToolsOf(bot: Pick<Bot, "registry">, name: string): string[] {
  const block = bot.registry.blocksByName[name];
  const ids = Object.keys(block?.harvestTools ?? {}).map(Number).sort((a, b) => a - b);
  return ids.map((id) => bot.registry.items[id]?.name).filter((item): item is string => item !== undefined);
}
