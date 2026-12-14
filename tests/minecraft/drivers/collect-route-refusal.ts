/** The sealed air-room's D2 refusal must carry counted routing and game-data tool evidence. */
import assert from "node:assert/strict";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { collectBlockResultSchema } from "../../../src/actions/collect-block/contract.ts";
import { harvestToolsOf } from "../../../src/world/block-kind.ts";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";

const requestSchema = z.strictObject({
  action: z.literal("collect_block"),
  input: z.record(z.string(), z.unknown()),
  expect: z.strictObject({ status: z.literal("failed"), errorContains: z.literal("NO_REACHABLE") }),
});

/** Read the complete physical receipt before asserting the guard's fixture-specific evidence. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { action, input } = requestSchema.parse(context.scenario.params);
  const output = await context.call(action, arenaActionInput(input, context.arena));
  assert.ok(!("kind" in output.result && output.result.kind === "runtime_failure"), output.summary);
  assert.notEqual(output.result.status, "cancelled", output.summary);
  const result = collectBlockResultSchema.parse(output.result);
  assert.equal(result.status, "failed", output.summary);
  assert.ok(result.status === "failed");
  assert.ok(result.error.includes("NO_REACHABLE"), result.error);
  const routing = result.collected.routingRefusal;
  assert.ok(routing, "D2 routingRefusal evidence missing");
  assert.deepEqual(routing, { unproductiveSearches: 4, limit: 4 });
  const stone = result.sealed?.blocks.find(block => block.name === "stone" && block.cause === "unharvestable");
  assert.ok(stone, "D2 stone/unharvestable evidence missing");
  const tools = harvestToolsOf(context.bot, "stone");
  assert.equal(stone.toolClass, "pickaxe");
  assert.deepEqual(stone.tools, tools);
  assert.equal(result.sealed?.toolClass, "pickaxe");
  assert.deepEqual(result.sealed?.tools, tools);
  assert.ok(result.error.includes("stone") && result.error.includes("needs a pickaxe"), result.error);
  const walked = /\bwalked (\S+) blocks\b/u.exec(result.error)?.[1];
  assert.ok(walked !== undefined && Number.isFinite(Number(walked)) && Number(walked) >= 0, result.error);
  return { status: "succeeded", detail: output.summary };
}
