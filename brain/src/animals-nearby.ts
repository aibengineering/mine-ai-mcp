// The animals in sight, as the food need and the work Situation word them (the game's mob category, never a name list).
import type { NearbyMob } from "./status-snapshot.ts";

/**
 * The loaded animals: the game's animal category and not hostile (some animal-type mobs, such as hoglin, are hostile;
 * with no `kind`, any mob not hostile). Worded as the food hint and the work Situation word them: "3 cow 14 blocks
 * away". Snapshot order is kept.
 */
export function animalsNearby(mobs: readonly NearbyMob[]): string[] {
  return mobs
    .filter((mob) => !mob.hostile && (mob.kind === undefined || mob.kind === "animal"))
    .map((mob) => `${mob.count} ${mob.name} ${Math.round(mob.distance)} blocks away`);
}
