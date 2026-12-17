import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readMarkers } from "../diagnostics/freeze-watch-check.js";
import { activeFreezeViews, startFreezeWatch } from "../diagnostics/freeze-watch.js";
import { createTurnYield, TURN_BUDGET_MS } from "./turn-yield.js";

/** A yield on a clock the test sets; `turnMs` is how long each turn takes on that clock. */
function drivenYield(turnMs = 0) {
  const state = { at: 0, turns: 0 };
  const yieldTurn = createTurnYield("x", {
    now: () => state.at,
    turn: async () => {
      state.turns += 1;
      state.at += turnMs;
    },
  });
  const turnsAt = async (at: number) => {
    state.at = at;
    await yieldTurn();
    return state.turns;
  };
  return turnsAt;
}

test("no turn before the budget, one at it, counted from the last turn", async () => {
  assert.equal(TURN_BUDGET_MS, 8);
  // Each turn takes 5 ms: the budget starts again when it ends.
  const turnsAt = drivenYield(5);
  assert.equal(await turnsAt(7), 0);
  assert.equal(await turnsAt(8), 1);
  assert.equal(await turnsAt(20), 1, "7 ms after the turn ended at 13");
  assert.equal(await turnsAt(21), 2);
});

test("a turn marks the loop once, and a call without a turn marks nothing", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "turn-yield-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  using _watch = startFreezeWatch({ dir, botName: "Kenji" });
  const turnsAt = drivenYield();
  const markers = () => readMarkers(activeFreezeViews()!, () => "unused").map((marker) => [marker.text, marker.repeats]);
  await turnsAt(7);
  assert.deepEqual(markers(), []);
  await turnsAt(8);
  await turnsAt(12);
  await turnsAt(16);
  assert.deepEqual(markers(), [["loop x", 2]]);
});

test("a loop that takes turns lets a due timer run", async (t) => {
  let fired = false;
  const timer = setTimeout(() => (fired = true), 0);
  t.after(() => clearTimeout(timer));
  const yieldTurn = createTurnYield("x");
  // The flag ends the loop at the second turn (16 ms); the count, over a second of it, is only reached with no turn.
  for (let iteration = 0; !fired && iteration < 10_000_000; iteration += 1) {
    await Promise.resolve();
    await yieldTurn();
  }
  assert.equal(fired, true);
});
