// The chest item of a status reply (plan 2026-12-11-l6-storage-stock-a1 task 11): the brain keeps it as it keeps bedItem.
import test from "node:test";
import assert from "node:assert/strict";
import { parseStatus } from "./runtime-status.ts";

function reply(situation: Record<string, unknown>) {
  return { result: { situation: { position: { x: 0, y: 64, z: 0 }, vitals: { health: 20, food: 20 }, inventory: { stacks: [] }, nearby: { players: [] }, ...situation } } };
}

test("the brain snapshot carries chestItem, and an older runtime leaves it absent", () => {
  assert.equal(parseStatus(reply({ chestItem: "chest" })).chestItem, "chest");
  assert.equal(parseStatus(reply({ chestItem: null })).chestItem, null, "no chest recipe: null is kept, not dropped");
  assert.equal("chestItem" in parseStatus(reply({})), false, "absent from an older runtime: the key is absent");
});
