/** Registry-ordered family information and input validation. */
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { familyIndexOf } from "../../world/item-families.js";
import { parseViewItemFamilyRequest, viewItemFamily } from "./index.js";

test("lists the family in registry order", async () => {
  const { bot } = createFakeBot();
  const result = await viewItemFamily(bot, parseViewItemFamilyRequest({ family: "sign" }), {});
  assert.deepEqual(result, { status: "succeeded", family: "sign", members: bot.registry.itemsArray.filter((item) => familyIndexOf(bot).itemFamilies(item.name).includes("sign")).map((item) => item.name) });
});

// chest is a member through the vanilla override (src/world/data/item-families/minecraft.json, families.container), read by the
// same index the tool uses; the fake bot is createFakeBot() with its default registry.
test("the container family is accepted and lists the chest", async () => {
  const { bot } = createFakeBot();
  const result = await viewItemFamily(bot, parseViewItemFamilyRequest({ family: "container" }), {});
  assert.equal(result.status, "succeeded");
  assert.ok(result.members.includes("chest"));
});

// Production change that turns this red: no `storage` family, so the chest and the barrel are not listed.
test("the storage family is accepted and lists the chest and the barrel, not the hopper", async () => {
  const { bot } = createFakeBot();
  const result = await viewItemFamily(bot, parseViewItemFamilyRequest({ family: "storage" }), {});
  assert.equal(result.status, "succeeded");
  assert.ok(result.members.includes("chest"));
  assert.ok(result.members.includes("barrel"));
  assert.equal(result.members.includes("hopper"), false);
});

test("an unknown family is refused", () => {
  assert.throws(() => parseViewItemFamilyRequest({ family: "unknown" }));
});
