/** A carried block tool's next craftable family tier, derived from registry data. */
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Recipe as PrismarineRecipe } from "prismarine-recipe";
import { toolClassOf } from "../view-blocks/view-blocks.js";
import { familyIndexOf, familyMembers, type FamilyIndex, type ItemFamily } from "../../world/item-families.js";
import { snapshotTools, type ToolSnapshotEntry } from "../../world/tool-tiers.js";
import { serverTagsOf } from "../../world/server-tags.js";
import type { SeenSource } from "../../runtime/frontier.js";
import { planCraftingFromInventory } from "../../utils/craft-plan.js";
import { CRAFTING_STATION } from "../../world/workstations.js";

export interface ToolUpgrade {
  class: string; item: string; next: string; ingredients: string[]; tier: "lags" | "same" | "unknown"; harvestGain: number;
  /** The carried items alone make the next tier; seen sources only rank the plan. A table is not checked here (see table). */
  ready: boolean;
  /** A crafting table is needed for it and none is carried (a table placed nearby does not count). */
  table: boolean;
  /** What the plan still lacks; empty when ready. */
  missing: { item: string; count: number }[];
}
type Recipes = (name: string) => PrismarineRecipe[];
interface Candidate { entry: ToolSnapshotEntry; family: ItemFamily; members: string[]; next: string; gain: number; durability: number; gap: number; id: number }
type Priority = Pick<Candidate, "gap" | "gain" | "durability" | "id">;
/** Lag, harvest and durability gains take priority in that order, then the registry id. */
export function compareUpgradePriority(a: Priority, b: Priority): number {
  return b.gap - a.gap || b.gain - a.gain || (a.gap ? 0 : b.durability - a.durability) || a.id - b.id;
}
const require = createRequire(import.meta.url);
type Selection = Omit<ToolUpgrade, "ingredients" | "ready" | "table" | "missing">;
const memo = new WeakMap<Bot, { key: string; selection: Selection | null; result: ToolUpgrade | null }>();
const inputs = (recipe: PrismarineRecipe) => new Set(recipe.delta.filter((item) => item.count < 0).map((item) => item.id));
const intersects = (a: Set<number>, b: Set<number>) => [...a].some((id) => b.has(id));

/** The lowest ranked craftable family member above the carried item. */
function candidate(bot: Bot, index: FamilyIndex, entry: ToolSnapshotEntry, recipes: Recipes): Candidate | null {
  if (!entry.item) return null;
  const family = entry.class as ItemFamily;
  const members = [...familyMembers(bot, family)];
  const ranked = members.filter((name) => index.compareRank({ name }, { name: entry.item! }, family) < 0 && recipes(name).length > 0)
    .sort((a, b) => index.compareRank({ name: b }, { name: a }, family) || bot.registry.itemsByName[a]!.id - bot.registry.itemsByName[b]!.id);
  const next = ranked[0];
  if (!next) return null;
  return { entry, family, members, next, gain: index.harvestCapability(next) - index.harvestCapability(entry.item),
    durability: (bot.registry.itemsByName[next]?.maxDurability ?? 0) - (entry.maximumDurability ?? 0), gap: 0, id: bot.registry.itemsByName[next]!.id };
}

