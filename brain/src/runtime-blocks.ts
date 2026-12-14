// The block game data a `view_blocks` reply carries (BlockKind, the tool class) and the parse that reads it; runtime-client.ts re-exports both.
import { z } from "zod";

/** The tool class a block is mined with (game data), null when no tool helps. */
export type ToolClass = "pickaxe" | "shovel" | "axe" | "hoe";

/**
 * Game data for one block name: the tool class it is mined with, whether it is solid ground, and the tools without
 * which it drops nothing (cheapest tier first; null when a bare hand will do).
 */
export interface BlockKind {
  readonly tool: ToolClass | null;
  readonly solid: boolean;
  /** Whether the block fills its whole cell (dirt, planks), unlike stairs, slabs, panes or doors; from the runtime's geometry. */
  readonly fullCube?: boolean;
  /** Whether the block falls when nothing holds it up (sand, gravel); from the runtime's traits. Optional: an older runtime omits it. */
  readonly falls?: boolean;
  readonly harvest: readonly string[] | null;
  /** The game's block tags it belongs to (`logs`, `crops`...); a `blockKinds` lookup and a box read (`blocksIn`) report them. */
  readonly tags?: readonly string[];
  /** The registry's break hardness; null when the block cannot be dug. Optional: an older runtime omits it. */
  readonly hardness?: number | null;
  /** Whether the block holds a fluid in its default state (water, lava, a water plant, a waterlogged state). Optional: an older runtime omits it. */
  readonly fluid?: boolean;
  /** The light the block gives, from game data (a torch 14); an older runtime omits it: 0. */
  readonly emitLight?: number;
  /** False for the fallback kind of a name the registry does not know (an unloaded cell). Only a box read (`blocksIn`) reports it. */
  readonly known?: boolean;
}

export const blockKindSchema = z.object({
  tool: z.enum(["pickaxe", "shovel", "axe", "hoe"]).nullable(),
  solid: z.boolean(),
  full_cube: z.boolean().optional(),
  falls: z.boolean().optional(),
  harvest: z.array(z.string()).nullable().default(null),
  tags: z.array(z.string()).optional(),
  hardness: z.number().nullable().optional(),
  fluid: z.boolean().optional(),
  emit_light: z.number().int().min(0).max(15).optional(),
  known: z.boolean().optional(),
}).transform(({ full_cube, emit_light, ...kind }) => ({
  ...kind,
  ...(full_cube !== undefined && { fullCube: full_cube }),
  ...(emit_light !== undefined && { emitLight: emit_light }),
}));
