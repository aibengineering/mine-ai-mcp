// Signs as the runtime answers them (read_signs, place_sign) and others' sign claims as the brain reads them from bot data.
import { z } from "zod";
import type { Position } from "./runtime-client.ts";
import { positionSchema } from "./status-schema.ts";

export const signLinesSchema = z.tuple([z.string(), z.string(), z.string(), z.string()]);
const signReadingSchema = z.object({ position: positionSchema, block: z.string(), known: z.boolean(), front: signLinesSchema, back: signLinesSchema });
export type SignReading = z.output<typeof signReadingSchema>;
export const readSignsSchema = z.object({ result: z.object({ status: z.enum(["succeeded", "partial", "failed", "cancelled"]), error: z.string().optional(), signs: z.array(signReadingSchema) }) });
const signEvidenceSchema = z.object({ target: positionSchema, block: z.string().nullable(), facing: z.enum(["north", "south", "east", "west"]), attach: z.enum(["ground", "wall"]), lines: signLinesSchema, confirmed: z.boolean(), placed: z.boolean() });
export const placeSignSchema = z.object({ status: z.enum(["succeeded", "partial", "failed", "cancelled"]), error: z.string().optional(), sign: signEvidenceSchema.optional(), members: z.array(z.string()).optional(), existing: z.object({ block: z.string(), front: signLinesSchema.optional(), back: signLinesSchema.optional() }).optional() });
export type PlaceSignOutcome = Omit<z.output<typeof placeSignSchema>, "error"> & { readonly error: string | null; readonly code: string | null };

/**
 * A place someone else claims with a sign beside its door (spec 2026-11-25-sign-claims D7), as this bot saw it: the
 * owner and lines are untrusted player text.
 */
export interface SignClaimFact {
  readonly owner: string;
  /** `structure`: the room behind the door; `area`: a box around the sign. */
  readonly kind: "structure" | "area";
  /** Part of the room was unloaded when seen: an area until a later sighting. */
  readonly pending: boolean;
  readonly dimension: string;
  readonly min: Position;
  readonly max: Position;
  readonly sign: Position;
  /** The sign's front lines as read. */
  readonly lines: readonly string[];
}

/** Most claims one read brings: the prompt shows a few, keep-off weighs them all. */
const CLAIMS_READ = 200;

/** `value` as an SQL string literal, its quotes doubled. */
const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * The statement listing the claims others made in `at.dimension` (either spelling), with their sign's cell and front
 * lines, nearest box centre to `at.position` first (horizontally), at most {@link CLAIMS_READ}; a claim is `self`'s own,
 * so left out, when its owner line is `self` (any case) or `self` placed its sign (spec 2026-11-25-sign-claims D7).
 * Rows: owner, kind, pending, dimension, min x y z, max x y z, sign x y z, front lines JSON.
 */
export function signClaimsQuery(self: string, at: { readonly position: Position; readonly dimension: string }): string {
  const [x, z] = [Math.floor(at.position.x), Math.floor(at.position.z)];
  const squared = `(((c.min_x + c.max_x) / 2.0 - (${x})) * ((c.min_x + c.max_x) / 2.0 - (${x})) + ((c.min_z + c.max_z) / 2.0 - (${z})) * ((c.min_z + c.max_z) / 2.0 - (${z})))`;
  return "SELECT c.owner, c.kind, c.pending, c.dimension, c.min_x, c.min_y, c.min_z, c.max_x, c.max_y, c.max_z, " +
    "s.block_x, s.block_y, s.block_z, s.front_json FROM observed_claims c JOIN observed_signs s USING (sign_key) " +
    `WHERE replace(c.dimension, 'minecraft:', '') = replace(${sqlText(at.dimension)}, 'minecraft:', '') ` +
    `AND c.owner <> ${sqlText(self)} COLLATE NOCASE AND coalesce(s.placed_by_bot_id, '') <> ${sqlText(self)} ` +
    `ORDER BY ${squared}, c.sign_key LIMIT ${CLAIMS_READ}`;
}

/** One row of {@link signClaimsQuery} (the schema keeps `front_json` a valid JSON array); lines not four texts read as none. */
export function signClaimOfRow(row: readonly (string | number | null)[]): SignClaimFact {
  const lines = signLinesSchema.safeParse(JSON.parse(String(row[13] ?? "[]")));
  return {
    owner: String(row[0]),
    kind: row[1] === "area" ? "area" : "structure",
    pending: Number(row[2]) === 1,
    dimension: String(row[3]),
    min: { x: Number(row[4]), y: Number(row[5]), z: Number(row[6]) },
    max: { x: Number(row[7]), y: Number(row[8]), z: Number(row[9]) },
    sign: { x: Number(row[10]), y: Number(row[11]), z: Number(row[12]) },
    lines: lines.success ? lines.data : [],
  };
}
