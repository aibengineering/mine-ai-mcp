/**
 * `keep_region`: a build names the bot's own protected region its structure stands in, and its routes keep what stands
 * in that box by its bounds instead of a list of every cell earlier calls built (plan 2026-11-29-build-scale T1).
 */
import { unpackKey } from "../../navigation/index.js";
import type { CellKeys } from "../../navigation/processes/building/build-process.js";
import { sameOwner, type ProtectedRegion } from "../../world/protected-regions.js";

/**
 * The region `id` when it is this bot's own in this dimension, else null. Only a region this bot stored counts (`peer`
 * false): a peer's ids belong to another file and its box is not this build's to name.
 */
export function ownKeepRegion(regions: readonly ProtectedRegion[], id: number, dimension: string, self: string): ProtectedRegion | null {
  return regions.find((region) => region.regionId === id && !region.peer && sameOwner(region.owner, self) && region.dimension === dimension) ?? null;
}

/**
 * The cells of the box routes may not dig: every one inside it (inclusive) but the request's own cells, which are the
 * build's to work, and the scaffold its routes placed, which the takedown must still dig. `scaffold` is read live, so
 * scaffold placed after this view was made stays diggable.
 */
export function regionKeep(region: Pick<ProtectedRegion, "min" | "max">, ownCells: CellKeys, scaffold: CellKeys): CellKeys {
  const { min, max } = region;
  return {
    has: (key) => {
      if (ownCells.has(key) || scaffold.has(key)) return false;
      const { x, y, z } = unpackKey(key);
      return x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;
    },
  };
}
