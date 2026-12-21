import assert from "node:assert/strict";
import test from "node:test";
import type { ModelCall } from "./brain-log.ts";
import { DRAWABLE_ACTIVITIES } from "./activity-draw.ts";
import { chatParts, chatSystemPrompt, goalSystemPrompt, LlmMind, workSystemPrompt } from "./llm-mind.ts";
import { fitPrompt, PROMPT_BUDGET, reservedTokens } from "./prompt-budget.ts";

import { goalParts, SHRINK_ORDER, situationEventPart, workParts } from "./prompt-parts.ts";
import { askedAgainWorst, chatP50, chatWorst, filler, goalP50, goalWorst, narrateWorst, situationWorst, stanceWorst, workHitWorst, workP50, workWorst } from "./prompt-fixtures.ts";
import { testPersona } from "./testing-model.ts";
import { ScriptedModel } from "./testing.ts";

const signal = new AbortController().signal;
const done = { done: "ok" };

/** A mind over scripted models; `calls` collects what `onCall` hears (none when `logged` is false, as the bench). */
function mindOver(logged = true) {
  const models = { chat: new ScriptedModel("chat"), action: new ScriptedModel("action"), planner: new ScriptedModel("planner") };
  const calls: ModelCall[] = [];
  return { ...models, calls, mind: new LlmMind(models, logged ? (call) => calls.push(call) : undefined) };
}

/** Characters of the median work prompt as the first call sends it: system and user message. */
function workP50Characters(): number {
  const input = workP50();
  return workSystemPrompt(input.persona, false).length + fitPrompt("", workParts(input), SHRINK_ORDER.work, Number.POSITIVE_INFINITY, 3.4).text.length;
}

test("a model with no token count fits with 3.4 characters per token", async () => {
  const { action, mind } = mindOver(false);
  action.reply(done);
  const input = workWorst();
  assert.deepEqual(await mind.next(input, signal), { kind: "done", summary: "ok" });
  const sent = action.requests[0]?.[1]?.content ?? "";
  const expected = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true), workParts(input), SHRINK_ORDER.work, PROMPT_BUDGET.work, 3.4);
  assert.equal(sent, expected.text);
  assert.ok(expected.shrunk.length > 0, "the worst case does shrink: the fit is not a no-op");
});

test("characters per token are learnt from the model's own first replies, clamped to 2.5..4", async () => {
  const chars = workP50Characters();
  /** The estimate of the second call after the first reply came with these counts. */
  const secondEstimate = async (first: { promptTokens: number | null; contextTokens: number | null }, ...before: string[]) => {
    const { action, calls, mind } = mindOver();
    action.reply(...before).replyCounted(first, done).reply(done);
    await mind.next(workP50(), signal);
    await mind.next(workP50(), signal);
    return calls[1]?.budget;
  };
  // 5 characters per token is over the clamp: 4 is used.
  assert.equal((await secondEstimate({ promptTokens: Math.round(chars / 5), contextTokens: null }))?.estimated, Math.ceil(chars / 4));
  // 3.0 is inside it.
  const three = (await secondEstimate({ promptTokens: Math.round(chars / 3), contextTokens: null }))?.estimated ?? 0;
  assert.ok(Math.abs(three - chars / 3) <= 2, `${three} tokens for ${chars} characters`);
  // 1 character per token is under the clamp: 2.5 is used.
  assert.equal((await secondEstimate({ promptTokens: chars, contextTokens: null }))?.estimated, Math.ceil(chars / 2.5));
  // A count at 95 % of the window or more is Ollama's count after cutting the prompt: not a sample.
  const cut = await secondEstimate({ promptTokens: 15_600, contextTokens: 16_384 });
  assert.equal(cut?.estimated, Math.ceil(chars / 3.4));
  assert.equal(cut?.tokens, PROMPT_BUDGET.work);
  // The count of a repair round is not a sample: only the first reply of a call is read.
  const repaired = await secondEstimate({ promptTokens: 7_000, contextTokens: null }, "not json");
  assert.equal(repaired?.estimated, Math.ceil(chars / 3.4));
});

test("a small window cuts the budget and still sends", async () => {
  const smallest = mindOver();
  smallest.action.replyCounted({ promptTokens: null, contextTokens: 4_096 }, done).reply(done);
  await smallest.mind.next(workP50(), signal);
  await smallest.mind.next(workWorst(), signal);
  assert.equal(smallest.calls[0]?.budget?.tokens, PROMPT_BUDGET.work, "unknown window before the first answer: the table value");
  assert.equal(smallest.calls[1]?.budget?.tokens, 2_048);

  const tiny = mindOver();
  tiny.action.replyCounted({ promptTokens: null, contextTokens: 2_048 }, done).reply(done);
  await tiny.mind.next(workP50(), signal);
  const decision = await tiny.mind.next(workWorst(), signal);
  assert.equal(tiny.calls[1]?.budget?.tokens, 1_024);
  assert.equal(tiny.calls[1]?.budget?.overBudget, true);
  assert.deepEqual(decision, { kind: "done", summary: "ok" });
  assert.equal(tiny.action.requests.length, 2, "the call still went");
});

