import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { blockClass } from "./world.js";

test("fake bots of one version share the block class", () => {
  const first = createFakeBot().bot;
  const second = createFakeBot().bot;
  assert.notEqual(first.registry, second.registry);
  assert.equal(blockClass(first), blockClass(second));
});

test("a registry with its own block table gets its own class", () => {
  const { bot } = createFakeBot();
  const ownTable = { registry: { ...bot.registry, blocksByStateId: { ...bot.registry.blocksByStateId } } };
  assert.notEqual(blockClass(ownTable), blockClass(bot));
});

test("a bot of another version gets its own class", () => {
  const { bot } = createFakeBot();
  const other = createFakeBot({ version: "1.21.1" }).bot;
  assert.notEqual(blockClass(other), blockClass(bot));
});
