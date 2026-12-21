import assert from "node:assert/strict";
import test from "node:test";
import type { StepRecord } from "./mind.ts";
import { failureClass, loopVerdict, type LoopState } from "./step-loop-rules.ts";

const LIMITS = { maxSameStepInARow: 3, maxSkillFailuresInARow: 6 };

const failed = (step: string, detail: string): StepRecord => ({ step, outcome: "failed", detail });
const done = (step: string, detail: string): StepRecord => ({ step, outcome: "done", detail });

/** The state after `steps` ran, each leaving the inventory in `carried` (one entry per step). */
function stateAfter(steps: StepRecord[], carried: (string | null)[] = steps.map(() => "dirt:1")): LoopState {
  return { steps, carried, failing: { skill: "", count: 0 } };
}

function verdictOf(state: LoopState, skill = "collect_block", limits = LIMITS): string | null {
  return loopVerdict(state, state.steps.at(-1)!, skill, limits);
}

test("the same step failing the same way in a row ends the objective", () => {
  const lost = failed("collect 5 birch_log", "no birch_log within 64 blocks");
  assert.equal(verdictOf(stateAfter([lost, lost])), null);
  assert.equal(verdictOf(stateAfter([lost, lost, lost])), "collect 5 birch_log failed the same way 3 times in a row: no birch_log within 64 blocks");
});

test("the same step done in a row with the inventory unchanged changed nothing; with it changing, it is the same step not reaching the objective", () => {
  const collect = done("collect 32 cobblestone", "collected 32 cobblestone");
  assert.equal(verdictOf(stateAfter([collect, collect, collect], ["a:1", "a:1", "a:1"])), "collect 32 cobblestone changed nothing 3 times in a row: collected 32 cobblestone");
  assert.equal(verdictOf(stateAfter([collect, collect, collect], ["a:1", "a:33", "a:65"])), "the same step (collect 32 cobblestone) was done 3 times in a row and the objective is not reached");
});

test("a drop that worked is never counted as gaining, whatever the inventory did", () => {
  const drop = done("drop 4 dirt", "dropped 4 dirt");
  assert.equal(verdictOf(stateAfter([drop, drop, drop], ["a:9", "a:5", "a:9"]), "drop_item"), "drop 4 dirt changed nothing 3 times in a row: dropped 4 dirt");
});

test("one job done part by part with the same step is no stuck step; a part named twice or not named ends it", () => {
  // One build step per stage: each record is that step done, `part` what it names as still the same job.
  const records = (...parts: (string | undefined)[]) => parts.map((part, index): StepRecord => ({ ...done("build house", `did part ${index}`), ...(part !== undefined && { goesOn: part }) }));
  const stuck = "the same step (build house) was done 3 times in a row and the objective is not reached";
  const verdict = (...parts: (string | undefined)[]) => verdictOf(stateAfter(records(...parts)), "build");
  assert.equal(verdict("a", "b", "c"), null);
  assert.equal(verdict("a", "b", undefined), null, "the newest is the finish");
  assert.equal(verdict("a", undefined, undefined), stuck);
  assert.equal(verdict(undefined, "b", "c"), stuck, "the oldest of the three did not go on");
  assert.equal(verdict("a", undefined, "c"), stuck, "the middle one did not go on");
  assert.equal(verdict("a", "b", "a"), stuck, "the part named twice");
  assert.equal(verdict("a", "a", "b"), stuck, "the part named twice");
  const same = { ...done("build house", "did the same"), goesOn: "a" };
  assert.equal(verdictOf(stateAfter([same, same, same]), "build"), "build house changed nothing 3 times in a row: did the same");
});

test("a store that worked is never counted as gaining, whatever the inventory did: the same store three times changed nothing", () => {
  const store = done("store all cobblestone at home", "stored 64 cobblestone in your home chest at 1 64 -2");
  assert.equal(verdictOf(stateAfter([store, store, store], ["a:64", "a:0", "a:64"]), "store_items"), "store all cobblestone at home changed nothing 3 times in a row: stored 64 cobblestone in your home chest at 1 64 -2");
  assert.equal(verdictOf(stateAfter([store, store, store], ["a:64", "a:0", "a:64"]), "get_items"), "the same step (store all cobblestone at home) was done 3 times in a row and the objective is not reached", "a skill that is not a drop or a store still gains when the inventory changes");
});

