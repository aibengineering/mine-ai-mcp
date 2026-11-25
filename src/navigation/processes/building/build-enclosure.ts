/**
 * Where a build's bot stands and whether it would be shut in: the feet cell as navigation counts it, which blocks a bot cannot
 * walk through, and the flood fill that tells a structure's last block from a seal. Moved out of `build-process.ts` with
 * its behaviour unchanged.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { asVec3 } from "../../../utils/index.js";
import type { WorldBlock } from "../../../world/index.js";
import { clingsBehindFacing } from "../../../world/block-states.js";
import { packKey, type BlockPosition } from "../../index.js";
import { navigationFeet } from "../../world/block-geometry.js";
import type { BuildCell } from "./build-cell.js";

/**
 * How far a flood fill looks for open ground before calling the bot sealed in.
 * Three blocks beyond the structure is past any wall it could be asked to
 * close, so a doorway or an open top lets the fill out.
 */
const ENCLOSURE_MARGIN = 3;

const NEIGHBOURS = [
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 1, 0),
  new Vec3(0, -1, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
] as const;

export const keyOf = (position: BlockPosition) => packKey(position.x, position.y, position.z);
export const isSolid = (block: WorldBlock | null): boolean => block?.boundingBox === "block";
/**
 * Whether a bot cannot walk through this block's cell. A ladder reads "block" in the registry yet is climbed through:
 * taking it for a wall sealed in every bot standing on one (house-templates scenario saltbox: the roof call ran 290 s,
 * stepping out and back in for every placement).
 */
export const obstructs = (bot: Bot, block: WorldBlock | null): boolean => isSolid(block) && !clingsBehindFacing(bot.registry, block!.name);

/**
 * The cell the bot's feet are in, as navigation counts it: standing on a floor lower than a full block (farmland,
 * soul sand, mud), the floored position is the floor block itself (live 2026-10-03: on farmland at y 75.94, a water
 * cell beside her read as sealing her in).
 */
export function feetOf(bot: Bot): Vec3 {
  return asVec3(navigationFeet(bot.entity.position, bot.entity.onGround === true));
}

/**
 * Whether the bot's feet would be sealed in once `filled` holds blocks: a
 * flood fill through passable cells from the feet that never reaches beyond
 * the structure's surroundings. The world's own blocks bound the fill too, so
 * a floor under a roofed box counts, and a doorway lets the fill out.
 */
export function enclosesBot(
  bot: Bot,
  feet: Vec3,
  filled: ReadonlySet<number>,
  bounds: { readonly min: Vec3; readonly max: Vec3 },
): boolean {
  const min = bounds.min.offset(-ENCLOSURE_MARGIN, -ENCLOSURE_MARGIN, -ENCLOSURE_MARGIN);
  const max = bounds.max.offset(ENCLOSURE_MARGIN, ENCLOSURE_MARGIN, ENCLOSURE_MARGIN);
  const room = floodRoom(bot, feet, { min, max }, Infinity, (position) => filled.has(keyOf(position)));
  // An unloaded cell lets the bot's way out run on into the unknown: not sealed, as the fill counted it before floodRoom.
  return room.kind === "enclosed" || room.kind === "blocked";
}

/**
 * What a flood fill from `start` finds: the closed room it fills, a solid start, a way out of `bounds`, an unloaded
 * cell, or more than `maxCells` cells. Passable cells are the ones `obstructs` lets a bot through; `walls` adds cells
 * the caller counts as walls (blocks a build will place).
 */
export type RoomFill =
  | { kind: "enclosed"; cells: number; min: Vec3; max: Vec3 }
  | { kind: "blocked" }
  | { kind: "open" }
  | { kind: "unloaded" }
  | { kind: "too_big" };

/** Fill the room around `start` through its six neighbours (see `RoomFill`). */
export function floodRoom(
  bot: Bot,
  start: Vec3,
  bounds: { readonly min: Vec3; readonly max: Vec3 },
  maxCells: number,
  walls: (position: Vec3) => boolean = () => false,
): RoomFill {
  const startBlock = bot.blockAt(start);
  if (walls(start) || obstructs(bot, startBlock)) return { kind: "blocked" };
  if (!startBlock) return { kind: "unloaded" };
  const seen = new Set<number>([keyOf(start)]);
  const min = start.clone();
  const max = start.clone();
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const step of NEIGHBOURS) {
      const next = current.plus(step);
      if (!withinBox(next, bounds)) return { kind: "open" };
      const key = keyOf(next);
      if (seen.has(key) || walls(next)) continue;
      const block = bot.blockAt(next);
      if (!block) return { kind: "unloaded" };
      if (obstructs(bot, block)) continue;
      seen.add(key);
      if (seen.size > maxCells) return { kind: "too_big" };
      min.set(Math.min(min.x, next.x), Math.min(min.y, next.y), Math.min(min.z, next.z));
      max.set(Math.max(max.x, next.x), Math.max(max.y, next.y), Math.max(max.z, next.z));
      queue.push(next);
    }
  }
  return { kind: "enclosed", cells: seen.size, min, max };
}

/** Whether the cell is inside the box, its faces included. */
function withinBox(cell: Vec3, box: { readonly min: Vec3; readonly max: Vec3 }): boolean {
  return cell.x >= box.min.x && cell.y >= box.min.y && cell.z >= box.min.z && cell.x <= box.max.x && cell.y <= box.max.y && cell.z <= box.max.z;
}

export function boundsOf(cells: readonly BuildCell[]): { min: Vec3; max: Vec3 } {
  const min = new Vec3(Infinity, Infinity, Infinity);
  const max = new Vec3(-Infinity, -Infinity, -Infinity);
  for (const { position } of cells) {
    min.set(Math.min(min.x, position.x), Math.min(min.y, position.y), Math.min(min.z, position.z));
    max.set(Math.max(max.x, position.x), Math.max(max.y, position.y), Math.max(max.z, position.z));
  }
  return { min, max };
}
