/**
 * MCP schemas, input/output types, constants, and error outcome reporting for collect-block.
 */
import type { Vec3 } from "vec3";
import { z } from "zod";
import type { BlockColour } from "@aibengineering/minecraft-block-highlighter";
import { actionOutputSchema, actionResultSchema, type ActionOutput } from "../action.js";
import { asVec3, type Position3 } from "../../utils/index.js";
import { isLiquid } from "../../world/block-classification.js";
import { BOLDNESS, CAUTION_CURVE_VERSION } from "../../world/risk-score.js";
import { sealWallWords } from "../../navigation/processes/mining/sealed-group.js";

// ── Constants ─────────────────────────────────────────────────────────────────────────────

export const COLLECT_BLOCK = "collect_block" as const;
export const COLLECT_BLOCK_DESCRIPTION =
  "Collect matching blocks by searching loaded columns, reaching, digging, and settling one target at a time. " +
  "Without x/y/z it mines the closest matching blocks it can reach, wherever they are, including blocks the bot placed itself; " +
  "max_distance keeps the whole run within that many blocks (horizontally) of where it started: no farther target and no exploring, and with none left in range it stops naming the nearest farther one seen. " +
  "reposition with navigate first if you want blocks from a particular area. " +
  "The best carried tool for each block is equipped automatically, so equip is not needed first. " +
  "A run that breaks and picks up nothing for 3 600 world ticks (180 s at 20 tps) stops with what it got and says how far it walked meanwhile. " +
  "By default a required tool-tier loss stops with partial progress; on_tool_loss=continue keeps mining with the remaining tool. " +
  "The response lists every cell broken and its distance from where the run started, and names a tool that broke during the run (collected.toolLost) with what was left of its class at the moment of that loss (remaining: the carried item then, or null when none was carried; later breaks in the same call are not reflected). " +
  "Water beside or above a target is harmless; lava is closed with a carried block before the break, so collecting obsidian means carrying cobblestone, and a target that cannot be taken says why in numbers. " +
  "Obsidian is the one block the bot makes rather than finds: ask for it while carrying a water bucket and, with no obsidian loaded, the process walks to lava, pours, scoops the water back, and mines what formed. " +
  "Name the block to break, not the item wanted, as an exact block name or a block tag such as logs (every natural log); a name that is no block and no tag fails at once and lists the blocks that drop the item. Cobblestone and cobbled_deepslate are the no-silk-touch drops of stone and deepslate, which are almost everywhere underground, while naturally placed cobblestone is structure-bound and most often the walls of a dungeon around a spawner. " +
  "For general collection tasks, prefer count greater than 1 without an exact x/y/z target; use exact coordinates only when that specific block matters. " +
  "With exact coordinates, omit count or set it to 1; larger counts are rejected.";
export const MAX_COLLECT_BLOCKS = 32;
/** The most `max_breaks` may ask for. */
export const MAX_COLLECT_BREAKS = 4096;
/** The largest `max_distance`: a few loaded view distances. */
export const MAX_COLLECT_DISTANCE = 1024;
/**
 * How many blocks past the request may be broken before the run gives up.
 *
 * Drops are no longer predicted, so losing one to lava, a fluid, or a fall is
 * an ordinary outcome rather than a defect — the run simply mines another. The
 * allowance covers a hazardous seam without licensing an unbounded dig.
 */
export const MAX_EXTRA_BREAKS = 4;
/**
 * How long a run may go without breaking a matching block or gaining an item
 * before it settles with what it got. A walk to the next stand of trees fits
 * well inside it; the circling it ends (observed live 2026-10-02) lasted 15 to
 * 27 minutes.
 */
export const COLLECT_STALL_TICKS = 3_600;

export const HIGHLIGHT_COLOURS = {
  candidate: "#ffaa0d",
  accepted: "#33ff61",
  rejected: "#ff2914",
  approach: "#1f8cff",
  dig: "#ff381a",
  drop: "#38ff59",
} as const satisfies Record<string, BlockColour>;

// ── Reported outcomes ─────────────────────────────────────────────────────────────────────

