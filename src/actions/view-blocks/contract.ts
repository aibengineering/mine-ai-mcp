import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { actionResultSchema, type ActionOutput } from "../action.js";
import { registryNameSchema } from "../registry-name.js";

export const VIEW_BLOCKS = "view_blocks" as const;

export const VIEW_BLOCKS_DESCRIPTION =
  "View blocks without moving. find lists, for each named block kind, the nearest ones across every loaded chunk with their distance and what is above and below. " +
  "box reads every cell of a small box around a point as one grid per layer. cells reads exact cells. " +
  "kinds gives named blocks' game data: the tool class that mines them fast, the tools without which they drop nothing, and the game's block tags they belong to (logs, crops...). " +
  "Each reports the block name and whether it is solid, open, or liquid, and a liquid's source or flowing level; a cell read by cells or find that holds water (a water plant or a waterlogged block too) says so, and a found block under water or roofed over says so. " +
  "Use it to locate obsidian, water, lava, ore, or chests before acting, and to see what is under and around the bot or a target.";

/**
 * How many find hits are listed per name. Twelve covers a portal's worth of
 * obsidian or every chest at a base in one read; the count found is reported
 * whatever the limit, and a caller can raise it to sixty-four, past which a
 * list stops being readable. Per name, because a world holds tens of thousands
 * of lava blocks and a handful of obsidian, and one nearest-first list would
 * be all lava.
 */
export const DEFAULT_FIND_LIMIT = 12;
export const MAX_FIND_LIMIT = 64;
/**
 * The most matches a find counts per name; past it the count reads "at least".
 * Counting every stone of the loaded world kept millions of positions and
 * sorted them on the event loop: live 2026-10-03 the runtime stalled past its
 * 5 s heartbeat and was stopped. The scan is nearest first, so a capped count
 * stops early for common blocks and still covers every loaded chunk for rare ones.
 */
export const FIND_COUNT_CAP = 1000;
/** How many kinds one find may name; more than a handful is a query, not a look. */
export const MAX_FIND_NAMES = 8;
/**
 * A box is drawn as one grid per layer, so its size is bounded by what reads
 * as a picture: nine across at most, and seven layers at most, 567 cells.
 */
export const MAX_BOX_HALF_WIDTH = 4;
export const MAX_BOX_HALF_HEIGHT = 3;
/** Exact cells are the bot's own choice; thirty-two is a whole small structure. */
export const MAX_CELLS = 32;
/** Block names one kinds read may name: a whole bill of materials. */
export const MAX_KIND_NAMES = 32;

const coordinate = (axis: string) => z.number().int().safe().describe(`Absolute ${axis} coordinate.`);

export const findRequestSchema = z.strictObject({
  block_names: z
    .array(registryNameSchema)
    .min(1)
    .max(MAX_FIND_NAMES)
    .describe(
      "Block registry names to look for, such as obsidian or chest, or a block tag such as logs (every natural log); an ore name also matches its deepslate twin.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_FIND_LIMIT)
    .default(DEFAULT_FIND_LIMIT)
    .describe("How many of the nearest hits to list per name; the count found is always reported, up to 1000."),
});

export const boxRequestSchema = z.strictObject({
  x: coordinate("X"),
  y: coordinate("Y"),
  z: coordinate("Z"),
  half_width: z
    .number()
    .int()
    .min(1)
    .max(MAX_BOX_HALF_WIDTH)
    .default(2)
    .describe("Blocks either side of the centre along x and z."),
  half_height: z
    .number()
    .int()
    .min(0)
    .max(MAX_BOX_HALF_HEIGHT)
    .default(1)
    .describe("Layers above and below the centre."),
});

export const cellRequestSchema = z.strictObject({ x: coordinate("X"), y: coordinate("Y"), z: coordinate("Z") });

export const viewBlocksInputSchema = z.strictObject({
  find: findRequestSchema.optional().describe("The nearest blocks of these kinds, anywhere loaded."),
  box: boxRequestSchema.optional().describe("Every cell of a box around a point, drawn layer by layer."),
  cells: z.array(cellRequestSchema).min(1).max(MAX_CELLS).optional().describe("Exact cells to read."),
  kinds: z
    .array(registryNameSchema)
    .min(1)
    .max(MAX_KIND_NAMES)
    .optional()
    .describe("Block names to describe from game data (tool class, solidity, harvest tools, block tags); reads no world cell."),
});

export type ViewBlocksInput = z.input<typeof viewBlocksInputSchema>;

export interface ViewBlocksRequest {
  readonly find: { readonly blockNames: readonly string[]; readonly limit: number } | null;
  readonly box: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly halfWidth: number;
    readonly halfHeight: number;
  } | null;
  readonly cells: readonly { readonly x: number; readonly y: number; readonly z: number }[];
  readonly kinds?: readonly string[];
}

export function parseViewBlocksRequest(raw: unknown): ViewBlocksRequest {
  const value = viewBlocksInputSchema.parse(raw ?? {});
  if (!value.find && !value.box && !value.cells && !value.kinds) throw new Error("A view needs find, box, cells, or kinds.");
  return {
    find: value.find ? { blockNames: [...new Set(value.find.block_names)], limit: value.find.limit } : null,
    box: value.box
      ? {
          x: value.box.x,
          y: value.box.y,
          z: value.box.z,
          halfWidth: value.box.half_width,
          halfHeight: value.box.half_height,
        }
      : null,
    cells: value.cells ?? [],
    kinds: [...new Set(value.kinds ?? [])],
  };
}

/** Whether a cell can be walked through, stood on, or swum in. */
export const BLOCK_SHAPES = ["solid", "open", "liquid"] as const;

