// The fight-player scenarios' pure parts: the params they accept, where the teleport lands, how far the bot closed on the target and
// what the quiet window of a call-off saw. The live behaviour is the scenarios' (scenarios/pvp/fight-stops-on-*.yaml, call-off-no-hit-back.yaml).
import assert from "node:assert/strict";
import test from "node:test";
import {
  closingTowardTarget,
  fightScenarioSchema,
  quietWindowVerdict,
  teleportSpot,
  travelProblemsOf,
} from "./fight-player.ts";

/** Whether the scenario's params are accepted; the table rows below read as "accepted" or "refused". */
function accepts(params: Record<string, unknown>): boolean {
  return fightScenarioSchema.safeParse(params).success;
}

test("the teleport puts the target the given blocks east of the bot, at the bot's height and on its line", () => {
  assert.deepEqual(teleportSpot([0.5, -60, 0.5], 12), [12.5, -60, 0.5]);
  assert.deepEqual(teleportSpot([3.25, -60, -7.5], 12), [15.25, -60, -7.5]);
});

test("closing distance is positive only for steps toward the target, and zero on the target's own spot", () => {
  const target: [number, number, number] = [12.5, -60, 0.5];
  assert.equal(closingTowardTarget([0.5, -60, 0.5], [1.5, -60, 0.5], target), 1, "one block toward the target");
  assert.equal(closingTowardTarget([0.5, -60, 0.5], [-0.5, -60, 0.5], target), -1, "one block away reads as a negative step");
  assert.equal(closingTowardTarget([0.5, -60, 0.5], [0.5, -60, 1.5], target), 0, "a sideways step closes nothing");
  assert.equal(closingTowardTarget([1.5, -60, 1.5], [2.5, -60, 1.5], [1.5, -60, 1.5]), 0, "the target's own spot");
});

test("a quiet window fails on a swing of the bot or a change of the target's health, and names it", () => {
  const cases: Array<[string, Parameters<typeof quietWindowVerdict>[0], string[] | null]> = [
    ["no swing and the same health pass", { swings: 0, healthBefore: 16, healthAfter: 16 }, null],
    ["one swing fails in the singular", { swings: 1, healthBefore: 16, healthAfter: 16 }, ["1 swing"]],
    ["two swings fail in the plural", { swings: 2, healthBefore: 16, healthAfter: 16 }, ["2 swings"]],
    ["a health change fails and names both values", { swings: 0, healthBefore: 16, healthAfter: 11 }, ["16", "11"]],
  ];
  for (const [label, window, mustName] of cases) {
    const verdict = quietWindowVerdict(window);
    if (mustName === null) assert.equal(verdict, null, label);
    else for (const word of mustName) assert.ok(verdict?.includes(word), `${label}: verdict was ${verdict}`);
  }
});

test("the travel check names a close beyond its bound, and passes one at the bound or an opening of the gap", () => {
  assert.equal(travelProblemsOf(0.02, 0.01, "Target").length, 1);
  assert.deepEqual(travelProblemsOf(0.01, 0.01, "Target"), []);
  assert.deepEqual(travelProblemsOf(-1, 0.01, "Target"), []);
});

test("the distance scenario takes a stop of 3 to 64 blocks, a teleport beyond it, and a travel bound of zero or more", () => {
  const base = { scenario: "stop_on_distance", actor: 0, target: 1 };
  const rows: Array<[string, Record<string, unknown>, boolean]> = [
    ["the teleport 8 at the stop 8 is refused", { ...base, target_farther_than: 8, teleport_blocks: 8, max_travel_blocks: 2 }, false],
    ["the teleport 9 at the stop 8 is accepted", { ...base, target_farther_than: 8, teleport_blocks: 9, max_travel_blocks: 2 }, true],
    ["a stop of 2 is refused", { ...base, target_farther_than: 2, teleport_blocks: 4, max_travel_blocks: 2 }, false],
    ["a stop of 3 is accepted", { ...base, target_farther_than: 3, teleport_blocks: 4, max_travel_blocks: 2 }, true],
    ["a stop of 64 is accepted", { ...base, target_farther_than: 64, teleport_blocks: 65, max_travel_blocks: 2 }, true],
    ["a stop of 65 is refused", { ...base, target_farther_than: 65, teleport_blocks: 66, max_travel_blocks: 2 }, false],
    ["a travel bound of -0.01 is refused", { ...base, target_farther_than: 8, teleport_blocks: 9, max_travel_blocks: -0.01 }, false],
    ["a travel bound of 0 is accepted", { ...base, target_farther_than: 8, teleport_blocks: 9, max_travel_blocks: 0 }, true],
  ];
  for (const [label, params, expected] of rows) assert.equal(accepts(params), expected, label);
});

test("the hits scenario needs at least one hit, and the call-off scenario its quiet window and no stop condition", () => {
  const rows: Array<[string, Record<string, unknown>, boolean]> = [
    ["zero hits are refused", { scenario: "stop_on_hits", actor: 0, target: 1, hits_landed: 0 }, false],
    ["one hit is accepted", { scenario: "stop_on_hits", actor: 0, target: 1, hits_landed: 1 }, true],
    ["a distance stop of 3 beside the hits is accepted", { scenario: "stop_on_hits", actor: 0, target: 1, hits_landed: 3, target_farther_than: 3 }, true],
    ["a distance stop of 2.99 beside the hits is refused", { scenario: "stop_on_hits", actor: 0, target: 1, hits_landed: 3, target_farther_than: 2.99 }, false],
    ["a quiet window of 0 ticks is refused", { scenario: "call_off_no_hit_back", actor: 0, target: 1, quiet_ticks: 0 }, false],
    ["a quiet window of 1 tick is accepted", { scenario: "call_off_no_hit_back", actor: 0, target: 1, quiet_ticks: 1 }, true],
    ["a call-off without its quiet window is refused", { scenario: "call_off_no_hit_back", actor: 0, target: 1 }, false],
    ["a call-off with a stop condition is refused", { scenario: "call_off_no_hit_back", actor: 0, target: 1, quiet_ticks: 200, stop_when: { hits_landed: 1 } }, false],
  ];
  for (const [label, params, expected] of rows) assert.equal(accepts(params), expected, label);
});

test("an unknown scenario name is refused", () => {
  assert.throws(() => fightScenarioSchema.parse({ scenario: "retaliate", actor: 0, target: 1 }));
});
