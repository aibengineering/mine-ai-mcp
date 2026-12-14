/**
 * What `navigate` does with `open_floor` (plan 2026-12-11-l5-death-trips-a2 Task 1): a walk with no height named but a
 * `near_y` ends on the open floor of its column, never on a cave floor under it. A cave is what the cave rule
 * (`world/cave.ts`, owner 2026-11-08) says, the one the collection draw and `view_status` already use. Overworld only: the
 * Nether's bedrock roof is the column's surface there, so every real floor would read as a cave.
 *
 * `ambiguousDestination` is where `navigate` resolves every ambiguous column. A column of exactly one floor under a top
 * nobody can stand on (a house's door cell under its slab ridge, plan 2026-12-11-l5-home-record-a1 Task 10) is judged by
 * that floor in `unstandableTopFloor`, whatever `open_floor` says: the cave rule still refuses a cave floor.
 */
import type { Bot } from "mineflayer";
import { liveBlockReader, standsOnDryGroundThroughDoors, type Goal } from "../../navigation/index.js";
import { caveReader, type CaveReader } from "../../world/cave.js";
import { anyRegionAt } from "../../world/protected-regions.js";
import { heightRequiredText, landNear, SHORE_SEARCH_RADIUS, solidGroundFloor, type AmbiguousSurface, type ShoreFloor } from "./target-ground.js";

type Cell = { readonly x: number; readonly y: number; readonly z: number };

/** The floor nearest `nearY`. */
function nearestTo(floors: readonly number[], nearY: number): number {
  return [...floors].sort((a, b) => Math.abs(a - nearY) - Math.abs(b - nearY))[0]!;
}

/**
 * True for a cell the cave rule calls a cave, outside every protected region (a house floor under its roof is no cave
 * to walk away from: owner via master 2026-12-12). An unknown answer (the reader's budget gone) is no cave.
 */
function isCaveCell(bot: Bot, reader: CaveReader, cell: Cell): boolean {
  if (reader.inCave(cell) !== true) return false;
  return anyRegionAt(bot, cell) === null;
}

/** The floors of an ambiguous column that are no cave. */
function openFloorsOf(bot: Bot, reader: CaveReader, column: { x: number; z: number }, floors: readonly number[]): number[] {
  return floors.filter((y) => !isCaveCell(bot, reader, { x: column.x, y, z: column.z }));
}

/** The refusal of a column with no place to stand that the walk may take. */
export const NO_STANDABLE_SURFACE = "No standable surface was observed in the destination column.";

/** Where a walk to an ambiguous column ends, or why it cannot: the whole of what `navigate` asks of a column it could not read by its top. */
export function ambiguousDestination(
  bot: Bot,
  target: { x: number; z: number; nearY: number | null; openFloor: boolean },
  surface: AmbiguousSurface,
): { readonly cell: Cell } | { readonly refusal: string } {
  if (!surface.topStandable) return unstandableTopFloor(bot, target, surface);
  // The caller named the height it means (its own feet): the floor nearest it, neither the canopy nor a cave.
  if (target.nearY === null || surface.floors.length === 0) return { refusal: surface.observation };
  return { cell: floorDestination(bot, { ...target, nearY: target.nearY }, surface) };
}

/**
 * Where a walk to a column of one floor under a top nobody can stand on ends (a house's door cell under its slab ridge):
 * on that floor, unless it is a cave by the cave rule, whatever `open_floor` says: such a walk never enters a cave. No
 * height named: the refusal that lists the open floors only. Outside the overworld the floor itself.
 */
export function unstandableTopFloor(
  bot: Bot,
  target: { x: number; z: number; nearY: number | null },
  surface: AmbiguousSurface,
  reader: CaveReader = caveReader(bot),
): { readonly cell: Cell } | { readonly refusal: string } {
  const floors = bot.game.dimension === "overworld" ? openFloorsOf(bot, reader, target, surface.floors) : surface.floors;
  if (floors.length === 0) return { refusal: NO_STANDABLE_SURFACE };
  if (target.nearY === null) return { refusal: heightRequiredText(target, surface.highest, floors) };
  return { cell: { x: target.x, y: nearestTo(floors, target.nearY), z: target.z } };
}

/** Where a walk to an ambiguous column ends: the floor nearest `nearY`, with `openFloor` after the cave floors are set aside. */
export function floorDestination(
  bot: Bot,
  target: { x: number; z: number; nearY: number; openFloor: boolean },
  surface: AmbiguousSurface,
): Cell {
  return target.openFloor
    ? openFloorDestination(bot, target, surface)
    : { x: target.x, y: nearestTo(surface.floors, target.nearY), z: target.z };
}

/**
 * Where a walk to this ambiguous column ends. The open floors nearest `nearY` first; a column with none and sea over it
 * goes to the nearest land that has one (the shore search, read past an ambiguous column); otherwise, and in any
 * dimension but the overworld, the floor nearest `nearY` as without the field. `reader` is the cave reader (one per
 * call by default: a scan's reads are budgeted).
 */
