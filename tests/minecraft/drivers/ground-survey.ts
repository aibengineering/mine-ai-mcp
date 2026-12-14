// Walk the actor east until the frontier walk has scanned four fixture chunks, then read each chunk's window ground.
import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import { queryBotDataResultSchema, type QueryBotDataCell } from "../../../src/actions/query-bot-data/contract.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Fixture chunks 12..15 of the lane's frame (the scenario's geometry): local chunk x 12 to 15, east of the actor's start. */
const FIXTURE_LOCAL_CHUNKS = [12, 13, 14, 15] as const;
const CHUNK_SIZE = 16;
/** Server ticks between two reads of the ground table, and the most ticks the rows may take to appear (plan 2026-12-11-l5-home-record Task 5: 400). */
const POLL_TICKS = 40;
const MAX_TICKS = 400;
/** A view distance at or above this puts chunk 12 in view at the start, so the fixture is not a walk. */
const START_VIEW_LIMIT = 12;
/** The fixture's distance comes from the server's view distance, which only a real trial server sends (as `item-age-unloaded.ts`). */
export const requiresServerViewDistance = true;

type Row = Readonly<Record<string, QueryBotDataCell>>;
type Read = { readonly ok: true; readonly rows: readonly Row[] } | { readonly ok: false; readonly detail: string };

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot, arena, signal } = context;
  const { target: [x, y, zPos] } = z.strictObject({ target: arenaPoint(arena) }).parse(context.scenario.params);
  const viewDistance = (bot.game as typeof bot.game & { serverViewDistance?: number }).serverViewDistance;
  if (viewDistance === undefined || !Number.isInteger(viewDistance)) return failed("server did not send its view distance");
  if (viewDistance >= START_VIEW_LIMIT) return failed(`view distance ${viewDistance} puts chunk 12 in view at the start`);

  // The chunk keys in the bot's frame: block x 0 of each fixture chunk, and block z 0 (one chunk row).
  const chunkX = (localChunk: number) => Math.floor(arena.world([localChunk * CHUNK_SIZE, 0, 0])[0] / CHUNK_SIZE);
  const chunkZ = Math.floor(arena.world([0, 0, 0])[2] / CHUNK_SIZE);
  const keys = FIXTURE_LOCAL_CHUNKS.map((localChunk) => `overworld|${chunkX(localChunk)}|${chunkZ}`);

  const before = await read(context, `SELECT COUNT(*) AS count FROM frontier_chunks WHERE chunk_key = '${keys[0]}'`);
  if (!before.ok) return failed(before.detail);
  if (Number(before.rows[0]!.count) !== 0) return failed(`fixture chunk ${keys[0]} scanned before the walk`);

  const walkStart = new Date().toISOString();
  const walk = await context.call("navigate", { x, y, z: zPos, range: 1, dig: false }, { signal });
  if (walk.result.status !== "succeeded") return failed(`navigate to the survey point: ${walk.summary}`);

  const grounds = new Map<string, Row>();
  // Server ticks counted from the world age, not from the poll count: one poll waits a little over POLL_TICKS.
  const pollStartAge = Number(bot.time.age);
  for (;;) {
    const rows = await read(context, groundRows(keys));
    if (!rows.ok) return failed(rows.detail);
    for (const row of rows.rows) grounds.set(String(row.chunk_key), row);
    if (grounds.size === keys.length) break;
    const waited = Number(bot.time.age) - pollStartAge;
    if (waited >= MAX_TICKS) return failed(`only ${grounds.size}/${keys.length} fixture rows after ${waited} ticks`);
    if (await waitServerTicks(bot, POLL_TICKS, { signal }) === "stalled") {
      return failed(`the server's clock stood still with ${grounds.size}/${keys.length} fixture rows`);
    }
  }

  const [flat, pond, trees, stair] = keys.map((key) => grounds.get(key)!);
  const summary = keys.map((key) => `${key} ${JSON.stringify(grounds.get(key))}`).join("; ");
  const checks: readonly (readonly [string, boolean])[] = [
    ...keys.map((key) => [`${key} scanned during the walk`, String(grounds.get(key)!.scanned_at) >= walkStart] as const),
    ["flat chunk: spread 0 and no wet columns", Number(flat!.ground_spread) === 0 && Number(flat!.wet_columns) === 0],
    ["pond chunk: at least 20 wet columns", Number(pond!.wet_columns) >= 20],
    ["tree chunk: at least 10 tree columns", Number(trees!.tree_columns) >= 10],
    ["stair chunk: a ground spread of at least 3", Number(stair!.ground_spread) >= 3],
  ];
  const failures = checks.filter(([, ok]) => !ok).map(([name]) => name);
  return failures.length === 0
    ? { status: "succeeded", detail: summary }
    : { status: "failed", detail: `${failures.join("; ")}: ${summary}` };
}

/** The ground rows of the fixture chunks only: query_bot_data returns at most 100 rows, the bot's spawn area has more. */
function groundRows(keys: readonly string[]): string {
  const listed = keys.map((key) => `'${key}'`).join(", ");
  return "SELECT g.chunk_key, g.ground_y, g.ground_spread, g.wet_columns, g.lava_columns, g.tree_columns, f.scanned_at "
    + "FROM frontier_chunk_ground AS g JOIN frontier_chunks AS f ON f.chunk_key = g.chunk_key "
    + `WHERE g.chunk_key IN (${listed}) ORDER BY g.chunk_key`;
}

/** One read-only query; a failed action (a missing table, say) is the failure's own text. */
async function read(context: ScenarioContext, sql: string): Promise<Read> {
  const output = await context.call("query_bot_data", { sql }, { signal: context.signal });
  const parsed = queryBotDataResultSchema.safeParse(output.result);
  if (!parsed.success) return { ok: false, detail: `query_bot_data: ${output.summary}` };
  const { columns, rows } = parsed.data.query;
  return { ok: true, rows: rows.map((cells) => Object.fromEntries(columns.map((name, index) => [name, cells[index]!]))) };
}

function failed(detail: string): ClientCompletion {
  return { status: "failed", detail };
}
