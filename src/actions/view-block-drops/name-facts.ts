// The `names` entry of a view_block_drops reply: what the registries say one word is, shared with the brain (which imports it).
import { z } from "zod";

/** What the registries say a word is, and the closest names when it is none of the four kinds (a `view_block_drops` `names` entry). */
export const nameFactsSchema = z.strictObject({
  name: z.string(),
  block: z.boolean(),
  item: z.boolean(),
  mob: z.boolean(),
  /** A living mob of this version (minecraft-data's category ends in " mobs"). */
  creature: z.boolean(),
  biome: z.boolean(),
  /** The game's dimension name of the biome (`overworld`, `the_nether`, `the_end`); null when not a biome, or when minecraft-data does not know it (null is no dimension, not another one). */
  biomeDimension: z.string().nullable(),
  /** minecraft-data's biome category (e.g. `underground`); null when not a biome, or when minecraft-data does not know it. */
  biomeCategory: z.string().nullable(),
  closest: z.array(z.string()),
});
