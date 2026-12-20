// A "done" written as the step's own key, inside a pushed hit's later decision, ends the hit work as done; the ordinary work below takes its next step.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { reaches, setup, FETCH, HOME, ordinary, fightBackEvidence } from "./situation-fixtures.test.ts";

const FIGHT_BOB = { step: { skill: "fight_player" as const, player: "Bob" } };
const NESTED_DONE = { step: { done: "carry on" } };

test("a done written as the step's own key ends a pushed hit's work done, and the work below takes its next step", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  fightBackEvidence(h);
  h.action.reply(FETCH, FIGHT_BOB, NESTED_DONE, HOME);
  const tools = () => h.runtime.submitted.map((call) => call.tool);
  const sent = () => JSON.stringify(h.action.requests);
  try {
    await h.start();
    await reaches(clock, () => tools().includes("collect_block"));
    h.runtime.hurtEvents.push({ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 });
    await reaches(clock, () => tools().includes("navigate"));
    assert.ok(tools().includes("fight_player"), tools().join(", "));
    assert.ok(tools().indexOf("fight_player") < tools().indexOf("navigate"), tools().join(", "));
    assert.equal(h.stack.some((work) => work.situation?.info.kind === "hit"), false, "the hit's work ended with the nested done");
    const hitEnds = h.situations().filter((event) => event.event === "ended" && event.situation === "hit");
    assert.deepEqual(hitEnds.map((event) => event.detail), ["carry on"]);
    assert.doesNotMatch(sent(), /could not work out what to do next/u);
  } finally { await h.stop(); }
});