test("a failure or another step in between breaks the in-a-row count of the same step", () => {
  const collect = done("collect 16 dirt", "collected 16 dirt");
  const sand = done("collect 16 sand", "collected 16 sand");
  assert.equal(verdictOf(stateAfter([collect, sand, collect], ["a:1", "a:2", "a:3"])), null);
  assert.equal(verdictOf(stateAfter([collect, failed("collect 16 dirt", "no dirt"), collect], ["a:1", "a:2", "a:3"])), null);
});

test("the same failure between other steps ends the objective", () => {
  const lost = failed("collect 5 birch_log", "no birch_log within 64 blocks");
  const craft = failed("craft 1 birch_thing", "no such item");
  assert.equal(verdictOf(stateAfter([lost, craft, lost, craft, lost])), "collect 5 birch_log failed the same way 3 times: no birch_log within 64 blocks");
  assert.equal(verdictOf(stateAfter([lost, craft, lost])), null);
});

test("a failed step written differently but with the same detail counts as the same failure", () => {
  const detail = "25 not tillable (air)";
  const steps = [failed("farm wheat", detail), failed("farm wheat 5x5", detail), failed("farm carrots", detail)];
  assert.equal(verdictOf(stateAfter(steps)), "farm carrots failed the same way 3 times: 25 not tillable (air)");
});

test("one skill failing in a row, however it is tried, ends the objective at the limit and any other outcome resets the count", () => {
  const state = stateAfter([failed("a", "x1")]);
  state.failing = { skill: "collect_block", count: 5 };
  assert.equal(verdictOf(state, "collect_block"), "collect block failed 6 times in a row, whichever way it was tried; the last: x1");
  assert.deepEqual(state.failing, { skill: "collect_block", count: 6 });
  const other = stateAfter([done("b", "ok")]);
  other.failing = { skill: "collect_block", count: 5 };
  assert.equal(verdictOf(other, "craft_item"), null);
  assert.deepEqual(other.failing, { skill: "", count: 0 });
});

test("an interrupted step ends nothing and leaves the failure streak as it was", () => {
  const state = stateAfter([done("a", "ok"), done("a", "ok"), { step: "a", outcome: "interrupted", detail: "set aside" }]);
  state.failing = { skill: "collect_block", count: 4 };
  assert.equal(verdictOf(state), null);
  assert.deepEqual(state.failing, { skill: "collect_block", count: 4 });
});

test("failureClass replaces each number of a detail with #, keeping the words", () => {
  assert.equal(failureClass("no path to 10 64 -20 (visited 1 nodes)"), "no path to # # # (visited # nodes)");
  assert.equal(failureClass("reach 1.5 blocks"), "reach # blocks");
});

test("a failure whose numbers differ but whose class is the same, with the same inventory, counts as the same failure", () => {
  const first = failed("walk to 10 64 20", "no path to 10 64 20");
  const second = failed("walk to 11 64 20", "no path to 11 64 20");
  const third = failed("walk to 12 64 21", "no path to 12 64 21");
  const kept = ["a:1", "a:1", "a:1"];
  assert.equal(verdictOf(stateAfter([first, done("collect 4 dirt", "ok"), second], kept)), null);
  assert.equal(verdictOf(stateAfter([first, second], kept.slice(0, 2))), null);
  const between: StepRecord[] = [first, { step: "walk", outcome: "interrupted", detail: "set aside" }, done("collect 4 dirt", "ok"), second, third];
  assert.equal(verdictOf(stateAfter(between, [...kept, "a:1", "a:1"])), "walk to 12 64 21 failed the same way 3 times: no path to 12 64 21");
});

test("failures of the same class count only while the carried inventory is known and unchanged", () => {
  const first = failed("walk to 10 64 20", "no path to 10 64 20");
  const second = failed("walk to 11 64 20", "no path to 11 64 20");
  const third = failed("walk to 12 64 21", "no path to 12 64 21");
  assert.equal(verdictOf(stateAfter([first, second, third], [null, null, null])), null);
  assert.equal(verdictOf(stateAfter([first, second, third], [null, "a:1", "a:1"])), null);
  assert.equal(verdictOf(stateAfter([first, second, third], ["a:1", "a:1", null])), null);
});

test("failures of the same class with a changed inventory are not the same failure", () => {
  const first = failed("collect 12 oak_log", "missing 12 oak_log");
  const second = failed("collect 4 oak_log", "missing 4 oak_log");
  const third = failed("collect 2 oak_log", "missing 2 oak_log");
  assert.equal(verdictOf(stateAfter([first, second, third], ["a:1", "a:2", "a:3"])), null);
});
