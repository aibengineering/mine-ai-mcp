/** One more look at the cells a body refused, taken where the work that wants them would otherwise end short. */
import type { Bot } from "mineflayer";
import type { Position3 } from "../utils/index.js";
import { occupiedCell } from "./placement.js";
import { SERVER_ANSWER_TICKS, waitForServerTicks } from "./world-age.js";

export interface BodyHeldCell<K> {
  readonly key: K;
  readonly cell: Position3;
}

export interface BodyLookSignals {
  /** The request's own abort: the look throws its reason and records nothing. */
  readonly signal?: AbortSignal;
  /** A policy stop: the look gives up with no cell and records nothing. */
  readonly stopSignal?: AbortSignal;
}

/**
 * The cells of `held` a body has left, looking at each cell once per value of `work`, the caller's count of confirmed
 * work (`looked` remembers the value of each cell's last look). A cell already free answers at once; otherwise the look
 * waits, sending nothing, until one is free or `SERVER_ANSWER_TICKS` server ticks passed (a stopped server clock ends it
 * too). A look that finds none free counts for every cell it watched.
 */
export async function lookAgainAtBodyCells<K>(
  bot: Bot,
  held: readonly BodyHeldCell<K>[],
  looked: Map<K, number>,
  work: number,
  signals: BodyLookSignals,
): Promise<readonly K[]> {
  const unlooked = held.filter(({ key }) => looked.get(key) !== work);
  if (unlooked.length === 0) return [];
  const freeCells = () => unlooked.filter(({ cell }) => occupiedCell(bot, cell) === null);
  const ends = [signals.signal, signals.stopSignal].filter((signal) => signal !== undefined);
  const ended = AbortSignal.any(ends);
  try {
    // A cell already free, or a signal already fired, ends this at its first look, with no tick waited.
    await waitForServerTicks(bot, SERVER_ANSWER_TICKS, { signal: ended, until: () => freeCells().length > 0 });
  } catch (error) {
    if (!ended.aborted) throw error;
  }
  signals.signal?.throwIfAborted();
  if (signals.stopSignal?.aborted) return [];
  const free = freeCells();
  for (const { key } of free.length > 0 ? free : unlooked) looked.set(key, work);
  return free.map(({ key }) => key);
}
