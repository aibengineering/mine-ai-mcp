// Tests the stay carried by the real agent, step recorder and own-objective producers.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Agent } from "../agent.ts";
import type { GoalInput, WorkInput } from "../mind.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { INSTANT_TYPING } from "../body.ts";
import { pickOwnObjective } from "./own-objective.ts";
import { others } from "./agent-fixtures.test.ts";
import { newWork } from "./work.ts";

test("real work and goal inputs keep the previous objective's attempts after it is replaced", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.failures.navigate = "[NAVIGATION_DEEP_WATER] No boat carried";
  const mind = scriptedMind().mind;
  const asked: WorkInput[] = [];
  let goal: GoalInput | undefined;
  mind.next = async (input) => {
    asked.push(input);
    return { kind: "step", step: { skill: "go_to", x: -296, y: 76, z: -72 }, thought: "" };
  };
  mind.chooseObjective = async (input) => { goal = input; return { text: "third", purpose: null }; };
  const agent = new Agent({ runtime, mind, persona: testPersona({ goal: "live well" }), otherAgents: others(), log: () => {}, typing: INSTANT_TYPING });
  const first = newWork({ text: "first", requester: "Tester", purpose: null });
  agent["stack"].push(first);
  await clock.settle(agent["advance"](first), 10_000);
  assert.equal(asked[0]?.stay, null);
  await clock.advance(600_000, 600_000);
  agent["take"]({ text: "second", requester: "Tester", purpose: null });
  const second = agent["stack"].at(-1)!;
  await clock.settle(agent["advance"](second), 10_000);
  assert.equal(asked[1]?.stay?.tried[0]?.count, 1);
  assert.equal(asked[1]?.stay?.tried[0]?.codes.NAVIGATION_DEEP_WATER, 1);
  agent["stack"].splice(0);
  await clock.settle(pickOwnObjective(agent["ownObjective"]), 10_000);
  assert.equal(goal?.stay?.objectives, 2);
  assert.equal(goal?.stay?.tried[0]?.count, 2);
});

test("real snapshot producers reset on a new death or health zero", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const mind = scriptedMind().mind;
  const asked: WorkInput[] = [];
  mind.next = async (input) => { asked.push(input); return { kind: "give_up", reason: "leave it" }; };
  const agent = new Agent({ runtime, mind, persona: testPersona(), otherAgents: others(), log: () => {} });
  const advance = async () => {
    const work = newWork({ text: "try", requester: null, purpose: null });
    agent["stack"].push(work);
    await clock.settle(agent["advance"](work), 10_000);
  };
  await advance();
  await clock.advance(600_000, 600_000);
  await advance();
  assert.ok(asked.at(-1)?.stay);
  runtime.snapshot = { ...runtime.snapshot, lastDeath: { observedAt: "2026-12-05T00:00:00Z", minutesAgo: 0, dimension: runtime.snapshot.dimension, position: runtime.snapshot.position, cause: null, worldTicksAgo: null, carried: null } };
  await advance();
  assert.equal(asked.at(-1)?.stay, null);
  await clock.advance(600_000, 600_000);
  await advance();
  assert.ok(asked.at(-1)?.stay);
  runtime.snapshot = { ...runtime.snapshot, health: 0 };
  await advance();
  assert.equal(agent["memory"].stay.view(), null);
});

test("the step recorder drops a result of a dead life after the goal producer observed the new life", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const mind = scriptedMind().mind;
  mind.chooseObjective = async () => ({ text: "next", purpose: null });
  const agent = new Agent({ runtime, mind, persona: testPersona({ goal: "live well" }), otherAgents: others(), log: () => {} });
  const snapshot = runtime.snapshot;
  const work = newWork({ text: "walk", requester: null, purpose: null });
  const decision = { kind: "step" as const, step: { skill: "go_to" as const, x: 4, y: 64, z: 0 }, thought: "" };
  const run = await clock.settle(agent["runner"].runChosenStep(work, decision, snapshot), 10_000);
  runtime.snapshot = { ...runtime.snapshot, lastDeath: { observedAt: "2026-12-05T00:00:00Z", minutesAgo: 0, dimension: runtime.snapshot.dimension, position: runtime.snapshot.position, cause: null, worldTicksAgo: null, carried: null } };
  await clock.settle(pickOwnObjective(agent["ownObjective"]), 10_000);
  await clock.settle(agent["runner"].recordStep(work, decision, run, snapshot), 10_000);
  await clock.advance(600_000, 600_000);
  assert.deepEqual(agent["memory"].stay.view()?.tried, []);
});
