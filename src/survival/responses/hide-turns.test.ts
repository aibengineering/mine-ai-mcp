/**
 * The shelter's construction loop can go round with no wait: over a finished shaft, a body shoved off its cell's middle
 * is refused the cap and the pass starts again at once (plan 2026-12-11-l5-runtime-stall Task 4c).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { combatTestContext } from "../../test-support/combat.js";
import { countedTurnYield } from "../../test-support/counted-turn-yield.js";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { hideInPlace } from "./hide.js";

test("a shelter pass that starts again with no wait still takes event-loop turns", async () => {
  // Four blocks are too few to wall in, so the hide digs; the two cells it descends into are open to the east.
  const { bot, clock } = createFakeBot({ clock: createFakeClock({ mode: "manual" }), health: 20,
    simulatePhysics: true, carried: { cobblestone: 4, diamond_pickaxe: 1 }, cells: { "1,61,0": "air", "1,62,0": "air" } });
  let shoved = false;
  bot.on("physicsTick", () => {
    if (shoved || !bot.entity.onGround || bot.entity.position.y > 61) return;
    shoved = true;
    bot.entity.position.x = 0.75; // At the bottom of the finished shaft, off the middle: no cap is placed from here.
  });
  const caller = new AbortController();
  const { options, turns } = countedTurnYield();
  const turn = async () => {
    await options.turn!();
    if (turns() === 5) caller.abort(new Error("turns seen"));
  };
  // The short window ends a loop that takes no turns: it then answers instead of being cancelled.
  const hide = hideInPlace(bot, { signal: caller.signal, recoverTo: 18, maximumMs: 3_000,
    threatContext: { ...combatTestContext(bot), turnYield: { ...options, turn } } });
  await assert.rejects(clock.settle(hide, 150_000), /turns seen/);
  assert.equal(shoved, true, "the body reached the bottom of the shaft");
});
