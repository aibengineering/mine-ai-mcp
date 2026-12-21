// Protected areas as the runtime answers them: protect_region and unprotect_region, the bot's own rows of bot data, and
// the other bots' areas through view_protected_regions (plan 2026-11-25-sign-claims-a3 T14).
import { z } from "zod";
import { viewProtectedRegionsResultSchema } from "#src/actions/view-protected-regions/contract.ts";
import type { Position } from "./runtime-client.ts";
import { positionSchema } from "./status-schema.ts";

/** A box this bot never digs or scaffolds in (ADR-012), as the runtime reports it. */
export interface ProtectedArea {
  readonly regionId: number;
  readonly label: string;
  readonly owner: string;
  readonly min: Position;
  readonly max: Position;
  /** The bot whose data holds it, set only for another bot's area; then `regionId` is -1: a peer's id belongs to another file. */
  readonly holder?: string;
}

export interface AreaRequest {
  readonly min: Position;
  readonly max: Position;
  /** Omitted: the bot's own. */
  readonly owner?: string;
  readonly label: string;
  readonly reason: string;
}

export type AreaOutcome =
  | { readonly status: "succeeded"; readonly area: ProtectedArea }
  | { readonly status: "failed"; readonly error: string };

const areaSchema = z.object({ regionId: z.number(), label: z.string(), owner: z.string(), min: positionSchema, max: positionSchema });
/** What protect_region and unprotect_region answer. */
export const regionResultSchema = z.object({
  result: z.object({ status: z.string(), error: z.string().optional(), region: areaSchema.nullable().optional() }),
});

/**
 * Every protected box this bot created, oldest first (read through query_bot_data). The file is shared by the bots of a
 * world, so the rows are kept to `created_by_bot_id` = `self`; a name that is not a Minecraft username throws, so
 * nothing is spliced into the statement unchecked.
 */
export function ownRegionsSql(self: string): string {
  if (!/^[A-Za-z0-9_]{1,16}$/u.test(self)) throw new TypeError(`not a Minecraft username: ${JSON.stringify(self)}`);
  return `SELECT region_id, label, owner, min_x, min_y, min_z, max_x, max_y, max_z FROM protected_regions WHERE created_by_bot_id = '${self}' ORDER BY region_id`;
}

export function protectedAreaOfRow(row: readonly (string | number | null)[]): ProtectedArea {
  return {
    regionId: Number(row[0]),
    label: String(row[1]),
    owner: String(row[2]),
    min: { x: Number(row[3]), y: Number(row[4]), z: Number(row[5]) },
    max: { x: Number(row[6]), y: Number(row[7]), z: Number(row[8]) },
  };
}

/** The view_protected_regions input that asks for the other bots' areas within `radius` of `center`'s block. */
export function peerRegionsInput(center: Position, radius: number) {
  return { x: Math.floor(center.x), y: Math.floor(center.y), z: Math.floor(center.z), radius, peers_only: true };
}

/**
 * The other bots' areas of a view_protected_regions answer, parsed with the tool's own contract; a refusal throws (the
 * site check then keeps to her own areas). A peer's row has no id of hers: `regionId` -1, `holder` the bot holding it.
 */
export function peerAreasOfReply(reply: unknown): ProtectedArea[] {
  const { result } = z.object({ result: viewProtectedRegionsResultSchema }).parse(reply);
  if (result.status !== "succeeded") throw new Error(`[view_protected_regions] ${result.error}`);
  return result.regions.map(({ heldBy, label, owner, min, max }) => ({ regionId: -1, holder: heldBy, label, owner, min, max }));
}