test("every model call logs its budget", async () => {
  const { action, chat, planner, calls, mind } = mindOver();
  action.reply(done);
  chat.reply({ spoken_to: "Ayla", route: "talk", say: "hi" }, { say: "" }, { lines: ["welcome"] });
  planner.reply({ objective: "Build." });
  await mind.next(workWorst(), signal);
  await mind.chat(chatP50(), signal);
  await mind.chooseObjective(goalP50(), signal);
  await mind.narrate(narrateWorst(), signal);
  await mind.signLines({ persona: narrateWorst().persona, occasion: "claim", owner: "Steve", what: "a house" }, signal);
  assert.equal(PROMPT_BUDGET.sign, 6000);
  assert.deepEqual(calls.map((call) => call.tier), ["work", "chat", "goal", "narrate", "sign"]);
  for (const call of calls) {
    assert.equal(call.budget?.tokens, PROMPT_BUDGET[call.tier]);
    assert.ok(Number.isInteger(call.budget?.estimated) && (call.budget?.estimated ?? 0) > 0, call.tier);
    assert.equal(typeof call.budget?.overBudget, "boolean");
  }
  assert.ok((calls[0]?.budget?.shrunk.length ?? 0) > 0, "the worst work prompt names what shrank");
  assert.deepEqual(calls[1]?.budget?.shrunk, []);
});

test("a hit event at its worst is sent within the work budget, its facts, carry-on and fight-back options in the message", async () => {
  // The measured floor (prompt-parts.test.ts) fits the budget, so the call's estimate stays within the table value.
  const { action, calls, mind } = mindOver();
  action.reply(done);
  const input = workHitWorst();
  await mind.next(input, signal);
  assert.ok((calls[0]?.budget?.estimated ?? Number.POSITIVE_INFINITY) <= PROMPT_BUDGET.work, `${calls[0]?.budget?.estimated} tokens`);
  const sent = action.requests[0]?.[1]?.content ?? "";
  assert.ok(sent.includes("- Event: Attackerxxxxxxxx hit you."), "the event line is sent");
  // The relation line is the last kept fact; the facts the model weighs go with it even in a prompt cut to the floor.
  assert.ok(sent.includes(input.situation!.view.kept.at(-1)!), "the attacker's relation line is sent");
  assert.ok(sent.includes("carry on with"), "the carry-on option is sent");
  assert.ok(sent.includes(`fight back: {"skill":"fight_player","player":"Attackerxxxxxxxx"}`), "the fight-back option is sent");
});

test("repair rounds resend the fitted text", async () => {
  const { action, calls, mind } = mindOver();
  action.reply("not json", done);
  await mind.next(workWorst(), signal);
  assert.ok((calls[0]?.budget?.shrunk.length ?? 0) > 0);
  assert.equal(action.requests[1]?.length, 4, "system, request, the bad reply, the repair request");
  assert.equal(action.requests[1]?.[1]?.content, action.requests[0]?.[1]?.content);
});

test("a call that fails is logged with its budget too", async () => {
  const { action, calls, mind } = mindOver();
  action.reply("nope", "still nope", "nope again");
  await assert.rejects(mind.next(workWorst(), signal), /\[LLM_BAD_REPLY\]/u);
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.error ?? "", /^\[LLM_BAD_REPLY\]/u);
  assert.equal(calls[0]?.budget?.tokens, PROMPT_BUDGET.work);
  assert.ok((calls[0]?.budget?.shrunk.length ?? 0) > 0);
});

test("the chat request is the chat parts fitted into the budget", async () => {
  const { chat, mind } = mindOver();
  chat.reply({ spoken_to: "Ayla", route: "talk", say: "hi" });
  const input = chatP50();
  await mind.chat(input, signal);
  const expected = fitPrompt(chatSystemPrompt(input.persona, true), chatParts(input, true), SHRINK_ORDER.chat, PROMPT_BUDGET.chat, 3.4);
  assert.equal(chat.requests[0]?.[1]?.content, expected.text);
});

/** The room a tier has after the reservations of the ledger (`reservedTokens`): what its parts must fit. */
const room = (tier: "work" | "goal" | "chat"): number => PROMPT_BUDGET[tier] - reservedTokens(tier);

