// A pinned bot on a plank bridge reads what it can collect, collects it and bridges its way off with it.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { inventoryCounts } from "../../../src/actions/collect-block/collection-facts.ts";
import { arenaPoint } from "../arena/params.ts";
import { createMeasureReader } from "../contract/checks/combat-data-measure.ts";
import type { ScenarioContext } from "../scenario.ts";
import { expectRefusedEscape, failUntilPinned, readServerBody } from "./pinned-escape.ts";
import { forbidDigStraightDown } from "./styled-navigate.ts";

/** Whether the server holds the block in the cell (the actor must be an operator). */
async function serverHolds(context: ScenarioContext, cell: { x: number; y: number; z: number }, block: string): Promise<boolean> {
  const [reading] = await createMeasureReader({ bot: context.bot })
    .read([`if block ${cell.x} ${cell.y} ${cell.z} minecraft:${block}`], context.signal);
  return reading!.present;
}

/**
 * Three navigates to the ledge and the escape fail, the next one is refused as `[PINNED]` naming the blocks in reach;
 * `collect_block` takes them without the bridge under the body, and the navigate after it spends them to the ledge.
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = z.strictObject({
    pinnedWindowMs: z.number().int().positive(), waitServerTicks: z.number().int().positive(), target: arenaPoint(context.arena),
    block: z.string().min(1), count: z.number().int().positive(), pinnedErrorContains: z.string().min(1),
  }).parse(context.scenario.params);
  const { bot } = context;
  const refusedForbid = await forbidDigStraightDown(context);
  if (refusedForbid) return refusedForbid;
  const support = bot.entity.position.floored().offset(0, -1, 0);
  const unpinned = await failUntilPinned(context, params.target, params.waitServerTicks);
  if (unpinned) return unpinned;
  const refused = await expectRefusedEscape(context, params.target, { pinnedErrorContains: params.pinnedErrorContains });
  if (refused.status !== "succeeded") return refused;
  const healthBefore = (await readServerBody(context)).health;
  const collected = await context.call("collect_block", { block_name: params.block, count: params.count });
  if (collected.result.status !== "succeeded") return { status: "failed", detail: `collect_block failed: ${collected.summary}` };
  if (!await serverHolds(context, support, params.block))
    return { status: "failed", detail: `the bridge cell under the body at ${support} no longer holds ${params.block}` };
  const afterCollect = (await readServerBody(context)).health;
  if (afterCollect !== healthBefore) return { status: "failed", detail: `collecting cost health: ${healthBefore} to ${afterCollect}` };
  const carried = inventoryCounts(bot)[params.block] ?? 0;
  const [ledgeX, ledgeY, ledgeZ] = params.target;
  const crossed = await context.call("navigate", { x: ledgeX, y: ledgeY, z: ledgeZ, range: 0 });
  if (crossed.result.status !== "succeeded") return { status: "failed", detail: `the navigate to the ledge failed: ${crossed.summary}` };
  const left = inventoryCounts(bot)[params.block] ?? 0;
  const body = await readServerBody(context);
  if (left >= carried || left >= params.count || body.health !== healthBefore)
    return { status: "failed", detail: `expected ${params.block} spent on the bridge and no harm: ${JSON.stringify({ carried, left, healthBefore, health: body.health })}` };
  return { status: "succeeded", detail: `${refused.detail}; crossed with ${carried} then ${left} ${params.block}, health ${body.health}` };
}
