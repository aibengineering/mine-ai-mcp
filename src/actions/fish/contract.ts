import { z } from "zod";
import { actionResultSchema } from "../action.js";

export const FISH = "fish" as const;
export const FISH_DESCRIPTION =
  "Fish from loaded water with a carried fishing rod: stand on a dry, supported shore cell beside the water, face it, and cast. The cast is held until the bite particle reels it, the dropped catch is walked over, and a catch counts only when its inventory gain is observed - the walked-over stack grows, or it is picked up without a walk - never when the bobber merely empties. A lost bobber is re-cast once; a catch whose drop cannot be observed is counted failed and the session moves on. The session is bounded by count, max_ms, and interruption, and settles with whatever landed. Refused when no fishing_rod is carried - the vanilla recipe is 3 sticks + 2 string at a crafting table; craft one with craft_item first, because this action never crafts. Each catch reports the item registry name, where it dropped, the pickup evidence, and the rod's remaining durability.";

export const fishInputSchema = z
  .strictObject({
    count: z
      .number()
      .int()
      .positive()
      .max(8)
      .default(1)
      .describe(
        "How many catches to land. A catch is slow - roughly 20-35 s per cast - so keep the count inside what max_ms can hold.",
      ),
    max_ms: z
      .number()
      .int()
      .positive()
      .max(300_000)
      .default(240_000)
      .describe(
        "Session time budget in milliseconds. The action stops at the budget even when catches remain and returns what landed. The default sits inside the loop's 300 s action wait; the server bounds itself because the loop cannot extend the wait.",
      ),
    x: z.number().int().optional().describe("X of a water cell the loop perceived. Given together with y and z; omitted, the action scans for water itself."),
    y: z.number().int().optional().describe("Y of the water cell the loop perceived. Given together with x and z."),
    z: z.number().int().optional().describe("Z of the water cell the loop perceived. Given together with x and y."),
  })
  .refine((value) => (value.x === undefined) === (value.y === undefined) && (value.y === undefined) === (value.z === undefined), {
    message: "x, y and z are given together or not at all.",
    path: ["x"],
  });

export interface FishRequest {
  readonly count: number;
  readonly maxMs: number;
  /** A water cell the caller perceived; without it the action scans for water itself. */
  readonly water?: { readonly x: number; readonly y: number; readonly z: number };
}

export function parseFishRequest(input: unknown): FishRequest {
  const value = fishInputSchema.parse(input ?? {});
  return {
    count: value.count,
    maxMs: value.max_ms,
    ...(value.x !== undefined && value.y !== undefined && value.z !== undefined
      ? { water: { x: value.x, y: value.y, z: value.z } }
      : {}),
  };
}

const positionSchema = z.strictObject({ x: z.number(), y: z.number(), z: z.number() });

export const fishCatchSchema = z.strictObject({
  item: z
    .string()
    .nullable()
    .describe("The caught item's registry name; null only when neither the drop's metadata nor the inventory gain could name it."),
  position: positionSchema.nullable().describe("Where the catch dropped; null when no drop entity was observed."),
  pickup: z
    .enum(["inventory_delta", "auto_pickup", "not_observed"])
    .describe(
      "The pickup evidence: a walked pickup confirmed by an inventory gain, a gain with no drop entity observed, or a cast that landed nothing observable.",
    ),
  durabilityUsed: z.number().int().nullable().describe("Rod damage used at this catch; null when the rod stack cannot be read."),
  durabilityLeft: z.number().int().nullable(),
});
export type FishCatch = z.output<typeof fishCatchSchema>;

export const fishEvidenceSchema = z.strictObject({
  water: positionSchema.nullable().describe("The water cell fished."),
  shore: positionSchema.nullable().describe("The standable shore cell the bot stood on beside the water."),
  requested: z.number().int().positive(),
  landed: z.number().int().nonnegative().describe("Catches whose inventory gain was observed."),
  failed: z.number().int().nonnegative().describe("Casts that landed nothing observable."),
  casts: z.number().int().nonnegative().describe("Every cast, including re-casts after a lost bobber."),
  recasts: z.number().int().nonnegative(),
  catches: z.array(fishCatchSchema).describe("One record per catch, in order."),
  durabilityUsed: z.number().int().nullable(),
  durabilityLeft: z.number().int().nullable(),
  inventoryBefore: z.number().int().nonnegative().describe("Total carried items before the first cast."),
  inventoryAfter: z.number().int().nonnegative(),
});
export type FishEvidence = z.output<typeof fishEvidenceSchema>;

export const fishResultSchema = actionResultSchema({ fish: fishEvidenceSchema });
export type FishResult = z.output<typeof fishResultSchema>;

interface Cell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

function cellLabel(cell: Cell): string {
  return `${cell.x}, ${cell.y}, ${cell.z}`;
}

export const fishOutcomes = {
  /**
   * The refusal names the recipe because the brain crafts one when the rod is
   * missing, and a stop that does not say what to craft is a stop it will
   * retry unchanged. The action never crafts: one action, one job.
   */
  noRod: () =>
    `[FISH_NO_ROD] Refused before moving: no fishing_rod is carried. The vanilla recipe is 3 sticks + 2 string at a crafting table; craft one with craft_item or fetch one from storage, then ask again. This action does not craft.`,
  waterUnloaded: (water: Cell) =>
    `[FISH_WATER_UNLOADED] The water cell ${cellLabel(water)} is not loaded, so it cannot be fished. Scan with view_blocks again or omit the cell and let the action find water itself.`,
  notWater: (water: Cell, block: string) =>
    `[FISH_NOT_WATER] The cell ${cellLabel(water)} holds ${block}, not water.`,
  noWater: (radius: number) =>
    `[FISH_NO_WATER] No loaded water cell with a dry, supported shore was found within ${radius} blocks. Move toward water in view and ask again.`,
  noShore: (water: Cell) =>
    `[FISH_NO_SHORE] No dry, supported cell beside the water at ${cellLabel(water)}: every neighbour is solid, flooded, or lacks support.`,
  approachStopped: (reason: string) => `[FISH_APPROACH_STOPPED] Could not reach the shore cell beside the water: ${reason}`,
  equipFailed: (cause: unknown) =>
    `[FISH_EQUIP_FAILED] The fishing rod could not be held: ${cause instanceof Error ? cause.message : String(cause)}`,
  rodBroke: (landed: number, requested: number) =>
    `[FISH_ROD_BROKE] The rod broke after ${landed}/${requested} catches. Craft or fetch a replacement and ask again.`,
  inventoryFull: (landed: number, requested: number) =>
    `[FISH_INVENTORY_FULL] No free slot or matching stack space for the catch after ${landed}/${requested} landed; the remaining catches were left where they dropped.`,
  sessionTimeout: (landed: number, requested: number, maxMs: number) =>
    `[FISH_SESSION_TIMEOUT] The session budget of ${maxMs} ms ended at ${landed}/${requested} catches.`,
  interrupted: (landed: number, requested: number, reason: string) =>
    `[FISH_INTERRUPTED] The session was interrupted at ${landed}/${requested} catches: ${reason}`,
} as const;