/** The selection prefers a lagging class, then the most useful next tier. */
export function toolUpgrade(bot: Bot, seen?: (item: string) => SeenSource): ToolUpgrade | null {
  const key = JSON.stringify([serverTagsOf(bot)?.revision ?? null, bot.heldItem?.slot ?? null,
    bot.inventory.slots.map((item) => item && [item.name, item.count, item.durabilityUsed])]);
  const cached = memo.get(bot);
  const Recipe = (require("prismarine-recipe") as (registry: Bot["registry"]) => { Recipe: typeof PrismarineRecipe })(bot.registry).Recipe;
  if (cached?.key === key) return projectIngredients(bot, cached, Recipe, seen);
  const recipeCache = new Map<string, PrismarineRecipe[]>();
  const recipes: Recipes = (name) => {
    if (!recipeCache.has(name)) {
      const id = bot.registry.itemsByName[name]?.id;
      recipeCache.set(name, id === undefined ? [] : Recipe.find(id, null));
    }
    return recipeCache.get(name)!;
  };
  const materialCache = new Map<string, Set<number>>();
  const commonCache = new Map<string, Set<number>>();
  const material = (name: string, family: string, members: string[]) => {
    const key = `${family}:${name}`;
    if (!materialCache.has(key)) {
      if (!commonCache.has(family)) {
        const all = members.flatMap((member) => recipes(member).map(inputs));
        commonCache.set(family, new Set([...(all[0] ?? [])].filter((id) => all.every((recipe) => recipe.has(id)))));
      }
      const own = recipes(name).flatMap((recipe) => [...inputs(recipe)]);
      materialCache.set(key, new Set(own.filter((id) => !commonCache.get(family)!.has(id))));
    }
    return materialCache.get(key)!;
  };
  const index = familyIndexOf(bot);
  const classes = new Set(Object.values(bot.registry.blocks).map((block) => toolClassOf(bot, block.name)).filter((kind) => kind !== null));
  const carried = snapshotTools(bot).tools.filter((entry) => entry.item && classes.has(entry.class as "pickaxe"));
  const materials = carried.map((entry) => material(entry.item!, entry.class, [...familyMembers(bot, entry.class as ItemFamily)]));
  const candidates = carried.flatMap((entry) => candidate(bot, index, entry, recipes) ?? []);
  for (const choice of candidates) {
    for (const member of choice.members) {
      if (index.compareRank({ name: member }, { name: choice.entry.item! }, choice.family) >= 0) continue;
      if (!materials.some((other, i) => carried[i]!.class !== choice.entry.class && intersects(other, material(member, choice.family, choice.members)))) continue;
      const rank = 1 + choice.members.filter((other) => index.compareRank({ name: member }, { name: other }, choice.family) < 0).length;
      choice.gap = Math.max(choice.gap, rank - choice.entry.rank);
    }
  }
  const same = materials.length > 1 && materials.every((a, i) => materials.slice(i + 1).every((b) => intersects(a, b)));
  candidates.sort(compareUpgradePriority);
  const chosen = candidates[0];
  const selection: Selection | null = chosen ? { class: chosen.family, item: chosen.entry.item!, next: chosen.next,
    tier: chosen.gap ? "lags" : same ? "same" : "unknown", harvestGain: chosen.gain } : null;
  const entry: NonNullable<ReturnType<typeof memo.get>> = { key, selection, result: null };
  memo.set(bot, entry);
  return projectIngredients(bot, entry, Recipe, seen);
}

/** Project the current planner choice independently of the inventory-derived tier memo. */
function projectIngredients(bot: Bot, entry: NonNullable<ReturnType<typeof memo.get>>, Recipe: typeof PrismarineRecipe, seen?: (item: string) => SeenSource): ToolUpgrade | null {
  const selection = entry.selection;
  if (!selection) return null;
  const id = bot.registry.itemsByName[selection.next]!.id;
  const plan = planCraftingFromInventory(bot, [{ id, name: selection.next, count: 1 }], { seen, recipes: (item) => Recipe.find(item, null) });
  if (plan.kind !== "ready" && plan.kind !== "missing_materials") return null;
  const step = plan.plan.steps.find((item) => item.item === selection.next);
  if (!step) return null;
  const ingredients = [...new Set(step.ingredients.map((item) => item.item))];
  const ready = plan.kind === "ready";
  const tableCarried = bot.inventory.items().some((item) => item.name === CRAFTING_STATION);
  const table = plan.plan.requiresCraftingTable && !tableCarried;
  const missing = ready ? [] : plan.plan.missingMaterials.map((material) => ({ item: material.item, count: material.count }));
  return entry.result = { ...selection, ingredients, ready, table, missing };
}
