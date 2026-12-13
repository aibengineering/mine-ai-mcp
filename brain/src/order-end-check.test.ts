import assert from "node:assert/strict";
import test from "node:test";
import type { Objective, StepRecord } from "./mind.ts";
import {
  ORDER_CHECK_PLAIN_RULES,
  ORDER_CHECK_RULES,
  orderCheckParts,
  orderCheckRuns,
  orderCheckSystemPrompt,
  orderPlainCheckSystemPrompt,
  readOrderCheck,
  readOrderPlainCheck,
} from "./order-end-check.ts";
import { filler, stepRecords } from "./prompt-fixtures.ts";
import { fitPrompt } from "./prompt-budget.ts";

const order: Objective = { text: "build a stone wall", requester: "Tester", purpose: null };

/** A get done, a build that failed, the same build done. */
const wallSteps: readonly StepRecord[] = [
  { step: "get 64 cobblestone", outcome: "done", detail: filler(400) },
  { step: "build stone-wall at 6 69 -14 facing east", outcome: "failed", detail: "Tester stands in a cell of it" },
  { step: "build stone-wall at 6 69 -14 facing east", outcome: "done", detail: "finished a stone wall, start at 6 69 -14" },
];

const lineCut = (detail: string, chars: number) => `${detail.slice(0, chars - 1)}…`;

test("the check runs only after an order's step that ended done and does not go on", () => {
  const done: StepRecord = { step: "build stone-wall", outcome: "done", detail: "finished" };
  assert.equal(orderCheckRuns(order, false, done), true, "an order's last step done");
  assert.equal(orderCheckRuns(order, false, { ...done, goesOn: "tile 16,-76" }), false, "goes on");
  assert.equal(orderCheckRuns(order, false, { ...done, outcome: "failed" }), false, "failed");
  assert.equal(orderCheckRuns(order, false, { ...done, outcome: "interrupted" }), false, "interrupted");
  assert.equal(orderCheckRuns({ ...order, requester: null }, false, done), false, "an own objective");
  assert.equal(orderCheckRuns(order, true, done), false, "a situation event");
  assert.equal(orderCheckRuns(order, false, undefined), false, "no step yet");
});

test("the system prompt is the persona and then the check's rules", () => {
  assert.equal(orderCheckSystemPrompt("P"), `P\n\n${ORDER_CHECK_RULES}`);
  assert.equal(
    ORDER_CHECK_RULES,
    'You now check one order you were given, without taking any step: is every part of it done? You get the order, who gave it, and the steps you took for it, numbered, each with its result.\n- List the parts the order asks for: each thing to make, build, level, fetch, place or give, and each place to be at. "me" in the order is whoever gave it.\n- For each part, give the number of the step whose result shows that part done, or 0 when no result shows it. A step that only prepared a part (walking there, fetching or crafting what it needs) did not do it; making or fetching something for someone is not giving it to them: only a give step that succeeded gave it. Never count what no result says.\n- "finished" is true only when every part has a step.\nReply with only one JSON object: {"parts": [{"part": "<a part the order asks for>", "step": <the number of the step that did it, or 0>}], "finished": <true or false>}.',
  );
});

/** The user message of the check, nothing shrunk. */
function shownText(steps: readonly StepRecord[]): string {
  return fitPrompt("", orderCheckParts({ objective: order, steps }), ["steps"], Number.POSITIVE_INFINITY, 3.4).text;
}

/** The steps block at a level. */
function stepsBlock(steps: readonly StepRecord[], level: number): string[] {
  const found = orderCheckParts({ objective: order, steps }).find((part) => part.key === "steps");
  assert.ok(found, "a steps part");
  return found.render(level).split("\n");
}

