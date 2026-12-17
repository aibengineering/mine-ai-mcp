/**
 * Where beds are and may go: the free beds standing in the world, and the sites a carried bed may be placed on (spec
 * 2026-12-07-l4b-shelter-bed D2): both cells in a safe zone the bot may build in, or in a closed pocket around the bed and
 * the bot. A pocket is no safe zone: its bed is taken back after the night.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { observeMineflayerBlock } from "../../navigation/index.js";
import { findLoadedBlockPositions, isLiquid, safeZoneAt, usableSafeZoneAt, type WorldBlock } from "../../world/index.js";
import { isBedBlock } from "./bed-placement.js";
import { bedCells } from "./own-beds.js";

export type BedSite = "safe_zone" | "pocket";

/** Bed blocks examined, nearest first, for a free one: the scan is bounded by this work, not by a radius. */
const BED_SCAN_BUDGET = 64;

export function isBedOccupied(block: WorldBlock): boolean {
  const occupied = block.getProperties().occupied;
  return occupied === "true" || occupied === true;
}

/** The nearest free bed block in the scan that `accept` takes; the scan is bounded by BED_SCAN_BUDGET. */
export function findUnoccupiedBed(bot: Bot, accept: (block: WorldBlock) => boolean = () => true): WorldBlock | null {
  const stateIds = new Set<number>();
  for (const block of Object.values(bot.registry.blocksByName)) {
    if (!isBedBlock(bot, block.name)) continue;
    for (let state = block.minStateId; state <= block.maxStateId; state += 1) stateIds.add(state);
  }
  // Mineflayer's nearest-section search missed a diagonal section containing the camp bed. Scan the loaded columns
  // nearest first; the route to the bed (approachBed) has its own time bound.
  const positions = findLoadedBlockPositions(bot, { center: bot.entity.position, stateIds, limit: BED_SCAN_BUDGET });

  for (const position of positions) {
    const block = bot.blockAt(position);
    if (block && isBedBlock(bot, block.name) && !isBedOccupied(block) && accept(block)) return block;
  }
  return null;
}

const UP = new Vec3(0, 1, 0);
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

function inUsableSafeZone(bot: Bot, foot: Vec3, head: Vec3): boolean {
  return usableSafeZoneAt(bot, foot) !== null && usableSafeZoneAt(bot, head) !== null;
}

/** Whether a standing bed, from either of its halves, lies wholly in a safe zone the bot may build in. */
export function standsInUsableSafeZone(bot: Bot, bed: WorldBlock): boolean {
  const { foot, head } = bedCells(bed);
  return inUsableSafeZone(bot, foot, head);
}

/** What lets a carried bed go down on `foot` and `head`, or null when nothing does. */
export function bedSiteAllowed(bot: Bot, foot: Vec3, head: Vec3): BedSite | null {
  if (inUsableSafeZone(bot, foot, head)) return "safe_zone";
  // Another owner's zone: the placement would be refused there, so a pocket in it is no site either.
  const others = [foot, head].some((cell) => safeZoneAt(bot, cell) !== null && usableSafeZoneAt(bot, cell) === null);
  return !others && closedBedPocket(bot, foot, head) ? "pocket" : null;
}

/** A cell that closes a pocket: a full cube that does not fall. An unloaded cell closes nothing. */
function isPocketWall(bot: Bot, cell: Vec3): boolean {
  const block = bot.blockAt(cell);
  if (!block) return false;
  const { geometry, traits } = observeMineflayerBlock(block);
  return geometry.fullCube && !traits.falling;
}

/** The cell over a bed half the game needs free: loaded, not solid, not a liquid. */
function isFreeHeadroom(bot: Bot, cell: Vec3): boolean {
  const block = bot.blockAt(cell);
  return block !== null && block.boundingBox !== "block" && !isLiquid(block);
}

/**
 * The openings of the space made by the bed's two cells, the cell over each and the bot's own two cells: each cell on a
 * side of those six or over the three upper ones that is no wall (a corner side cell may come twice). Null where there is no such space: the bot's feet not
 * beside a half at its height, or a cell over the bed not free.
 */
export function openPocketCells(bot: Bot, foot: Vec3, head: Vec3): Vec3[] | null {
  const feet = bot.entity.position.floored();
  const beside = (half: Vec3) => SIDES.some((side) => half.plus(side).equals(feet));
  if (!beside(foot) && !beside(head)) return null;
  const headroom = [foot.plus(UP), head.plus(UP)];
  if (!headroom.every((cell) => isFreeHeadroom(bot, cell))) return null;
  const upper = [...headroom, feet.plus(UP)];
  const space = [foot, head, feet, ...upper];
  const walls = space
    .flatMap((cell) => SIDES.map((side) => cell.plus(side)))
    .filter((cell) => !space.some((inside) => inside.equals(cell)));
  return [...walls, ...upper.map((cell) => cell.plus(UP))].filter((cell) => !isPocketWall(bot, cell));
}

/** Whether the bed and the bot are in one space with a wall on every side of it and over it. */
export function closedBedPocket(bot: Bot, foot: Vec3, head: Vec3): boolean {
  return openPocketCells(bot, foot, head)?.length === 0;
}
