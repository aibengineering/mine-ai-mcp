// Water-node admission shared by ordinary movement preparation and fall landings.
import type { MovementGenerationContext } from "./catalogue.js";
import { isHeadPassable, isWater } from "../world/block-geometry.js";
import { admitsDive } from "../world/swimming.js";
import { waterOccupancy } from "../world/water.js";
import { packKey } from "../world/world.js";

/** Admit ordinary water, or a start-region stop with dry headroom or a verified dive budget. */
export function canOccupyWater(context: MovementGenerationContext, x: number, y: number, z: number): boolean {
  if (!context.policy.allowSwimming) return false;
  const read = context.view.blockAt;
  const occupancy = waterOccupancy(read, x, y, z);
  if (occupancy === "unavailable") {
    if (!context.startWater?.has(packKey(x, y, z))) return false;
    const head = read(x, y + 1, z);
    if (head.kind !== "loaded") return false;
    if (head.traits.liquid === null) return isHeadPassable(head);
    return isWater(head) && context.policy.dive !== undefined && admitsDive(read, { x, y, z }, context.policy.dive);
  }
  if (occupancy === "submerged") return context.policy.dive !== undefined &&
    admitsDive(read, { x, y, z }, context.policy.dive);
  return true;
}
