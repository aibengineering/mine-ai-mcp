// Mob drop sources and their optional whereabouts and combat assessments from view_block_drops.
import { z } from "zod";
import { nameFactsSchema } from "../../../src/actions/view-block-drops/name-facts.ts";
import { sightingPlaceSchema } from "#src/world/sighting-words.js";

export { nameFactsSchema };

/** A kept place as the brain reads it: the runtime's fields, with a newer runtime's extra key dropped, not refused. */
const readSightingPlaceSchema = z.object(sightingPlaceSchema.shape);

/** One mob an item drops from when killed; older runtimes omit the assessments. */
export const mobSourceSchema = z.strictObject({
  mob: z.string(),
  chance: z.number(),
  hostile: z.boolean(),
  spawnsInDimension: z.boolean().optional(),
  loaded: z.number().optional(),
  spawnData: z.boolean().optional(),
  biomes: z.array(z.string()).optional(),
  elsewhere: z.array(z.string()).optional(),
  explored: z.strictObject({ biome: z.string(), x: z.number(), z: z.number(), distance: z.number() }).nullable().optional(),
  /** Kept places while none is loaded, newest first (`view_block_drops`); unset when the runtime keeps none. */
  sightings: z.array(readSightingPlaceSchema).optional(),
  /** An older runtime's single place: accepted and ignored for this release, so its answer still parses. */
  lastSeen: z.unknown().optional(),
  fight: z.strictObject({ margin: z.number().nullable(), fightMargin: z.number(), estimate: z.literal("species") }).optional(),
});

export type MobSource = Readonly<z.infer<typeof mobSourceSchema>>;

/** Where one mob is found (a `view_block_drops` `mobs` entry): its mob source without the drop chance. */
export const mobWhereaboutsSchema = mobSourceSchema.omit({ chance: true });

export type MobWhereabouts = Readonly<z.infer<typeof mobWhereaboutsSchema>>;

/** What the server's registries say one word is (a `view_block_drops` `names` entry): the server's own schema. */
export type NameFacts = Readonly<z.infer<typeof nameFactsSchema>>;