export const observedBlockSchema = z.strictObject({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
  name: z.string(),
  shape: z.enum(BLOCK_SHAPES),
  /** A liquid's level: 0 is a source, higher is flowing and thinner. */
  level: z.number().int().nonnegative().optional(),
  waterlogged: z.boolean().optional(),
  /**
   * Present (true) when the cell holds water: liquid water, a water plant such as kelp or seagrass, or a waterlogged block
   * (navigation's `cellHoldsWater`, read per cell). Absent when it does not or the cell is not loaded, so a dry answer is unchanged.
   */
  holds_water: z.literal(true).optional(),
});

/**
 * What lies over a found block when it is not simply open: `under_water` (its own cell, or the first cell over the stack
 * of the same blocks, holds water) or `roofed` (a solid block that is no tree part covers the column); absent when open
 * (`situationReader`, `src/world/target-situation.ts`).
 */
export const FOUND_SITUATIONS = ["under_water", "roofed"] as const;

export const foundBlockSchema = observedBlockSchema.extend({
  distance: z.number().nonnegative(),
  above: z.string(),
  below: z.string(),
  situation: z.enum(FOUND_SITUATIONS).optional(),
});

/**
 * Game data for one block name: the tool class it is mined with (its `mineable/<tool>` material, null when none
 * helps), whether it is solid (a full collision box, unlike air, water, grass or flowers), and the tools without which
 * it drops nothing (`harvest`, cheapest tier first; null when a bare hand will do).
 */
export const blockKindSchema = z.strictObject({
  tool: z.enum(["pickaxe", "shovel", "axe", "hoe"]).nullable(),
  solid: z.boolean(),
  /** Whether the block fills its whole cell (dirt, planks), unlike stairs, slabs, panes or doors; from the runtime's own geometry. */
  full_cube: z.boolean(),
  /** Whether the block falls when nothing holds it up (sand, gravel), from the runtime's own traits (`traits.falling`). */
  falls: z.boolean(),
  harvest: z.array(z.string()).nullable(),
  /** The registry's `hardness`, a unitless number (dirt 0.5, obsidian 50; the break time also depends on the tool, unmeasured); null when the block cannot be dug (`diggable` false, hardness below 0 or missing). */
  hardness: z.number().nonnegative().nullable(),
  /** Whether the block holds a fluid in its default state: water, lava, a water plant or a waterlogged state (navigation's `holdsWater` plus `isLiquid`). */
  fluid: z.boolean(),
  /** The light the block gives (game data: a torch 14, glowstone 15, stone 0); 0 for a block that gives none. */
  emit_light: z.number().int().min(0).max(15),
});

/**
 * A named block's game data, as a `kinds` read reports it: its {@link blockKindSchema} and the game's block tags it
 * belongs to (`logs`, `mineable/axe`, `crops`; from the server jar's data, sorted; empty when none ships for the version).
 */
export const namedBlockKindSchema = blockKindSchema.extend({
  tags: z.array(z.string()),
});

/**
 * A box's game data for one block name: the {@link namedBlockKindSchema} and whether the registry knows the name
 * (false for the fallback kind of a cell the bot has not loaded, `"unloaded"`).
 */
export const boxBlockKindSchema = namedBlockKindSchema.extend({
  known: z.boolean(),
});

export const viewBlocksReportSchema = z.strictObject({
  dimension: z.string(),
  feet: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }),
  /** Loaded chunk columns, which is the extent a find covers. */
  loadedChunks: z.number().int().nonnegative(),
  /** One entry per name asked for, in the order asked. */
  find: z
    .array(
      z.strictObject({
        name: z.string(),
        /** Matching blocks loaded, before the limit, counted up to {@link FIND_COUNT_CAP}. */
        found: z.number().int().nonnegative(),
        /** More than `found` are loaded: the count stopped at its cap. */
        more: z.boolean(),
        listed: z.array(foundBlockSchema),
      }),
    )
    .nullable(),
  box: z
    .strictObject({
      center: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }),
      halfWidth: z.number().int(),
      halfHeight: z.number().int(),
      /** One row per z, one entry per x, top layer first. */
      layers: z.array(
        z.strictObject({
          y: z.number().int(),
          rows: z.array(z.strictObject({ z: z.number().int(), blocks: z.array(z.string()) })),
        }),
      ),
      /** Game data for each block name in the box. */
      kinds: z.record(z.string(), boxBlockKindSchema),
    })
    .nullable(),
  cells: z.array(observedBlockSchema),
  /** Game data for each name asked for in `kinds`; absent when none was asked for. */
  kinds: z.record(z.string(), namedBlockKindSchema).optional(),
});

export type ObservedBlock = z.output<typeof observedBlockSchema>;
export type FoundBlock = z.output<typeof foundBlockSchema>;
export type BlockKind = z.output<typeof blockKindSchema>;
export type NamedBlockKind = z.output<typeof namedBlockKindSchema>;
export type BoxBlockKind = z.output<typeof boxBlockKindSchema>;
export type ViewBlocksReport = z.output<typeof viewBlocksReportSchema>;

export const viewBlocksResultSchema = actionResultSchema({ blocks: viewBlocksReportSchema });
export type ViewBlocksResult = z.output<typeof viewBlocksResultSchema>;
export type ViewBlocksOutput = ActionOutput<typeof VIEW_BLOCKS, ViewBlocksResult>;

export const viewBlocksAnnotations = {
  openWorldHint: false,
} satisfies ToolAnnotations;

export const viewBlocksOutcomes = {
  unknownBlock: (blockName: string) => `[VIEW_UNKNOWN_BLOCK] Minecraft has no block named ${blockName}.`,
} as const;
