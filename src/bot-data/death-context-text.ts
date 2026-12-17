// The one-line text of a death's context, shared by the death event's summary and by read_recent_events.
import type { DeathPlaceFacts, HostileGroup, PlayerDeathContext } from "./event-log.js";

/** The most species a death-place line names (the facts show at most three; spec D1). */
const SHOWN_HOSTILE_SPECIES = 3;

/**
 * The depth of a death place (spec D1): `cave, N blocks below the surface` or `N blocks below the surface`, with
 * N = max(1, D) where D = surface - the death's floored y; `open sky` when the death's y is above the surface (a feet
 * height in (surface, surface + 1) on farmland or a path is open sky too); `depth unknown` without a surface.
 */
function describePlaceDepth(place: DeathPlaceFacts, deathY: number): string {
  if (place.surfaceY === null) return "depth unknown";
  if (deathY > place.surfaceY) return "open sky";
  const depth = place.surfaceY - Math.floor(deathY);
  const blocks = Math.max(1, depth);
  const below = `${blocks} ${blocks === 1 ? "block" : "blocks"} below the surface`;
  return place.inCave ? `cave, ${below}` : below;
}

/** `hostiles near: zombie x2, skeleton`, or `no hostile near`. */
function describeHostilesNear(hostiles: readonly HostileGroup[]): string {
  if (hostiles.length === 0) return "no hostile near";
  const names = hostiles.slice(0, SHOWN_HOSTILE_SPECIES).map((group) => (group.count > 1 ? `${group.name} x${group.count}` : group.name));
  return `hostiles near: ${names.join(", ")}`;
}

/**
 * One line: what the bot held and wore, its last health, whether it was walled in, the depth and hostile mobs of its
 * death place when recorded, and where it would wake. `deathY` is the death's feet height.
 */
export function describeDeathContext(context: PlayerDeathContext, deathY: number): string {
  const worn = Object.entries(context.armour).flatMap(([slot, item]) => (item ? [`${slot} ${item}`] : []));
  const lastHealth = context.lastAlive
    ? `${context.lastAlive.health} (${(context.lastAlive.msBefore / 1000).toFixed(1)} s before)`
    : "not seen";
  const { respawn } = context;
  const place = respawn?.kind === "bed" ? "bed" : respawn?.kind === "last_wake" ? "where it last woke," : "world spawn";
  const wakes = !respawn
    ? "unknown"
    : respawn.distance === null
      ? `${place} in another dimension`
      : `${place} ${Math.round(respawn.distance)} blocks away`;
  const { place: deathPlace } = context;
  return [
    `held ${context.held ?? "nothing"}`,
    `armour ${worn.length > 0 ? worn.join(", ") : "none"}`,
    `food ${context.food}`,
    `last health ${lastHealth}`,
    context.enclosed ? "enclosed" : "in the open",
    ...(deathPlace ? [describePlaceDepth(deathPlace, deathY), describeHostilesNear(deathPlace.hostiles)] : []),
    `respawn ${wakes}`,
  ].join("; ");
}
