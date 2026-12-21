// One cell of a structure to build, what state it is in, and whether a block or a placement face gives it its asked states.
import type { IndexedData } from "minecraft-data";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { isAir, type RefusalCause, type WorldBlock } from "../../../world/index.js";
import type { BlockPosition } from "../../index.js";
import type { Position3 } from "../../world/world.js";
import { facingVector, type HorizontalFacing } from "../../../world/facing.js";
import type { BlockAxis, BlockHalf, CellHalf, DoorHinge } from "../../../world/block-states.js";
import { forcedHinge, hingeNeighbours, hingeSideOffset, isDoorBlock } from "../../../world/door-hinge.js";

import { DIG_CLEAR_BLOCK } from "../../../world/dig-clear.js";

/**
 * The cell without its ask to stand open or closed, which no placement gives: a block is put down as it comes (closed,
 * unless powered: contract check `door-hinge-and-use` V3) and then used.
 */
export function withoutOpen(cell: BuildCell): BuildCell {
  const { open: _used, ...rest } = cell;
  return rest;
}

/**
 * Whether `block` is what the cell asks in every state but `open`: the build uses it by hand, never digs it, and its
 * routes keep it as they keep a correct cell (spec D1, D4).
 */
export function holdsButOpen(block: WorldBlock, cell: BuildCell): boolean {
  return !holdsCell(block, cell) && holdsCell(block, withoutOpen(cell));
}

/** Whether `cell` asks `double` of a block that can be one: its registry `type` lists it (a slab; a chest's does not). */
export function takesTwoSlabs(registry: IndexedData, cell: BuildCell): boolean {
  if (cell.half !== "double") return false;
  const states = registry.blocksByName[cell.blockName]?.states ?? [];
  return states.some((state) => state.name === "type" && state.values?.includes("double") === true);
}

/**
 * Whether `block` is the single slab a cell asking `double` merges its second slab into: the cell's block, in its top or
 * bottom half. Such a block is never dug and never in the way: the build places into it, and its routes keep it as they
 * keep a correct cell (spec D1, D3).
 */
export function singleOfDouble(block: WorldBlock, cell: BuildCell): boolean {
  if (cell.half !== "double" || block.name !== cell.blockName) return false;
  const { half } = statesOf(block);
  return half === "top" || half === "bottom";
}

/**
 * Whether the support of a cell asking `double` is a single slab of the same block with its open face toward the cell (a
 * bottom slab under it, a top slab over it): the click would put the held slab into the support, and nothing into the
 * cell (contract check `slab-merge`), so it is no support.
 */
export function supportTakesSlab(support: WorldBlock, cell: BuildCell): boolean {
  if (!singleOfDouble(support, cell)) return false;
  const level = support.position.y - cell.position.y;
  return statesOf(support).half === "bottom" ? level < 0 : level > 0;
}

/**
 * The half a side face of the support is clicked in: the half the cell asks, none for `double`. Except that a double
 * cell beside a single slab of the same block is clicked in the half that slab fills, since a click in its open half
 * goes into the slab itself (contract check `slab-merge`).
 */
export function clickHalf(support: WorldBlock, cell: BuildCell): BlockHalf | undefined {
  if (singleOfDouble(support, cell)) return statesOf(support).half as BlockHalf;
  return cell.half === "double" ? undefined : cell.half;
}

/** The cell with only a hinge its block can have: one asked of a block with no hinge state is free, as `holdsCell` reads it. */
export function withoutForeignHinge(registry: IndexedData, cell: BuildCell): BuildCell {
  if (cell.hinge === undefined || isDoorBlock(registry, cell.blockName)) return cell;
  const { hinge: _free, ...rest } = cell;
  return rest;
}

/**
 * Where on the top face of the block under it a door facing `facing` is clicked to get this hinge: a quarter block from
 * the middle toward the hinge's side (spec D2; the game reads the click only when its neighbours leave a tie).
 */
export function hingeClick(facing: HorizontalFacing, hinge: DoorHinge): Position3 {
  const side = hingeSideOffset(facing, hinge);
  return { x: 0.5 + 0.25 * side.x, y: 1, z: 0.5 + 0.25 * side.z };
}

