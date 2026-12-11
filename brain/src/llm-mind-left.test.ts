// How LlmMind reads the work reply's "left" field: the model's own "nothing" is its done (plan 2026-12-10-order-completion-a2 T9).
import assert from "node:assert/strict";
import test from "node:test";
import { goalSystemPrompt, workSystemPrompt } from "./llm-mind.ts";
import type { StepRecord, WorkInput } from "./mind.ts";
import { situationWorst } from "./prompt-fixtures.ts";
import { FakeRuntime, scriptedMind, testPersona } from "./testing.ts";
import { WORK_REPLY_FORMAT } from "./work-left.ts";

const signal = new AbortController().signal;
const wall: StepRecord = { step: "build stone-wall at 6 69 -14 facing east", outcome: "done", detail: "finished a stone wall, start at 6 69 -14" };
const part: StepRecord = { step: "level 16 -76 to 63 -29 at y 73", outcome: "done", detail: "leveled 1 of 3 tiles", goesOn: "tile 16,-76" };
const walk = { skill: "go_to", x: 1, y: 2, z: 3 } as const;

/** An order whose last step finished a wall. */
function workInput(overrides: Partial<WorkInput> = {}): WorkInput {
  return {
    persona: testPersona(),
    objective: { text: "build a stone wall", requester: "Steve", purpose: null },
    snapshot: new FakeRuntime().snapshot,
    places: [],
    areas: [],
    steps: [wall],
    paused: [],
    ...overrides,
  };
}

/** The decision on a reply the model gives each time it is asked, and what it was asked. */
async function decide(reply: object, input: WorkInput = workInput()) {
  const { action, mind } = scriptedMind();
  action.reply(reply, reply, reply);
  const decision = await mind.next(input, signal);
  return { decision, requests: action.requests };
}

test("left nothing beside a step ends an order or an own objective as done: the step is not run", async () => {
  for (const requester of ["Steve", null]) {
    const input = workInput({ objective: { text: "build a stone wall", requester, purpose: null } });
    const { decision, requests } = await decide({ thought: "wall built", left: "nothing", step: walk }, input);
    assert.deepEqual(decision, { kind: "done", summary: "wall built" }, String(requester));
    assert.equal(requests.length, 1, String(requester));
  }
});

test("a give_up, as a key or written as the step, wins over left nothing", async () => {
  for (const reply of [{ left: "nothing", give_up: "no cobblestone" }, { left: "nothing", step: { skill: "give_up", reason: "no cobblestone" } }]) {
    const { decision } = await decide(reply);
    assert.deepEqual(decision, { kind: "give_up", reason: "no cobblestone" }, JSON.stringify(reply));
  }
});

test("a done beside a left that names a part is still a done", async () => {
  const { decision } = await decide({ left: "give 8 oak_planks to Tester", done: "made the planks" });
  assert.deepEqual(decision, { kind: "done", summary: "made the planks" });
});

test("a left that is not a text is no repair round", async () => {
  const { decision, requests } = await decide({ left: ["nothing"], step: walk });
  assert.equal(decision.kind, "step");
  assert.equal(requests.length, 1);
});

test("left nothing right after a part that goes on is sent back once, then taken, told with the last step", async () => {
  const { decision, requests } = await decide({ left: "nothing" }, workInput({ steps: [part] }));
  assert.deepEqual(decision, { kind: "done", summary: part.step });
  assert.equal(requests.length, 2);
  assert.match(requests[1]?.at(-1)?.content ?? "", /said it goes on \(tile 16,-76\)/u);
});

test("the send-back after a part says that left must name what remains, and the step then runs", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ left: "nothing", step: walk }, { left: "2 tiles", step: walk });
  assert.equal((await mind.next(workInput({ steps: [part] }), signal)).kind, "step");
  assert.match(action.requests[1]?.at(-1)?.content ?? "", /else send the step again, with "left" saying what remains/u);
});

test("on a situation event left is not read: the shelter step runs", async () => {
  const situation = situationWorst();
  assert.equal(situation.deciding, true);
  assert.ok(situation.view.options.some((option) => option.form === '{"skill":"dig_shelter"}'), "the event offers the shelter");
  const { decision, requests } = await decide({ left: "nothing", step: { skill: "dig_shelter" } }, workInput({ situation }));
  assert.equal(decision.kind, "step");
  assert.equal(requests.length, 1);
});

test("the work system prompt ends with the reply format that asks what is left", () => {
  const prompt = workSystemPrompt(testPersona(), false);
  assert.ok(prompt.endsWith(`\n${WORK_REPLY_FORMAT}`), prompt.slice(-400));
  assert.ok(!prompt.includes('or {"done": "<what you achieved>"}\nor {"give_up"'), "the old format is gone");
});

test("the goal prompt asks for no left field", () => {
  assert.ok(!goalSystemPrompt(testPersona(), []).includes('"left"'));
});
