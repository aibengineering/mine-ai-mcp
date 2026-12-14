/**
 * Where mobs spawn naturally: each supported version's biome spawner lists (generated from its server jar by
 * `mob-spawns-extract.ts`, see `data/mob-spawns/`) joined with minecraft-data's dimension of each biome.
 */
import minecraftData from "minecraft-data";
import spawns_1_21_4 from "./data/mob-spawns/1.21.4.json" with { type: "json" };
import { nearestShipped } from "./shipped-data.js";

interface MobSpawnsData {
  readonly version: string;
  readonly biomes: Readonly<Record<string, readonly string[]>>;
}

/** Shipped data files, by version. Add a file with `mob-spawns-extract.ts`, then list it here. */
const SHIPPED: readonly MobSpawnsData[] = [spawns_1_21_4];

/** minecraft-data names the dimensions of its biomes `overworld`, `nether`, `end`; the game's are `the_nether`, `the_end`. */
function biomeDimensionName(dimension: string): string {
  return dimension.replace(/^minecraft:/u, "").replace(/^the_/u, "");
}

/** The game's name of a minecraft-data biome dimension: `overworld` stays, `nether` and `end` become `the_nether` and `the_end`. */
function gameDimensionName(dimension: string): string {
  return dimension === "overworld" ? dimension : `the_${dimension}`;
}

const biomeCache = new Map<string, readonly string[]>();
const dimensionCache = new Map<string, readonly string[]>();

/** Whether a spawn list is shipped for the requested version. */
export function hasSpawnData(version: string): boolean {
  return nearestShipped(version, SHIPPED) !== null;
}

/** Biomes in a dimension whose spawner lists contain the mob. */
export function spawnBiomesIn(mob: string, dimension: string | undefined, version: string): readonly string[] {
  const data = nearestShipped(version, SHIPPED);
  if (data === null || dimension === undefined) return [];
  const key = `${version}/${biomeDimensionName(dimension)}/${mob}`;
  const cached = biomeCache.get(key);
  if (cached !== undefined) return cached;
  const biomeDimensions = minecraftData(version)?.biomesByName ?? {};
  const biomes = Object.entries(data.biomes)
    .filter(([biome, mobs]) => biomeDimensions[biome]?.dimension === biomeDimensionName(dimension) && mobs.includes(mob))
    .map(([biome]) => biome).sort();
  biomeCache.set(key, biomes);
  return biomes;
}

/** Game dimension names containing a biome that lists the mob. */
export function spawnDimensionsOf(mob: string, version: string): readonly string[] {
  const data = nearestShipped(version, SHIPPED);
  if (data === null) return [];
  const key = `${version}/${mob}`;
  const cached = dimensionCache.get(key);
  if (cached !== undefined) return cached;
  const biomeDimensions = minecraftData(version)?.biomesByName ?? {};
  const dimensions = Object.entries(data.biomes)
    .filter(([, mobs]) => mobs.includes(mob))
    .map(([biome]) => biomeDimensions[biome]?.dimension)
    .filter((dimension): dimension is string => dimension !== undefined)
    .map(gameDimensionName);
  const result = [...new Set(dimensions)].sort();
  dimensionCache.set(key, result);
  return result;
}

/** The game dimension (`overworld`, `the_nether`, `the_end`) of a biome, null when the version's registry does not know the biome. */
export function biomeDimension(biome: string, version: string): string | null {
  const dimension = minecraftData(version)?.biomesByName?.[biome]?.dimension;
  if (dimension === undefined) return null;
  return gameDimensionName(dimension);
}

/** Whether `mob` spawns naturally in some biome of the bot's `dimension` (`overworld`, `the_nether`, `the_end`); false when there is no data or no dimension. */
export function spawnsIn(mob: string, dimension: string | undefined, version: string): boolean {
  return spawnBiomesIn(mob, dimension, version).length > 0;
}