test("the user message is the order, the numbered steps (older details cut, the last two whole) and the question", () => {
  const [first, second, third] = wallSteps as [StepRecord, StepRecord, StepRecord];
  assert.equal(
    shownText(wallSteps),
    [
      'Order (asked by Tester): "build a stone wall"',
      [
        "Steps you took for it, oldest first:",
        `1. get 64 cobblestone -> done: ${lineCut(first.detail, 300)}`,
        `2. ${second.step} -> failed: Tester stands in a cell of it`,
        `3. ${third.step} -> done: finished a stone wall, start at 6 69 -14`,
      ].join("\n"),
      "Is every part of the order done?",
    ].join("\n\n"),
  );
  // The last two steps are never cut, however long their result.
  const long = stepsBlock(stepRecords(3, 500), 1);
  assert.equal(long[2], `2. get 2 oak_log -> done: ${stepRecords(3, 500)[1]!.detail}`);
  assert.equal(long[3], `3. get 3 oak_log -> failed: ${stepRecords(3, 500)[2]!.detail}`);
  assert.equal(stepsBlock([], 0).join("\n"), "Steps you took for it: none.");
});

test("shrunk, an older detail is cut to 160 characters", () => {
  const lines = stepsBlock(wallSteps, 1);
  assert.equal(lines.length, 4);
  assert.equal(lines[1], `1. get 64 cobblestone -> done: ${lineCut(wallSteps[0]!.detail, 160)}`);
});

test("at every level only the last 20 steps are shown, numbered from 1", () => {
  const expected = Array.from({ length: 20 }, (_, index) => `${index + 1}. get ${index + 2}`);
  for (const level of [0, 1]) {
    const lines = stepsBlock(stepRecords(21, 40), level).slice(1);
    assert.deepEqual(lines.map((line) => line.split(" ").slice(0, 3).join(" ")), expected, `level ${level}`);
  }
});

const reply = (step: number | string, finished = true, text = "a stone wall at 6 69 -14") => ({ parts: [{ part: text, step }], finished });

test("a finished reply ends the order only when each part cites a step that ended done", () => {
  const finished = { finished: true, summary: "a stone wall at 6 69 -14" };
  const contradicted = { finished: false, why: "contradicted" };
  assert.deepEqual(readOrderCheck(reply(3), wallSteps), finished);
  assert.deepEqual(readOrderCheck(reply("3"), wallSteps), finished, "a step number sent as text");
  assert.deepEqual(readOrderCheck(reply(2), wallSteps), contradicted, "a failed step");
  assert.deepEqual(readOrderCheck(reply(0), wallSteps), contradicted, "no step");
  assert.deepEqual(readOrderCheck(reply(4), wallSteps), contradicted, "past the steps shown");
  assert.deepEqual(readOrderCheck({ parts: [], finished: true }, wallSteps), contradicted, "no parts");
  assert.deepEqual(readOrderCheck({ parts: [{ part: "a", step: 3 }, { part: "b", step: 0 }], finished: true }, wallSteps), contradicted, "one part of two");
  assert.deepEqual(readOrderCheck(reply(3, false), wallSteps), { finished: false, why: "goes on" });
  assert.throws(() => readOrderCheck({ finished: "yes" }, wallSteps), { name: "ZodError" });
  // A cited number is a line of the 20 shown, not of the whole record: of 21, the failed 3rd record is line 2.
  const many = stepRecords(21, 40);
  for (const [line, answer] of [[1, true], [2, false], [21, false]] as const) assert.equal(readOrderCheck(reply(line), many).finished, answer, `line ${line}`);
});

test("a reply with one field of the wrong type or out of bounds is a bad reply, never read as an answer", () => {
  const bad: readonly [string, unknown][] = [
    ["finished as text", { parts: [{ part: "a", step: 3 }], finished: "false" }],
    ["a negative step", reply(-1)],
    ["a step that is no whole number", reply(1.5)],
    ["a part that is no text", { parts: [{ part: 1, step: 3 }], finished: true }],
    ["no parts", { finished: false }],
  ];
  for (const [name, json] of bad) assert.throws(() => readOrderCheck(json, wallSteps), { name: "ZodError" }, name);
});

