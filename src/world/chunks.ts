import type { Bot } from "mineflayer";
import type { Position3 } from "../utils/index.js";
import { SERVER_CLOCK_STOPPED_MS, waitForWorldAge, type WorldAgeOptions, type WorldAgeWait } from "./world-age.js";

/** Whether the bot's column holds blocks, rather than only light data. */
export function ownColumnReady(bot: Pick<Bot, "entity" | "world">): boolean {
  if (!bot.entity) return false;
  const column = bot.world.getColumnAt(bot.entity.position) as unknown as
    { sections: readonly ({ solidBlockCount: number } | undefined)[] } | null | undefined;
  return column?.sections.some((section) => (section?.solidBlockCount ?? 0) > 0) ?? false;
}

/** Twice T0's longest respawn-to-ready time (40 ticks, n=5 at 20 and 10 tps), rounded up to 20 (2026-11-28). */
export const OWN_COLUMN_WAIT_TICKS = 80;
/** Wall backstop under the MCP SDK's 60 s request timeout, at or above the 80-tick bound down to 1.6 tps (50 s). */
export const OWN_COLUMN_WALL_MS = 50_000;

/** Wait for blocks in the bot's column, bounded by world age, a stopped server clock and wall time. */
export function waitForOwnColumn(
  bot: Pick<Bot, "entity" | "world" | "time">,
  options: Pick<WorldAgeOptions, "signal" | "now" | "sleep"> = {},
): Promise<WorldAgeWait> {
  return waitForWorldAge(bot, OWN_COLUMN_WAIT_TICKS, {
    ...options, until: () => ownColumnReady(bot), wallMs: OWN_COLUMN_WALL_MS, stallMs: SERVER_CLOCK_STOPPED_MS,
  });
}

export const CHUNK_WIDTH = 16;

export interface ChunkPosition {
  readonly chunkX: number;
  readonly chunkZ: number;
}

/** Return the chunk coordinate containing one block coordinate, including west and north of zero. */
export function chunkCoordinate(blockCoordinate: number): number {
  return Math.floor(blockCoordinate / CHUNK_WIDTH);
}

/** Return the chunk containing one horizontal world position. */
export function chunkPosition(position: Pick<Position3, "x" | "z">): ChunkPosition {
  return {
    chunkX: chunkCoordinate(position.x),
    chunkZ: chunkCoordinate(position.z),
  };
}

export interface LoadedColumnEntry<Column> {
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly column: Column;
}

/** One chunk coordinate of a `getColumns()` entry as a number; throws naming the entry when it is not an integer. */
function integerChunkCoordinate(entry: { chunkX: unknown; chunkZ: unknown }, axis: "chunkX" | "chunkZ"): number {
  const value = entry[axis];
  const text = typeof value === "string" && /^-?\d+$/.test(value) ? value : undefined;
  const number = typeof value === "number" ? value : text === undefined ? Number.NaN : Number(text);
  if (Number.isSafeInteger(number)) return number;
  const shown = (part: unknown) => JSON.stringify(part) ?? String(part);
  throw new Error(
    `getColumns() entry has no safe integer ${axis}: ${axis} is ${shown(value)} (chunkX ${shown(entry.chunkX)}, ` +
      `chunkZ ${shown(entry.chunkZ)}). prismarine-world's column list changed: fix loadedColumns in src/world/chunks.ts.`,
  );
}

/**
 * `world.getColumns()` with its chunk coordinates as numbers: Prismarine-world hands them over as strings
 * (`prismarine-world/src/world.js:195-203`; contract check `columns-hold-cells`), so `chunkX + 1` is `"31"`, not 4.
 * A coordinate that is not an integer throws: a Prismarine change must fail loudly, not record chunk `NaN`.
 */
export function loadedColumns<Column>(
  world: { getColumns(): readonly { chunkX: unknown; chunkZ: unknown; column: unknown }[] },
): LoadedColumnEntry<Column>[] {
  return world.getColumns().map((entry) => ({
    chunkX: integerChunkCoordinate(entry, "chunkX"),
    chunkZ: integerChunkCoordinate(entry, "chunkZ"),
    // Prismarine's own typing omits the 1.18+ column fields; the caller names the shape it reads.
    column: entry.column as Column,
  }));
}
