/** MCP contract and factual outcomes for one absolute navigation request. */
import { z } from "zod";
import { actionResultSchema, type ActionOutput } from "../action.js";

export const NAVIGATE = "navigate" as const;
export const NAVIGATE_DESCRIPTION =
  "Navigate to one absolute block position using standard Pathfinder movements. Omit y for an unambiguous outdoor ground column; roofs, foliage, or multiple floors require an explicit y. A given y must be a cell the bot can stand in or loaded open water with sufficient air and a clear ascent to the surface; a mid-air y is refused unless build is true, in which case the bot scaffolds up to it on purpose. Active portal cells require enter_nether_portal or enter_end_portal. Underwater descent is slow, limiting how deep the bot can dive before needing air. Pathfinder may dig obstructions unless dig is false and place carried blocks from the survival policy's scaffold list unless scaffold is false. Disable both to preserve existing blocks along the route. Planned water-bucket drops up to 80 blocks are controlled separately by navigation.bucket_drops in the survival policy and require automatic water recovery before continuing.";

export const navigateInputSchema = z
  .strictObject({
    x: z.number().int().describe("Absolute target block X coordinate."),
    y: z
      .number()
      .int()
      .optional()
      .describe(
        "Absolute target feet-block Y coordinate. Omit it only for unambiguous outdoor ground. Roofs, foliage, and multiple floors require y to choose a known floor, ledge, or tunnel.",
      ),
    z: z.number().int().describe("Absolute target block Z coordinate."),
    near_y: z
      .number()
      .int()
      .optional()
      .describe(
        "With y omitted: when the column has several standable heights (trees over the ground, caves under it), go to the one nearest this height, usually the bot's own feet, instead of refusing the target (with open_floor, among the open floors only).",
      ),
    open_floor: z
      .boolean()
      .default(false)
      .describe(
        "With y omitted and near_y given, in the overworld: a floor inside a cave is set aside, so the walk ends on the open ground of the column (outside, or in a house) and never on a cave floor under it; near_y then chooses only among the open floors. A column whose floors are all caves keeps the one nearest near_y. A column under the sea walks to the nearest land that has an open floor. Arrival also needs a cell that is not inside a cave, the destination itself excepted. Inside a protected region, a walk with range 1 to a column whose cell at near_y is a filled block under a room (a chest, a bed) ends beside that block on its floor, never in a doorway.",
      ),
    range: z
      .number()
      .nonnegative()
      .default(1)
      .describe("Euclidean distance between Pathfinder block nodes that counts as reached. Defaults to 1 block."),
    dig: z
      .boolean()
      .default(true)
      .describe(
        "Allow blocks to be broken for the route. False forbids excavation; doors and gates can still be opened and restored after passage.",
      ),
    scaffold: z
      .boolean()
      .default(true)
      .describe(
        "Allow carried blocks from the survival policy's scaffold list to be placed for the route. False keeps the bot on existing terrain or in water.",
      ),
    build: z
      .boolean()
      .default(false)
      .describe(
        "Accept a target with nothing to stand on and scaffold up to it deliberately, for example to build a lookout or reach a floating structure. Off by default because a mid-air y usually means the surface height was guessed; the bot can dig its way back down a pillar it built.",
      ),
  });

export interface NavigateRequest {
  readonly x: number;
  /** Null asks for the ground at x,z at any height. */
  readonly y: number | null;
  readonly z: number;
  /** With `y` null: the floor nearest this height is taken when the column has several. */
  readonly nearY?: number | null;
  /** With `y` null and `nearY`: a cave floor of an ambiguous column is set aside (overworld only), see {@link navigateInputSchema}. */
  readonly openFloor: boolean;
  readonly range: number;
  readonly scaffold: boolean;
  readonly dig: boolean;
  /** The caller means to end on scaffolding it places: a mid-air target is accepted. */
  readonly build: boolean;
}

export function parseNavigateRequest(input: unknown): NavigateRequest {
  const value = navigateInputSchema.parse(input ?? {});
  return {
    x: value.x,
    y: value.y ?? null,
    z: value.z,
    nearY: value.near_y ?? null,
    openFloor: value.open_floor,
    range: value.range,
    scaffold: value.scaffold,
    dig: value.dig,
    build: value.build,
  };
}

const positionSchema = z.strictObject({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});

/** The requested target; `y` is null when the request asked for the ground at x,z. */
const targetSchema = z.strictObject({
  x: z.number(),
  y: z.number().nullable(),
  z: z.number(),
});

const scaffoldStockSchema = z.strictObject({
  item: z.string(),
  inventoryBefore: z.number().int().nonnegative(),
  inventoryAfter: z.number().int().nonnegative(),
  consumed: z.number().int().nonnegative(),
});

const digFactsSchema = z.strictObject({
  count: z.number().int().nonnegative(),
  ms: z.number().nonnegative(),
  byHand: z.number().int().nonnegative(),
  byHandMs: z.number().nonnegative(),
  byHandBlocks: z.array(z.strictObject({ block: z.string(), count: z.number().int().positive() })),
  fasterWith: z.array(z.strictObject({ family: z.string(), count: z.number().int().positive() })),
});

