// store_items is offered only to a bot with a home record (plan 2026-12-11-l6-storage-stock Task 2, spec D3.3).
import assert from "node:assert/strict";
import test from "node:test";
import { workSystemPrompt } from "./llm-mind.ts";
import { testPersona } from "./testing.ts";

test("the work prompt lists store_items for a bot with a home and not for one without, whatever its other skills", () => {
  const persona = testPersona();
  assert.ok(workSystemPrompt(persona, false, true).includes('{"skill":"store_items"'), "with a home");
  assert.ok(!workSystemPrompt(persona, false, false).includes("store_items"), "without a home");
  assert.ok(!workSystemPrompt(persona, false).includes("store_items"), "the home is not assumed");
  assert.ok(workSystemPrompt(persona, true, true).includes('{"skill":"improve_house"'), "a temporary house is told apart from a home");
  assert.ok(!workSystemPrompt(testPersona({ skills: ["drop_item"] }), false, true).includes("store_items"), "a persona's own list keeps its say");
});