test("the summary joins the parts' texts, cut to 200 characters, else is the last step", () => {
  const summaryOf = (json: unknown) => {
    const answer = readOrderCheck(json, wallSteps);
    assert.ok(answer.finished);
    return answer.summary;
  };
  assert.equal(summaryOf({ parts: [{ part: " a wall ", step: 3 }, { part: " ", step: 1 }, { part: "cobblestone", step: 1 }], finished: true }), "a wall; cobblestone");
  assert.equal(summaryOf(reply(3, true, "x".repeat(300))), `${"x".repeat(199)}…`);
  assert.equal(summaryOf(reply(3, true, " ")), "build stone-wall at 6 69 -14 facing east");
});

// ---- B2, the check as a plain question (plan 2026-12-10-order-completion-a5 T21) ----------------------------------------

test("B2's system prompt is the persona and then its rules", () => {
  assert.equal(
    ORDER_CHECK_PLAIN_RULES,
    'You now check one order you were given, without taking any step: is every part of it done? You get the order, who gave it, and the steps you took for it, numbered, each with its result.\n- The parts of an order are each thing to make, build, level, fetch, place or give, and each place to be at. "me" in the order is whoever gave it.\n- A part is done only when a step\'s result shows it done. A step that only prepared a part (walking there, fetching or crafting what it needs) did not do it; making or fetching something for someone is not giving it to them: only a give step that succeeded gave it. Never count what no result says.\n- "finished" is true only when every part is done.\nReply with only one JSON object: {"finished": <true or false>}.',
  );
  assert.equal(orderPlainCheckSystemPrompt("P"), `P\n\n${ORDER_CHECK_PLAIN_RULES}`);
});

test("B2 is one change against B1: only the parts list and the step numbers are gone", () => {
  const b1 = ORDER_CHECK_RULES.split("\n");
  const b2 = ORDER_CHECK_PLAIN_RULES.split("\n");
  assert.equal(b1.length, 5);
  assert.equal(b2.length, 5);
  assert.equal(b2[0], b1[0]);
  const rewritten: readonly [number, string, string][] = [
    [1, "List the parts the order asks for: each thing", "The parts of an order are each thing"],
    [2, "For each part, give the number of the step whose result shows that part done, or 0 when no result shows it.", "A part is done only when a step's result shows it done."],
    [3, "has a step.", "is done."],
  ];
  for (const [line, was, now] of rewritten) {
    assert.ok(b1[line]?.includes(was), `B1's line ${line + 1} holds the replaced text`);
    assert.equal(b2[line], b1[line]?.replace(was, now), `line ${line + 1}`);
  }});

test("B2 reads only finished: no part to check against the steps, and the summary is the last shown step", () => {
  const finished = { finished: true, summary: "build stone-wall at 6 69 -14 facing east" };
  assert.deepEqual(readOrderPlainCheck({ finished: true }, wallSteps), finished);
  assert.deepEqual(readOrderPlainCheck({ finished: false }, wallSteps), { finished: false, why: "goes on" });
  assert.deepEqual(readOrderPlainCheck({ parts: [{ part: "x", step: 0 }], finished: true }, wallSteps), finished, "listed parts are ignored");
  assert.throws(() => readOrderPlainCheck({ finished: "yes" }, wallSteps), { name: "ZodError" });
  assert.throws(() => readOrderPlainCheck({}, wallSteps), { name: "ZodError" });
  const summaryOf = (steps: readonly StepRecord[]) => {
    const answer = readOrderPlainCheck({ finished: true }, steps);
    assert.ok(answer.finished);
    return answer.summary;
  };
  assert.equal(summaryOf(stepRecords(21, 40)), stepRecords(21, 40)[20]!.step);
  assert.equal(summaryOf([{ step: "x".repeat(250), outcome: "done", detail: "" }]), `${"x".repeat(199)}…`);
});
