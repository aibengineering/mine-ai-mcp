/** Whether filling cells would seal the bot in: the builder's flood fill from its feet to open ground. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isSolid } from "../../../world/index.js";
import { packKey } from "../../index.js";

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
  const keyOf = (position: Vec3) => packKey(position.x, position.y, position.z);
  const blocked = (position: Vec3) => filled.has(keyOf(position)) || isSolid(bot.blockAt(position));
  if (blocked(feet)) return true;
  const seen = new Set<number>([keyOf(feet)]);
  const queue = [feet];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const step of NEIGHBOURS) {
      const next = current.plus(step);
      if (next.x < min.x || next.y < min.y || next.z < min.z || next.x > max.x || next.y > max.y || next.z > max.z) {
        return false;
      }
      const key = keyOf(next);
      if (seen.has(key) || blocked(next)) continue;
      seen.add(key);
      queue.push(next);
    }
  }
  return true;
}
