// The target's judgement of the player-hit scenarios: what its client heard of the actor's swings and hurts, by the actor's marks.
import assert from "node:assert/strict";
import test from "node:test";
import { STALE_AGE_TICKS } from "../../../src/world/world-age.ts";
import { UNHIT_WINDOW_TICKS, RETALIATE_TICKS, judgeRetaliation, judgeTargetUnhurt, phaseOf, type PlayerHitTimeline } from "./player-hit.ts";

function timeline(marks: Record<string, number>, swings: number[] = [], hurts: number[] = []): PlayerHitTimeline {
  return { marks: new Map(Object.entries(marks)), swings, hurts };
}

/** A retaliation run as the actor marks it: control at 100, the back window at 400, the retaliation hit at 700, done at 900. */
function cleanRetaliation(swings: number[]): PlayerHitTimeline {
  return timeline({ control: 100, "control-end": 100 + UNHIT_WINDOW_TICKS, back: 400, "back-end": 400 + UNHIT_WINDOW_TICKS, retaliate: 700, done: 900 }, swings);
}

test("a retaliation run with no swing in either silent window and one swing after the hit passes", () => {
  assert.deepEqual(judgeRetaliation(cleanRetaliation([750])), []);
});

test("a swing inside a silent window fails the retaliation run, named by that window", () => {
  for (const [window, swing] of [["control", 150], ["back", 450]] as const) {
    const problems = judgeRetaliation(cleanRetaliation([swing, 750]));
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, new RegExp(window, "u"));
  }
});

test("a silent window is [from, to): its first tick is inside it, its end is outside", () => {
  assert.equal(judgeRetaliation(cleanRetaliation([100, 750])).length, 1);
  assert.deepEqual(judgeRetaliation(cleanRetaliation([100 + UNHIT_WINDOW_TICKS, 750])), []);
});

test("no swing after the retaliation hit fails, named by the retaliation; one inside the bound (its ticks plus the age's stale margin) passes, one tick later fails", () => {
  const bound = 700 + RETALIATE_TICKS + STALE_AGE_TICKS;
  const none = judgeRetaliation(cleanRetaliation([]));
  assert.equal(none.length, 1);
  assert.match(none[0]!, /retaliate/u);
  assert.deepEqual(judgeRetaliation(cleanRetaliation([bound])), []);
  assert.equal(judgeRetaliation(cleanRetaliation([bound + 1])).length, 1);
});

test("a run missing one of its marks names the missing mark", () => {
  const withoutBackEnd = timeline({ control: 100, "control-end": 300, back: 400, retaliate: 700, done: 900 }, [750]);
  const problems = judgeRetaliation(withoutBackEnd);
  assert.ok(problems.some(problem => /back-end/u.test(problem)), JSON.stringify(problems));
});

test("a target never hurt passes the unhurt judgement once done is marked; a target hurt once fails it, with the count", () => {
  assert.deepEqual(judgeTargetUnhurt(timeline({ done: 900 })), []);
  const problems = judgeTargetUnhurt(timeline({ done: 900 }, [], [200]));
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /hurt 1 time/u);
});

test("an unhurt judgement without done is a failure: the actor never finished", () => {
  const problems = judgeTargetUnhurt(timeline({}));
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /done/u);
});

test("a chat line of the actor's watch marks names its phase; other chat names none", () => {
  assert.equal(phaseOf("pvp-watch control"), "control");
  assert.equal(phaseOf("  pvp-watch done  "), "done");
  assert.equal(phaseOf("pvp-watch"), null);
  assert.equal(phaseOf("someone said pvp-watch control"), null);
  assert.equal(phaseOf("pvp-watch control now"), null);
});