export function openFloorDestination(
  bot: Bot,
  target: { x: number; z: number; nearY: number },
  surface: AmbiguousSurface,
  reader: CaveReader = caveReader(bot),
): Cell {
  const here = (y: number) => ({ x: target.x, y, z: target.z });
  if (bot.game.dimension !== "overworld") return here(nearestTo(surface.floors, target.nearY));
  const open = openFloorsOf(bot, reader, target, surface.floors);
  if (open.length > 0) return here(nearestTo(open, target.nearY));
  if (!surface.topSolid) {
    const land = landNear(bot, target, landWithOpenFloor(bot, reader, target.nearY), SHORE_SEARCH_RADIUS);
    if (land !== null) return land;
  }
  return here(nearestTo(surface.floors, target.nearY));
}

/** A shore column's floor: solid ground as the plain shore search takes it, or the open floor nearest `nearY` of an ambiguous one with a solid top. */
function landWithOpenFloor(bot: Bot, reader: CaveReader, nearY: number): ShoreFloor {
  const ground = solidGroundFloor(bot);
  return (column, x, z) => {
    if (column.kind === "surface") return ground(column, x, z);
    if (!column.topSolid) return null;
    // A budget of its own for each candidate column: one for the whole ring search would run dry after a few columns, and an unknown answer reads as "no cave".
    reader.beginScan();
    const open = openFloorsOf(bot, reader, { x, z }, column.floors);
    return open.length > 0 ? nearestTo(open, nearY) : null;
  };
}

/** True for a cell holding a block a hand opens (a door, a gate): the doorway of a room, which no walk of `arrivalOffDoors` ends in. */
function holdsOpenable(read: ReturnType<typeof liveBlockReader>, cell: Cell): boolean {
  const block = read(cell.x, cell.y, cell.z);
  return block.kind === "loaded" && block.traits.openable;
}

/** The cells of the neighbours a bot can stand in beside a cell, one block east, west, south and north. */
const SIDE_STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/**
 * Where a walk with range 1 to a column ends when the column holds a filled cell of a house inside a protected region at
 * the caller's height (a chest, a bed) under a room: beside it, on the floor, never on the roof the old destination chose
 * (level 6-fix, set 56: 5 of 5 walks to a home chest ended on the roof). The first height of `nearY`, one under it and one
 * over it whose cell is loaded and filled, is no place to stand, has a place to stand through doors beside it and has an
 * empty cell above it under the roof (`destinationY - 2` at most) inside a protected region; null when none, so the old
 * destination stands. Overworld only, and only a destination at least 2 above `nearY`.
 */
export function besideFilledCell(bot: Bot, target: { x: number; z: number; nearY: number }, destinationY: number): Cell | null {
  if (bot.game.dimension !== "overworld" || destinationY - target.nearY < 2) return null;
  const read = liveBlockReader(bot);
  const loaded = (x: number, y: number, z: number) => {
    const block = read(x, y, z);
    return block.kind === "loaded" ? block : null;
  };
  for (const h of [target.nearY, target.nearY - 1, target.nearY + 1]) {
    const filled = loaded(target.x, h, target.z);
    if (filled === null || filled.traits.empty || standsOnDryGroundThroughDoors(read, { x: target.x, y: h, z: target.z })) continue;
    // A side cell that holds a door is no arrival (`arrivalOffDoors`): with only doorways open the old destination stands.
    const arrivalBeside = (side: Cell) => !holdsOpenable(read, side) && standsOnDryGroundThroughDoors(read, side);
    if (!SIDE_STEPS.some(([dx, dz]) => arrivalBeside({ x: target.x + dx, y: h, z: target.z + dz }))) continue;
    let room = false;
    for (let y = h + 1; y <= destinationY - 2 && !room; y++) room = loaded(target.x, y, target.z)?.traits.empty === true;
    if (!room) continue;
    const cell = { x: target.x, y: h, z: target.z };
    return anyRegionAt(bot, cell) === null ? null : cell;
  }
  return null;
}

/**
 * The goal with arrival narrowed again for a walk that ends beside a filled cell of a house: a cell holding a block a
 * hand opens (a door, a gate) is no arrival, so the walk never stops in the doorway of the room it came for.
 */
export function arrivalOffDoors(bot: Bot, goal: ReturnType<Goal["resolve"]>): typeof goal {
  if (goal.kind !== "active") return goal;
  const read = liveBlockReader(bot);
  const { endpoints: _enumerated, ...rest } = goal;
  return { ...rest, isSatisfied: (node, world) => goal.isSatisfied(node, world) && !holdsOpenable(read, node.feet) };
}

/**
 * The goal with arrival narrowed: a cell the cave reader calls a cave is no arrival (the range is a 3D distance, so a
 * cave floor 6 to 12 blocks under the destination would count), the destination cell itself excepted.
 */
export function arrivalOutsideCaves(bot: Bot, request: { y: number | null; openFloor: boolean }, destination: Cell, goal: ReturnType<Goal["resolve"]>): typeof goal {
  // Only a walk that asked for the open floor of a column (no height named), in the overworld.
  if (!request.openFloor || request.y !== null || goal.kind !== "active" || bot.game.dimension !== "overworld") return goal;
  const reader = caveReader(bot);
  const outsideCaves = (cell: Cell) => {
    if (cell.x === destination.x && cell.y === destination.y && cell.z === destination.z) return true;
    reader.beginScan();
    return !isCaveCell(bot, reader, cell);
  };
  // `endpoints` listed every cell the plain range accepts; with the cave test the set is not enumerated.
  const { endpoints: _enumerated, ...rest } = goal;
  return { ...rest, isSatisfied: (node, world) => goal.isSatisfied(node, world) && outsideCaves(node.feet) };
}