/**
 * What keeps a door cell from being dug or placed because the blocks beside it set the other hinge than it asks, or null.
 * Refused (the caller records it for the run), or waiting as for a support while one of those blocks is one the request
 * still changes: `replacedBy` gives the cell that changes such a block. A cell asking a door is not waited for (two
 * doors would each wait for the other).
 */
export function hingeHold(
  bot: Bot,
  cell: BuildCell,
  replacedBy: (block: WorldBlock) => BuildCell | undefined,
): Extract<BuildCellState, { kind: "refused" | "unsupported" }> | null {
  const { position, facing, hinge } = withoutForeignHinge(bot.registry, cell);
  if (hinge === undefined || facing === undefined) return null;
  const forced = forcedHinge(bot, { position, facing });
  if (forced === null || forced === hinge) return null;
  const goes = hingeNeighbours(bot, { position, facing }).some((block) => {
    const next = isAir(block) ? undefined : replacedBy(block);
    return next !== undefined && !isDoorBlock(bot.registry, next.blockName);
  });
  if (goes) return { kind: "unsupported" };
  const reason = `lasting while the blocks beside it stay: they set its hinge ${forced}; ask hinge ${forced}, or place the door before them; if this call was still building the other side of the doorway, send the same structure again`;
  return { kind: "refused", cause: "placement", reason };
}

/** Whether the request asks this cell dug clear, not a block placed. */
export function digsClear(cell: Pick<BuildCell, "blockName">): boolean {
  return cell.blockName === DIG_CLEAR_BLOCK;
}

export interface BuildCell {
  readonly position: BlockPosition;
  readonly blockName: string;
  /**
   * The facing an oriented block must have. Minecraft gives a door or stairs the
   * placing player's facing, so the bot looks that way while placing it; the
   * same block facing elsewhere is a wrong block. A door hung sideways in a
   * wall swings its open panel across the doorway, and navigation, which
   * passes an open door from any side, walked into it for good.
   */
  readonly facing?: HorizontalFacing;
  /**
   * The upper or lower half of stairs, a slab (its `type`) or a trapdoor, set by where the side face is clicked; `double`
   * is a slab's two halves in one cell, which no click makes.
   */
  readonly half?: CellHalf;
  /** The axis of a log or pillar, set by the face it is placed against. */
  readonly axis?: BlockAxis;
  /** The side a door's hinges are on, seen facing the way it faces (the registry's `hinge` state). */
  readonly hinge?: DoorHinge;
  /** Whether a door, trapdoor or gate stands open; the bot uses it by hand once placed. */
  readonly open?: boolean;
}

/** What one cell of the structure is, as of the last look at the world. */
export type BuildCellState =
  | { readonly kind: "correct" }
  /** Empty enough, something solid beside it, its block carried, and safe to fill. */
  | { readonly kind: "placeable"; readonly support: WorldBlock; readonly face: Vec3 }
  /** Holds its block in every asked state but open or closed: a use by hand gives it. */
  | { readonly kind: "usable" }
  /** Holds another block, and the request allows digging it out; a cell asked to be air always does. */
  | { readonly kind: "diggable"; readonly holds: string }
  /** Holds another block, and the request leaves such cells alone. */
  | { readonly kind: "blocked"; readonly holds: string }
  /** Not loaded, so nothing is known until the bot is nearer. */
  | { readonly kind: "unloaded" }
  /** Nothing solid on any side to place against. */
  | { readonly kind: "unsupported" }
  | { readonly kind: "not_carried" }
  /** Filling it would leave the bot's feet with no way out. */
  | { readonly kind: "would_enclose" }
  /** The bot's own feet or head. */
  | { readonly kind: "occupied" }
  /** A failed placement, dig or route whose refusal still applies. */
  | { readonly kind: "refused"; readonly reason: string; readonly cause: RefusalCause };

/** The states of a cell that still asks for a block of its own from the bot (not given up, not one only digging serves). */
export const OWED_KINDS: ReadonlySet<BuildCellState["kind"]> = new Set(["placeable", "usable", "unsupported", "not_carried", "would_enclose", "occupied"]);