export function cellLabel(position: Position3): string {
  return `${position.x},${position.y},${position.z}`;
}

export function decimal(value: number): number {
  return Number(value.toFixed(1));
}

/** The same-need sentence both the runtime's reports and the brain's details print; `recipeNote` is " (item)" or "" */
export function sameNeedClause(sameNeed: NonNullable<CollectCaves["sameNeed"]>, recipeNote = ""): string {
  return `took ${sameNeed.took.join(", ")} for the same need as ${sameNeed.asked}${recipeNote}; every asked-kind candidate was in a cave when alternatives joined. Replan with the carried items.`;
}

/**
 * The nearest loaded match beyond `max_distance`. `situation` (absent: open) says when it lies under water or roofed
 * over; then `open` is the nearest beyond the range that does not (null: none of the `capped ? 256 : all` scanned),
 * so the model learns where the nearest is and what the nearest usable one is.
 */
export interface NearestBeyondRange {
  readonly position: Position3;
  readonly distance: number;
  readonly situation?: "open" | "under_water" | "roofed";
  readonly open?: { readonly position: Position3; readonly distance: number } | null;
  /** The scan stopped at its limit of 256: more matches may be loaded than it looked at. */
  readonly capped?: boolean;
}

function nearestBeyondRangeWords(nearest: NearestBeyondRange): string {
  const where = `the nearest loaded one is at ${cellLabel(nearest.position)}, ${nearest.distance} blocks from the start`;
  if (nearest.situation === undefined || nearest.situation === "open") return `${where}.`;
  const how = nearest.situation === "under_water" ? "under water" : "roofed over";
  if (nearest.open) return `${where} (${how}); the nearest not under water or roofed over is at ${cellLabel(nearest.open.position)}, ${nearest.open.distance} blocks.`;
  return `${where} (${how}); none ${nearest.capped ? "of the nearest 256 loaded" : "loaded"} is in the open.`;
}

/** The items a capacity refusal was about: named when few, counted when the selector matched many. */
function describeItems(itemNames: readonly string[]): string {
  const names = [...new Set(itemNames)].sort();
  if (names.length > 3) return `any of the ${names.length} matching items`;
  return names.join(" or ") || "a matching item";
}

