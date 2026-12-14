// Recent deaths grouped around the newest death at each place.
import { sameDimension } from "./bot-data-sql.ts";
import { promptFact } from "./condition.ts";
import type { BotSnapshot, Position } from "./runtime-client.ts";
import { distanceBetween } from "./skills/positions.ts";

export const RECENT_DEATH_TICKS = 24_000;
// Matches the runtime's recovery radius in pick-up-items.ts (plan 2026-12-04-death-respawn T4).
export const DEATH_PLACE_RADIUS = 16;

export interface DeathPlace {
  readonly at: Position;
  readonly count: number;
  readonly causes: readonly string[];
  readonly newestTicksAgo: number | null;
  readonly distance: number;
}

/** Group eligible deaths, newest first, around each place's newest death. */
export function deathPlaces(snapshot: BotSnapshot, windowTicks = RECENT_DEATH_TICKS): DeathPlace[] {
  const places: DeathPlace[] = [];
  for (const [index, death] of (snapshot.recentDeaths ?? []).entries()) {
    if (!sameDimension(snapshot.dimension, death.dimension)) continue;
    if (death.worldTicksAgo === null ? index !== 0 || death.minutesAgo >= 20 : death.worldTicksAgo > windowTicks) continue;
    // Quoted as data: a player's item name in the cause cannot close the parenthesis a reader puts it in (spec N3).
    const text = death.cause === null ? "" : promptFact(death.cause, 60);
    const cause = text === "" ? "" : JSON.stringify(text);
    const existing = places.findIndex((place) => distanceBetween(place.at, death.position) <= DEATH_PLACE_RADIUS);
    if (existing < 0) {
      places.push({ at: death.position, count: 1, causes: cause ? [cause] : [], newestTicksAgo: death.worldTicksAgo, distance: distanceBetween(snapshot.position, death.position) });
    } else {
      const place = places[existing]!;
      places[existing] = { ...place, count: place.count + 1, causes: cause && !place.causes.includes(cause) && place.causes.length < 2 ? [...place.causes, cause] : place.causes };
    }
  }
  return places;
}