/** The states of a cell the build goes to: workable now, or not loaded yet, which becomes one of these once the bot is near. */
export const TARGET_KINDS: ReadonlySet<BuildCellState["kind"]> = new Set(["placeable", "usable", "diggable", "unloaded"]);

/**
 * Whether placing against this face (pointing from the support into the cell) can give the cell its asked states
 * (ADR-013): an axis comes from the face's own axis; a top half never rests on the block below, a bottom half never
 * hangs from the block above, and a side face takes either half from where it is clicked; a double slab takes every
 * face into its cell, its first half and the merge of its second alike (contract check `slab-merge`); a hinge comes from the point
 * clicked on the top of the block below, so no other face gives it (the caller drops a hinge its block cannot have:
 * `withoutForeignHinge`). A block that clings
 * (`clings`, a ladder: `clingsBehindFacing`) is placed against the face behind its facing only, the face that points
 * the way it faces: the server refuses its click on any other.
 */
export function faceFits(face: { readonly x: number; readonly y: number; readonly z: number }, cell: Pick<BuildCell, "facing" | "half" | "axis" | "hinge">, clings = false): boolean {
  if (clings && cell.facing !== undefined) {
    const way = facingVector(cell.facing);
    if (face.x !== way.x || face.y !== way.y || face.z !== way.z) return false;
  }
  if (cell.axis !== undefined && (cell.axis === "x" ? face.x : cell.axis === "y" ? face.y : face.z) === 0) return false;
  if (cell.half === "top" && face.y > 0) return false;
  if (cell.half === "bottom" && face.y < 0) return false;
  if (cell.hinge !== undefined && face.y <= 0) return false;
  return true;
}

/** The states a block has, in the cell's terms: a slab's `type` is its half; a boolean state may read as text. */
function statesOf(block: WorldBlock): {
  readonly facing: unknown;
  readonly half: unknown;
  readonly axis: unknown;
  readonly hinge: unknown;
  readonly open: boolean | undefined;
} {
  const properties = block.getProperties() as Readonly<Record<string, unknown>>;
  const open = properties.open;
  return {
    facing: properties.facing,
    half: properties.half ?? properties.type,
    axis: properties.axis,
    hinge: properties.hinge,
    open: open === undefined ? undefined : open === true || open === "true",
  };
}

/**
 * Whether `block` is what `cell` asks for: its block, in every state the cell asks (ADR-013), any other state free. A
 * state the block has no property for cannot differ (planks asked an `axis`: the cell never counted as right, house
 * templates Task 7b); the same block name has the same properties, so an absent one is the block kind's, not a wrong state.
 */
export function holdsCell(block: WorldBlock, cell: BuildCell): boolean {
  if (block.name !== cell.blockName) return false;
  if (
    cell.facing === undefined && cell.half === undefined && cell.axis === undefined &&
    cell.hinge === undefined && cell.open === undefined
  ) return true;
  const states = statesOf(block);
  return (cell.facing === undefined || states.facing === undefined || states.facing === cell.facing) &&
    (cell.half === undefined || states.half === undefined || states.half === cell.half) &&
    (cell.axis === undefined || states.axis === undefined || states.axis === cell.axis) &&
    (cell.hinge === undefined || states.hinge === undefined || states.hinge === cell.hinge) &&
    (cell.open === undefined || states.open === undefined || states.open === cell.open);
}

/** A block for the audit: its name, and the states the cell asks about, as they are. */
export function described(block: WorldBlock, cell: BuildCell): string {
  const states = statesOf(block);
  const shown = [
    cell.facing !== undefined && typeof states.facing === "string" ? `facing ${states.facing}` : null,
    cell.half !== undefined && typeof states.half === "string" ? states.half : null,
    cell.axis !== undefined && typeof states.axis === "string" ? `along ${states.axis}` : null,
    cell.hinge !== undefined && typeof states.hinge === "string" ? `hinge ${states.hinge}` : null,
    cell.open !== undefined && states.open !== undefined ? (states.open ? "open" : "closed") : null,
  ].filter((part): part is string => part !== null);
  return [block.name, ...shown].join(" ");
}
