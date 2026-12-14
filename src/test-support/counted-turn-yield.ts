// A turn yield for loop tests: its clock advances 1 ms at each look and it counts the turns taken.
import type { TurnYieldOptions } from "../utils/turn-yield.js";

/** A loop of `n` iterations that all answer at once takes at least `n / 8` of these turns. */
export function countedTurnYield(): { readonly options: TurnYieldOptions; readonly turns: () => number } {
  let at = 0;
  let turns = 0;
  return {
    options: { now: () => (at += 1), turn: async () => void (turns += 1) },
    turns: () => turns,
  };
}
