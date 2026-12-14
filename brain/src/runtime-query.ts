// Knowledge query evidence and row mappings shared by the runtime's array and complete-read APIs.
import { z } from "zod";
import { botDataQueryResultSchema, type QueryBotDataCell } from "#src/actions/query-bot-data/contract.ts";
import { seenPlacesSql } from "./bot-data-sql.ts";
import type { Position, ProtectedArea } from "./runtime-client.ts";

/** Values from one knowledge query, with explicit evidence that its page was complete. */
export interface KnowledgeRead<T> {
  readonly values: readonly T[];
  readonly complete: boolean;
}

type QueryRead = KnowledgeRead<readonly QueryBotDataCell[]>;
type ReadQuery = (sql: string) => Promise<QueryRead>;

const queryResultSchema = z.object({
  result: z.object({
    status: z.string(),
    error: z.string().optional(),
    query: z.looseObject({
      rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
      columns: z.unknown().optional(), returnedRows: z.unknown().optional(), truncated: z.unknown().optional(),
    }).optional(),
  }),
});

/** Retain legacy rows while granting completeness only to a validated successful action page. */
export async function readQueryBotData(call: (sql: string) => Promise<unknown>, sql: string): Promise<QueryRead> {
  const { result } = queryResultSchema.parse(await call(sql));
  if (result.query === undefined) throw new Error(`[QUERY_FAILED] ${result.error ?? result.status}`);
  const evidence = botDataQueryResultSchema.safeParse(result.query);
  return { values: result.query.rows, complete: result.status === "succeeded" && evidence.success && !evidence.data.truncated };
}

/** Where a block was seen: the middle of an explored chunk holding it, with no known height. */
export interface SeenBlock {
  readonly dimension: string;
  readonly x: number;
  readonly z: number;
  readonly waterShare?: number;
  /** What lies over the block in its chunk: open to the sky, under water, or roofed over (no sky mark: absent). */
  readonly sky?: "open" | "under_water" | "roofed";
}

/** Map one source page without losing transport truncation or the raw SQL-limit boundary. */
export async function readSeenPlaces(query: ReadQuery, block: string, from: Position, beyond: number, limit: number, dimension: string): Promise<KnowledgeRead<SeenBlock>> {
  const rowLimit = Math.max(1, Math.floor(limit));
  const sql = seenPlacesSql(block, from, beyond, rowLimit, dimension);
  if (sql === null) return { values: [], complete: false };
  const read = await query(sql);
  return {
    values: read.values.map((row) => ({
      dimension: dimension.replace(/^minecraft:/u, ""),
      x: Number(row[0]),
      z: Number(row[1]),
      ...(row[2] !== undefined && row[2] !== null && { waterShare: Number(row[2]) }),
      ...(row[3] === "open" || row[3] === "under_water" || row[3] === "roofed" ? { sky: row[3] } : {}),
    })),
    complete: read.complete && Number.isFinite(rowLimit) && read.values.length < rowLimit,
  };
}

/** Map protected boxes while preserving whether every box was returned. */
export async function readProtectedRegions(query: ReadQuery): Promise<KnowledgeRead<ProtectedArea>> {
  const read = await query(
    "SELECT region_id, label, owner, min_x, min_y, min_z, max_x, max_y, max_z FROM protected_regions ORDER BY region_id",
  );
  return { complete: read.complete, values: read.values.map((row) => ({
    regionId: Number(row[0]),
    label: String(row[1]),
    owner: String(row[2]),
    min: { x: Number(row[3]), y: Number(row[4]), z: Number(row[5]) },
    max: { x: Number(row[6]), y: Number(row[7]), z: Number(row[8]) },
  })) };
}
