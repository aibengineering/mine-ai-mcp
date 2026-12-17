import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { ARMOUR_SLOTS, EQUIPMENT_SLOTS, OFF_HAND_SLOT, type EquipmentSlot } from "./equipment-slots.js";

test("equipment slots match Mineflayer's player window and cannot be changed", () => {
  assert.deepEqual(EQUIPMENT_SLOTS, { head: 5, torso: 6, legs: 7, feet: 8, "off-hand": 45 });
  assert.ok(Object.isFrozen(EQUIPMENT_SLOTS));
  assert.equal(OFF_HAND_SLOT, EQUIPMENT_SLOTS["off-hand"]);
  assert.deepEqual(ARMOUR_SLOTS, [5, 6, 7, 8]);
});

test("the fake bot resolves every equipment destination to its window slot", () => {
  const { bot } = createFakeBot();
  for (const destination of Object.keys(EQUIPMENT_SLOTS) as EquipmentSlot[]) {
    assert.equal(bot.getEquipmentDestSlot(destination), EQUIPMENT_SLOTS[destination]);
  }
});
