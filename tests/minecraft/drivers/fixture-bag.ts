// A scene's starting weapon waits in the bag, so the fight's own equip (and its swing cooldown) starts after the hostile exists.
import assert from "node:assert/strict";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Mine Labs grants into the selected hotbar slot; move that grant into the bag before any hostile exists. */
export async function putStartingItemInBag(context: ScenarioContext, item: string, sleep: (ms: number) => Promise<void>): Promise<void> {
  const { bot } = context;
  assert.equal(bot.heldItem?.name, item, "the declared inventory grant was not held");
  bot.chat("/item replace entity @s inventory.0 from entity @s weapon.mainhand");
  bot.chat("/item replace entity @s weapon.mainhand with minecraft:air");
  const moved = await waitServerTicks(bot, SERVER_ANSWER_TICKS, {
    until: () => bot.heldItem === null && bot.inventory.slots[9]?.name === item,
    sleep,
  });
  assert.notEqual(moved, "stalled", "the server's clock stood still while moving the starting weapon into the bag");
  assert.equal(bot.heldItem, null, "the starting hand was not emptied");
  assert.equal(bot.inventory.slots[9]?.name, item, "the starting weapon was not in the bag");
}
