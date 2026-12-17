/** Which cell is the head of a bed block, from the half the lookup returned (shared by the bed choice and the day use). */
import { Vec3 } from "vec3";
import { facingVector, HORIZONTAL_FACINGS, type HorizontalFacing } from "../../world/facing.js";
import type { WorldBlock } from "../../world/index.js";

/** The step from a bed's foot to its head along its facing (`bed.js` parseBedMetadata); a facing outside the four reads as south. */
export function headStep(facing: unknown): Vec3 {
  const known = (HORIZONTAL_FACINGS as readonly unknown[]).includes(facing) ? (facing as HorizontalFacing) : "south";
  const { x, y, z } = facingVector(known);
  return new Vec3(x, y, z);
}

/** The head cell of a bed block: the block itself when it is the head, else the cell its facing points at (`bed.js`). */
export function bedHead(block: WorldBlock): Vec3 {
  const { part, facing } = block.getProperties();
  if (part === "head") return block.position;
  return block.position.plus(headStep(facing));
}
