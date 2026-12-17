import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { emptyHandWithoutToss } from "./inventory-capacity.js";

// Slots 9-44 (the main inventory and the hotbar) full of dirt; a test overrides the slots it needs.
const fullBag: Record<number, { name: string } | null> = Object.fromEntries(
  Array.from({ length: 36 }, (_, index) => [index + 9, { name: "dirt" }]),
);

test("emptying the hand without a toss keeps a full bag and handles an empty hand", async () => {
  const full = createFakeBot({ slots: { ...fullBag, 36: { name: "stone_hoe" } } }).bot;
  assert.equal(await emptyHandWithoutToss(full), false);
  assert.equal(full.heldItem?.name, "stone_hoe");
  assert.equal(full.inventory.items().filter((item) => item.name === "stone_hoe").length, 1);
  const empty = createFakeBot({ slots: { ...fullBag, 36: null } }).bot;
  const unequip = mock.method(empty, "unequip");
  assert.equal(await emptyHandWithoutToss(empty), true);
  assert.equal(unequip.mock.callCount(), 0);
});

for (const ticksPerSecond of [20, 10]) {
  for (const freeSlot of [20, 40]) {
    test(`emptying the hand keeps the hoe with free slot ${freeSlot} at ${ticksPerSecond} tps`, async () => {
      const { bot, clock, server } = createFakeBot({ slots: { ...fullBag, 36: { name: "stone_hoe" }, [freeSlot]: null }, server: { ticksPerSecond } });
      const startTick = server.gameTime;
      assert.equal(await clock.settle(emptyHandWithoutToss(bot), 5_000), true);
      await clock.advance((40 * 1_000) / ticksPerSecond);
      assert.ok(server.gameTime - startTick >= 40);
      assert.equal(bot.heldItem, null);
      assert.equal(bot.inventory.items().filter((item) => item.name === "stone_hoe").length, 1);
      assert.equal(bot.inventory.slots[freeSlot === 20 ? 20 : 36]?.name, "stone_hoe");
    });
  }
}
