// Reject invalid recorded refusal and retry traces at the expiry boundaries.
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { executionChannel } from "../../../src/execution/execution-scope.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { judgeStance, recordAnswerSample, run } from "./stance-refused-in-reach.ts";

const first = { target: 7, startAge: 0, endAge: 0, settlementAge: 0 };
const setup = { targetId: 7, targetAlive: true, inReach: true, weaponsUnchanged: true, actorAlive: true };
const receipt = { target: 7, outcome: "target_unreachable", error: "No supported melee stance: no path found." };

test("the stance judge rejects repeated claims, missing expiry and lost setup", () => {
  const evidence = { claims: [first], receipt, setup, retained: true, observedAge: 840 };
  assert.match(judgeStance({ ...evidence, claims: Array.from({ length: 600 }, (_, i) => ({ ...first, startAge: i * 2, endAge: i * 2 })) }).join("; "), /more than one claim before A \+ 620/u);
  assert.match(judgeStance(evidence).join("; "), /no fight after the answer expired/u);
  assert.match(judgeStance({ ...evidence, setup: { ...setup, targetId: 8 } }).join("; "), /setup lost/u);
  assert.deepEqual(judgeStance({ ...evidence, claims: [first, { target: 7, startAge: 625, endAge: 630, settlementAge: 630 }] }), []);
  assert.notDeepEqual(judgeStance({ ...evidence, claims: [first, { target: 8, startAge: 625, endAge: 630, settlementAge: 630 }] }), []);
  assert.match(judgeStance({ ...evidence, claims: [first, { target: 7, startAge: 625, endAge: 630, settlementAge: null }] }).join('; '), /no fight after/u);
  for (const [at, passes] of [[619, false], [620, true], [820, true], [821, false]] as const) {
    const result = judgeStance({ ...evidence, claims: [first, { target: 7, startAge: at, endAge: at, settlementAge: at }] });
    assert.equal(result.length === 0, passes, `retry at ${at}: ${result.join("; ")}`);
  }
  assert.match(judgeStance({ ...evidence, observedAge: 619 }).join("; "), /answer window not observed/u);
  assert.doesNotMatch(judgeStance({ ...evidence, observedAge: 620 }).join("; "), /answer window not observed/u);
  for (const field of ["targetAlive", "inReach", "weaponsUnchanged", "actorAlive"] as const)
    assert.match(judgeStance({ ...evidence, setup: { ...setup, [field]: false } }).join("; "), /setup lost/u, field);
  for (const badReceipt of [null, { ...receipt, target: 8 }, { ...receipt, outcome: "succeeded" }, { ...receipt, error: "other" }])
    assert.match(judgeStance({ ...evidence, receipt: badReceipt }).join("; "), /first fight did not settle with a refused stance/u);
  assert.match(judgeStance({ ...evidence, retained: false }).join("; "), /answer was not retained/u);
  assert.match(judgeStance({ ...evidence, claims: [{ ...first, settlementAge: null }] }).join("; "), /first fight did not settle/u);
});

test("answer samples prove the last held packet and ignore expiry-straddling reads", () => {
  const state = { retained: false, missing: false, lastHeldAge: null as number | null };
  recordAnswerSample(state, 100, 100, 100, true);
  recordAnswerSample(state, 100, 700, 700, false);
  assert.equal(state.missing, true, "loss at A + 600 is detected");
  assert.equal(state.lastHeldAge, 100);
  recordAnswerSample(state, 100, 700, 720, true);
  assert.equal(state.lastHeldAge, 100, "a read crossing expiry proves neither packet");
  recordAnswerSample(state, 100, 700, 700, true);
  assert.equal(state.lastHeldAge, 700);
});

test("a stopped server, cancellation or throwing cleanup releases its listeners", async (t) => {
  for (const rate of [20, 10]) for (const exit of ["stopped", "abort", "throwing cleanup"] as const) {
    await t.test(`${rate} tps ${exit}`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const harness = createFakeBot({ clock, username: "Actor", server: { ticksPerSecond: rate }, overrides: { chat: () => {} } });
      const { bot } = harness;
      const added = listenersAddedSince(bot), inventoryAdded = listenersAddedSince(bot.inventory);
      const policy = new SurvivalPolicyState(bot).snapshot();
      const controller = new AbortController();
      let subscriptions = 0, calls = 0, settlements = 0;
      const context = { ...scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ goal: { kind: "completion" }, params: { shooter: [1, 64, 0] } }),
        call: async action => { calls++; return { action, durationMs: 0, summary: action, result: { status: "succeeded" }, survivalPolicy: policy }; } }),
        signal: controller.signal, onSurvivalReceipt: () => { subscriptions++; return () => { subscriptions--; if (exit === "throwing cleanup") throw new Error("cleanup failed"); }; } };
      harness.server.stop();
      if (exit === "abort") clock.after(100, () => controller.abort(new Error("cancelled")));
      const observed = run(context).then(() => { settlements++; }, error => { settlements++; throw error; });
      await assert.rejects(clock.settle(observed, 31_000), exit === "abort" ? /cancelled/u : exit === "throwing cleanup" ? /cleanup failed/u : /server clock did not advance: stalled/u);
      const callsAtExit = calls;
      await clock.advance(31_000);
      assert.equal(calls, callsAtExit);
      assert.equal(settlements, 1);
      assert.equal(subscriptions, 0);
      assert.equal(executionChannel.hasSubscribers, false);
      assert.equal(clock.pendingGlobalTimers(), 0);
      for (const event of ["entitySpawn", "physicsTick", "entityMoved", "entityGone", "health"]) assert.equal(added(event), 0, event);
      assert.equal(inventoryAdded("updateSlot"), 0);
    });
  }
});
