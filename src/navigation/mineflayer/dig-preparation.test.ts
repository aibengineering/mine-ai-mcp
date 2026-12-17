/** Tests for the hand used before a planned dig. */
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { putAwayHeldTool } from "./dig-preparation.js";

const fullBag = Object.fromEntries(Array.from({ length: 36 }, (_, index) => [index + 9, { name: "wooden_pickaxe" }]));

test("a full bag of tools keeps the held pickaxe: no toss", async () => {
  const { bot } = createFakeBot({ slots: fullBag });
  const tossed = mock.method(bot, "tossStack");
  await putAwayHeldTool(bot);
  assert.equal(bot.heldItem?.name, "wooden_pickaxe");
  assert.equal(bot.inventory.items().filter((item) => item.name === "wooden_pickaxe").length, 36);
  assert.equal(tossed.mock.callCount(), 0);
  await putAwayHeldTool(bot);
  assert.equal(bot.heldItem?.name, "wooden_pickaxe");
});

for (const ticksPerSecond of [20, 10]) {
  for (const plain of [false, true]) {
    test(`${plain ? "a non-wearing item goes in hand" : "a free slot keeps the pickaxe carried"} at ${ticksPerSecond} tps`, async () => {
      const { bot, clock, server } = createFakeBot({ slots: { ...fullBag, 20: plain ? { name: "dirt" } : null }, server: { ticksPerSecond } });
      const tossed = mock.method(bot, "tossStack");
      const startTick = server.gameTime;
      await clock.settle(putAwayHeldTool(bot), 5_000);
      await clock.advance((40 * 1_000) / ticksPerSecond);
      assert.ok(server.gameTime - startTick >= 40);
      assert.equal(bot.heldItem?.name ?? null, plain ? "dirt" : null);
      assert.equal(bot.inventory.items().filter((item) => item.name === "wooden_pickaxe").length, 35);
      assert.equal(tossed.mock.callCount(), 0);
    });
  }
}

test("a held item that does not wear stays in hand", async () => {
  const { bot } = createFakeBot({ slots: { ...fullBag, 36: { name: "dirt" } } });
  const equip = mock.method(bot, "equip");
  const unequip = mock.method(bot, "unequip");
  await putAwayHeldTool(bot);
  assert.equal(bot.heldItem?.name, "dirt");
  assert.equal(equip.mock.callCount(), 0);
  assert.equal(unequip.mock.callCount(), 0);
});
