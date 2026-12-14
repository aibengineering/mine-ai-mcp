/** The first armour piece a bot with no armour worn could make, and what it lacks: the piece's own recipe step short of what is carried. */
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Item as PrismarineItem } from "prismarine-item";
import type { Recipe as PrismarineRecipe } from "prismarine-recipe";
import { CRAFTING_STATION } from "../../world/workstations.js";
import { compareGear, fitsGearSlot, gearDataFor, type GearSlot } from "../../world/gear-rank.js";
import { familyIndexOf } from "../../world/item-families.js";
import { recipesFor } from "../../world/smelting.js";
import { serverTagsOf } from "../../world/server-tags.js";
import { planCraftingFromInventory, type CraftPlanEvidence } from "../../utils/craft-plan.js";

/** The armour slots, in the order `view_status` lists them. */
export const ARMOUR_SLOT_NAMES = ["head", "torso", "legs", "feet"] as const;
type ArmourSlot = (typeof ARMOUR_SLOT_NAMES)[number];

export interface ArmourNext {
  readonly slot: ArmourSlot;
  readonly item: string;
  /** A crafting table is needed for it and none is carried. */
  readonly table: boolean;
  /** The ingredients of the piece's own recipe step that the bag still lacks after `smelt`; empty when it is ready. */
  readonly missing: { readonly item: string; readonly count: number }[];
  /** The carried items to smelt first, each its furnace recipe's input for a missing ingredient; empty when none. */
  readonly smelt: { readonly item: string; readonly count: number }[];
}

interface Smelt { item: string; count: number }

type Planner = typeof planCraftingFromInventory;
interface Option extends ArmourNext { readonly units: number; readonly gear: GearSlot; readonly stats: Parameters<typeof compareGear>[3] }
const memo = new WeakMap<Bot, { key: string; planner: Planner; result: ArmourNext[] }>();
const require = createRequire(import.meta.url);

/**
 * The one armour piece to show for the empty slots: the fewest units short after the carried furnace inputs are smelted
 * (`smelt`), a tie among pieces with none short going to the better, a tie among short ones to the lower tier. A piece ready
 * now or once smelted is offered with `missing` empty. Empty when any armour slot is filled (the prompt shows the piece only
 * when no armour is worn at all, `armourSegments`, so nothing is planned for it: review 2026-12-12 hide F2), or no candidate
 * can be planned (a planner that throws counts as not plannable).
 */
export function armourNext(bot: Bot, planner: Planner = planCraftingFromInventory): ArmourNext[] {
  if (ARMOUR_SLOT_NAMES.some((slot) => bot.inventory.slots[bot.getEquipmentDestSlot(slot)] != null)) return [];
  const key = JSON.stringify([serverTagsOf(bot)?.revision ?? null, bot.inventory.slots.map((item) => item && [item.name, item.count, item.durabilityUsed])]);
  const cached = memo.get(bot);
  if (cached?.key === key && cached.planner === planner) return cached.result;
  const result = chooseArmourNext(bot, planner);
  memo.set(bot, { key, planner, result });
  return result;
}

function chooseArmourNext(bot: Bot, planner: Planner): ArmourNext[] {
  const index = familyIndexOf(bot);
  const data = gearDataFor(bot.version);
  const Item = (require("prismarine-item") as (registry: Bot["registry"]) => typeof PrismarineItem)(bot.registry);
  const Recipe = (require("prismarine-recipe") as (registry: Bot["registry"]) => { Recipe: typeof PrismarineRecipe })(bot.registry).Recipe;
  const recipes = (id: number) => Recipe.find(id, null);
  const tableCarried = bot.inventory.items().some((item) => item.name === CRAFTING_STATION);
  const pieces = Object.values(bot.registry.items).map((item) => new Item(item.id, 1));
  const options: Option[] = [];
  for (const slot of ARMOUR_SLOT_NAMES) {
    for (const candidate of pieces.filter((item) => fitsGearSlot(index, data, item, slot))) {
      const planned = planWithoutThrow(bot, planner, candidate, recipes);
      if (planned === null) continue;
      const step = planned.plan.steps.find((entry) => entry.item === candidate.name);
      if (step === undefined) continue;
      const table = planned.plan.requiresCraftingTable && !tableCarried;
      // A ready plan makes its own ingredients in earlier steps: its last step is not counted against the bag again.
      if (planned.ready) {
        options.push({ slot, item: candidate.name, table, missing: [], smelt: [], units: 0, gear: slot, stats: candidate });
        continue;
      }
      const covered = step.ingredients.map(({ item, count }) => ({ item, ...coverWithSmelt(bot, item, count - carriedCount(bot, item)) }));
      const missing = covered.filter((entry) => entry.left > 0).map((entry) => ({ item: entry.item, count: entry.left }));
      const smelt = covered.flatMap((entry) => entry.smelt);
      const units = missing.reduce((sum, entry) => sum + entry.count, 0);
      options.push({ slot, item: candidate.name, table, missing, smelt, units, gear: slot, stats: candidate });
    }
  }
  // Fewest units short first; with none short the better piece, otherwise the lower tier (compareGear's order, reversed).
  options.sort((a, b) => a.units - b.units || (a.units === 0 ? compareGear(index, data, a.gear, a.stats, b.stats) : compareGear(index, data, b.gear, b.stats, a.stats)));
  const best = options[0];
  return best === undefined ? [] : [{ slot: best.slot, item: best.item, table: best.table, missing: best.missing, smelt: best.smelt }];
}

/**
 * What `lacking` units of one ingredient still miss after the carried items the game's furnace recipes turn into it are
 * smelted: each input covers `recipe.count` units per item smelted, and `smelt` lists the inputs used.
 */
function coverWithSmelt(bot: Bot, ingredient: string, lacking: number): { left: number; smelt: Smelt[] } {
  const used = new Map<string, number>();
  let left = lacking;
  for (const recipe of recipesFor(ingredient, bot.version)) {
    for (const input of recipe.inputs) {
      if (left <= 0) break;
      const spare = carriedCount(bot, input) - (used.get(input) ?? 0);
      const smelts = Math.min(spare, Math.ceil(left / recipe.count));
      if (smelts <= 0) continue;
      used.set(input, (used.get(input) ?? 0) + smelts);
      left -= smelts * recipe.count;
    }
  }
  return { left: Math.max(0, left), smelt: [...used].map(([item, count]) => ({ item, count })) };
}

/** The planner's plan for one candidate with its kind (`ready`: nothing short), or null when it is neither ready nor short of materials, or when it throws (not offered). */
function planWithoutThrow(bot: Bot, planner: Planner, candidate: PrismarineItem, recipes: (id: number) => PrismarineRecipe[]): { plan: CraftPlanEvidence; ready: boolean } | null {
  try {
    const answer = planner(bot, [{ id: candidate.type, name: candidate.name, count: 1 }], { recipes });
    if (answer.kind === "ready") return { plan: answer.plan, ready: true };
    return answer.kind === "missing_materials" ? { plan: answer.plan, ready: false } : null;
  } catch {
    return null;
  }
}

function carriedCount(bot: Bot, name: string): number {
  return bot.inventory.items().reduce((sum, item) => (item.name === name ? sum + item.count : sum), 0);
}
