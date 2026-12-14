import { z } from "zod";
import { areaKey, type BlockArea } from "../runtime-client.ts";

/**
 * Material roles (ADR-006): a blueprint says what each cell is for, a style says which block plays that role. `air`
 * cells are dug clear (interior, doorway); cells a blueprint does not list are left as they are.
 */
export const ROLES = ["foundation", "floor", "wall", "pillar", "trim", "roof", "window", "door", "air"] as const;
export type Role = (typeof ROLES)[number];
export type BlockRole = Exclude<Role, "air">;

/** The roles a house is built with: every role but `air`; `build` may name a block for each. */
export const BUILD_ROLES = ["foundation", "floor", "wall", "pillar", "trim", "roof", "window", "door"] as const satisfies readonly BlockRole[];

/** The roles that hold the house up and shut it: a block for one of these must fill its cell. */
export const STRUCTURAL_ROLES = BUILD_ROLES.slice(0, 6) as readonly BlockRole[];

/** Shapes a cell may take from its role's material: stairs or a slab of the same wood or stone. */
export const SHAPES = ["stairs", "slab"] as const;
export type Shape = (typeof SHAPES)[number];

/** Per role, the blocks a style uses for each shape; a role without one builds the shape as its full block. */
export type Variants = Readonly<Partial<Record<BlockRole, Readonly<Partial<Record<Shape, string>>>>>>;

const FACINGS = ["north", "south", "east", "west"] as const;

/** The runtime's `build_structure` limit (src/actions/build-structure/contract.ts `MAX_STRUCTURE_CELLS`). */
export const MAX_BATCH_CELLS = 256;

const index = z.number().int().nonnegative();

/**
 * A structure in its own frame: x to the right, y up (0 = the ground layer the floor replaces), and the front, where
 * the single door is, facing -z. Cells may ask block states (ADR-013): a shape with its facing and half, or a log's
 * axis; `build_structure` places and audits them (door hinge is left to Minecraft).
 */
export const blueprintSchema = z.strictObject({
  name: z.string().min(1),
  size: z.strictObject({ x: index.min(1), y: index.min(1), z: index.min(1) }),
  sign: z.strictObject({ x: index, y: index, z: index, facing: z.enum(FACINGS) }).optional(),
  cells: z.array(z.strictObject({
    x: index,
    y: index,
    z: index,
    role: z.enum(ROLES),
    /** Built from the role's stairs or slab variant when the style has one (ADR-013). */
    shape: z.enum(SHAPES).optional(),
    /** In the blueprint frame, where the front (the door side) is north. */
    facing: z.enum(FACINGS).optional(),
    half: z.enum(["top", "bottom"]).optional(),
    axis: z.enum(["x", "y", "z"]).optional(),
  })).min(1),
}).superRefine((blueprint, context) => {
  const seen = new Set<string>();
  let doors = 0;
  for (const cell of blueprint.cells) {
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (cell.x >= blueprint.size.x || cell.y >= blueprint.size.y || cell.z >= blueprint.size.z) {
      context.addIssue({ code: "custom", message: `cell ${key} is outside the ${blueprint.size.x}x${blueprint.size.y}x${blueprint.size.z} bounds` });
    }
    if (seen.has(key)) context.addIssue({ code: "custom", message: `cell ${key} is listed twice` });
    seen.add(key);
    if (cell.role === "door") doors += 1;
  }
  if (doors !== 1) context.addIssue({ code: "custom", message: `a blueprint has exactly one door cell (the lower half), not ${doors}` });
  const sign = blueprint.sign;
  if (sign !== undefined) {
    const door = blueprint.cells.find((cell) => cell.role === "door");
    if (sign.x >= blueprint.size.x || sign.y >= blueprint.size.y || sign.z >= blueprint.size.z) context.addIssue({ code: "custom", message: "sign is outside the blueprint bounds" });
    if (blueprint.cells.some((cell) => cell.x === sign.x && cell.y === sign.y && cell.z === sign.z && cell.role !== "air")) context.addIssue({ code: "custom", message: "sign overlaps a non-air cell" });
    if (door !== undefined && sign.x === door.x && sign.z === door.z - 1 && (sign.y === door.y || sign.y === door.y + 1)) context.addIssue({ code: "custom", message: "sign overlaps the doorway walk cell" });
  }
});

export type Blueprint = z.infer<typeof blueprintSchema>;
export type Palette = Readonly<Record<BlockRole, string>>;

/** Where the door faces once built. */
export type Facing = "north" | "south" | "east" | "west";

export interface WorldCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Block id, or `air` for a cell to dig clear. */
  readonly block: string;
  readonly role: Role;
  /** For the door and stairs: the facing Minecraft must give it (`build_structure` places it looking that way). */
  readonly facing?: Facing;
  /** For stairs and slabs: the half (ADR-013). */
  readonly half?: "top" | "bottom";
  /** For logs: the axis they lie along (ADR-013). */
  readonly axis?: "x" | "y" | "z";
}

