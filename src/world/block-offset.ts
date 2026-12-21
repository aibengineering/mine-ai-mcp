/**
 * Vanilla moves some blocks sideways inside their cell by an amount that depends on the cell's x and z (bamboo,
 * pointed dripstone). The server collides players with the moved box; minecraft-data gives one box per state for every
 * position. This module computes the offset, reads the maxima measured on a real server (`block-offsets.json`, per
 * Minecraft version) and finds which blocks have it from the game data alone (`offsetBlocks`, which agrees with the table).
 */
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import offsets from "./block-offsets.json" with { type: "json" };

/** The part of a prismarine registry the derived table reads (`bot.registry` and `minecraft-data` both fit). */
export interface OffsetRegistry {
  readonly blockCollisionShapes?: {
    readonly blocks: Record<string, number | number[]>;
    readonly shapes: Record<string, number[][]>;
  };
}

/** Block name to the largest sideways offset in metres the game applies to it. */
export type OffsetBlocks = ReadonlyMap<string, number>;

const SHAPE_EPSILON = 1e-9;
/** Vanilla's default maximum sideways offset; a block's own maximum is never read from the data above it. */
const DEFAULT_MAX_OFFSET = 0.25;

/**
 * Vanilla `Mth.getSeed(x, y, z)`: the `x` product is a 32-bit int (it wraps beyond |x| 686), the rest is 64-bit and the
 * final shift keeps the sign.
 */
export function vanillaPositionSeed(x: number, y: number, z: number): bigint {
  let seed = BigInt(Math.imul(x, 3129871)) ^ (BigInt(z) * 116129781n) ^ BigInt(y);
  seed = BigInt.asIntN(64, seed);
  seed = BigInt.asIntN(64, seed * seed * 42317861n + seed * 11n);
  return seed >> 16n;
}

/**
 * Vanilla's `OffsetType.XZ` function: the cell's sideways offset in metres, each axis clamped to `±max`. It takes no y:
 * the seed uses y 0, so a whole column of stalks shares one offset.
 */
export function horizontalOffset(x: number, z: number, max: number): { x: number; z: number } {
  const seed = vanillaPositionSeed(x, 0, z);
  // In doubles, as the recorded measurements of `tests/minecraft/contract/block-offset-table.test.ts` are: vanilla's floats
  // differ by under 3e-9 m.
  const clamp = (bits: bigint) => Math.max(-max, Math.min(max, (Number(bits & 15n) / 15 - 0.5) * 0.5)) || 0;
  return { x: clamp(seed), z: clamp(seed >> 8n) };
}

let warned = false;

/** Read only collision offsets measured for this exact Minecraft version. */
export function offsetMaxOf(registry: { readonly version: { readonly minecraftVersion?: string } }, blockName: string): number | null {
  const version = registry.version.minecraftVersion;
  const table = version === undefined ? undefined : (offsets as Record<string, Record<string, number>>)[version];
  if (!table && !warned) {
    warned = true;
    console.warn(`No measured block offsets for Minecraft ${registry.version.minecraftVersion}; collision shapes remain unchanged.`);
  }
  return table?.[blockName] ?? null;
}

/** Move a copy of the origin's data shapes to the block's world cell. */
export function shiftedShapes(shapes: readonly (readonly number[])[], x: number, z: number, max: number): number[][] {
  const at = horizontalOffset(x, z, max);
  const origin = horizontalOffset(0, 0, max);
  return shapes.map((box) => box.map((value, axis) => value + (axis === 0 || axis === 3 ? at.x - origin.x : axis === 2 || axis === 5 ? at.z - origin.z : 0)));
}

/**
 * Blocks whose boxes `placeOffsetShapes` (`src/runtime/offset-shapes.ts`) already moved to their cell: their boxes are
 * the server's, so `collisionShapesAt` must not move them a second time.
 */
export const blocksWithPlacedShapes = new WeakSet<object>();

/**
 * The block as the client's physics must collide with it (Mineflayer's `bot.collisionShapesAt`): the same object, or,
 * for a block with a measured offset, a copy with its boxes moved to where the server holds a body (r52 bamboo, 152
 * bot-minutes airborne, 2026-12-03). A block whose boxes were already placed comes back as it is.
 */
export function collisionShapesAt(bot: Pick<Bot, "registry">): (block: Block) => Block {
  return (block) => {
    if (blocksWithPlacedShapes.has(block)) return block;
    const max = offsetMaxOf(bot.registry, block.name);
    if (max === null) return block;
    const shapes = shiftedShapes(block.shapes, block.position.x, block.position.z, max);
    return Object.assign(Object.create(Object.getPrototypeOf(block)) as Block, block, { shapes });
  };
}

const offsetTables = new WeakMap<object, OffsetBlocks>();

/**
 * The blocks vanilla offsets, with their maximum offset, derived from the collision data: the data's boxes are vanilla's
 * boxes already moved by the offset of cell 0,0,0 (seed 0, both nibbles 0, raw -0.25, clamped to -max), so an offset
 * block is one whose every non-empty state is centred at `0.5 - s` on x and on z with the same `0 < s <= 0.25`, and `s`
 * is its maximum. Built once per registry.
 */
export function offsetBlocks(registry: OffsetRegistry): OffsetBlocks {
  const cached = offsetTables.get(registry);
  if (cached !== undefined) return cached;
  const table = new Map<string, number>();
  const collision = registry.blockCollisionShapes;
  if (collision !== undefined) {
    for (const [name, ids] of Object.entries(collision.blocks)) {
      const shift = sharedShift(Array.isArray(ids) ? ids : [ids], collision.shapes);
      if (shift !== null) table.set(name, shift);
    }
  }
  offsetTables.set(registry, table);
  return table;
}

function sharedShift(shapeIds: readonly number[], shapes: Record<string, number[][]>): number | null {
  let shift: number | null = null;
  for (const id of new Set(shapeIds)) {
    const boxes = shapes[id] ?? [];
    if (boxes.length === 0) continue;
    const centreX = (Math.min(...boxes.map((box) => box[0]!)) + Math.max(...boxes.map((box) => box[3]!))) / 2;
    const centreZ = (Math.min(...boxes.map((box) => box[2]!)) + Math.max(...boxes.map((box) => box[5]!))) / 2;
    const stateShift = 0.5 - centreX;
    if (Math.abs(centreX - centreZ) > SHAPE_EPSILON) return null;
    if (stateShift <= SHAPE_EPSILON || stateShift > DEFAULT_MAX_OFFSET + SHAPE_EPSILON) return null;
    if (shift !== null && Math.abs(shift - stateShift) > SHAPE_EPSILON) return null;
    shift = stateShift;
  }
  return shift;
}
