// view_status food lines: each carried food with its game data and cooked form, and the raw-food rule in force.
import type { Bot } from "mineflayer";
import type { InventoryStack } from "../../bot-data/index.js";
import { readFoodPolicy } from "../../survival/state/food-policy.js";
import { REGENERATION_HUNGER } from "../../world/food.js";
import { familyIndexOf } from "../../world/item-families.js";
import type { LiveSituation } from "./contract.js";

/** Each carried food kind once, with what one restores from game data, most filling first. */
export function carriedFoods(bot: Bot, carried: readonly InventoryStack[]): LiveSituation["inventory"]["foods"] {
  const counts = new Map<string, number>();
  for (const stack of carried) if (stack.families.includes("food")) counts.set(stack.name, (counts.get(stack.name) ?? 0) + stack.count);
  return [...counts]
    .flatMap(([name, count]) => {
      // The food family is the registry's food list (item-families.ts); a server tag cannot add an item with no hunger value.
      const food = bot.registry.foodsByName[name];
      if (!food) return [];
      const cooked = familyIndexOf(bot).cookedForm(name);
      const cooksInto = cooked === null ? null : bot.registry.foodsByName[cooked];
      return [
        {
          name,
          count,
          points: food.foodPoints,
          saturation: food.saturation,
          cooksInto: cooked !== null && cooksInto ? { name: cooked, points: cooksInto.foodPoints } : null,
        },
      ];
    })
    .sort((left, right) => right.points - left.points || right.saturation - left.saturation || left.name.localeCompare(right.name));
}

/** The raw-food rule in force: when automatic eating may spend uncooked food, and the regeneration bar it is read against. */
export function rawFoodRule(bot: Bot): LiveSituation["inventory"]["rawFood"] {
  const raw = readFoodPolicy(bot).raw;
  return { allow: raw.allow, hungerAtMost: raw.hunger_at_most, healthBelow: raw.health_below, regenerationHunger: REGENERATION_HUNGER };
}
