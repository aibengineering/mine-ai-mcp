// Descent entry keeps the retained tread order and requires observed support.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../../navigation/index.js";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import { supportedPerchDescent } from "./perch-descent.js";

const stairs = [new Vec3(9, 63, 0), new Vec3(8, 62, 0), new Vec3(7, 61, 0), new Vec3(6, 60, 0)];
for (const [name, supports, expected, body] of [
  ["intact", ["end_stone", "end_stone", "end_stone", "end_stone"], [0, 1, 2, 3], "air"],
  ["one unsupported prefix", ["air", "end_stone", "end_stone", "end_stone"], [1, 2, 3], "air"],
  ["two unsupported prefix", ["air", "air", "end_stone", "end_stone"], [2, 3], "air"],
  ["no support", ["air", "air", "air", "air"], [], "air"],
  ["unknown support", ["void", "void", "void", "void"], [], "air"],
  ["body needs digging", ["end_stone", "end_stone", "end_stone", "end_stone"], [0, 1, 2, 3], "end_stone"],
  ["internal gap", ["end_stone", "air", "end_stone", "end_stone"], [0, 1, 2, 3], "air"],
] as const) test(`supported descent: ${name}`, async () => {
  const { bot, world } = createFakeBot({ groundY: null });
  for (const [i, stair] of stairs.entries()) {
    world.setCell(stair.offset(0, -1, 0), supports[i]!);
    world.setCell(stair, body);
  }
  await using navigation = createNavigationRuntime(bot);
  const before = stairs.map(cell => cell.clone());
  const descent = supportedPerchDescent(navigation.world, stairs);
  assert.deepEqual(descent, expected.map(i => stairs[i]));
  assert.deepEqual(stairs, before, "selection cannot alter the retained site");
});

test("an empty retained staircase has no descent", async () => {
  await using navigation = createNavigationRuntime(createFakeBot().bot);
  assert.deepEqual(supportedPerchDescent(navigation.world, []), []);
});
