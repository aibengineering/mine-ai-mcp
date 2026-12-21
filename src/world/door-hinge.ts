// A door's hinge: the side of a cell each hinge is on, and the hinge the blocks beside a door set whatever is clicked.
import type { IndexedData } from "minecraft-data";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { asVec3, type Position3 } from "../utils/index.js";
import { DOOR_HINGES, type DoorHinge } from "./block-states.js";
import { facingVector, type HorizontalFacing } from "./facing.js";
import { isFullCube, type WorldBlock } from "./placement.js";

/** Whether the block's registry states include `hinge`: a door. */
export function isDoorBlock(registry: IndexedData, blockName: string): boolean {
  return (registry.blocksByName[blockName]?.states ?? []).some((state) => state.name === "hinge");
}

/** One block toward the side `hinge` names, seen facing `facing`: clockwise of the facing is right. */
export function hingeSideOffset(facing: HorizontalFacing, hinge: DoorHinge): { readonly x: number; readonly z: number } {
  const way = facingVector(facing);
  const turn = hinge === "right" ? 1 : -1;
  return { x: -way.z * turn, z: way.x * turn };
}

/** The two cells beside a door on one side: at its own height and at its upper half's. */
function sideColumn(bot: Bot, door: Vec3, facing: HorizontalFacing, side: DoorHinge): readonly [WorldBlock | null, WorldBlock | null] {
  const offset = hingeSideOffset(facing, side);
  const lower = door.offset(offset.x, 0, offset.z);
  return [bot.blockAt(lower), bot.blockAt(lower.offset(0, 1, 0))];
}

/** The loaded blocks that can set a door's hinge: the two cells on each side of it. */
export function hingeNeighbours(bot: Bot, door: { readonly position: Position3; readonly facing: HorizontalFacing }): WorldBlock[] {
  const at = asVec3(door.position);
  return DOOR_HINGES.flatMap((side) => sideColumn(bot, at, door.facing, side)).filter((block) => block !== null);
}

function isLowerDoorHalf(bot: Bot, block: WorldBlock | null): boolean {
  return block !== null && isDoorBlock(bot.registry, block.name) && block.getProperties().half === "lower";
}

/**
 * The hinge the server gives a door put at `position` whatever side is clicked, or null when the click decides. The order
 * is the game's: a lower door half on one side only, and the full cubes beside it (each height counted, more on the right
 * giving right), set the far or the fuller side; a tie leaves the click. Measured for one side at a time on a south-facing
 * oak door (contract check `door-hinge-and-use` V1: stone, a log against a fence, an oak door); counts of unequal heights,
 * both sides taken and a door of another block beside it are unmeasured. A cell not loaded counts for nothing.
 */
export function forcedHinge(bot: Bot, door: { readonly position: Position3; readonly facing: HorizontalFacing }): DoorHinge | null {
  const at = asVec3(door.position);
  const left = sideColumn(bot, at, door.facing, "left");
  const right = sideColumn(bot, at, door.facing, "right");
  const fullCubes = (column: readonly (WorldBlock | null)[]) => column.filter((block) => block !== null && isFullCube(block.shapes)).length;
  const rightward = fullCubes(right) - fullCubes(left);
  const doorLeft = isLowerDoorHalf(bot, left[0]);
  const doorRight = isLowerDoorHalf(bot, right[0]);
  if ((doorLeft && !doorRight) || rightward > 0) return "right";
  if ((doorRight && !doorLeft) || rightward < 0) return "left";
  return null;
}