export const outcomes = {
  coordinatesTogether: "x, y, and z must be provided together.",
  exactTargetCount: "Exact coordinates select one block. Omit count or set it to 1. To collect multiple blocks, omit x, y, and z.",
  /** The selector is no block and no block tag; what follows names the next ask: droppers, a recipe, or close names. */
  unknownBlock: (
    selector: string,
    alternatives: { readonly droppers: readonly string[]; readonly madeByRecipe: boolean; readonly closest: readonly string[] },
  ) =>
    `[COLLECT_UNKNOWN_BLOCK] Minecraft has no block or block tag named ${selector}. ` +
    (alternatives.droppers.length > 0
      ? `Blocks that drop it: ${alternatives.droppers.join(", ")}. Name one of them as block_name.`
      : alternatives.madeByRecipe
        ? "No block drops it: craft it or smelt it (view_crafting_requirements, view_smelting_recipes)."
        : alternatives.closest.length > 0
          ? `Closest names: ${alternatives.closest.join(", ")}. Name one of them as block_name.`
          : "Name an exact block name or a block tag as block_name."),
  unknownDrop: (selector: string, drop: string, drops: readonly string[], silkTouch = false) =>
    `[COLLECT_UNKNOWN_DROP] ${selector} never drops ${drop}${silkTouch ? " with the silk touch tool you carry" : ""}: it drops ${drops.join(", ") || "nothing"}. Choose another drop or tool.`,
  notMineable: (blockName: string) => `${blockName} is not a mineable block.`,
  invalidTarget: "block_name must identify a block after the optional minecraft: prefix.",
  targetMismatch: (position: Position3, observedName: string, selector: string) =>
    `[COLLECT_TARGET_MISMATCH] The requested cell at ${cellLabel(position)} is ${observedName}, not ${selector}.`,
  targetsUnreachable: (selector: string, reason: string) =>
    `[NO_REACHABLE_MATCHING_TARGETS] Every loaded ${selector} block was found but none could be reached. Last routing stop: ${reason}`,
  /** Why a searched block is passed over: an others' claim; the owner stays inside JSON quotes (sign text is untrusted). */
  insideClaim: (owner: string) => `inside a place claimed by a sign (${JSON.stringify(owner)})`,
  /** Appended to a failed search that passed claimed blocks over: the model's way past them. */
  claimsPassedOver: "; set ignore_claims: true to take them anyway, or look elsewhere",
  targetsUnderWater: (selector: string, summary: string) =>
    `[TARGETS_UNDER_WATER] Every ${selector} block found lies in water and none can be drained first from dry ground with the blocks you carry, so none was walked to: ${summary}.`,
  targetsSealed: (selector: string, seal: { readonly blocks: readonly { readonly name: string; readonly cause: string }[]; readonly toolClass: string | null }, attempted: boolean, reason: string | null) => {
    // With no tool class the seal needs no tool: the next step is to collect the block somewhere else.
    const next = seal.toolClass === null ? ` Collect ${selector} somewhere else.` : "";
    return `[NO_REACHABLE_MATCHING_TARGETS] ${attempted && reason ? `${reason}; ` : ""}Every loaded ${selector} block found is walled in by ${sealWallWords(seal)}${attempted ? "." : ": none was walked to."}${next}`;
  },
  /** The route guard's refusal: what its counted searches most often could not harvest, and how far the bot walked. */
  routingRefused: (
    selector: string,
    blocks: readonly { readonly name: string; readonly toolClass: string | null; readonly tools: readonly string[]; readonly faceCount: number }[],
    { unproductiveSearches, walked }: { readonly unproductiveSearches: number; readonly walked: number },
  ) => {
    const most = [...blocks].sort((a, b) => b.faceCount - a.faceCount)[0]!;
    const needs = most.toolClass !== null ? ` (needs a ${most.toolClass})` : most.tools.length > 0 ? ` (harvested by ${most.tools.join(", ")})` : "";
    const searches = `${unproductiveSearches} route search${unproductiveSearches === 1 ? "" : "es"} in a row`;
    return `[NO_REACHABLE_MATCHING_TARGETS] ${searches} got no nearer a loaded ${selector} block, with nothing broken, gained or reached; ` +
      `the digs they refused most are ${most.name}, which no carried tool can harvest${needs}. The bot walked ${walked} blocks. ` +
      `Carry a tool that harvests ${most.name} and collect again, or collect ${selector} somewhere else.`;
  },
  /**
   * The play-safe cave refusal (plan 2026-12-11-l5-cave-draw D6): facts and what helps, never an order. `also` is the old
   * stop reason when the route ended unreachable, so the brain still reads what the run found.
   */
  caveTargetsTooFar: (selector: string, count: number, nearest: number, exposure: number, radius: number, also: string | null) =>
    `[CAVE_TARGETS_TOO_FAR] The ${selector} blocks left within reach are in caves: ${count} of them, the nearest ${decimal(nearest)} blocks away. ` +
    `With gear exposure ${exposure}, this call's cave draw (play safe) takes cave blocks only within ${decimal(radius)} blocks. ` +
    `Better armour or weapon widens that; exploring may find ${selector} in the open; a new call draws again.` +
    (also === null ? "" : ` Also: ${also}`),
  noLoadedTargets: (selector: string) => `[NO_LOADED_MATCHING_TARGETS] Observed 0 loaded ${selector} blocks.`,
  noTargetInRange: (selector: string, range: number, nearest: NearestBeyondRange | null) =>
    `[NO_TARGET_IN_RANGE] No ${selector} block left within ${range} blocks of where the run started; ` +
    (nearest === null ? "none is loaded farther either." : nearestBeyondRangeWords(nearest)),
  unmineable: (blockName: string, position: Position3, reason: string) =>
    `[TARGET_UNMINEABLE] ${blockName} at ${cellLabel(position)} cannot be broken: ${reason}.`,
  dropAttemptsExhausted: (mined: number, collected: number, requested: number) =>
    `[DROP_RECOVERY_EXHAUSTED] Mined ${mined} blocks and collected ${collected} of the ${requested} requested; the rest were mined but never recovered, so collection stopped instead of mining indefinitely.`,
  inventoryFull: (totalSlots: number, itemNames: readonly string[]) =>
    `[INVENTORY_FULL] All ${totalSlots} inventory slots are occupied with no room in a stack of ${describeItems(itemNames)}; allow_full_inventory=false.`,
  incomplete: "[COLLECTION_INCOMPLETE] Collection stopped before the requested inventory gain was observed.",
  stalled: (seconds: number, ticks: number | null, walked: number, fromStart: number) =>
    `[COLLECTION_STALLED] Nothing was broken or picked up for ${seconds} s and ${ticks ?? "unknown"} world ticks (walked ${walked} blocks meanwhile, now ${fromStart} blocks from the start).`,
  progress: (reason: string, gained: number, requested: number, blocksBroken: number) =>
    `${reason} Broke ${blocksBroken} matching block${blocksBroken === 1 ? "" : "s"}; inventory gained ${gained}/${requested} requested items.`,
} as const;

