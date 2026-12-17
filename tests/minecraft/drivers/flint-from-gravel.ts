// Check the named-drop receipt against server inventory, including an honest exhausted lottery.
import assert from "node:assert/strict";
import { z } from "zod";
import { collectBlockInputSchema, collectBlockResultSchema } from "../../../src/actions/collect-block/contract.ts";
import { breakBudget, collectionChance } from "../../../src/actions/collect-block/collect-block.ts";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioRun } from "../scenario.ts";
import { serverCarries } from "./craft-lifetime-edge-seams.ts";

/** Completion requires the item itself, or zero items after the entire ordinary-loot break allowance. */
export const run: ScenarioRun = async context => {
  const { input } = z.strictObject({ input: collectBlockInputSchema }).parse(context.scenario.params);
  assert.ok(input.drop, "the lottery must name the item it counts");
  const startAge = context.bot.time.age;
  const before = await serverCarries(context.bot, input.drop);
  assert.equal(before, 0, "the fixture must start without the counted drop");
  const output = await context.call("collect_block", arenaActionInput(input, context.arena));
  const result = collectBlockResultSchema.parse(output.result);
  const carried = await serverCarries(context.bot, input.drop);
  const budget = breakBudget(input.count, collectionChance(context.bot, [input.block_name], new Set([input.drop])), input.max_breaks ?? null);
  assert.equal(result.collected.gained, carried, "the receipt must count the named item actually carried");
  assert.equal(result.collected.gainedByItem[input.drop] ?? 0, carried);
  assert.ok(result.collected.blocksBroken > 0 && result.collected.blocksBroken <= budget, output.summary);
  if (result.status === "succeeded") {
    assert.ok(carried >= input.count, output.summary);
  } else {
    assert.equal(result.status, "partial", output.summary);
    assert.equal(carried, 0, "only the zero-drop lottery outcome is an accepted unsuccessful run");
    assert.equal(result.collected.blocksBroken, budget, "an unlucky run must use the whole budget");
    assert.match(result.error, /\[DROP_RECOVERY_EXHAUSTED\]/u);
  }
  const detail = JSON.stringify({ status: result.status, carried, budget, ...result.collected, serverTicks: context.bot.time.age - startAge });
  context.log?.(detail);
  return { status: "succeeded", detail };
};
