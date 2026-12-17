// A hunt compares one species' melee estimate with the policy's inclusive fight margin.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { assessSpecies } from "../../survival/control/combat/observation.js";
import { marginVerdict, speciesFight } from "./margin-gate.js";

test("the margin gate admits equality, consent, ranged-only fights and unpriced melee", () => {
  for (const [margin, priced, allow, rangedOnly, expected] of [
    [1.49, true, false, false, "below"],
    [1.5, true, false, false, "admitted"],
    [null, true, false, false, "unknown"],
    [0.22, true, false, false, "below"],
    [0.22, true, true, false, "admitted"],
    [0.22, true, false, true, "admitted"],
    [null, false, false, false, "admitted"],
  ] as const) {
    assert.equal(marginVerdict(margin, priced, 1.5, allow, rangedOnly), expected,
      `margin=${margin}, priced=${priced}, allow=${allow}, rangedOnly=${rangedOnly}`);
  }
});

test("a fresh species estimate prices a zombie's melee but leaves a cow unpriced", () => {
  const { bot } = createFakeBot();
  assert.equal(speciesFight(assessSpecies(bot, "cow"), 1.5), undefined);
  const fight = speciesFight(assessSpecies(bot, "zombie"), 1.5);
  assert.ok(fight);
  assert.equal(Number(fight.margin?.toFixed(2)), 0.61);
  assert.equal(fight.fightMargin, 1.5);
  assert.equal(fight.estimate, "species");
});