export interface Position {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Local offset from the door → world offset, for each facing (rotations only, never mirrored). */
const ROTATE: Readonly<Record<Facing, (x: number, z: number) => readonly [number, number]>> = {
  north: (x, z) => [x, z],
  south: (x, z) => [-x, -z],
  east: (x, z) => [-z, x],
  west: (x, z) => [z, -x],
};

/** Unit vector a facing points to. */
export const FACING_VECTOR: Readonly<Record<Facing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

/** The facing straight back. */
const OPPOSITE: Readonly<Record<Facing, Facing>> = { north: "south", south: "north", east: "west", west: "east" };

/** Turns a local direction into the site's world direction. */
function turnFacing(local: Facing, facing: Facing): Facing {
  const [x, z] = ROTATE[facing](...FACING_VECTOR[local]);
  return x > 0 ? "east" : x < 0 ? "west" : z > 0 ? "south" : "north";
}

export interface SignSpot {
  readonly position: Position;
  readonly facing: Facing;
  readonly support: Position;
  readonly wall: Position;
}

/** Places the optional sign in the same world frame as the blueprint cells. */
export function placeSign(blueprint: Blueprint, door: Position, facing: Facing): SignSpot | null {
  const sign = blueprint.sign;
  if (sign === undefined) return null;
  const anchor = blueprint.cells.find((cell) => cell.role === "door");
  if (anchor === undefined) throw new Error(`${blueprint.name} has no door`);
  const [dx, dz] = ROTATE[facing](sign.x - anchor.x, sign.z - anchor.z);
  const position = { x: door.x + dx, y: door.y + sign.y - anchor.y, z: door.z + dz };
  const signFacing = turnFacing(sign.facing, facing);
  const [fx, fz] = FACING_VECTOR[signFacing];
  return { position, facing: signFacing, support: { ...position, y: position.y - 1 }, wall: { ...position, x: position.x - fx, z: position.z - fz } };
}

/**
 * Turns a blueprint into world cells: the door cell lands on `door` and the front faces `facing`; each role takes
 * its block from the palette. The upper door half is never listed: the door item places it. The door itself faces
 * into the house, as a player hanging it from the doorstep would place it, so it swings along the doorway: hung
 * sideways (the bot's own yaw), its open panel closed the way out and navigation walked into it.
 * A shaped cell takes its role's stairs or slab from `variants`, its facing and axis turned with the site; without a
 * variant it is the role's full block and asks no stair or slab state.
 */
export function placeBlueprint(blueprint: Blueprint, palette: Palette, door: Position, facing: Facing, variants: Variants = {}): WorldCell[] {
  const anchor = blueprint.cells.find((cell) => cell.role === "door");
  if (anchor === undefined) throw new Error(`${blueprint.name} has no door`);
  // A direction in the blueprint frame, turned like the offsets; an axis across x and z swaps on a quarter turn.
  const quarter = facing === "east" || facing === "west";
  return blueprint.cells.map((cell): WorldCell => {
    const position = worldSpot(cell, anchor, door, facing);
    if (cell.role === "air") return { ...position, block: "air", role: "air" };
    if (cell.role === "door") return { ...position, block: palette.door, role: "door", facing: OPPOSITE[facing] };
    const shaped = cell.shape === undefined ? undefined : variants[cell.role]?.[cell.shape];
    const axis = cell.axis === undefined || cell.axis === "y" || !quarter ? cell.axis : cell.axis === "x" ? "z" : "x";
    return {
      ...position,
      block: shaped ?? palette[cell.role],
      role: cell.role,
      ...(shaped !== undefined && cell.facing !== undefined && { facing: turnFacing(cell.facing, facing) }),
      ...(shaped !== undefined && cell.half !== undefined && { half: cell.half }),
      ...(axis !== undefined && { axis }),
    };
  });
}

/** A blueprint cell's world position: the anchor (door) cell lands on `door`, the front turned to `facing`. */
function worldSpot(cell: Position, anchor: Position, door: Position, facing: Facing): Position {
  const [dx, dz] = ROTATE[facing](cell.x - anchor.x, cell.z - anchor.z);
  return { x: door.x + dx, y: door.y + cell.y - anchor.y, z: door.z + dz };
}

/**
 * Where a home's chest may go (spec D1a), in the world frame `placeBlueprint` uses: the blueprint's `air` cells at the
 * door's height, strictly inside its walls (never the doorstep outside), minus the cell in front of the door inside.
 * `area` (a world read of the door layer and the one above) keeps a cell only when it and the cell above are `air`.
 * A cell touching a `taken` cell along a side is dropped too, so no chest sits beside a chest (a double chest).
 * Farthest from the door first, then x, then z.
 */
export function chestSpots(blueprint: Blueprint, door: Position, facing: Facing, taken: readonly Position[], area: BlockArea): Position[] {
  const anchor = blueprint.cells.find((cell) => cell.role === "door");
  if (anchor === undefined) throw new Error(`${blueprint.name} has no door`);
  const inFront = worldSpot({ x: anchor.x, y: anchor.y, z: anchor.z + 1 }, anchor, door, facing);
  const inside = blueprint.cells.filter((cell) => cell.role === "air" && cell.y === anchor.y && cell.x > 0 && cell.x < blueprint.size.x - 1 && cell.z > anchor.z && cell.z < blueprint.size.z - 1);
  const spots = inside
    .map((cell) => worldSpot(cell, anchor, door, facing))
    .filter((spot) => spot.x !== inFront.x || spot.z !== inFront.z)
    .filter((spot) => area.blocks.get(areaKey(spot.x, spot.y, spot.z)) === "air" && area.blocks.get(areaKey(spot.x, spot.y + 1, spot.z)) === "air")
    .filter((spot) => !taken.some((other) => other.y === spot.y && Math.abs(other.x - spot.x) + Math.abs(other.z - spot.z) <= 1));
  const distance = (spot: Position) => (spot.x - door.x) ** 2 + (spot.z - door.z) ** 2;
  return spots.sort((a, b) => distance(b) - distance(a) || a.x - b.x || a.z - b.z);
}

export interface MaterialCount {
  readonly item: string;
  readonly count: number;
}

/** Blocks to carry, most needed first; every block used here is placed from the item of the same id. */
export function billOfMaterials(cells: readonly WorldCell[]): MaterialCount[] {
  const counts = new Map<string, number>();
  for (const cell of cells) if (cell.block !== "air") counts.set(cell.block, (counts.get(cell.block) ?? 0) + 1);
  return [...counts].map(([item, count]) => ({ item, count })).sort((a, b) => b.count - a.count || a.item.localeCompare(b.item));
}

/** What the inventory lacks for a bill of materials. */
export function shortfall(bill: readonly MaterialCount[], inventory: readonly { readonly name: string; readonly count: number }[]): MaterialCount[] {
  const carried = new Map<string, number>();
  for (const stack of inventory) carried.set(stack.name, (carried.get(stack.name) ?? 0) + stack.count);
  return bill
    .map(({ item, count }) => ({ item, count: count - (carried.get(item) ?? 0) }))
    .filter((missing) => missing.count > 0);
}

export function describeMaterials(materials: readonly MaterialCount[]): string {
  return materials.map(({ item, count }) => `${count} ${item}`).join(", ");
}

/**
 * Splits cells into `build_structure` calls, one layer each, bottom up (a layer larger than the limit is split). A layer
 * is finished before the next starts: packed together, the first live house raised a wall on terrain the foundation
 * had not yet replaced, sealing that stone in where it could never be dug.
 */
export function batchCells(cells: readonly WorldCell[], max = MAX_BATCH_CELLS): WorldCell[][] {
  const layers = new Map<number, WorldCell[]>();
  for (const cell of cells) layers.set(cell.y, [...(layers.get(cell.y) ?? []), cell]);
  const batches: WorldCell[][] = [];
  for (const y of [...layers.keys()].sort((a, b) => a - b)) {
    const layer = layers.get(y) ?? [];
    for (let start = 0; start < layer.length; start += max) batches.push(layer.slice(start, start + max));
  }
  return batches;
}

/**
 * The `build_structure` calls for a placed blueprint: everything but the door, one layer at a time, with the doorway
 * dug clear so the bot can walk in and out while it works; then every air cell of the blueprint again, because reaching
 * the roof the bot pillars up on scaffold blocks and leaves them in the room it had already cleared (the first live house
 * kept four dirt blocks inside); then the door alone, last, with the block it stands on: Minecraft drops a door that
 * has nothing under it, and a doorstep dug out after the first layer (live 2026-10-01) left it refused for good. The
 * doorway is not cleared again: a finished house's door stands there, which navigation will not break.
 */
export function buildBatches(cells: readonly WorldCell[], max = MAX_BATCH_CELLS): WorldCell[][] {
  const doors = cells.filter((cell) => cell.role === "door");
  const doorway = doors.flatMap((door): WorldCell[] => [
    { x: door.x, y: door.y, z: door.z, block: "air", role: "air" },
    { x: door.x, y: door.y + 1, z: door.z, block: "air", role: "air" },
  ]);
  const supports = cells.filter((cell) => doors.some((door) => cell.x === door.x && cell.y === door.y - 1 && cell.z === door.z));
  const body = batchCells([...cells.filter((cell) => cell.role !== "door"), ...doorway], max);
  const air = cells.filter((cell) => cell.role === "air");
  const clearing: WorldCell[][] = [];
  for (let start = 0; start < air.length; start += max) clearing.push(air.slice(start, start + max));
  return [...body, ...clearing, ...(doors.length === 0 ? [] : [[...supports, ...doors]])];
}
