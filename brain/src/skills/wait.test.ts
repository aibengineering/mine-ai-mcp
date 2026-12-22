// Tests of the wait skill: it ends when the named player has moved, when its seconds are over, or when it is stopped.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { describeStep, type Step } from "../actions.ts";
import type { StepRecord } from "../mind.ts";
import type { NearbyPlayer, Position } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { loopVerdict } from "../step-loop-rules.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const WAIT: Step = { skill: "wait", seconds: 30, for: "Tester" };
const START: Position = { x: 6.5, y: 69, z: -13.5 };
const tester = (position: Position | null = START): NearbyPlayer => ({ username: "Tester", position });

/** A runtime whose n-th status read (0 is the one the wait starts from) shows `players(n)`; `polls` counts the reads after it. */
function watching(players: (read: number) => readonly NearbyPlayer[]) {
  const runtime = new FakeRuntime();
  const status = runtime.status.bind(runtime);
  let reads = 0;
  runtime.status = async () => {
    runtime.snapshot = { ...runtime.snapshot, players: players(reads++) };
    return status();
  };
  return { runtime, polls: () => reads - 1 };
}

test("a player who never moves: the wait ends after its seconds, and says so", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const site = watching(() => [tester()]);
  const started = clock.now();
  const result = await clock.settle(runStep({ skill: "wait", seconds: 5, for: "Tester" }, contextFor(site.runtime)), 6_000);
  assert.deepEqual(result, { status: "done", detail: "waited 5 s: Tester did not move (at 6 69 -14)", sendAgain: true });
  assert.equal(site.polls(), 5);
  assert.equal(clock.now() - started, 5_000);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a wait ends once the player has moved 1 block, sideways, up or down, saying how far and where to; 0.9 does not end it", async () => {
  const cases = [
    { to: { ...START, x: 9.5 }, onRead: 2, detail: "waited 2 s: Tester moved 3.0 blocks (now at 9 69 -14)" },
    { to: { ...START, x: 7.4 }, detail: "waited 5 s: Tester did not move (at 7 69 -14)" },
    { to: { ...START, x: 7.5 }, detail: "waited 1 s: Tester moved 1.0 blocks (now at 7 69 -14)" },
    { to: { ...START, y: 69.9 }, detail: "waited 5 s: Tester did not move (at 6 69 -14)" },
    { to: { ...START, y: 70 }, detail: "waited 1 s: Tester moved 1.0 blocks (now at 6 70 -14)" },
    { to: { ...START, y: 68 }, detail: "waited 1 s: Tester moved 1.0 blocks (now at 6 68 -14)" },
  ];
  for (const { to, onRead = 1, detail } of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const site = watching((read) => [tester(read < onRead ? START : to)]);
    const result = await clock.settle(runStep({ skill: "wait", seconds: 5, for: "tester" }, contextFor(site.runtime)), 6_000);
    assert.deepEqual(result, { status: "done", detail, sendAgain: true }, JSON.stringify(to));
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.deepEqual(site.runtime.submitted, [], "it stands still: no action is sent");
  }
});

test("a player who is not seen fails the wait at once", async () => {
  const cases = [
    { players: [], detail: "cannot see Tester: Tester is not in the world now: offline, or only watching in spectator mode" },
    { players: [tester(null)], detail: "cannot see Tester: Tester is online but too far away for you to know where they are: go_to a place you know, or say so" },
  ];
  for (const { players, detail } of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const site = watching(() => players);
    assert.deepEqual(await clock.settle(runStep(WAIT, contextFor(site.runtime)), 0), { status: "failed", detail });
    assert.equal(site.polls(), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("a player who is not seen inside an order fails the wait naming the asker as the one who hears the reason (plan 2026-12-10-order-completion T5b)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const site = watching(() => [tester(null)]);
  assert.deepEqual(await clock.settle(runStep(WAIT, contextFor(site.runtime, { requester: "Steve" })), 0), {
    status: "failed",
    detail: "cannot see Tester: Tester is online but too far away for you to know where they are: go_to a place you know, or give the order up saying why: Steve hears your reason",
  });
  assert.equal(site.polls(), 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a wait for itself fails at once, naming the step that does move it", async () => {
  const site = watching(() => []);
  const result = await runStep({ skill: "wait", seconds: 30, for: "ayla" }, contextFor(site.runtime, { self: "Ayla" }));
  assert.deepEqual(result, { status: "failed", detail: "ayla is you: wait is for another player to move; to move yourself, send go_to" });
  assert.equal(site.polls(), -1, "nothing is read");
});

test("a player who leaves sight or the server during the wait has moved: the wait ends saying which", async () => {
  const cases = [
    { after: [tester(null)], detail: "waited 1 s: Tester moved out of your sight" },
    { after: [], detail: "waited 1 s: Tester went offline" },
  ];
  for (const { after, detail } of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const site = watching((read) => (read === 0 ? [tester()] : after));
    assert.deepEqual(await clock.settle(runStep(WAIT, contextFor(site.runtime)), 2_000), { status: "done", detail, sendAgain: true });
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("a stop between two polls ends the wait at once, with no further poll and no timer left", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const controller = new AbortController();
  const site = watching(() => [tester()]);
  const waiting = runStep(WAIT, contextFor(site.runtime, { signal: controller.signal }));
  await clock.advance(1_000);
  assert.equal(site.polls(), 1);
  controller.abort();
  assert.deepEqual(await clock.settle(waiting, 0), { status: "stopped" });
  await clock.advance(60_000);
  assert.equal(site.polls(), 1);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a stop while a poll is being read ends the wait stopped, whatever the read shows", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const controller = new AbortController();
  const site = watching((read) => {
    if (read === 0) return [tester()];
    controller.abort();
    return [tester({ ...START, x: 9.5 })];
  });
  assert.deepEqual(await clock.settle(runStep(WAIT, contextFor(site.runtime, { signal: controller.signal })), 2_000), { status: "stopped" });
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("three waits in which the player never moved end the order by the loop rule", async () => {
  const records: StepRecord[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const site = watching(() => [tester()]);
    const result = await clock.settle(runStep(WAIT, contextFor(site.runtime)), 31_000);
    await flush();
    assert.equal(result.status, "done");
    records.push({ step: describeStep(WAIT), outcome: "done", detail: result.status === "done" ? result.detail : "" });
  }
  const verdictAfter = (sends: number) => loopVerdict({ steps: records.slice(0, sends), carried: records.slice(0, sends).map(() => "cobblestone:41"), failing: { skill: "", count: 0 } }, records[sends - 1]!, "wait", { maxSameStepInARow: 3, maxSkillFailuresInARow: 6 });
  assert.equal(verdictAfter(2), null);
  assert.equal(verdictAfter(3), "wait up to 30 s for Tester to move changed nothing 3 times in a row: waited 30 s: Tester did not move (at 6 69 -14)");
});
