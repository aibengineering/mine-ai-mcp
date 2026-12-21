// Input and output contract for listing the protected regions this bot's guards read.
import { z } from "zod";
import { actionResultSchema } from "../action.js";

export const VIEW_PROTECTED_REGIONS = "view_protected_regions" as const;
export const VIEW_PROTECTED_REGIONS_DESCRIPTION =
  "List the protected regions this bot's digging and building respect, in its current dimension, near a point: its " +
  "own (with the region_id unprotect_region takes) and the other bots' of this world (peer: true, named by the bot " +
  "holding them). Read-only; runs beside the foreground action.";
/** At most this many regions are listed, nearest first; `truncated` says when more were near. */
export const VIEW_PROTECTED_REGIONS_LIMIT = 200;
/** The widest radius a read takes, in horizontal blocks. */
export const VIEW_PROTECTED_REGIONS_MAX_RADIUS = 1024;

const coordinate = z.number().int().safe();
export const viewProtectedRegionsInputSchema = z.strictObject({
  x: coordinate.describe("Absolute X of the point; give x, y and z together, or none for the bot's block.").optional(),
  y: coordinate.describe("Absolute Y of the point.").optional(),
  z: coordinate.describe("Absolute Z of the point.").optional(),
  radius: z.number().int().min(1).max(VIEW_PROTECTED_REGIONS_MAX_RADIUS).default(128).describe("Horizontal blocks from the point to a region's nearest side."),
  peers_only: z.boolean().default(false).describe("List only the other bots' regions."),
});
export type ViewProtectedRegionsRequest = z.output<typeof viewProtectedRegionsInputSchema>;
export function parseViewProtectedRegionsRequest(input: unknown): ViewProtectedRegionsRequest {
  const request = viewProtectedRegionsInputSchema.parse(input);
  const count = [request.x, request.y, request.z].filter((value) => value !== undefined).length;
  if (count !== 0 && count !== 3) throw new Error("Provide all three coordinates or none.");
  return request;
}

const cornerSchema = z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() });
export const listedProtectedRegionSchema = z.strictObject({
  /** This bot's id, which unprotect_region takes; null for a peer's region (its id belongs to another file). */
  regionId: z.number().int().nullable(),
  dimension: z.string(),
  min: cornerSchema,
  max: cornerSchema,
  owner: z.string(),
  label: z.string(),
  heldBy: z.string(),
  peer: z.boolean(),
});
export type ListedProtectedRegion = z.output<typeof listedProtectedRegionSchema>;
export const viewProtectedRegionsResultSchema = actionResultSchema({ regions: z.array(listedProtectedRegionSchema), truncated: z.boolean() });
export type ViewProtectedRegionsResult = z.output<typeof viewProtectedRegionsResultSchema>;
export const viewProtectedRegionsAnnotations = { destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