test("the worst work prompt with a stance, its refusal and eight fights fits the work room at floor", () => {
  for (const unknownLast of [false, true]) {
    const view = stanceWorst(unknownLast);
    const input = { ...workWorst(), combatStance: view, situation: askedAgainWorst(view) };
    const fitted = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
    assert.match(fitted.text, /combat stance /u);
    assert.ok(fitted.estimated <= room("work"), `unknown last ${unknownLast}: ${fitted.estimated} tokens against ${room("work")}`);
  }
});

test("the worst chat prompt with a stance fits the chat room at floor", () => {
  const input = { ...chatWorst(), combatStance: stanceWorst() };
  const fitted = fitPrompt(chatSystemPrompt(input.persona, true), chatParts(input, true), SHRINK_ORDER.chat, room("chat"), 3.4);
  assert.match(fitted.text, /combat stance /u);
  assert.ok(fitted.estimated <= room("chat"), `${fitted.estimated} tokens against ${room("chat")}`);
});

test("the worst goal prompt with a stance fits the goal room at floor", () => {
  const input = { ...goalWorst(), combatStance: stanceWorst() };
  const fitted = fitPrompt(goalSystemPrompt(input.persona, DRAWABLE_ACTIVITIES), goalParts(input), SHRINK_ORDER.goal, room("goal"), 3.4);
  assert.match(fitted.text, /combat stance /u);
  assert.match(fitted.text, /You have stayed within 16 blocks/u);
  assert.ok(fitted.estimated <= room("goal"), `${fitted.estimated} tokens against ${room("goal")}`);
});

/** Six persona stances of 24-character names, each with the four facts `stanceUsage` prints (actions.ts:184-192). */
function sixMaximalStances() {
  return Object.fromEntries(Array.from({ length: 6 }, (_, index) => [filler(24, `own-${index}`), { engagement: "defend_only", engage_min_health: 16, critical_health: 12, recover_to_health: 20, prefer_ranged: true }]));
}

test("six maximal persona stances keep the work prompt within the work room at floor", () => {
  const input = { ...workWorst(), persona: testPersona({ goal: "build yourself a base", description: filler(1900, "persona"), combatStances: sixMaximalStances() }) };
  const system = workSystemPrompt(input.persona, true, input.hasHome === true);
  for (const name of Object.keys(input.persona.combatStances ?? {})) {
    assert.ok(system.includes(`${name} = pursue 16+, cover below 12, heal to 20, bow with arrows, else up close`), `${name} prints its four facts`);
  }
  const fitted = fitPrompt(system, workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
});

test("the worst respawn keeps its death-trip facts whole at the work room (plan 2026-12-11-l5-death-trips T2 step 4)", () => {
  const input = { ...workWorst(), situation: situationWorst() };
  const fitted = fitPrompt(workSystemPrompt(input.persona, input.ownsTemporaryHouse === true, input.hasHome === true), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.match(fitted.text, /- Facts: /u);
  assert.match(fitted.text, /your things lie 6 blocks below the surface \(surface at y 59\), in a cave; when you died there, hostile mobs within 16 blocks/u);
  assert.match(fitted.text, /the game shows you these hostile mobs within 16 blocks of your things now/u);
  assert.match(fitted.text, /you carry no weapon \(bare hands, no bow with arrows\)/u);
  assert.match(fitted.text, /the game shows you these hostile mobs at the place you died on the straight way home/u);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
});

// The combined case below sheds its facts line even at 9000 (measured 2026-12-11: 8801 estimated, facts line dropped):
// it is the stance, refusal and respawn at once; the test keeps its fit, not its facts.
test("the combined work case (six maximal stances, the worst stance view and its situation) fits the work room at floor", () => {
  const view = stanceWorst(true);
  const input = { ...workWorst(), persona: testPersona({ goal: "build yourself a base", description: filler(1900, "persona"), combatStances: sixMaximalStances() }), combatStance: view, situation: askedAgainWorst(view) };
  const fitted = fitPrompt(workSystemPrompt(input.persona, true, input.hasHome === true), workParts(input), SHRINK_ORDER.work, room("work"), 3.4);
  assert.match(fitted.text, /combat stance /u);
  assert.match(fitted.text, /Your last answer \{"skill":"dig_shelter","minutes":15\} was not offered/u);
  assert.match(fitted.text, /You have stayed within 16 blocks/u);
  assert.ok(fitted.estimated <= room("work"), `${fitted.estimated} tokens against ${room("work")}`);
});

test("the worst respawn event keeps the fight reflex option at both shrink levels it is rendered at", () => {
  const view = stanceWorst();
  const event = situationEventPart(situationWorst(view));
  assert.ok(event.maxLevel > 0, "the event part shrinks");
  for (let level = 0; level <= event.maxLevel; level++) {
    assert.match(event.render(level), /change how your fight reflex acts \(now /u, `level ${level}`);
  }
});
