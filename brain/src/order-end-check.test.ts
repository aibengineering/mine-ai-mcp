import assert from "node:assert/strict";
import test from "node:test";
import type { Objective, StepRecord } from "./mind.ts";
import { ORDER_CHECK_RULES, orderCheckParts, orderCheckRuns, orderCheckSystemPrompt, readOrderCheck, workGoesOn } from "./order-end-check.ts";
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
    // The bench's B8 (plan 2026-12-10-order-completion-a8): the plain question, a give to the one named.
    'You now check one order you were given, without taking any step: is every part of it done? You get the order, who gave it, and the steps you took for it, numbered, each with its result.\n- The parts of an order are each thing to make, build, level, fetch, place or give, and each place to be at. "me" in the order is whoever gave it.\n- A part is done only when a step\'s result shows it done. A step that only prepared a part (walking there, fetching or crafting what it needs) did not do it. Making or fetching something for someone is not giving it to them, and giving it to someone else than the one the order names is not either, also when that is whoever gave the order: only a step that gave it to the one named did it. Never count what no result says.\n- "finished" is true only when every part is done.\nReply with only one JSON object: {"finished": <true or false>}.',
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

const yes = { finished: true };
const stepOf = (step: string, outcome: StepRecord["outcome"], goesOn?: string): StepRecord => ({ step, outcome, detail: "d", ...(goesOn === undefined ? {} : { goesOn }) });

test("a finished reply ends the order and its summary names the steps that ended done, newest first", () => {
  assert.deepEqual(readOrderCheck(yes, wallSteps), { finished: true, summary: "build stone-wall at 6 69 -14 facing east; get 64 cobblestone" });
  const fetched = [...wallSteps, stepOf("get 5 iron_ingot", "done")];
  assert.deepEqual(readOrderCheck(yes, fetched), { finished: true, summary: "get 5 iron_ingot; build stone-wall at 6 69 -14 facing east; get 64 cobblestone" });
  // A step that went on is not named, a failed one neither.
  const steps = [stepOf("build a house", "done", "stage 4 is left"), stepOf("get 4 oak_log", "failed"), stepOf("get 2 sand", "done")];
  assert.deepEqual(readOrderCheck(yes, steps), { finished: true, summary: "get 2 sand" });
});

test("a label that ended done twice is named once; long labels are cut to 200 characters", () => {
  const twice = [stepOf("get 3 oak_log", "done"), stepOf("get 2 sand", "done"), stepOf("get 3 oak_log", "done")];
  assert.deepEqual(readOrderCheck(yes, twice), { finished: true, summary: "get 3 oak_log; get 2 sand" });
  const long = [stepOf("a".repeat(150), "done"), stepOf("b".repeat(150), "done")];
  const answer = readOrderCheck(yes, long);
  assert.ok(answer.finished);
  assert.equal(answer.summary, `${"b".repeat(150)}; ${"a".repeat(47)}…`);
  assert.equal(answer.summary.length, 200);
});

test("the labels counted are the last 20 steps shown, as the check is shown them", () => {
  const answer = readOrderCheck(yes, Array.from({ length: 21 }, (_, index) => stepOf(`s${index + 1}`, "done")));
  assert.ok(answer.finished);
  const named = answer.summary.split("; ");
  assert.equal(named.length, 20);
  assert.equal(named[0], "s21", "the newest first");
  assert.equal(named.at(-1), "s2", "the oldest shown step is named, the 21st from the last is not");
});

test("a reply that finished is false ends nothing; one that is not a boolean, or has none, is a bad reply", () => {
  assert.deepEqual(readOrderCheck({ finished: false }, wallSteps), { finished: false });
  const bad: readonly [string, unknown][] = [
    ["finished as text", { finished: "true" }],
    ["no finished", {}],
    ["finished as a number", { finished: 1 }],
  ];
  for (const [name, json] of bad) assert.throws(() => readOrderCheck(json, wallSteps), { name: "ZodError" }, name);
});

// Lena#250 (plan 2026-12-10-order-completion-a7 T30): a house with "stages 3-3 of 4" built was called finished.
const lena: readonly StepRecord[] = [stepOf("build a house", "done", "stage 4 is left"), stepOf("get 4 oak_log", "done")];

