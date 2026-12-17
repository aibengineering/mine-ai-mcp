// Gives the event loop a turn from a loop whose iterations can all resolve without I/O.
import { setImmediate as nextTurn } from "node:timers/promises";
import { markPhase } from "../diagnostics/freeze-watch.js";
import { monotonicNow } from "./monotonic-clock.js";

/** Real time a loop runs before it owes a turn: the same budget as a search or execution slice. */
export const TURN_BUDGET_MS = 8;

export interface TurnYieldOptions {
  readonly budgetMs?: number;
  readonly now?: () => number;
  readonly turn?: () => Promise<void>;
}

/**
 * A call to put at the top of such a loop: it takes a turn once `budgetMs` passed since the last one, so timers (the
 * runtime's heartbeat) and packets run however long the loop goes (run 54, 2026-12-09). The freeze file's marker
 * `loop <name>` counts the turns, so a loop that spins while yielding is named too.
 */
export function createTurnYield(name: string, options: TurnYieldOptions = {}): () => Promise<void> {
  const { budgetMs = TURN_BUDGET_MS, now = monotonicNow, turn = () => nextTurn() } = options;
  let lastTurn = now();
  return async () => {
    if (now() - lastTurn < budgetMs) return;
    markPhase(`loop ${name}`);
    await turn();
    lastTurn = now();
  };
}