// ── Action contract & schemas ─────────────────────────────────────────────────────────────

const collectBlockSelectorSchema = z
  .string()
  .trim()
  .min(1)
  .transform((blockName, context) => {
    const selector = blockName.toLowerCase().replace(/^minecraft:/, "");
    if (!selector) {
      context.addIssue({ code: "custom", message: outcomes.invalidTarget });
      return z.NEVER;
    }
    if (isLiquid({ name: selector })) {
      context.addIssue({ code: "custom", message: outcomes.notMineable(blockName) });
      return z.NEVER;
    }
    return selector;
  })
  .describe("Exact Minecraft block name, or a block tag such as logs (every natural log).");

/** External MCP arguments. */
export const collectBlockInputSchema = z
  .strictObject({
    block_name: collectBlockSelectorSchema,
    drop: z.string().regex(/^[a-z0-9_]+$/u, "a Minecraft item id such as flint").optional()
      .describe("The item to count when it is not the block's usual drop (flint from gravel): count is then a count of it, and the break budget comes from its drop chance."),
    count: z.number().int().min(1).max(MAX_COLLECT_BLOCKS).default(1)
      .describe("Number of item drops to collect. With exact x/y/z coordinates, omit count or set it to 1."),
    x: z.number().int().optional().describe("Exact target block x; provide x, y, and z together."),
    y: z.number().int().optional().describe("Exact target block y; provide x, y, and z together."),
    z: z.number().int().optional().describe("Exact target block z; provide x, y, and z together."),
    scaffold: z
      .boolean()
      .default(true)
      .describe("Allow carried dirt, cobblestone, netherrack, or basalt to reach the target."),
    allow_full_inventory: z
      .boolean()
      .default(false)
      .describe(
        "Allow breaking even when no inventory space for the requested drops is observed; drops may remain in the world.",
      ),
    on_tool_loss: z.enum(["stop", "continue"]).default("stop")
      .describe("Stop with partial progress when the best required tool tier drops, or continue the same collection with the remaining tool."),
    max_distance: z.number().int().min(1).max(MAX_COLLECT_DISTANCE).optional()
      .describe("Keep the run within this many blocks (horizontal) of where it starts: farther blocks are never targeted and it does not explore. Omit for no bound."),
    max_breaks: z.number().int().min(1).max(MAX_COLLECT_BREAKS).optional()
      .describe("Break at most this many blocks, however rare the drop: the run then stops with what it gained. Omit to let the drop chance set the budget."),
    ignore_claims: z.boolean().default(false)
      .describe("Without x/y/z, blocks inside a place claimed by another's sign are passed over; set ignore_claims: true to take them anyway."),
    cave_caution: z.number().min(0).max(1).optional()
      .describe("Numeric cave caution (0 to 1) that ranks known cave targets against distance and weighs cave-only breaks. Not with cave_boldness."),
    cave_boldness: z.enum(BOLDNESS).optional()
      .describe("Draw one cave preference per invocation from persona and gear: cautious, steady or bold. A resume draws again. On a play-safe draw, cave blocks are taken only within a radius set by gear exposure; none within it, the call refuses with CAVE_TARGETS_TOO_FAR."),
    for_item: z.string().regex(/^[a-z0-9_]+$/u, "a Minecraft id such as oak_log").optional()
      .describe("The recipe result the same-need search serves, such as oak_log. Omit to consider all interchangeable recipes."),
    allow_same_need: z.boolean().default(true)
      .describe("While weighing caves, when every candidate of the asked kind is known to be in a cave, also search for blocks whose drops serve the same recipe need. Set false when the item itself is the goal."),
  })
  .superRefine((value, context) => {
    const coordinates = [value.x, value.y, value.z].filter((coordinate) => coordinate !== undefined).length;
    if (coordinates !== 0 && coordinates !== 3) {
      context.addIssue({ code: "custom", message: outcomes.coordinatesTogether });
    }
    if (coordinates === 3 && value.count !== 1) {
      context.addIssue({ code: "custom", path: ["count"], message: outcomes.exactTargetCount });
    }
    if (value.cave_caution !== undefined && value.cave_boldness !== undefined) {
      context.addIssue({ code: "custom", message: "Provide cave_caution or cave_boldness, not both." });
    }
  });

