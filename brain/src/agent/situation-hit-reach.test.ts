// A hit answered with a fight whose target is out of the fight's reach: the step walks up and the hit's work goes on.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { reaches, setup, FETCH, CARRY, HOME, ordinary } from "./situation-fixtures.test.ts";

test("a fight back refused as too far walks up and fights, and the hit's work takes its next step", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.runtime.durations.navigate = 0;
  h.runtime.snapshot = { ...h.runtime.snapshot, players: [{ username: "Bob", position: { x: 14.8, y: 64, z: 0 } }] };
  h.runtime.failNext.fight_player = { error: "[FIGHT_TARGET_FAR] Bob is 14.8 blocks away: go to them first (go_to_player)." };
  h.runtime.fightEvidence = {
    target: "Bob", outcome: "target_lost", met: null, hitsLanded: 2, hitsTaken: 1, swings: 3, targetDistance: null, targetHealth: 11, health: 15, marked: true,
    reason: "Bob is no longer loaded near you (they left, logged out or went out of range)",
  };
  h.action.reply(FETCH, { step: { skill: "fight_player", player: "Bob" } }, HOME, CARRY, FETCH);
  const walks = () => h.runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input.x);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    h.runtime.hurtEvents.push({ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 });
    await reaches(clock, () => walks().includes(HOME.step.x));
    assert.deepEqual(walks(), [14, HOME.step.x], "the walk up to Bob, then the model's next step");
    assert.equal(h.runtime.submitted.filter((call) => call.tool === "fight_player").length, 2);
    assert.ok(JSON.stringify(h.action.requests).includes("walked up to Bob (14.8 blocks), then fought Bob: "), "the model reads that it walked and how the fight ended");
    await reaches(clock, () => !h.stack.some((work) => work.situation?.info.kind === "hit"));
  } finally { await h.stop(); }
});
