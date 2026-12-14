import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actionResultSchema, type ActionOutput } from "../action.js";
import { registryNameSchema } from "../registry-name.js";
import type { FamilyIndex, ItemFamily } from "../../world/item-families.js";

export const EQUIP = "equip" as const;
export const EQUIP_DESCRIPTION =
  "Equip carried items: wear armor in its slot, hold a tool or weapon, or put a shield in the off-hand. Give items or best: true. best: true wears the best carried armour in each slot, puts the best shield in the off-hand and holds the best melee weapon, ranked from the game's measured values (armour points, toughness, damage per second); a slot already holding its best is left alone. Use source_slot from view_status to choose a particular copy by its durability or other properties. Without source_slot, keep an already-equipped matching name or choose the first carried match. Each item's destination is inferred from what the item is (armor piece, shield, elytra...) unless given. Reports every equipment slot afterwards. Does not craft, fetch, or move.";

export const EQUIPMENT_DESTINATIONS = ["hand", "off-hand", "head", "torso", "legs", "feet"] as const;
export type EquipmentDestination = (typeof EQUIPMENT_DESTINATIONS)[number];

export const equipInputSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        item_name: registryNameSchema.describe("Exact carried item registry name, such as iron_chestplate or shield."),
        source_slot: z.number().int().min(5).max(45).optional().describe(
          "Exact player inventory slot from view_status (5–45). Read when this entry executes; it must still contain item_name. No fallback to another copy. Entries execute in order and earlier equips can move items.",
        ),
        destination: z
          .enum(EQUIPMENT_DESTINATIONS)
          .optional()
          .describe(
            "Where it goes. Omitted, armor goes to its own slot, a shield to the off-hand, anything else to the hand.",
          ),
      }),
    )
    .min(1)
    .max(6)
    .optional()
    .describe("Items to equip, in order. A full set of armor plus a weapon and shield is six."),
  best: z.boolean().optional().describe("True to wear the best carried armour and shield, then hold the best melee weapon."),
}).refine((value) => value.items !== undefined ? value.best === undefined : value.best === true, {
  message: "Give items or best: true, not both.",
});

export interface EquipRequestItem {
  readonly itemName: string;
  readonly destination: EquipmentDestination;
  readonly sourceSlot?: number;
}

export type EquipRequest = { readonly items: readonly EquipRequestItem[] } | { readonly best: true };

/** The slot each worn family fills (the families of `data/item-families.json`); any other item is held. An item in two of them takes the first listed. */
export const SLOT_OF_FAMILY: ReadonlyArray<readonly [ItemFamily, EquipmentDestination]> = [
  ["helmet", "head"], ["head_gear", "head"],
  ["chestplate", "torso"], ["torso_gear", "torso"],
  ["leggings", "legs"], ["boots", "feet"],
  ["shield", "off-hand"],
];

/** The slot an item is for when the caller did not say: the slot of its worn family, else the hand. */
export function inferEquipmentDestination(itemName: string, families: FamilyIndex): EquipmentDestination {
  const itemFamilies = families.itemFamilies(itemName);
  return SLOT_OF_FAMILY.find(([family]) => itemFamilies.includes(family))?.[1] ?? "hand";
}

export function parseEquipRequest(input: unknown, families: FamilyIndex): EquipRequest {
  const value = equipInputSchema.parse(input ?? {});
  if (value.best === true) return { best: true };
  return {
    items: value.items!.map((item) => ({
      itemName: item.item_name,
      destination: item.destination ?? inferEquipmentDestination(item.item_name, families),
      ...(item.source_slot !== undefined && { sourceSlot: item.source_slot }),
    })),
  };
}

export const equipmentSlotsSchema = z.strictObject({
  hand: z.string().nullable(),
  offHand: z.string().nullable(),
  head: z.string().nullable(),
  torso: z.string().nullable(),
  legs: z.string().nullable(),
  feet: z.string().nullable(),
});

export const equipEvidenceSchema = z.strictObject({
  equipped: z.array(
    z.strictObject({
      item: z.string(),
      destination: z.enum(EQUIPMENT_DESTINATIONS),
      equipped: z.boolean(),
      sourceSlot: z.number().int().optional(),
      durabilityUsed: z.number().nullable().optional(),
      error: z.string().optional(),
    }),
  ),
  /** What every slot holds after the action. */
  equipment: equipmentSlotsSchema,
});

export const equipResultSchema = actionResultSchema({ equip: equipEvidenceSchema });

export type EquipmentSlots = z.output<typeof equipmentSlotsSchema>;
export type EquipEvidence = z.output<typeof equipEvidenceSchema>;
export type EquipResult = z.output<typeof equipResultSchema>;
export type EquipOutput = ActionOutput<typeof EQUIP, EquipResult>;

export const equipAnnotations = {
  destructiveHint: false,
  // A swap changes the source slot, so repeating an explicit selection can select another copy.
  idempotentHint: false,
  openWorldHint: false,
} satisfies ToolAnnotations;

export const equipOutcomes = {
  notCarried: (item: string) => `[EQUIP_NOT_CARRIED] No ${item} is carried.`,
  sourceMismatch: (item: string, sourceSlot: number, observed: string | null) =>
    `[EQUIP_SOURCE_MISMATCH] Slot ${sourceSlot} contains ${observed ?? "nothing"}, not ${item}.`,
  rejected: (item: string, cause: unknown) =>
    `[EQUIP_REJECTED] Mineflayer could not equip ${item}: ${cause instanceof Error ? cause.message : String(cause)}`,
  notObserved: (item: string, destination: string) =>
    `[EQUIP_NOT_OBSERVED] The ${destination} slot did not show the requested ${item} copy after equipping.`,
  incomplete: (failed: number, total: number) =>
    `[EQUIP_INCOMPLETE] ${failed} of ${total} item${total === 1 ? "" : "s"} could not be equipped.`,
} as const;
