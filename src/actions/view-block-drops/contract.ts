import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type ActionOutput } from "../action.js";
import { sqlActionResultSchema } from "../sql-action.js";
import { registryNameSchema } from "../registry-name.js";
import { sightingPlaceSchema } from "../../world/mob-sightings.js";
import { nameFactsSchema } from "./name-facts.js";

export const VIEW_BLOCK_DROPS = "view_block_drops" as const;
export const VIEW_BLOCK_DROPS_DESCRIPTION =
  "List which blocks an ordinary break by hand gathers each requested item from (with how often one break yields it, wild blocks before crops someone planted) and which mobs drop it when killed (hostile ones marked), and everything each requested block drops (with the tool or block state a drop needs, such as shears, silk touch, or a crop's ripe age). mobs gives where each named mob spawns, was last seen and is loaded; names tells whether each word is a block, item, mob or biome of this version, with the closest names when it is none. Drops come from the game's own loot tables for this version; reads loaded mobs, the frontier and the bot's gear, and changes nothing.";

/** How many names one call looks up, per list. */
export const MAX_DROP_NAMES = 16;

export const viewBlockDropsInputSchema = z.strictObject({
  items: z
    .array(registryNameSchema)
    .max(MAX_DROP_NAMES)
    .optional()
    .describe("Item registry names to find the blocks of, such as wheat_seeds or raw_iron."),
  blocks: z
    .array(registryNameSchema)
    .max(MAX_DROP_NAMES)
    .optional()
    .describe("Block registry names to list the drops of, such as gravel or wheat."),
  mobs: z
    .array(registryNameSchema)
    .max(MAX_DROP_NAMES)
    .optional()
    .describe("Entity names to find where each spawns, when it was last seen and how many are loaded, such as sheep or hoglin."),
  names: z
    .array(registryNameSchema)
    .max(MAX_DROP_NAMES)
    .optional()
    .describe("Any words to classify: whether each is a block, item, mob or biome of this version, with the closest names when it is none."),
});

export interface ViewBlockDropsRequest {
  readonly items: readonly string[];
  readonly blocks: readonly string[];
  readonly mobs: readonly string[];
  readonly names: readonly string[];
}

export function parseViewBlockDropsRequest(input: unknown): ViewBlockDropsRequest {
  const value = viewBlockDropsInputSchema.parse(input ?? {});
  const request = {
    items: [...new Set(value.items ?? [])],
    blocks: [...new Set(value.blocks ?? [])],
    mobs: [...new Set(value.mobs ?? [])],
    names: [...new Set(value.names ?? [])],
  };
  if (request.items.length + request.blocks.length + request.mobs.length + request.names.length === 0) {
    throw new Error("Give items or blocks (or mobs or names) to look up.");
  }
  return request;
}

const dropSchema = z.strictObject({
  item: z.string(),
  chance: z.number().positive().max(1),
  tool: z.string().optional(),
  state: z.record(z.string(), z.string()).optional(),
});

const sourceSchema = z.strictObject({
  block: z.string(),
  chance: z.number().positive().max(1),
  planted: z.boolean(),
  seed: z.string().optional(),
});

const mobSourceSchema = z.strictObject({
  mob: z.string(),
  chance: z.number().positive().max(1),
  /** The game counts the species as hostile (a fight, not a hunt). */
  hostile: z.boolean(),
  /** The species spawns naturally in the bot's dimension (worldgen biome spawners). */
  spawnsInDimension: z.boolean(),
  /** How many of that species are loaded now; sources with some loaded come first. */
  loaded: z.number().int().nonnegative(),
  sightings: z.array(sightingPlaceSchema).optional().describe("Places where an animal of this kind went out of the client's sight (out of tracking range), newest first; only while none is loaded."),
  spawnData: z.boolean(),
  biomes: z.array(z.string()),
  elsewhere: z.array(z.string()),
  explored: z.strictObject({ biome: z.string(), x: z.number(), z: z.number(), distance: z.number() }).nullable(),
  fight: z.strictObject({ margin: z.number().nullable(), fightMargin: z.number(), estimate: z.literal("species") }).optional(),
});

/** A mob's whereabouts: its mob source without the drop chance (a `mobs` lookup has none). */
const mobWhereaboutsSchema = mobSourceSchema.omit({ chance: true });

export const blockDropsEvidenceSchema = z.strictObject({
  version: z.string(),
  /** The shipped data version used, which may be an older one than the server's; null when none fits. */
  dataVersion: z.string().nullable(),
  items: z.array(z.strictObject({ item: z.string(), sources: z.array(sourceSchema), mobs: z.array(mobSourceSchema) })),
  blocks: z.array(z.strictObject({ block: z.string(), drops: z.array(dropSchema) })),
  mobs: z.array(mobWhereaboutsSchema),
  names: z.array(nameFactsSchema),
});

export const viewBlockDropsResultSchema = sqlActionResultSchema({
  drops: blockDropsEvidenceSchema,
});

export type BlockDropsEvidence = z.output<typeof blockDropsEvidenceSchema>;
export type ViewBlockDropsResult = z.output<typeof viewBlockDropsResultSchema>;
export type ViewBlockDropsOutput = ActionOutput<typeof VIEW_BLOCK_DROPS, ViewBlockDropsResult>;

export const viewBlockDropsAnnotations = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} satisfies ToolAnnotations;

export const viewBlockDropsOutcomes = {
  unknownNames: (names: readonly string[]) =>
    `[UNKNOWN_DROP_NAMES] Minecraft has no registry items or blocks named: ${names.join(", ")}.`,
  dataUnavailable: (version: string) =>
    `[DROP_DATA_UNAVAILABLE] No block drop data ships for Minecraft ${version} or any older version.`,
} as const;
