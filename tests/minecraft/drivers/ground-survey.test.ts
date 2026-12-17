// The ground survey's poll loop fails on a stopped server, on the fake clock (plan 2026-12-11-l5-home-record Task 5).
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { run } from "./ground-survey.ts";

/** The walk's start check counts the fixture rows (none yet); the poll reads the ground rows (none while the server is stopped). */
function queryCall(action: string, sql: string): ScenarioCall {
  const count = sql.includes("COUNT(*)");
  const query = count
    ? { columns: ["count"], rows: [[0]], returnedRows: 1, truncated: false }
    : { columns: ["chunk_key"], rows: [], returnedRows: 0, truncated: false };
  // The evidence beside the status is what query_bot_data returns; the driver parses it with its result schema.
  return { action, durationMs: 0, summary: action, result: Object.assign({ status: "succeeded" as const }, { query }) };
}

for (const ticksPerSecond of [20, 10]) {
  test(`a stopped server fails the ground survey's poll before any fixture row appears, at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond } });
    // The driver reads the view distance the server sends at login: a value under 12 passes its start check.
    Object.assign(bot.game, { serverViewDistance: 8 });
    server.stop();
    const ageAtStop = bot.time.age;
    const actions: string[] = [];
    const added = listenersAddedSince(bot);
    const context = scenarioTestContext({
      bot,
      scenario: scenarioDefinitionSchema.parse({ params: { target: [180, -60, 8] }, goal: { kind: "completion" } }),
      call: async (action, input) => {
        actions.push(action);
        if (action === "navigate") return { action, durationMs: 0, summary: action, result: { status: "succeeded" } };
        return queryCall(action, String(input.sql));
      },
    });

    // The poll gives up when the clock has stood still for its bound (30 000 ms of clock), not on a tick count.
    const completion = await clock.settle(run(context), 30_100);
    assert.equal(completion.status, "failed");
    assert.match(completion.detail ?? "", /the server's clock stood still with 0\/4 fixture rows/u);
    // The walk ran once, then the poll waited on the stopped clock until its bound and stopped there.
    assert.deepEqual(actions, ["query_bot_data", "navigate", "query_bot_data"]);
    assert.equal(clock.now(), 30_000);
    assert.equal(bot.time.age, ageAtStop, "the world age never moved");
    assert.equal(clock.pendingGlobalTimers(), 0);
    await clock.advance(60_000);
    assert.equal(actions.length, 3, "no further query after the stop");
    assert.equal(clock.pendingTimers(), 0);
    assert.equal(added("messagestr"), 0);
  });
}
