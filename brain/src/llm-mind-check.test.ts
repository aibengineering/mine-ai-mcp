// The order check as a call of the mind (plan 2026-12-10-order-completion-a8 T37): its model, prompt, lane and bad replies.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelCall } from "./brain-log.ts";
import { LlmMind, personaPrompt } from "./llm-mind.ts";
import type { Objective, StepRecord } from "./mind.ts";
import { orderCheckParts, orderCheckSystemPrompt } from "./order-end-check.ts";
import { fitPrompt, PROMPT_BUDGET } from "./prompt-budget.ts";
import { SHRINK_ORDER } from "./prompt-parts.ts";
import { ScriptedModel, testPersona } from "./testing-model.ts";

const signal = new AbortController().signal;
const objective: Objective = { text: "collect 2 dirt", requester: "Steve", purpose: null };
const steps: readonly StepRecord[] = [{ step: "collect 2 dirt", outcome: "done", detail: "collected 2 dirt" }];
const persona = testPersona();

/** A mind over scripted models with a check model; `calls` collects what `onCall` hears. */
function mindWithCheck(withCheck = true) {
  const models = { chat: new ScriptedModel("chat"), action: new ScriptedModel("action"), planner: new ScriptedModel("planner") };
  const check = new ScriptedModel("check");
  const calls: ModelCall[] = [];
  return { ...models, check, calls, mind: new LlmMind(withCheck ? { ...models, check } : models, (call) => calls.push(call)) };
}

test("a finished reply is the answer and a goes-on reply is not; the request is the check's prompt, in the shared lane at priority 4, on the check model alone", async () => {
  const { mind, check, action, chat, planner, calls } = mindWithCheck();
  check.reply({ finished: true });
  assert.equal(mind.checksOrders, true);
  assert.deepEqual(await mind.checkOrder({ persona, objective, steps }, signal), { finished: true, summary: "collect 2 dirt" });
  const system = orderCheckSystemPrompt(personaPrompt(persona));
  const user = fitPrompt(system, orderCheckParts({ objective, steps }), SHRINK_ORDER.check, PROMPT_BUDGET.check, 3.4).text;
  assert.deepEqual(check.requests[0], [{ role: "system", content: system }, { role: "user", content: user }]);
  assert.equal(calls[0]?.tier, "check");
  assert.deepEqual(check.options[0], { lane: "shared", priority: 4 });
  assert.deepEqual([action.requests.length, chat.requests.length, planner.requests.length], [0, 0, 0]);
  check.reply({ finished: false });
  assert.deepEqual(await mind.checkOrder({ persona, objective, steps }, signal), { finished: false }, "a goes-on reply");
});

test("a reply that is not a yes or no is repaired twice, then rejected as a bad reply after 3 requests", async () => {
  const { mind, check } = mindWithCheck();
  check.reply({ finished: "yes" }, { finished: "yes" }, { finished: "yes" });
  await assert.rejects(mind.checkOrder({ persona, objective, steps }, signal), /\[LLM_BAD_REPLY\]/u);
  assert.equal(check.requests.length, 3);
});

test("with no check model the mind does not check, asking fails, and no model is asked", async () => {
  const { mind, check, action, chat, planner } = mindWithCheck(false);
  assert.equal(mind.checksOrders, false);
  await assert.rejects(mind.checkOrder({ persona, objective, steps }, signal), /no check model/u);
  assert.deepEqual([check.requests.length, action.requests.length, chat.requests.length, planner.requests.length], [0, 0, 0, 0]);
});
