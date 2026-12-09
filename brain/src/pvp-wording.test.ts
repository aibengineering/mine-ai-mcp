import assert from "node:assert/strict";
import test from "node:test";
import { skillUsage } from "./actions.ts";
import { BOLDNESS } from "./persona.ts";
import { hitSituation, snapshotWith } from "./prompt-fixtures.ts";
import { situationEventPart, situationParts } from "./prompt-parts.ts";
import { describeRelation, newRelation } from "./relations/record.ts";
import { testScoring } from "./testing.ts";

// Rule #0 (no hardcoding): a fight is the model's choice from the facts; the prompt never conditions an option or a usage
// line on a score or a relation word ("if you count them an enemy"). The relation line itself may name the band: it is a fact.
const CONDITIONED_ON_RELATION = /\bif\b[^.]*\b(score|enemy|friend|dislike|like)\b/iu;

const attacker = "Attacker".padEnd(16, "x");
const near = ["zombie", "skeleton"];

test("the fight usage lines state no condition on a score or a relation word", () => {
  for (const skill of ["fight_player", "call_off_fight"] as const) {
    assert.doesNotMatch(skillUsage(skill, "pvp"), CONDITIONED_ON_RELATION, skill);
  }
});

test("the hit event part states no condition on a score or a relation word outside its relation line", () => {
  // No relation line: every word of the event part is the prompt's own, so none may condition an option.
  const situation = hitSituation(attacker, null, near);
  assert.doesNotMatch(situationEventPart(situation).render(0), CONDITIONED_ON_RELATION);
});

test("a friend, a neutral and an enemy get the same hit options at every boldness; only the relation line differs", () => {
  const scoring = testScoring();
  const relationOf = (score: number) => describeRelation(newRelation(attacker, 0, score), attacker, 0, scoring);
  for (const boldness of BOLDNESS) {
    const cases = [60, 0, -60].map((score) => {
      const line = relationOf(score);
      return { line, situation: hitSituation(attacker, line, near, boldness) };
    });
    assert.equal(new Set(cases.map(({ line }) => line)).size, 3, `${boldness}: three relation lines`);
    // What is left of each once its relation line is taken out: the same for all three, at both shrink levels.
    const [friend, neutral, enemy] = cases.map(({ line, situation }) => {
      const { facts, kept, options } = situation.view;
      assert.ok(facts.includes(line) && kept.includes(line), `${boldness}: the relation line is a fact at both levels`);
      const part = situationEventPart(situation);
      return {
        facts: facts.filter((fact) => fact !== line),
        kept: kept.filter((fact) => fact !== line),
        options,
        rendered: [0, 1].map((level) => part.render(level).replace(line, "<relation>")),
      };
    });
    assert.ok(friend!.options.some((option) => option.label === "fight back"), `${boldness}: the guard's menu offers fight back`);
    assert.deepEqual(neutral, friend, boldness);
    assert.deepEqual(enemy, friend, boldness);
  }
});

test("the foes line states no condition on a score or a relation word, for one name and for two", () => {
  for (const foes of [["Bob"], ["Bob", "Eve"]]) {
    const text = situationParts({ ...snapshotWith([]), foes }, "idle", [], [], [], []).find((part) => part.key === "foes")!.render(0);
    assert.notEqual(text, "", `${foes.join(", ")}: the line is there`);
    assert.doesNotMatch(text, CONDITIONED_ON_RELATION, text);
  }
});
