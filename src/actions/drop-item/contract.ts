import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actionResultSchema, type ActionOutput } from "../action.js";
import { registryNameSchema } from "../registry-name.js";

export const DROP_ITEM = "drop_item" as const;
export const DROP_ITEM_DESCRIPTION =
  "Drop carried items on the ground, or hand them to a nearby player by walking to them first and tossing at their feet once they stand still (a player who keeps moving fails the hand-over with nothing tossed). " +
  "Each named item is tossed stack by stack, the most worn tool first, and verified gone from the inventory; a toss on the ground needs the bot standing on it or in water, else it is refused with nothing dropped. Worn armour and the off-hand are never " +
  "dropped, and the held item only with allow_equipped. With in_a_hole, dig a dry two-block-deep hole beside the bot " +
  "(excavating a wall opening underground when needed), verify the items landed below pickup height, then plug the hole " +
  "with a carried block and step back from it so a later collect_block does not walk straight into the pit. If the request would bury every block that could plug the hole, up to 2 are kept carried for the plug and reported as keptForPlug. Cannot combine in_a_hole with to_player. " +
  "To free inventory space, prefer depositing into a chest with use_container: dropped items despawn after five " +
  "minutes, can be taken by anyone, and may be picked straight back up by this bot. Drop only when no container is in " +
  "reach, when carrying the items to one is not worth the trip, or when the items are genuinely rubbish. " +
  "Does not craft, fetch, or place containers.";

/** Worn armour is never tossed: losing it mid-fight costs the run, and re-equipping is not this action's job. */
export const NEVER_DROPPED_SLOTS = ["head", "torso", "legs", "feet", "off-hand"] as const;

export const dropItemInputSchema = z
  .strictObject({
    items: z
      .array(
        z.strictObject({
          item_name: registryNameSchema.describe(
            "Exact carried item registry name, such as cobblestone or rotten_flesh.",
          ),
          count: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("How many to drop. Omitted, every carried stack of that item goes."),
        }),
      )
      .min(1)
      .max(12)
      .describe("Items to drop, in order."),
    to_player: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe(
        "Player to hand the items to. The bot walks within reach of them, faces them, and tosses. Omitted, the items are " +
          "dropped where the bot already stands.",
      ),
    allow_equipped: z
      .boolean()
      .default(false)
      .describe(
        "Permit dropping the item currently held in hand. Worn armour and the off-hand are refused regardless.",
      ),
    in_a_hole: z
      .boolean()
      .default(false)
      .describe(
        "Create a dry, enclosed disposal pit below pickup height beside the bot, digging a wall opening if needed, then toss into it. Afterwards the pit is plugged with a carried block and the bot steps back from it. Fails without tossing if adjacent terrain cannot safely contain the pit. Cannot be combined with to_player.",
      ),
  })
  .refine((value) => !value.in_a_hole || value.to_player === undefined, {
    message: "in_a_hole cannot be combined with to_player.",
    path: ["in_a_hole"],
  });

export interface DropRequestItem {
  readonly itemName: string;
  readonly count: number | null;
}

export interface DropItemRequest {
  readonly items: readonly DropRequestItem[];
  readonly destination:
    { readonly kind: "ground" } | { readonly kind: "player"; readonly name: string } | { readonly kind: "hole" };
  readonly allowEquipped: boolean;
}

export function parseDropItemRequest(input: unknown): DropItemRequest {
  const value = dropItemInputSchema.parse(input ?? {});
  return {
    items: value.items.map((item) => ({ itemName: item.item_name, count: item.count ?? null })),
    destination: value.in_a_hole
      ? { kind: "hole" }
      : value.to_player
        ? { kind: "player", name: value.to_player }
        : { kind: "ground" },
    allowEquipped: value.allow_equipped,
  };
}

export const droppedItemSchema = z.strictObject({
  item: z.string(),
  /** How many the caller asked for; null when they asked for every stack. */
  requested: z.number().int().nullable(),
  carriedBefore: z.number().int(),
  carriedAfter: z.number().int(),
  dropped: z.number().int(),
  /** Blocks of this item kept carried to plug the hole, out of what the request would have buried; present only when above 0. */
  keptForPlug: z.number().int().positive().optional(),
  error: z.string().optional(),
});

export const dropRecipientSchema = z.strictObject({
  name: z.string(),
  /** Distance from the bot to the player at the moment the items were tossed. */
  distance: z.number(),
  position: z.strictObject({ x: z.number(), y: z.number(), z: z.number() }),
  /** The server announced the recipient picking up every tossed item. False: left at their feet, not taken (yet). */
  collected: z.boolean(),
  /** Items the recipient took, from the `pickupItemCount` of the server's pickup packets; 0 when none was seen taken. */
  collectedCount: z.number().int(),
  /** Items the toss put on the ground, before the giver picked any back up (the drop entries then count the net). */
  tossedCount: z.number().int(),
  /**
   * The server answered whether the items were taken: all of them were, or the world age moved far enough past the toss
   * (100 ticks) that what was not taken by then was not taken. False: the wall-clock bound ended the wait first (the
   * server is frozen or far behind), so nobody knows yet and the tossed items must not be given again.
   */
  settled: z.boolean(),
});

