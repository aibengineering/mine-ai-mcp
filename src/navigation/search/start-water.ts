// The bounded moving-water region connected to a physical search start.
import { isWater } from "../world/block-geometry.js";
import { waterOccupancy } from "../world/water.js";
import { packKey, type BlockPosition, type WorldView } from "../world/world.js";
import type { MovementPolicy } from "../movements/policy.js";

// Compute bound; the measured r48h poured column needs 14 cells (poured-column fixture).
export const START_WATER_CELLS = 512;

/**
 * Whether a search starting at `start` is a dive: the policy carries a dive admission and the start cell is water. The admission alone says nothing:
 * the dive session puts one on every request once the bot's air is known (about 40 server ticks after a login, a dry walk included: `diving.ts`).
 */
export function startsDiving(world: WorldView, policy: MovementPolicy, start: BlockPosition): boolean {
  return policy.dive !== undefined && isWater(world.blockAt(start.x, start.y, start.z));
}

/** Collect nearest unavailable water, stopping at ordinary water, collisions and unloaded cells. */
export function startWaterRegion(world: WorldView, policy: MovementPolicy, start: BlockPosition): ReadonlySet<number> {
  const region = new Set<number>();
  const feet = world.blockAt(start.x, start.y, start.z);
  if (!policy.allowSwimming || feet.kind !== "loaded" || !isWater(feet) || feet.collisionShapes.length !== 0) return region;
  const read = world.blockAt.bind(world);
  const queue: BlockPosition[] = [start];
  const head = { ...start, y: start.y + 1 };
  if (isWater(read(head.x, head.y, head.z))) queue.push(head);
  const seen = new Set(queue.map(cell => packKey(cell.x, cell.y, cell.z)));
  for (let cursor = 0; cursor < queue.length && region.size < START_WATER_CELLS; cursor++) {
    const cell = queue[cursor]!;
    const block = read(cell.x, cell.y, cell.z);
    if (block.kind !== "loaded" || !isWater(block) || block.collisionShapes.length !== 0) continue;
    if (waterOccupancy(read, cell.x, cell.y, cell.z) === "unavailable")
      region.add(packKey(cell.x, cell.y, cell.z));
    for (const next of faceNeighbours(cell)) {
      const key = packKey(next.x, next.y, next.z);
      if (seen.has(key)) continue;
      seen.add(key);
      const neighbour = read(next.x, next.y, next.z);
      if (neighbour.kind === "loaded" && isWater(neighbour) && neighbour.collisionShapes.length === 0 &&
        waterOccupancy(read, next.x, next.y, next.z) === "unavailable") queue.push(next);
    }
  }
  return region;
}

/** Face-connected water can be crossed by the existing one-cell movement families. */
function faceNeighbours({ x, y, z }: BlockPosition): readonly BlockPosition[] {
  return [{ x: x + 1, y, z }, { x: x - 1, y, z }, { x, y: y + 1, z },
    { x, y: y - 1, z }, { x, y, z: z + 1 }, { x, y, z: z - 1 }];
}
