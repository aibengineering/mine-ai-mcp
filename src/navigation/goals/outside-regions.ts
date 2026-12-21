/**
 * The goal of the nearest cell outside some protected regions: where a bot shut in by regions not its own stands once
 * it has left them (`navigate`'s leg out, `src/actions/navigate/no-path-retries.ts`).
 */
import { protectedRegionAt, type ProtectedRegion } from "../../world/protected-regions.js";
import type { BlockPosition } from "../world/world.js";
import type { Goal } from "./goal.js";

/**
 * The blocks the body (feet and head cells) moves to leave the region holding either cell, through its nearest face:
 * 1 beside a side face; upward the feet must pass the top layer, downward the head the bottom one.
 */
function blocksToLeave(region: ProtectedRegion, feet: BlockPosition): number {
  const { min, max } = region;
  return Math.min(feet.x - min.x, max.x - feet.x, feet.z - min.z, max.z - feet.z, max.y - feet.y, feet.y + 1 - min.y) + 1;
}

/**
 * Satisfied where neither the feet nor the head cell lies in any of `regions` (this dimension's only). The heuristic is
 * the fewest blocks out of a region holding the body, 0 outside: each of those blocks is at least one step, so it never
 * overestimates.
 */
export function outsideRegionsGoal(regions: readonly ProtectedRegion[], dimension: string): Goal {
  const bodyCells = (feet: BlockPosition) => [feet, { x: feet.x, y: feet.y + 1, z: feet.z }];
  const holdsBody = (region: ProtectedRegion, feet: BlockPosition) =>
    bodyCells(feet).some((cell) => protectedRegionAt([region], dimension, cell.x, cell.y, cell.z) !== null);
  const revision = `outside:${regions.map((region) => `${region.heldBy}:${region.regionId}`).join(",")}`;
  return {
    resolve: () => ({
      kind: "active",
      revision,
      heuristic: ({ feet }) => {
        let least = Infinity;
        for (const region of regions) if (holdsBody(region, feet)) least = Math.min(least, blocksToLeave(region, feet));
        return least === Infinity ? 0 : least;
      },
      isSatisfied: ({ feet }) => bodyCells(feet).every((cell) => protectedRegionAt(regions, dimension, cell.x, cell.y, cell.z) === null),
    }),
  };
}
