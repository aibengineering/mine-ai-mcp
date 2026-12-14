/**
 * One ranking of the gear a bot can hold, from game data (spec P4-07 D2): melee by damage per second, armour by the
 * measured armour and toughness, the rest by the family ranking of `item-families.ts`. Which slot an item fits comes
 * from `SLOT_OF_FAMILY`, never from a list of names here.
 */
import type { Bot, EquipmentDestination } from "mineflayer";
import type { Item } from "prismarine-item";
import { SLOT_OF_FAMILY } from "../actions/equip/contract.js";
import { effectiveMeleeDps, armourValue, itemAttack, type ItemAttack } from "./combat-data.js";
import { OFF_HAND_SLOT } from "./equipment-slots.js";
import { familyIndexOf, type FamilyIndex, type ItemFamily } from "./item-families.js";

export { OFF_HAND_SLOT };

export type GearSlot = "hand" | "off-hand" | "head" | "torso" | "legs" | "feet";

/** The numbers the ranking reads; `gearDataFor(version)` builds it from the shipped file, tests from a fixture file. */
export interface GearData {
  attack(item: string | null): ItemAttack;
  armour(item: string): { armor: number; toughness: number } | null;
}

export function gearDataFor(version: string): GearData {
  return { attack: (item) => itemAttack(item, version), armour: (item) => armourValue(item, version) };
}

/** Durability still left: the stack's maximum less what it spent (0 for an item with no durability). */
const durabilityLeft = (item: Item): number => (item.maxDurability ?? 0) - (item.durabilityUsed ?? 0);

/** The family of `item` that the table seats in `slot`, or undefined. */
function familyIn(index: FamilyIndex, item: Item, slot: GearSlot): ItemFamily | undefined {
  return index.itemFamilies(item.name).find((family) => SLOT_OF_FAMILY.some(([seat, dest]) => seat === family && dest === slot));
}

/** Negative when a is better. Melee: damage per second with the hurt window, then durability left. Armour: armor, then
 *  toughness, then `compareRank` of its family, then durability left; a piece with no value ranks below every measured
 *  one. Shield: `compareRank("shield")`, then durability left. */
export function compareGear(index: FamilyIndex, data: GearData, slot: GearSlot, a: Item, b: Item): number {
  return statsOrder(index, data, slot, a, b) || durabilityLeft(b) - durabilityLeft(a);
}

/** `compareGear` without its durability term: negative when a is better on its stats alone. A worn copy and a fresh one
 *  of the same item are equal here, so a craft never looks like an improvement only for being new. */
export function beatsOnStats(index: FamilyIndex, data: GearData, slot: GearSlot, a: Item, b: Item): boolean {
  return statsOrder(index, data, slot, a, b) < 0;
}

/** The stats part of `compareGear`'s order (negative when a is better), without the durability tie-break. */
function statsOrder(index: FamilyIndex, data: GearData, slot: GearSlot, a: Item, b: Item): number {
  if (slot === "hand") return effectiveMeleeDps(data.attack(b.name)) - effectiveMeleeDps(data.attack(a.name));
  const family = familyIn(index, a, slot) ?? familyIn(index, b, slot);
  const rank = family === undefined ? 0 : index.compareRank(a, b, family);
  if (slot === "off-hand") return rank;
  const measuredA = data.armour(a.name);
  const measuredB = data.armour(b.name);
  if (measuredA !== null && measuredB !== null) {
    return measuredB.armor - measuredA.armor || measuredB.toughness - measuredA.toughness || rank;
  }
  if (measuredA !== null || measuredB !== null) return measuredA !== null ? -1 : 1;
  return rank;
}

/** An armour slot takes a piece only when it protects: measured armor or toughness above 0, or unmeasured (kept). Other slots always pass. */
export function armourProtects(data: GearData, item: string, slot: GearSlot): boolean {
  if (slot === "hand" || slot === "off-hand") return true;
  const measured = data.armour(item);
  return measured === null || measured.armor > 0 || measured.toughness > 0;
}

