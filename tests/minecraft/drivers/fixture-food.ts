// Hunger drained to a declared food level before a fixture scene: the driver drains it, the scene declares no food.
import assert from "node:assert/strict";
import { acknowledgedCommand, waitServerTicksOrStall, type ClockContext } from "./server-commands.ts";
import type { ScenarioContext } from "../scenario.ts";

// Full body to food 4 under hunger 255, measured 2026-12-06: 87-149 server ticks at 20 tps (n=118), 111-119 at 10 tps
// (n=34); 2.7 times the worst.
const DRAIN_TICKS = 400;
// Saturation drains without a packet; the shortest still-goal bound of these scenes is 100 ticks.
const DRAIN_REPORT_TICKS = 20;
/** Drain hunger from the client, which sees each food change as the server makes it: a harness poll can overshoot to zero. */
export async function drainFood(context: ClockContext & Partial<Pick<ScenarioContext, "progress">>, target: number): Promise<void> {
  const { bot } = context;
  if (bot.food <= target) return;
  let released = false;
  const release = () => { released = true; bot.chat("/effect clear @s minecraft:hunger"); };
  const changed = () => { if (!released && bot.food <= target) release(); };
  bot.on("health", changed);
  try {
    bot.chat("/effect give @s minecraft:hunger infinite 255 true");
    for (let waited = 0; !released && waited < DRAIN_TICKS; waited += DRAIN_REPORT_TICKS) {
      await waitServerTicksOrStall(context, DRAIN_REPORT_TICKS, () => released);
      context.progress?.(`draining hunger: food ${bot.food}`);
    }
    assert.ok(released, `hunger did not drain to ${target}`);
  } finally {
    bot.off("health", changed);
    if (!released) release();
  }
  assert.ok(await acknowledgedCommand(context, [], 'unless entity @s[nbt={active_effects:[{id:"minecraft:hunger"}]}]'), "hunger release unconfirmed");
}
