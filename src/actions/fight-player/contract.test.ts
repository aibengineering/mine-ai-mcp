// The input bounds of `fight_player` and `call_off_fight`: each bound has a case on each side.
import assert from "node:assert/strict";
import test from "node:test";
import { callOffFightInputSchema, parseFightPlayerRequest, TARGET_FARTHER_THAN_MIN_BLOCKS } from "./contract.js";

const accepts = (input: unknown) => {
  try {
    parseFightPlayerRequest(input);
    return true;
  } catch {
    return false;
  }
};
const stop = (stop_when: object) => ({ player: "Rival", stop_when });

test("each stop_when bound accepts its edge and refuses the value just outside", () => {
  const cases: [string, object, boolean][] = [
    ["target_farther_than below the knockback of one hit", stop({ target_farther_than: TARGET_FARTHER_THAN_MIN_BLOCKS - 0.01 }), false],
    ["target_farther_than at the minimum", stop({ target_farther_than: TARGET_FARTHER_THAN_MIN_BLOCKS }), true],
    ["target_farther_than at 64", stop({ target_farther_than: 64 }), true],
    ["target_farther_than above 64", stop({ target_farther_than: 64.5 }), false],
    ["my_health_at_most below 0", stop({ my_health_at_most: -1 }), false],
    ["my_health_at_most 0", stop({ my_health_at_most: 0 }), true],
    ["my_health_at_most 20", stop({ my_health_at_most: 20 }), true],
    ["my_health_at_most above 20", stop({ my_health_at_most: 21 }), false],
    ["target_health_at_most below 0", stop({ target_health_at_most: -1 }), false],
    ["target_health_at_most 20", stop({ target_health_at_most: 20 }), true],
    ["target_health_at_most above 20", stop({ target_health_at_most: 21 }), false],
    ["hits_landed 0", stop({ hits_landed: 0 }), false],
    ["hits_landed 1", stop({ hits_landed: 1 }), true],
    ["hits_landed 1.5", stop({ hits_landed: 1.5 }), false],
    ["game_seconds below 1", stop({ game_seconds: 0.5 }), false],
    ["game_seconds 1", stop({ game_seconds: 1 }), true],
    ["game_seconds 600", stop({ game_seconds: 600 }), true],
    ["game_seconds above 600", stop({ game_seconds: 601 }), false],
    ["an unknown stop_when field", stop({ distance: 5 }), false],
    ["no stop_when at all", { player: "Rival" }, true],
  ];
  for (const [name, input, accepted] of cases) assert.equal(accepts(input), accepted, name);
});

test("the player name is required, at least 1 and at most 64 characters, and nothing else is accepted", () => {
  assert.equal(accepts({}), false, "no player");
  assert.equal(accepts({ player: "" }), false);
  assert.equal(accepts({ player: "a" }), true);
  assert.equal(accepts({ player: "a".repeat(64) }), true);
  assert.equal(accepts({ player: "a".repeat(65) }), false);
  assert.equal(accepts({ player: "Rival", extra: 1 }), false, "an unknown field");
  assert.equal(callOffFightInputSchema.safeParse({ player: "" }).success, false);
  assert.equal(callOffFightInputSchema.safeParse({ player: "a".repeat(65) }).success, false);
  assert.equal(callOffFightInputSchema.safeParse({ player: "Rival" }).success, true);
});