export const navigationEvidenceSchema = z.strictObject({
  startDimension: z.string(),
  endDimension: z.string(),
  target: targetSchema,
  range: z.number().nonnegative(),
  start: positionSchema,
  end: positionSchema,
  remainingDistance: z
    .number()
    .nonnegative()
    .nullable()
    .describe("Distance to the target in the source dimension; null after a dimension change."),
  elapsedMs: z.number().int().nonnegative(),
  scaffolding: z.array(scaffoldStockSchema),
  bucketDrops: z.strictObject({ count: z.number().int().nonnegative(), waterRecovered: z.number().int().nonnegative() }).describe("Planned bucket pours and independently confirmed water recoveries during this request."),
  missingDigTools: z
    .array(z.enum(["shovel", "pickaxe", "axe"]))
    .describe("Tool types absent from inventory when reporting navigation; empty when digging is disabled."),
  digs: digFactsSchema.describe("The blocks this request broke on the way: how many, how long, how many by hand, which, and the tool families that would speed up the hand-dug ones."),
  boatBlocks: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Blocks of deep open water crossed by boat on the way; absent when none."),
  afloat: z
    .boolean()
    .optional()
    .describe("The bot ended in its boat on the water at the target's x z (a target on open water); absent when not."),
  boatLeft: z
    .strictObject({
      cause: z.enum(["not_found", "still_there", "left_nearby", "item_not_picked_up"]),
      reason: z.string(),
      hits: z.number().int().nonnegative(),
      elapsedMs: z.number().int().nonnegative(),
      elapsedTicks: z.number().int().nonnegative().describe("server ticks the take-back ran"),
      goneAfterHit: z.number().int().positive().nullable(),
    })
    .optional()
    .describe("The boat ridden across was not taken back (the crossing itself succeeded): why, how many hits were sent in how many ms, and the hit after which the boat left the view (null: it did not); absent when it was taken back."),
  escapeRelaxed: z
    .array(z.string())
    .optional()
    .describe("The rules this route set aside once to escape and actually used: dig_straight_down for a dig down, dig_next_to_flowing_water for a dig that let in flowing water, fall_damage for a confirmed hurting landing; absent when none."),
  hurtingDrops: z
    .array(z.strictObject({ blocks: z.number().nonnegative(), damage: z.number().nonnegative() }))
    .optional()
    .describe("Confirmed escape landings beyond the ordinary dry drop limit, in order, with estimated health cost at takeoff; absent when none landed."),
  toolsLost: z
    .array(z.strictObject({ item: z.string(), class: z.string(), remaining: z.string().nullable() }))
    .optional()
    .describe("Every selected tool tier lost on the way; navigation continues with what is carried. Each remaining item is the best of its class carried when this request settles, or null when none remains; absent when no tier was lost."),
  landLeg: z
    .strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() })
    .optional()
    .describe("The land the bot swam to first, when it started at sea with no boat; absent when none."),
});

export const navigateResultSchema = actionResultSchema({
  navigation: navigationEvidenceSchema,
});

export type NavigationEvidence = z.output<typeof navigationEvidenceSchema>;
export type NavigateResult = z.output<typeof navigateResultSchema>;
export type NavigateOutput = ActionOutput<typeof NAVIGATE, NavigateResult>;

/** The code of a leg that got almost no nearer; the whole error text is built by `slowWalkText` (`slow-walk.ts`). */
export const NAVIGATION_SLOW_CODE = "[NAVIGATION_SLOW]";

export const navigateOutcomes = {
  stopped: (reason: string) => `[NAVIGATION_STOPPED] Pathfinder stopped: ${reason}.`,
  targetOnWater: (target: { x: number; z: number }, radius: number) =>
    `[NAVIGATION_TARGET_WATER] The ground at ${target.x}, ${target.z} is water, and no dry ground the bot can stand on lies within ${radius} blocks of it; a ground target on a lake sends the bot to the lake bed.`,
  unsupportedTarget: (target: { x: number; y: number; z: number }, range: number, ground: number | null) =>
    `[NAVIGATION_TARGET_UNSUPPORTED] No usable footing was observed within ${range} blocks of ${target.x}, ${target.y}, ${target.z}. ${
      ground === null
        ? "No ground was found within 64 blocks below it."
        : `The ground in that column is at y=${ground}: the standable cell there is ${target.x}, ${ground}, ${target.z}.`
    } Choose an observed supported height, or pass build: true to scaffold to this point deliberately.`,
  dimensionChanged: (from: string, to: string) =>
    `[NAVIGATION_DIMENSION_CHANGED] Navigation started in ${from} but ended in ${to}.`,
  incomplete: (remaining: number, range: number) =>
    `[NAVIGATION_INCOMPLETE] Pathfinder completed but its final node remained ${remaining.toFixed(2)} blocks from a ${range}-block target range.`,
  executionFailed: (cause: unknown) =>
    `[NAVIGATION_FAILED] Pathfinder threw: ${cause instanceof Error ? cause.message : String(cause)}`,
  deepWater: (target: { x: number; z: number }, start: { x: number; z: number }, length: number) =>
    `[NAVIGATION_DEEP_WATER] The way to ${target.x}, ${target.z} crosses deep open water from about ${start.x}, ${start.z} (${length}+ blocks of it seen); no boat is carried: carry a boat to cross by boat, or choose a way over land.`,
  boatCrossingFailed: (detail: string) => `[NAVIGATION_BOAT_FAILED] Crossing deep water by boat failed: ${detail}.`,
} as const;