test("workGoesOn: a step that goes on holds the order open until the same label ends done without it", () => {
  assert.equal(workGoesOn(lena), true, "Lena#250: the house goes on, a fetch ended done after it");
  assert.equal(workGoesOn([...lena, stepOf("build a house", "done")]), false, "the house ended done without goesOn");
  assert.equal(workGoesOn([...lena, stepOf("build a house", "failed")]), true, "the later one failed");
  assert.equal(workGoesOn([...lena, stepOf("build a house", "interrupted")]), true, "the later one was interrupted");
  assert.equal(workGoesOn([...lena, stepOf("get 2 sand", "done")]), true, "another label done");
  assert.equal(workGoesOn([stepOf("build a house", "done"), stepOf("get 4 oak_log", "done")]), false, "no goesOn");
  assert.equal(workGoesOn([]), false, "no step");
  assert.equal(workGoesOn([...lena, stepOf("build a house", "done", "stage 4 is left")]), true, "the later one goes on too");
});

// T38: the build of "build another one right next to it" went on at "10 70 -14" and finished at "9 70 -14": a label holds
// coordinates the model words anew at each resume, so the skill closes the step that went on (plan a8 T39).
const skilled = (skill: StepRecord["skill"], step: string, outcome: StepRecord["outcome"], goesOn?: string): StepRecord => ({ ...stepOf(step, outcome, goesOn), skill });
const wallGoesOn = skilled("build", "build the stone-wall wall at 10 70 -14", "done", "stage 1");
const fetched = skilled("get_items", "get 8 cobblestone", "done");
const wallWhole = skilled("build", "build the stone-wall wall at 9 70 -14", "done");

test("workGoesOn: a step that goes on is closed by a later whole step of the same skill, whatever its label", () => {
  assert.equal(workGoesOn([wallGoesOn, fetched, wallWhole]), false, "the same skill ended done whole with another label");
  assert.equal(workGoesOn([wallGoesOn, fetched, { ...wallWhole, outcome: "failed" }]), true, "the later build failed");
  assert.equal(workGoesOn([wallGoesOn, fetched, { ...wallWhole, outcome: "interrupted" }]), true, "the later build was interrupted");
  assert.equal(workGoesOn([wallGoesOn, fetched, { ...wallWhole, goesOn: "stage 2" }]), true, "the later build goes on too");
  assert.equal(workGoesOn([wallGoesOn, fetched, skilled("get_items", "get 2 sand", "done")]), true, "another skill done whole closes nothing");
  const leveled = skilled("level_area", "level 1 2 to 3 4 at y 64", "done", "tile 1,2");
  assert.equal(workGoesOn([wallGoesOn, leveled, wallWhole]), true, "the build is closed, the level_area still goes on");
  assert.equal(workGoesOn([wallGoesOn, leveled, wallWhole, skilled("level_area", "level 5 6 to 7 8 at y 64", "done")]), false, "both closed by their own skill");
});

test("workGoesOn: when either step has no skill, the same label closes it, as before", () => {
  const plain = stepOf("build a house", "done", "stage 4 is left"); // the label cases with no skill at all: the test above
  assert.equal(workGoesOn([{ ...plain, skill: "build" }, stepOf("build a house at 1 2 3", "done")]), true, "the earlier has a skill, the later none: another label");
  assert.equal(workGoesOn([{ ...plain, skill: "build" }, stepOf("build a house", "done")]), false, "the earlier has a skill, the later none: the same label");
  assert.equal(workGoesOn([plain, { ...stepOf("build a house at 1 2 3", "done"), skill: "build" }]), true, "the later has a skill, the earlier none: another label");
});

test("workGoesOn looks only at the last 20 steps: a goesOn older than the 20 shown holds nothing", () => {
  const later = (count: number): StepRecord[] => Array.from({ length: count }, (_, index) => stepOf(`get ${index + 1} sand`, "done"));
  assert.equal(workGoesOn([stepOf("build a house", "done", "stage 4 is left"), ...later(20)]), false, "the goesOn is the 21st from the last");
  assert.equal(workGoesOn([stepOf("build a house", "done", "stage 4 is left"), ...later(19)]), true, "the 20th from the last still counts");
});
