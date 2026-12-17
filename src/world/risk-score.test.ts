import test from "node:test";
import assert from "node:assert/strict";
import { BOLDNESS, boldnessLevel, cautionChance, inheritedCaveCaution, nightCautionChance, riskScore } from "./risk-score.js";

test("boldness levels retain their persona order", () => {
  assert.deepEqual(BOLDNESS, ["cautious", "steady", "bold"]);
  assert.deepEqual(BOLDNESS.map(boldnessLevel), [1, 2, 3]);
});

test("cave and night curves interpolate the approved anchors and reference exposures", () => {
  const rows = [
    [0.19, [0, 0, 0], [0, 0, 0]],
    [0.215, [0.075, 0.025, 0], [0.075, 0.025, 0]],
    [0.24, [0.15, 0.05, 0], [0.15, 0.05, 0]],
    [0.38, [0.375, 0.175, 0.025], [0.375, 0.175, 0.025]],
    [0.52, [0.60, 0.30, 0.05], [0.60, 0.30, 0.05]],
    [0.68, [0.70, 0.40, 0.125], [0.70, 0.40, 0.125]],
    [0.84, [0.80, 0.50, 0.20], [0.80, 0.50, 0.20]],
    [0.865, [0.85, 0.625, 0.35], [0.85, 0.625, 0.35]],
    [0.89, [0.90, 0.75, 0.50], [0.90, 0.75, 0.50]],
    [0.945, [0.925, 0.825, 0.675], [0.925, 0.825, 0.675]],
    [1, [0.95, 0.90, 0.85], [0.95, 0.90, 0.85]],
    [0.98, [0.940909091, 0.872727273, 0.786363636], [0.940909091, 0.872727273, 0.786363636]],
    [0.62, [0.6625, 0.3625, 0.096875], [0.6625, 0.3625, 0.096875]],
    [0.63, [0.66875, 0.36875, 0.1015625], [0.66875, 0.36875, 0.1015625]],
    [0.53, [0.60625, 0.30625, 0.0546875], [0.60625, 0.30625, 0.0546875]],
  ] as const;
  for (const [exposure, caves, nights] of rows) for (const [i, boldness] of BOLDNESS.entries()) {
    const cave = cautionChance(boldness, exposure);
    assert.equal(cave, caves[i]!, `${boldness} cave ${exposure}`);
    assert.equal(nightCautionChance(boldness, exposure), nights[i]!, `${boldness} night ${exposure}`);
    assert.equal(nightCautionChance(boldness, exposure), cave);
    assert.equal(nights[i]! < nightCautionChance(boldness, exposure), false, "a draw equal to the approved night chance is off");
    if (nights[i]! > 0) assert.equal(nights[i]! - 1e-9 < nightCautionChance(boldness, exposure), true);
    assert.equal(nights[i]! + 1e-9 < nightCautionChance(boldness, exposure), false);
  }
  assert.ok(Math.abs(nightCautionChance("cautious", 0.24) - 0.15) < 1e-12);
  assert.ok(Math.abs(cautionChance("cautious", 0.24 * 0.8) - 0.006) < 1e-12);
});

test("curve boundaries, input normalization and danger preserve ordering", () => {
  for (const boldness of BOLDNESS) {
    for (const anchor of [0.19, 0.24, 0.52, 0.84, 0.89, 1]) {
      const below = cautionChance(boldness, anchor - 1e-8);
      const at = cautionChance(boldness, anchor);
      const above = cautionChance(boldness, anchor + 1e-8);
      assert.ok(below <= at && at <= above);
      assert.ok(above - below < 1e-6);
      for (const e of [anchor - 1e-8, anchor, anchor + 1e-8]) assert.equal(nightCautionChance(boldness, e), cautionChance(boldness, e));
    }
    for (const invalid of [NaN, Infinity, -Infinity]) {
      assert.equal(cautionChance(boldness, invalid), cautionChance(boldness, 1));
      assert.equal(nightCautionChance(boldness, invalid), nightCautionChance(boldness, 1));
      assert.equal(cautionChance(boldness, 0.52, invalid), cautionChance(boldness, 0.52, 1));
    }
    for (const e of [-1, 0, 1, 2]) {
      assert.equal(nightCautionChance(boldness, e), cautionChance(boldness, e));
      assert.equal(cautionChance(boldness, e), cautionChance(boldness, e, 1));
    }
    assert.equal(cautionChance(boldness, -1, -1), 0);
    assert.equal(cautionChance(boldness, 1, 0), 0);
    assert.equal(cautionChance(boldness, 0.52, 2), cautionChance(boldness, 1));
    assert.equal(cautionChance(boldness, 2), cautionChance(boldness, 1));
    assert.equal(nightCautionChance(boldness, -1), 0);
    assert.equal(nightCautionChance(boldness, 2), nightCautionChance(boldness, 1));
    assert.ok(cautionChance(boldness, 0.52, 0.5) <= cautionChance(boldness, 0.52, 1));
    assert.ok(cautionChance(boldness, 0.52, 1) <= cautionChance(boldness, 0.52, 2));
  }
  for (let e = 0; e <= 1; e += 0.01) {
    assert.ok(cautionChance("cautious", e) >= cautionChance("steady", e));
    assert.ok(cautionChance("steady", e) >= cautionChance("bold", e));
  }
});

test("risk and inherited cave caution share the rounded night score", () => {
  const rows = [
    [1, [0, 0, 0], [1, 1, 1]],
    [0.52, [0.48, 0.96, 1.44], [0.84, 0.68, 0.52]],
    [0, [1, 2, 3], [2 / 3, 1 / 3, 0]],
  ] as const;
  for (const [exposure, scores, cautions] of rows) {
    BOLDNESS.forEach((boldness, i) => {
      assert.equal(riskScore(boldness, exposure), scores[i]);
      assert.ok(Math.abs(inheritedCaveCaution(boldness, exposure) - cautions[i]!) < 1e-12);
    });
  }
  for (const boldness of BOLDNESS) {
    assert.equal(riskScore(boldness), 0);
    assert.equal(inheritedCaveCaution(boldness), 1);
  }
  assert.equal(riskScore("steady", 0.7526), 0.49);
  assert.equal(riskScore("steady", 0.7524), 0.5);
  assert.equal(riskScore("bold", 0.15), 2.55);
  assert.ok(Math.abs(inheritedCaveCaution("bold", 0.15) - 0.15) < 1e-12);
});
