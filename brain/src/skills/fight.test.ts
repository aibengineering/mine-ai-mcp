// fight_player and call_off_fight: the steps over the runtime's two fight tools (plan 2026-12-05-pvp-by-relationship-w2 T1).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const fightStep = (extra: Record<string, unknown> = {}) => stepSchema.parse({ skill: "fight_player", player: "Tom", ...extra });

/** The `fight` evidence of a result the runtime's contract (`src/actions/fight-player/contract.ts`) gives. */
const EVIDENCE = { target: "Tom", outcome: "goal_met", met: "hits_landed", hitsLanded: 3, hitsTaken: 1, swings: 5, targetDistance: 2.4, targetHealth: 9, health: 17, marked: true, reason: "you stopped: you landed 3 hits (hits_landed 3)" };

test("a fight that ended well is done, with the end in words, the hits both ways, the healths and whether the mark stays", async () => {
  const runtime = new FakeRuntime();
  runtime.fightEvidence = EVIDENCE;
  const result = await runStep(fightStep({ stop_when: { hits_landed: 3 } }), contextFor(runtime));
  assert.equal(result.status, "done");
  const detail = result.status === "done" ? result.detail : "";
  assert.match(detail, /you stopped: you landed 3 hits \(hits_landed 3\)/u);
  assert.match(detail, /hits landed 3, taken 1/u);
  assert.match(detail, /your health 17, Tom's health 9/u);
  assert.match(detail, /Tom stays marked/u);
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["fight_player"]);
  assert.deepEqual(runtime.submitted[0]!.input, { player: "Tom", stop_when: { hits_landed: 3 } }, "the tool gets the step's own fields");
});

test("a fight that ended with the mark dropped says so, and a step with no stop_when sends none", async () => {
  const runtime = new FakeRuntime();
  runtime.fightEvidence = { ...EVIDENCE, outcome: "called_off", met: null, marked: false, reason: "you called it off" };
  const result = await runStep(fightStep(), contextFor(runtime));
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /Tom is no longer marked/u);
  assert.deepEqual(runtime.submitted[0]!.input, { player: "Tom" });
});

test("a fight the tool refused or ended badly fails with the tool's own error text", async () => {
  const runtime = new FakeRuntime();
  const error = "[FIGHT_TARGET_FAR] Tom is 12.0 blocks away: go to them first (go_to_player).";
  runtime.failures.fight_player = error;
  const result = await runStep(fightStep(), contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: error });
});

/** Runs a fight that never ends by itself and aborts the step on the body's first wait for it, i.e. mid-act. */
async function fightAbortedMidAct(runtime: FakeRuntime) {
  runtime.durations.fight_player = 100_000;
  const controller = new AbortController();
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    controller.abort();
    return wait(actionId);
  };
  return await runStep(fightStep(), contextFor(runtime, { signal: controller.signal }));
}

test("a fight aborted mid-act is stopped, and sends no call-off: a situation's answer keeps the mark (spec D2)", async () => {
  const runtime = new FakeRuntime();
  assert.deepEqual(await fightAbortedMidAct(runtime), { status: "stopped" });
  assert.equal(runtime.cancelled.length, 1, "the body cancelled the running fight once");
  assert.deepEqual(runtime.callOffs, [], "no call_off_fight: the mark stays");
});

test("after a stopped fight the next step runs: a collect_block on the same runtime finishes", async () => {
  const runtime = new FakeRuntime();
  await fightAbortedMidAct(runtime);
  const next = await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log", count: 1 }), contextFor(runtime));
  assert.equal(next.status, "done");
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["fight_player", "collect_block"]);
});

test("call_off_fight tells whether the player was marked and whether a fight ended", async () => {
  const runtime = new FakeRuntime();
  runtime.callOffAnswers.push({ wasMarked: true, fightEnded: false });
  const result = await runStep(stepSchema.parse({ skill: "call_off_fight", player: "Tom" }), contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "called off Tom: was marked yes, a fight ended no" });
  assert.deepEqual(runtime.callOffs, ["Tom"]);
  runtime.callOffAnswers.push({ wasMarked: false, fightEnded: false });
  const nothing = await runStep(stepSchema.parse({ skill: "call_off_fight", player: "Tom" }), contextFor(runtime));
  assert.deepEqual(nothing, { status: "done", detail: "called off Tom: was marked no, a fight ended no" });
});

test("a call_off_fight the runtime cannot take fails the step with the reason, and the next step still runs", async () => {
  const runtime = new FakeRuntime();
  runtime.callOffFails = "the body is down";
  const result = await runStep(stepSchema.parse({ skill: "call_off_fight", player: "Tom" }), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /could not call off the fight with Tom: the body is down/u);
  const next = await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log", count: 1 }), contextFor(runtime));
  assert.equal(next.status, "done");
});
