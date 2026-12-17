// Registry-derived item names for the status readout: the ranged items and the bed a player would craft.
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Recipe as RecipeType } from "prismarine-recipe";
import { familyIndexOf, type FamilyIndex, type ItemFamily } from "../../world/item-families.js";

const require = createRequire(import.meta.url);
const cache = new WeakMap<Bot["registry"], WeakMap<FamilyIndex, Map<ItemFamily, string | null>>>();

/** The first member whose recipe consumes no member of its own family. */
function firstIndependentRecipe(bot: Bot, index: FamilyIndex, family: ItemFamily, Recipe: typeof RecipeType): string | null {
  const items = bot.registry.itemsArray.toSorted((a, b) => a.id - b.id);
  return items.find((item) => index.itemFamilies(item.name).includes(family) && Recipe.find(item.id, null).some((recipe) =>
    recipe.delta.filter((entry) => entry.count < 0).every((entry) => !index.itemFamilies(bot.registry.items[entry.id]?.name ?? "").includes(family)),
  ))?.name ?? null;
}

/**
 * The first registry member of a family whose recipe consumes no member of that family (the first bed whose recipe takes no
 * bed), or null when none exists. Cached per registry, family index and family.
 */
export function craftableFamilyItem(bot: Bot, family: ItemFamily, index: FamilyIndex = familyIndexOf(bot)): string | null {
  let byIndex = cache.get(bot.registry);
  if (!byIndex) { byIndex = new WeakMap(); cache.set(bot.registry, byIndex); }
  let byFamily = byIndex.get(index);
  if (!byFamily) { byFamily = new Map(); byIndex.set(index, byFamily); }
  const cached = byFamily.get(family);
  if (cached !== undefined) return cached;
  const Recipe = (require("prismarine-recipe") as (registry: Bot["registry"]) => { Recipe: typeof RecipeType })(bot.registry).Recipe;
  const found = firstIndependentRecipe(bot, index, family, Recipe);
  byFamily.set(family, found);
  return found;
}

/** Names suitable for crafting from outside each ranged family, or null when none exists. */
export function rangedItems(bot: Bot, index: FamilyIndex = familyIndexOf(bot)): { bow: string | null; arrow: string | null } {
  return { bow: craftableFamilyItem(bot, "bow", index), arrow: craftableFamilyItem(bot, "arrow", index) };
}