export interface CollectBlockRequest {
  selector: string;
  drop?: string;
  requested: number;
  exactTarget: Vec3 | null;
  scaffolding: boolean;
  allowFullInventory: boolean;
  onToolLoss: "stop" | "continue";
  /** Horizontal blocks from the run's start beyond which nothing is targeted, and no exploring; null: unbounded. */
  maxDistance: number | null;
  /** Most blocks the run may break, whatever the drop chance would allow; null: the budget of the drop chance. */
  maxBreaks: number | null;
  /** Take blocks inside others' sign claims too; false: a search passes them over (an exact target never is). */
  ignoreClaims: boolean;
  caveCaution?: number;
  caveBoldness?: (typeof BOLDNESS)[number];
  forItem?: string;
  allowSameNeed?: boolean;
  /**
   * Internal, never from the tool input: the bot's own protected regions do not refuse this collection. Only for
   * picking a temporary workstation back up, set down a moment ago inside a region of its own (live 2026-10-02: a
   * crafting table left in a zone she was leveling).
   */
  ignoreOwnRegions?: boolean;
}

export function parseCollectBlockRequest(input: unknown): CollectBlockRequest {
  const value = collectBlockInputSchema.parse(input ?? {});
  const exactTarget =
    value.x === undefined || value.y === undefined || value.z === undefined
      ? null
      : asVec3({ x: value.x, y: value.y, z: value.z });
  return {
    selector: value.block_name,
    ...(value.drop === undefined ? {} : { drop: value.drop }),
    requested: value.count,
    exactTarget,
    scaffolding: value.scaffold,
    allowFullInventory: value.allow_full_inventory,
    onToolLoss: value.on_tool_loss,
    maxDistance: value.max_distance ?? null,
    maxBreaks: value.max_breaks ?? null,
    ignoreClaims: value.ignore_claims,
    ...(value.cave_caution === undefined ? {} : { caveCaution: value.cave_caution }),
    ...(value.cave_boldness === undefined ? {} : { caveBoldness: value.cave_boldness }),
    ...(value.for_item === undefined ? {} : { forItem: value.for_item }),
    allowSameNeed: value.allow_same_need,
  };
}

/** A matching cell the run broke, and how far it was from where the run started. */
const brokenCellSchema = z.strictObject({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
  distanceFromStart: z.number().nonnegative(),
  cave: z.boolean().optional(),
});

const cellNearestSchema = z.strictObject({ x: z.number(), y: z.number(), z: z.number(), distance: z.number().nonnegative() });

