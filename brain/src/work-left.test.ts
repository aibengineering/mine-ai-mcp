// The work reply's "left" field read alone (plan 2026-12-10-order-completion-a2 T9).
import assert from "node:assert/strict";
import test from "node:test";
import type { StepRecord } from "./mind.ts";
import { leftDoneSummary, leftIsNothing, WORK_REPLY_FORMAT } from "./work-left.ts";

test("only the word nothing says nothing is left, its case and trailing dot set aside", () => {
  for (const left of ["nothing", " Nothing.", "NOTHING!", "nothing\n"]) assert.equal(leftIsNothing(left), true, JSON.stringify(left));
  for (const left of ["nothing left", "nothing, all done", "", "give the planks to Tester", 0, null, undefined, ["nothing"]]) {
    assert.equal(leftIsNothing(left), false, JSON.stringify(left));
  }
});

test("the summary of a nothing-left reply is its done, else its thought, else the last step", () => {
  const wall: StepRecord = { step: "build stone-wall at 6 69 -14 facing east", outcome: "done", detail: "finished a stone wall" };
  assert.equal(leftDoneSummary({ done: "built", thought: "x" }, wall), "built");
  assert.equal(leftDoneSummary({ thought: "wall built" }, wall), "wall built");
  assert.equal(leftDoneSummary({ thought: "" }, wall), "build stone-wall at 6 69 -14 facing east");
  assert.equal(leftDoneSummary({ done: "", thought: "" }, wall), "build stone-wall at 6 69 -14 facing east", "an empty done is not told to the asker");
  assert.equal(leftDoneSummary({ thought: "" }, undefined), "");
});

test("the reply format asks what is left and says that nothing ends the objective", () => {
  assert.equal(WORK_REPLY_FORMAT, 'Reply with only one JSON object: {"thought": "<one short sentence>", "left": "<what of the objective is left, or nothing>", "step": {...}}, or {"thought": "<one short sentence>", "left": "nothing", "done": "<what you achieved>"}, or {"give_up": "<why>"}. "left": "nothing" ends the objective; a step beside it is not run.');
});
