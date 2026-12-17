// A wait step through the work loop: sent again it runs again, and a death while it stands still is seen.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FakeRuntime } from "../testing.ts";
import { journaledAgent, onClock, say, type Scope } from "./agent-fixtures.test.ts";

const WAIT = { step: { skill: "wait", seconds: 5, for: "Tester" } };
const TESTER = { username: "Tester", position: { x: 6.5, y: 64, z: 0.5 } };
const DID_NOT_MOVE = "done: waited 5 s: Tester did not move (at 6 64 0)";

/** An agent under Steve's order whose work tier answers `replies`, with Tester standing still beside it. */
async function waitingBot(clock: FakeClock, scope: Scope, ...replies: object[]) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null, players: [TESTER] };
  const { agent, chat, action, events } = journaledAgent(scope, runtime);
  chat.reply({ say: "Okay!", route: "act", request: "build a stone wall right here" }, { say: "Done." });
  action.reply(...replies);
  const outcomes = () => events.flatMap((event) => event.kind === "step" ? [`${event.outcome}: ${event.detail}`] : []);
  await clock.settle(agent.handle(say("Steve", "build a stone wall right here")), 10_000);
  return { runtime, outcomes };
}

test("a wait sent again after one in which the player did not move runs again, not met with 'answer done'", onClock(async (clock, scope) => {
  const { outcomes } = await waitingBot(clock, scope, WAIT, WAIT, { give_up: "Tester will not move" });
  await clock.advance(12_000);
  assert.deepEqual(outcomes(), [DID_NOT_MOVE, DID_NOT_MOVE]);
}));

test("a death during a wait, which sends no action, is recorded as the death, not as the player moving", onClock(async (clock, scope) => {
  const { runtime, outcomes } = await waitingBot(clock, scope, WAIT, { give_up: "I died" });
  await clock.advance(1_500);
  assert.deepEqual(outcomes(), [], "the wait is under way");
  runtime.die("Zombie", { cancelRunning: false });
  runtime.snapshot = { ...runtime.snapshot, players: [{ ...TESTER, position: null }] };
  await clock.advance(2_000);
  assert.deepEqual(outcomes(), ["interrupted: you died during this step at 0 64 0 (\"Zombie\")"]);
}));
