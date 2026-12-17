// Supported entry into a retained outer-to-inner perch staircase.
import type { Vec3 } from "vec3";
import { isSafeSupport, type WorldView } from "../../../navigation/index.js";

/** Keep the retained order while selecting a descent entry with observed support. */
export function supportedPerchDescent(world: WorldView, stairs: readonly Vec3[]): readonly Vec3[] {
  const entry = stairs.findIndex(({ x, y, z }) => isSafeSupport(world.blockAt(x, y - 1, z)));
  return entry < 0 ? [] : stairs.slice(entry);
}
