/** The one wording of a mob's spawn biomes, for `view_block_drops` and the brain's hunt failures. */

/** Spawn biomes named in full up to this count; more are counted, so a long list cannot push the decisive facts out of a prompt cut. Why 3: with the longest biome names, the nearest explored place and the list still end inside the 300-character failure cut (2026-12-07). */
const SPAWN_BIOMES_NAMED = 3;

/** The spawn biomes in order: the first three named, the rest counted. */
export function listBiomes(biomes: readonly string[]): string {
  if (biomes.length <= SPAWN_BIOMES_NAMED) return biomes.join(", ");
  return `${biomes.slice(0, SPAWN_BIOMES_NAMED).join(", ")} and ${biomes.length - SPAWN_BIOMES_NAMED} more`;
}
