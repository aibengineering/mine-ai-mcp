/** A kept place where mobs went out of sight: its wire shape and its one wording, for the runtime and the brain (zod only). */
import { z } from "zod";

/** A kept place as readers see it: where, how far from the bot now, how old, how many were in the herd. */
export type SightingPlace = { readonly x: number; readonly y: number; readonly z: number; readonly distance: number; readonly minutesAgo: number; readonly count: number };
/** The wire shape of a kept place (the tool answers carry it); its fields are those of `SightingPlace`. */
export const sightingPlaceSchema = z.strictObject({ x: z.number(), y: z.number(), z: z.number(), distance: z.number(), minutesAgo: z.number(), count: z.number().int().nonnegative() });

/** The one wording of a kept place (owner 2026-12-07): "a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you". */
function describePlace(species: string, place: SightingPlace): string {
  const article = /^[aeiou]/u.test(species) ? "an" : "a";
  const who = place.count === 1 ? `${article} ${species}` : `${place.count} ${species}`;
  return `${who} went out of sight ${place.minutesAgo} ${place.minutesAgo === 1 ? "minute" : "minutes"} ago at ${place.x} ${place.z}, ${place.distance} blocks from you`;
}

/** A herd's radius in blocks: a kept place this near the bot with no herd loaded is reached and empty (`mob-sightings.ts`). */
export const HERD_RADIUS = 16;

/** The lead of a mob's nearest explored biome: near the bot (at most HERD_RADIUS) no coordinates, farther where it is. */
export function exploredLead(explored: { readonly biome: string; readonly x: number; readonly z: number; readonly distance: number }): string {
  if (explored.distance <= HERD_RADIUS) return `explored ${explored.biome} within ${HERD_RADIUS} blocks of you; `;
  return `nearest explored ${explored.biome} at ${explored.x} ${explored.z}, ${explored.distance} blocks away; `;
}

/** The lead of a list of places: what a go_to with x and z does with one of them (the numbers follow in each place). */
export const SIGHTING_LEAD = "go_to X Z walks to one";

/** Every kept place of `species`, newest first, in the one wording; "" when there is none. `lead` puts SIGHTING_LEAD before them. */
export function describePlaces(species: string, places: readonly SightingPlace[], options: { readonly lead?: boolean } = {}): string {
  if (places.length === 0) return "";
  const text = places.map((place) => describePlace(species, place)).join("; ");
  return (options.lead ?? true) ? `${SIGHTING_LEAD}: ${text}` : text;
}
