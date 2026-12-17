/** What navigate reads of a destination's cells: standable ground, a column's surface, the shore near a watery target. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { canOccupyWater, cellsWithin, isSafeSupport, liveBlockReader, standsOnDryGround, standsOnDryGroundThroughDoors, type BlockPosition, type MineflayerBlock } from "../../navigation/index.js";
import { tagsOf } from "../../world/block-tags.js";

/** How far below a target to look for ground when refusing it, so the refusal can name the height instead. */
const GROUND_SEARCH_DEPTH = 64;

function supported(bot: Bot, feet: BlockPosition): boolean {
  return isSafeSupport(liveBlockReader(bot)(feet.x, feet.y - 1, feet.z));
}

/** Feet and head clear and dry, and something solid to stand on, as routes judge it. Unloaded cells are not standable. */
export function standable(bot: Bot, feet: Vec3): boolean {
  return standsOnDryGround(liveBlockReader(bot), feet);
}

/**
 * Reject unsupported mid-air destinations unless building was requested.
 * Existing footing is enough: movement policy owns whether feet and head
 * cells can be excavated. Unloaded targets must be judged during the route.
 */
export function targetSupported(bot: Bot, target: { x: number; y: number; z: number }, range: number): boolean {
  const centre = new Vec3(target.x, target.y, target.z);
  if (bot.blockAt(centre) === null) return true;
  return cellsWithin(centre, range).some((feet) => supported(bot, feet) || canOccupyWater(bot, feet));
}

/** How far around a watery target the existing shore search looks. */
export const SHORE_SEARCH_RADIUS = 8;

/**
 * A column the walk cannot resolve by its top alone. `topStandable` is false for a column of exactly one floor under a
 * top nobody can stand on (a house's bottom slab ridge over its door cell): that floor is the destination, and
 * `highest` is what its height-required text names.
 */
export type AmbiguousSurface = {
  readonly kind: "ambiguous";
  readonly observation: string;
  readonly floors: readonly number[];
  readonly topSolid: boolean;
  readonly topStandable: boolean;
  readonly highest: { readonly name: string; readonly y: number };
};

/** The refusal of a column with several floors and no height named, over the floors `floors` lists. */
export function heightRequiredText(column: { x: number; z: number }, highest: AmbiguousSurface["highest"], floors: readonly number[]): string {
  return `[NAVIGATION_HEIGHT_REQUIRED] Column ${column.x}, ${column.z} has highest block ${highest.name} at y=${highest.y}; observed standable feet heights: ${floors.join(", ") || "none"}. Supply y (or near_y) to choose a floor.`;
}

type SurfaceObservation =
  | { readonly kind: "surface"; readonly y: number; readonly name: string; readonly solid: boolean }
  | AmbiguousSurface;

/** Omitted height may resolve only an unambiguous outdoor column, never choose among floors. */
export function surfaceAt(bot: Bot, x: number, z: number): SurfaceObservation | null {
  // The game plugin supplies these dimension bounds; Mineflayer's type omits them.
  const dimension = bot.game as typeof bot.game & { minY: number; height: number };
  const bottom = dimension.minY;
  const top = bottom + dimension.height - 1;
  const read = liveBlockReader(bot);
  let highest: Extract<SurfaceObservation, { kind: "surface" }> | null = null;
  let canopyOrRoof = false;
  const floors: number[] = [];
  for (let y = top; y >= bottom; y--) {
    const cell = read(x, y, z);
    if (cell.kind !== "loaded") return null;
    // The surface is the highest solid block or liquid, a water plant included: a kelp column is the sea, not air
    // over the sea floor (run 16, Yuki).
    if (cell.traits.empty && cell.traits.liquid === null) continue;
    if (highest === null) {
      const block = bot.blockAt(new Vec3(x, y, z))!;
      highest = { kind: "surface", y, name: block.name, solid: !cell.traits.empty };
      canopyOrRoof = isCanopyOrRoof(block, bot.version);
    }
    if (y + 2 <= top && standsOnDryGroundThroughDoors(read, { x, y: y + 1, z })) floors.push(y + 1);
  }
  if (highest === null) return null;
  // One floor and a solid top nobody can stand on (the cell above it is no floor): the floor is the column's place to stand.
  const topUnstandable = highest.solid && !canopyOrRoof && floors.length === 1 && !floors.includes(highest.y + 1);
  if (!canopyOrRoof && floors.length <= 1 && !topUnstandable) return highest;
  return {
    kind: "ambiguous",
    observation: heightRequiredText({ x, z }, highest, floors),
    floors,
    topSolid: highest.solid,
    topStandable: !topUnstandable,
    highest: { name: highest.name, y: highest.y },
  };
}

