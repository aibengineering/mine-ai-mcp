// Closing a node:sqlite connection. A collection is forced before the close returns for a persistent file and for any
// database on Windows; under Bun a closed file is still not certain to be free on return (Bun leaves statements open).
import type { DatabaseSync } from "node:sqlite";

export type DatabaseLifetime = "persistent" | "temporary";

/** False only for a temporary database off Windows. */
export function mustReleaseAtClose(lifetime: DatabaseLifetime, platform: NodeJS.Platform): boolean {
  return lifetime === "persistent" || platform === "win32";
}

/**
 * Temporary closes between two collections: each leaves at most 3 descriptors; a collection costs about 110 ms in a
 * test process.
 */
const TEMPORARY_CLOSES_PER_COLLECTION = 100;

/**
 * Returns a counter: each call counts one close and answers whether to collect now: at a required release, and at the
 * `every`th close since the last collection.
 */
export function createCollectionSchedule(
  every: number,
): (lifetime: DatabaseLifetime, platform: NodeJS.Platform) => boolean {
  let uncollected = 0;
  return (lifetime, platform) => {
    uncollected += 1;
    if (!mustReleaseAtClose(lifetime, platform) && uncollected < every) return false;
    uncollected = 0;
    return true;
  };
}

const countCloseAndAskCollection = createCollectionSchedule(TEMPORARY_CLOSES_PER_COLLECTION);

/**
 * Closes a connection. A collection is forced before the call returns for a persistent database and for any database
 * on Windows, but under Bun the file is still not certain to be free on return: in a process that had run many test
 * files, a closed store kept its lock past the forced collection (the transient-lock test of `sql-bot-data.test.ts`
 * locks a copy for that reason).
 *
 * Bun's `node:sqlite` leaves a closed database's outstanding statements unfinalised, so the
 * native connection — and, on Windows, the lock on the database file — survives until the
 * orphaned statement wrappers are collected. Node finalises them during `close`, so the
 * collection below only runs under Bun. A persistent database is collected at every close
 * (its file is locked for other processes), and a temporary one at every 100th close off
 * Windows (`countCloseAndAskCollection`): Bun's own collector may not run for the whole life
 * of a process with a large heap, and a collection per temporary store made the collector a
 * third of the unit suite's time (2026-12-22).
 */
export function closeSqlDatabase(database: DatabaseSync, lifetime: DatabaseLifetime = "persistent"): void {
  database.close();
  if (countCloseAndAskCollection(lifetime, process.platform)) collectOrphanedStatements?.(true);
}

const collectOrphanedStatements = (globalThis as { Bun?: { gc: (synchronous: boolean) => void } }).Bun?.gc;
