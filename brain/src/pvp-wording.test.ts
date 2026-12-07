import assert from "node:assert/strict";
import test from "node:test";
import { FIGHT_SKILL_NAMES, SKILL_NAMES, skillUsage, type SkillName } from "./actions.ts";
import { BOLDNESS } from "./persona.ts";
import { hitSituation } from "./prompt-fixtures.ts";
import { situationEventPart } from "./prompt-parts.ts";
import { describeRelation, newRelation } from "./relations/record.ts";
import { testScoring } from "./testing.ts";

// Rule #0 (no hardcoding): a fight is the model's choice from the facts; the prompt never conditions an option or a usage
// line on a score or a relation word ("if you count them an enemy"). The relation line itself may name the band: it is a fact.
const CONDITIONED_ON_RELATION = /\bif\b[^.]*\b(score|enemy|friend|dislike|like)\b/iu;

const attacker = "Attacker".padEnd(16, "x");
const near = ["zombie", "skeleton"];
// The guard compares the fight-back option, so its menu must hold the fight skills (the default menu does not).
const WITH_FIGHT: SkillName[] = [...SKILL_NAMES, ...FIGHT_SKILL_NAMES];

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
    const [friend, neutral, enemy] = [60, 0, -60].map((score) => hitSituation(attacker, relationOf(score), near, boldness, WITH_FIGHT));
    assert.equal(new Set([friend, neutral, enemy].map((situation) => JSON.stringify(situation!.view.facts))).size, 3, `${boldness}: three relation lines`);
    assert.ok(friend!.view.options.some((option) => option.label === "fight back"), `${boldness}: the guard's menu offers fight back`);
    for (const situation of [neutral, enemy]) {
      assert.deepEqual(situation!.view.options, friend!.view.options, boldness);
      assert.equal(situationEventPart(situation!).render(1), situationEventPart(friend!).render(1), `${boldness}: the event part without its facts`);
    }
  }
});