/** A top that is a canopy (the game's leaves tag) or a roof nothing breaks (the Nether's): never the ground itself. */
function isCanopyOrRoof(block: MineflayerBlock, version: string): boolean {
  return tagsOf(block.name, version).includes("leaves") || block.diggable === false;
}

/**
 * Where a ground target on water is really going: the nearest column within
 * a few blocks whose surface is solid ground the bot can stand on. Both
 * bucket deaths in the playthroughs began with a walk to "the water at x,z",
 * which the ground goal resolved to the lake bed.
 */
export function shoreNear(bot: Bot, target: { x: number; z: number }, reach = SHORE_SEARCH_RADIUS): { x: number; z: number } | null {
  const surface = surfaceAt(bot, target.x, target.z);
  if (!surface || surface.kind === "ambiguous" || surface.solid) return target;
  const shore = landNear(bot, target, solidGroundFloor(bot), reach);
  return shore === null ? null : { x: shore.x, z: shore.z };
}

/** The feet height a column offers to stand on for a shore search, or null when it offers none. */
export type ShoreFloor = (column: NonNullable<ReturnType<typeof surfaceAt>>, x: number, z: number) => number | null;

/** A column whose surface is solid ground the bot can stand on: the cell above its surface. */
export function solidGroundFloor(bot: Bot): ShoreFloor {
  return (column, x, z) => (column.kind === "surface" && column.solid && standable(bot, new Vec3(x, column.y + 1, z)) ? column.y + 1 : null);
}

/** The nearest column within `reach` of `target` (rings of growing size) that `floorOf` gives a floor, and that floor. */
export function landNear(
  bot: Bot,
  target: { x: number; z: number },
  floorOf: ShoreFloor,
  reach = SHORE_SEARCH_RADIUS,
): { x: number; y: number; z: number } | null {
  for (let radius = 1; radius <= reach; radius += 1) {
    const nearest = nearestShoreOnRing(bot, target, radius, floorOf);
    if (nearest !== null) return nearest;
  }
  return null;
}

/** The column nearest `target` on the square ring `radius` blocks out from it that `floorOf` gives a floor, if any. */
function nearestShoreOnRing(bot: Bot, target: { x: number; z: number }, radius: number, floorOf: ShoreFloor): { x: number; y: number; z: number } | null {
  let nearest: { x: number; y: number; z: number } | null = null;
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
      const x = target.x + dx;
      const z = target.z + dz;
      const candidate = surfaceAt(bot, x, z);
      if (candidate === null || (nearest !== null && Math.hypot(dx, dz) >= Math.hypot(nearest.x - target.x, nearest.z - target.z))) continue;
      const y = floorOf(candidate, x, z);
      if (y !== null) nearest = { x, y, z };
    }
  }
  return nearest;
}

/** The highest standable feet cell at or below the target in its column, if one is loaded. */
export function groundBelow(bot: Bot, target: { x: number; y: number; z: number }): number | null {
  for (let y = target.y; y >= target.y - GROUND_SEARCH_DEPTH; y -= 1) {
    if (standable(bot, new Vec3(target.x, y, target.z))) return y;
  }
  return null;
}

/** The feet height of the highest place to stand in a column (its surface, above any caves); null when not loaded. */
export function highestFloor(bot: Bot, x: number, z: number): number | null {
  const dimension = bot.game as typeof bot.game & { minY: number; height: number };
  for (let y = dimension.minY + dimension.height - 3; y >= dimension.minY; y--) {
    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block) return null;
    if (block.boundingBox === "block" && standable(bot, new Vec3(x, y + 1, z))) return y + 1;
  }
  return null;
}
