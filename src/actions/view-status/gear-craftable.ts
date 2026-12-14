/** Craftable gear improvements from carried ingredients, memoised by inventory and tags. */
import type { Bot } from "mineflayer";
import { createRequire } from "node:module";
import type { Item as PrismarineItem } from "prismarine-item";
import type { Recipe as PrismarineRecipe } from "prismarine-recipe";
import { CRAFTING_STATION } from "../../world/workstations.js";
import { beatsOnStats, bestGear, compareGear, fitsGearSlot, GEAR_SLOTS, gearCandidates, gearDataFor, type GearSlot } from "../../world/gear-rank.js";
import { familyIndexOf } from "../../world/item-families.js";
import { serverTagsOf } from "../../world/server-tags.js";
import { planCraftingFromInventory } from "../../utils/craft-plan.js";

export interface CraftableGear { readonly slot: GearSlot; readonly item: string; readonly table: boolean }
type Planner = typeof planCraftingFromInventory;
const memo = new WeakMap<Bot, { key: string; planner: Planner; result: CraftableGear[] }>();
const require = createRequire(import.meta.url);

/** The best craftable improvement for each slot, each planned independently from the carried inventory. */
export function gearCraftable(bot: Bot, planner: Planner = planCraftingFromInventory): CraftableGear[] {
  const key = JSON.stringify([serverTagsOf(bot)?.revision ?? null, bot.heldItem?.slot ?? null,
    bot.inventory.slots.map((item) => item && [item.name, item.count, item.durabilityUsed])]);
  const cached = memo.get(bot);
  if (cached?.key === key && cached.planner === planner) return cached.result;
  const index = familyIndexOf(bot);
  const data = gearDataFor(bot.version);
  const best = bestGear(bot, data, gearCandidates(bot));
  const Item = (require("prismarine-item") as (registry: Bot["registry"]) => typeof PrismarineItem)(bot.registry);
  const Recipe = (require("prismarine-recipe") as (registry: Bot["registry"]) => { Recipe: typeof PrismarineRecipe })(bot.registry).Recipe;
  const recipes = (id: number) => Recipe.find(id, null);
  const tableCarried = bot.inventory.items().some((item) => item.name === CRAFTING_STATION);
  const result: CraftableGear[] = [];
  for (const slot of GEAR_SLOTS) {
    const candidates = Object.values(bot.registry.items).map((item) => new Item(item.id, 1)).filter((item) =>
      fitsGearSlot(index, data, item, slot) && (best[slot].item === null || beatsOnStats(index, data, slot, item, best[slot].item!))
    ).sort((a, b) => compareGear(index, data, slot, a, b));
    for (const candidate of candidates) {
      const plan = planner(bot, [{ id: candidate.type, name: candidate.name, count: 1 }], { recipes });
      if (plan.kind === "ready") {
        result.push({ slot, item: candidate.name, table: plan.plan.requiresCraftingTable && !tableCarried });
        break;
      }
    }
  }
  memo.set(bot, { key, planner, result });
  return result;
}
