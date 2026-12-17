import { ActionRunner, createNavigateAction } from "@aibengineering/mine-ai-mcp";
import type { ClientCompletion } from "mine-labs/client";
import { waitServerTicks } from "../../../tests/minecraft/drivers/server-ticks.ts";
import type { MineAiScenarioContext } from "../../src/scenario-client.ts";

export async function run(context: MineAiScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const count = (name: string) => bot.inventory.items().filter((item) => item.name === name).reduce((sum, item) => sum + item.count, 0);
  await bot.waitForChunksToLoad();
  bot.chat("/kill @e[type=minecraft:item]");
  if (await waitServerTicks(bot, 40, { signal: context.signal }) !== "moved")
    return { status: "failed", detail: "server clock stalled after clearing items" };
  bot.chat("/clear @s");
  if (await waitServerTicks(bot, 40, { signal: context.signal }) !== "moved")
    return { status: "failed", detail: "server clock stalled after clearing inventory" };
  bot.chat("/item replace entity @s weapon.mainhand with diamond_pickaxe[minecraft:damage=1556]");
  await waitServerTicks(bot, 40, { signal: context.signal, until: () => bot.heldItem?.name === "diamond_pickaxe" });
  bot.chat("/give @s stone_pickaxe 1");
  await waitServerTicks(bot, 40, { signal: context.signal, until: () => count("stone_pickaxe") === 1 });
  const before = { held: bot.heldItem?.name ?? null,
    diamond: count("diamond_pickaxe"), stone: count("stone_pickaxe") };
  if (before.held !== "diamond_pickaxe" || before.diamond !== 1 || before.stone !== 1)
    return { status: "failed", detail: `fixture inventory mismatch: ${JSON.stringify(before)}` };
  const runner = new ActionRunner();
  const action = createNavigateAction(bot, context.navigation);
  const request = { x: 12, y: -60, z: 0, range: 1, dig: true };
  const first = await runner.run(action, request, context.signal);
  context.log(`first navigation: ${JSON.stringify(first.result)}`);
  if (await waitServerTicks(bot, 5, { signal: context.signal }) !== "moved")
    return { status: "failed", detail: "server clock stalled after first navigation" };
  if (!bot.entity.onGround) return { status: "failed", detail: `first navigation settled airborne at ${bot.entity.position}` };
  const loss = "navigation" in first.result ? first.result.navigation.toolsLost?.[0] : undefined;
  const position = bot.entity.position;
  if (first.result.status !== "succeeded" || loss?.item !== "diamond_pickaxe" || loss.remaining !== "stone_pickaxe"
    || Math.hypot(position.x - request.x, position.y - request.y, position.z - request.z) > request.range) {
    return { status: "failed", detail: `first route did not arrive with tool loss: ${JSON.stringify({ result: first.result, position })}` };
  }
  const second = await runner.run(action, { ...request, x: 0, z: 0 }, context.signal);
  context.log(`second navigation: ${JSON.stringify(second.result)}`);
  // Mineflayer may resolve equip before the final server slot reconciliation;
  // retain the post-settlement count only after those packets have landed.
  if (await waitServerTicks(bot, 40, { signal: context.signal }) !== "moved")
    return { status: "failed", detail: "server clock stalled after return navigation" };
  const after = { grounded: bot.entity.onGround, position: bot.entity.position.toString(),
    diamond: count("diamond_pickaxe"), stone: count("stone_pickaxe") };
  return second.result.status === "succeeded" && after.grounded && after.diamond === 0 && after.stone === 1
    ? { status: "succeeded", detail: JSON.stringify({ before, first: first.result, second: second.result, after }) }
    : { status: "failed", detail: `resume failed: ${JSON.stringify({ second: second.result, after })}` };
}