export const holeClosureSchema = z.strictObject({
  /** Carried block used to plug the hole; null when nothing placeable was carried. */
  item: z.string().nullable(),
  /** Blocks placed into the hole's shaft above the discards. */
  placed: z.number().int(),
  /** Horizontal distance from the hole's column once the bot stepped back. */
  distance: z.number(),
  /** Why the hole stayed open or the bot stayed beside it. */
  error: z.string().optional(),
});

export const dropItemEvidenceSchema = z.strictObject({
  dropped: z.array(droppedItemSchema),
  freeSlotsBefore: z.number().int(),
  freeSlotsAfter: z.number().int(),
  /** Where the bot stood when it tossed, so the drops can be walked back to. */
  droppedAt: z.strictObject({ x: z.number(), y: z.number(), z: z.number() }),
  recipient: dropRecipientSchema.nullable(),
  /** Bottom air cell of the two-block-deep disposal hole, when requested. */
  hole: z.strictObject({ x: z.number(), y: z.number(), z: z.number() }).nullable(),
  /** How the hole was closed after the toss, so the bot does not walk back into it. */
  holeClosure: holeClosureSchema.nullable(),
});

export const dropItemResultSchema = actionResultSchema({ drop: dropItemEvidenceSchema });

export type DroppedItem = z.output<typeof droppedItemSchema>;
export type DropRecipient = z.output<typeof dropRecipientSchema>;
export type HoleClosure = z.output<typeof holeClosureSchema>;
export type DropItemEvidence = z.output<typeof dropItemEvidenceSchema>;
export type DropItemResult = z.output<typeof dropItemResultSchema>;
export type DropItemOutput = ActionOutput<typeof DROP_ITEM, DropItemResult>;

export const dropItemAnnotations = {
  // Dropped items despawn and can be taken by anyone; this is not undoable.
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} satisfies ToolAnnotations;

/** The code `drop_item` answers with when the recipient stands still where no floor in reach lets a toss rest at their feet (a ledge): nothing was tossed. */
export const RECIPIENT_OUT_OF_REACH_CODE = "[DROP_RECIPIENT_OUT_OF_REACH]";

export const dropItemOutcomes = {
  notCarried: (item: string) => `[DROP_NOT_CARRIED] No ${item} is carried.`,
  worn: (item: string, slot: string) =>
    `[DROP_WORN] ${item} is worn in the ${slot} slot and is never dropped; unequip it first with equip.`,
  held: (item: string) => `[DROP_HELD] ${item} is held in hand; pass allow_equipped to drop it.`,
  rejected: (item: string, cause: unknown) =>
    `[DROP_REJECTED] Mineflayer could not toss ${item}: ${cause instanceof Error ? cause.message : String(cause)}`,
  notObserved: (item: string, remaining: number) =>
    `[DROP_NOT_OBSERVED] The inventory still holds ${item} x${remaining} after tossing.`,
  pickedUp: (item: string) =>
    `[DROP_PICKED_UP] ${item} came back into the inventory after the toss: it was picked up again, so nothing was dropped.`,
  playerNotFound: (name: string) =>
    `[DROP_PLAYER_NOT_FOUND] No player named ${name} is loaded nearby; move closer or check the name.`,
  playerSpectator: (name: string) => `[DROP_PLAYER_SPECTATOR] ${name} is in spectator mode and cannot pick items up.`,
  playerUnreachable: (name: string, reason: string) =>
    `[DROP_PLAYER_UNREACHABLE] Pathfinder could not reach ${name}: ${reason}.`,
  playerLeft: (name: string) => `[DROP_PLAYER_LEFT] ${name} stopped being observed before the items were tossed.`,
  recipientMoving: (name: string, seconds: number) =>
    `[DROP_RECIPIENT_MOVING] ${name} did not stand still within 2 blocks for ${seconds} s; nothing was tossed. Hand over again once they stop.`,
  recipientOutOfReach: (name: string, height: string, recipientIsAbove: boolean) =>
    `${RECIPIENT_OUT_OF_REACH_CODE} ${name} stands still ${height}, where I found no floor to toss from that lets an item rest at their feet; nothing was tossed. ${recipientIsAbove ? "Ask them to come down to my floor" : "Walk down to their floor first"}, then hand over again.`,
  groundUnavailable: (): string =>
    "[DROP_GROUND_UNAVAILABLE] The bot is neither standing on the ground nor in water, so it cannot walk off after a toss at its feet and would pick the items straight back up. Nothing was dropped. Get onto solid ground first (navigate), or drop in_a_hole once it can stand beside a pit.",
  incomplete: (failed: number, total: number, reasons: readonly string[] = []) =>
    `[DROP_INCOMPLETE] ${failed} of ${total} item${total === 1 ? "" : "s"} could not be dropped${reasons.length > 0 ? `: ${reasons.join("; ")}` : ""}.`,
} as const;