/** The swing wait from the attack speed: ceil(20 / attackSpeed) ticks; the bare hand's for null. */
export function meleeCooldownTicks(data: GearData, item: string | null): number {
  return Math.ceil(20 / data.attack(item).attackSpeed);
}

/** The candidate list the gear ranking, the gear facts, `equip best` and the combat readers all read: the held item, the off-hand, then the inventory (the held stack again among those; `bestGear` counts each window slot once). Worn armour is not in it: `bestGear` seeds each slot with what it holds. */
export function gearCandidates(bot: Pick<Bot, "heldItem" | "inventory">): readonly Item[] {
  return [bot.heldItem, bot.inventory.slots[OFF_HAND_SLOT], ...bot.inventory.items()].filter(
    (item): item is Item => !!item,
  );
}

/** The slot's best item, its window slot, and whether it is not what the slot held before. */
export interface SlotBest {
  readonly item: Item | null;
  readonly sourceSlot: number | null;
  readonly better: boolean;
}

/** Every slot, in the order the gear facts list them. */
export const GEAR_SLOTS: readonly GearSlot[] = ["hand", "off-hand", "head", "torso", "legs", "feet"];

/** Whether `item` may fill `slot`: the hand needs more dps than the bare hand; an armour or off-hand slot needs a family
 *  the table seats there, and an armour slot also needs the piece to protect (`armourProtects`). */
export function fitsGearSlot(index: FamilyIndex, data: GearData, item: Item, slot: GearSlot): boolean {
  if (slot === "hand") return effectiveMeleeDps(data.attack(item.name)) > effectiveMeleeDps(data.attack(null));
  return familyIn(index, item, slot) !== undefined && armourProtects(data, item.name, slot);
}

/** Each slot seeded with what it holds now (worn armour, off-hand, held item), then the best of that and `carried`
 *  (deduplicated by window slot). `item` is the slot's best, `sourceSlot` its window slot, `better` true when it is not
 *  the item the slot holds now. Hand: only items whose dps beats the bare hand's; none: null. */
export function bestGear(bot: Bot, data: GearData, carried: readonly Item[]): Readonly<Record<GearSlot, SlotBest>> {
  const index = familyIndexOf(bot);
  const fitsSlot = (item: Item, slot: GearSlot): boolean => fitsGearSlot(index, data, item, slot);
  const result = {} as Record<GearSlot, SlotBest>;
  for (const slot of GEAR_SLOTS) {
    const held = seatOf(bot, slot);
    const seed: { item: Item | null; sourceSlot: number | null } =
      held.item !== null && ((slot !== "hand" && slot !== "off-hand") || fitsSlot(held.item, slot))
        ? held : { item: null, sourceSlot: null };
    let best: { item: Item | null; sourceSlot: number | null } = seed;
    let replaced = false;
    const seen = new Set<number>(seed.sourceSlot === null ? [] : [seed.sourceSlot]);
    for (const candidate of carried) {
      if (candidate.slot !== undefined && seen.has(candidate.slot)) continue;
      if (candidate.slot !== undefined) seen.add(candidate.slot);
      if (!fitsSlot(candidate, slot)) continue;
      if (best.item === null || compareGear(index, data, slot, candidate, best.item) < 0) {
        best = { item: candidate, sourceSlot: candidate.slot ?? null };
        replaced = true;
      }
    }
    result[slot] = { item: best.item, sourceSlot: best.sourceSlot, better: replaced };
  }
  return result;
}

/** What `slot` holds now and the window slot it sits in. */
function seatOf(bot: Bot, slot: GearSlot): { item: Item | null; sourceSlot: number | null } {
  if (slot === "hand") return { item: bot.heldItem ?? null, sourceSlot: bot.heldItem?.slot ?? null };
  const sourceSlot = bot.getEquipmentDestSlot(slot as EquipmentDestination);
  return { item: bot.inventory.slots[sourceSlot] ?? null, sourceSlot };
}
