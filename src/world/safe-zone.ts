/**
 * Safe zones (spec 2026-12-07-l4b-shelter-bed D1): the one function to extend for "is this cell a safe zone".
 * Today it is a protected region of any owner (a bed there is not taken back); `usableSafeZoneAt` leaves out another
 * owner's. A closed bed pocket is no safe zone (spec D2 b). Bed code asks here, never the regions themselves.
 */
import type { Bot } from "mineflayer";
import {
  anyRegionAt,
  describeProtectedRegion,
  foreignRegionAt,
  type BlockCorner,
  type ProtectedRegion,
} from "./protected-regions.js";

export type SafeZone = { readonly kind: "region"; readonly region: ProtectedRegion };

/** The safe zone holding the cell (any owner's region, the bot's own included), or null. */
export function safeZoneAt(bot: Bot, cell: BlockCorner): SafeZone | null {
  const region = anyRegionAt(bot, cell);
  return region === null ? null : { kind: "region", region };
}

/** A safe zone the bot may build in: null where another owner's region holds the cell. */
export function usableSafeZoneAt(bot: Bot, cell: BlockCorner): SafeZone | null {
  if (foreignRegionAt(bot, cell) !== null) return null;
  return safeZoneAt(bot, cell);
}

export function describeSafeZone(zone: SafeZone): string {
  return describeProtectedRegion(zone.region);
}
