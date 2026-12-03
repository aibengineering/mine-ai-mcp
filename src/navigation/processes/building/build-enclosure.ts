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
import {
  ASCENT_TICKS_PER_BLOCK,
  DESCENT_TICKS_PER_BLOCK,
  HORIZONTAL_TICKS_PER_BLOCK,
  customGoal,
  packKey,
  type BlockPosition,
  type Goal,
} from "../../index.js";
import { navigationFeet } from "../../world/block-geometry.js";
import type { BuildCell } from "./build-cell.js";

/**
 * How far a flood fill looks for open ground before calling the bot sealed in.
 * Three blocks beyond the structure is past any wall it could be asked to
 * close, so a doorway or an open top lets the fill out.
 */
const ENCLOSURE_MARGIN = 3;

/** How far above or below the height it was asked at a step out may end. */
const STEP_OUT_HEIGHT = 2;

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
  digged: ReadonlySet<number> = new Set(),
): boolean {
  const min = bounds.min.offset(-ENCLOSURE_MARGIN, -ENCLOSURE_MARGIN, -ENCLOSURE_MARGIN);
  const max = bounds.max.offset(ENCLOSURE_MARGIN, ENCLOSURE_MARGIN, ENCLOSURE_MARGIN);
  const room = floodRoom(bot, feet, { min, max }, Infinity, (position) => filled.has(keyOf(position)), digged);
  // An unloaded cell lets the bot's way out run on into the unknown: not sealed, as the fill counted it before floodRoom.
  return room.kind === "enclosed" || room.kind === "blocked";
}

/**
 * What a flood fill from `start` finds: the closed room it fills, a solid start, a way out of `bounds`, an unloaded
 * cell, or more than `maxCells` cells. Passable cells are the ones `obstructs` lets a bot through; `walls` adds cells
 * the caller counts as walls (blocks a build will place). `digged` holds cells the route would dig away first: they are
 * passable whatever stands in them.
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
  digged: ReadonlySet<number> = new Set(),
): RoomFill {
  const startBlock = bot.blockAt(start);
  if (!digged.has(keyOf(start)) && (walls(start) || obstructs(bot, startBlock))) return { kind: "blocked" };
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
      const dug = digged.has(key);
      if (seen.has(key) || (walls(next) && !dug)) continue;
      const block = bot.blockAt(next);
      if (!block) return { kind: "unloaded" };
      if (obstructs(bot, block) && !dug) continue;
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

/**
 * A way out of a structure: any cell outside its footprint, near the height `y`, from which the structure cannot seal
 * the bot in once every block it still owes stands (`obstructing`: the blocks already in; `owed`: the cells to fill).
 * A wrong block the build digs and places over is owed too: a torch is open to walk through, yet the block placed there seals.
 */
export function stepOutGoal(bot: Bot, bounds: { readonly min: Vec3; readonly max: Vec3 }, obstructing: ReadonlySet<number>, owed: readonly BuildCell[], y: number): Goal {
  const filled = new Set(obstructing);
  const owedKeys = new Set(owed.map((cell) => keyOf(cell.position)));
  for (const cell of owed) if (!clingsBehindFacing(bot.registry, cell.blockName)) filled.add(keyOf(cell.position));
  const toLeave = (feet: BlockPosition) => Math.max(0, Math.min(feet.x - bounds.min.x, bounds.max.x - feet.x, feet.z - bounds.min.z, bounds.max.z - feet.z) + 1);
  const short = (feet: BlockPosition) =>
    toLeave(feet) * HORIZONTAL_TICKS_PER_BLOCK +
    Math.max(0, feet.y - y - STEP_OUT_HEIGHT) * DESCENT_TICKS_PER_BLOCK +
    Math.max(0, y - STEP_OUT_HEIGHT - feet.y) * ASCENT_TICKS_PER_BLOCK;
  const revision = `step-out:${bounds.min.x},${bounds.min.z},${bounds.max.x},${bounds.max.z},${y}`;
  return {
    resolve(observation) {
      // One flood fill per cell and look: the world may differ at the next.
      const sealed = new Map<number, boolean>();
      const here = keyOf(navigationFeet(observation.position, observation.stance === "supported"));
      const isSealed = (feet: BlockPosition) => {
        const known = sealed.get(keyOf(feet));
        if (known !== undefined) return known;
        const answer = enclosesBot(bot, new Vec3(feet.x, feet.y, feet.z), filled, bounds, dugToStand(bot, feet, here, owedKeys));
        sealed.set(keyOf(feet), answer);
        return answer;
      };
      return customGoal(revision, ({ feet }) => short(feet) === 0 && !isSealed(feet), ({ feet }) => short(feet)).resolve(observation);
    },
  };
}

/**
 * The cells a route digs to stand at `feet`: a solid feet cell that is not where the bot is (live it is dug first) and
 * the cell above it. An owed cell is never dug away: the structure places a block there.
 */
function dugToStand(bot: Bot, feet: BlockPosition, here: number, owedKeys: ReadonlySet<number>): ReadonlySet<number> {
  const at = new Vec3(feet.x, feet.y, feet.z);
  if (keyOf(feet) === here || owedKeys.has(keyOf(feet)) || !obstructs(bot, bot.blockAt(at))) return new Set();
  return new Set([keyOf(feet), keyOf(at.offset(0, 1, 0))].filter((key) => !owedKeys.has(key)));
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
