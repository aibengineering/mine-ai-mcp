/** Java's positional collision offset and the per-version maxima measured on a real server. */
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import offsets from "./block-offsets.json" with { type: "json" };

/** The horizontal displacement of the game's block collision box. */
export function horizontalOffset(x: number, z: number, max: number): { x: number; z: number } {
  let seed = BigInt.asIntN(64, BigInt(Math.imul(x, 3129871)) ^ (BigInt(z) * 116129781n));
  seed = BigInt.asIntN(64, seed * seed * 42317861n + seed * 11n) >> 16n;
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
 * The block as the client's physics must collide with it (Mineflayer's `bot.collisionShapesAt`): the same object, or,
 * for a block with a measured offset, a copy with its boxes moved to where the server holds a body (r52 bamboo, 152
 * bot-minutes airborne, 2026-12-03).
 */
export function collisionShapesAt(bot: Pick<Bot, "registry">): (block: Block) => Block {
  return (block) => {
    const max = offsetMaxOf(bot.registry, block.name);
    if (max === null) return block;
    const shapes = shiftedShapes(block.shapes, block.position.x, block.position.z, max);
    return Object.assign(Object.create(Object.getPrototypeOf(block)) as Block, block, { shapes });
  };
}