const caveReceiptSchema = z.strictObject({
  mode: z.enum(["inherited", "numeric"]),
  boldness: z.enum(BOLDNESS).optional(),
  caution: z.number().min(0).max(1).optional(),
  exposure: z.number().min(0).max(1),
  effectiveCaution: z.number().min(0).max(1),
  risk: z.strictObject({
    curveVersion: z.literal(CAUTION_CURVE_VERSION),
    danger: z.number().nonnegative(),
    factor: z.number().min(0).max(1),
    chance: z.number().min(0).max(1),
    draw: z.number().min(0).lt(1),
    playSafe: z.boolean(),
  }).optional(),
  eligibleScans: z.number().int().nonnegative().optional(),
  appliedScans: z.number().int().nonnegative().optional(),
  weighed: z.boolean(),
  notWeighed: z.enum(["peaceful", "caution 0", "exact target", "unknown conditions", "chance draw", "night", "thunder"]).nullable(),
  brokeCave: z.number().int().nonnegative(),
  brokeOpen: z.number().int().nonnegative(),
  brokeUnknown: z.number().int().nonnegative(),
  openInReach: z.boolean(),
  caveInReach: z.boolean(),
  passedOverCave: z.number().int().nonnegative(),
  passedOverNearest: cellNearestSchema.nullable(),
  // Optional: receipts written before the play-safe radius (plan 2026-12-11-l5-cave-draw D7) have none of these.
  admitRadius: z.number().positive().optional(),
  refusedCave: z.number().int().nonnegative().optional(),
  refusedNearest: cellNearestSchema.nullable().optional(),
  refusedEnd: z.boolean().optional(),
});

const collectCavesSchema = caveReceiptSchema.extend({
  sameNeed: z.strictObject({ asked: z.string(), took: z.array(z.string()), forItem: z.string().nullable() }).nullable(),
  runs: z.array(caveReceiptSchema),
});

export type CollectCaves = z.output<typeof collectCavesSchema>;

const collectionEvidenceSchema = z.strictObject({
  requested: z.number().int().nonnegative(),
  gained: z.number().int().nonnegative(),
  gainedByItem: z.record(z.string(), z.number().int().nonnegative()),
  blocksBroken: z.number().int().nonnegative(),
  brokenAt: z.array(brokenCellSchema),
  /** Present only when the D2 route-progress guard ends this attempt; old receipts omit it. */
  routingRefusal: z.strictObject({
    unproductiveSearches: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
  }).nullable().optional(),
  caves: collectCavesSchema.optional(),
  /**
   * Broken blocks that should have dropped an item and showed no item entity within the mine process's wait, over the
   * whole request. A block whose loot table guarantees nothing with the tool used (leaves without shears, ore with a
   * too low tool tier) is not counted; a block the version has no loot table for is (`mining/expected-drop.ts`).
   * Absent in old results.
   */
  lostDrops: z.number().int().nonnegative().optional(),
  /** The tool (carried item and its class) that broke or wore down to a lower tier during the run; absent when none did. */
  toolLost: z.strictObject({ item: z.string(), class: z.string(), remaining: z.string().nullable() }).optional(),
});

export type BrokenCell = z.output<typeof brokenCellSchema>;

/** Complete physical result produced by the collection executor. */
export const collectBlockResultSchema = actionResultSchema({
  collected: collectionEvidenceSchema,
  sealed: z.strictObject({
    blocks: z.array(z.strictObject({ name: z.string(), cause: z.string(), toolClass: z.string().nullable(), tools: z.array(z.string()) })),
    toolClass: z.string().nullable(), tools: z.array(z.string()),
    /** The failure text says no carried tool can harvest the boundary; the brain reads this, never the words. */
    toolRefused: z.boolean().optional(),
  }).nullable().optional(),
});

/**
 * Layer 2 (Action Aggregate Result): The complete domain result of the whole action request.
 * Contains high-level outcome status ('succeeded' | 'partial' | 'failed'), exact item gains,
 * blocks broken, and deterministic failure reasons.
 */
export type CollectBlockResult = z.output<typeof collectBlockResultSchema>;

/** Stable runtime-output schema available without constructing a bot-bound action. */
export const collectBlockOutputSchema = actionOutputSchema(
  COLLECT_BLOCK,
  collectBlockResultSchema,
);

/**
 * Layer 2 Typed Action Output: Associates the action name tag with its typed result.
 */
export type CollectBlockOutput = ActionOutput<typeof COLLECT_BLOCK, CollectBlockResult>;
