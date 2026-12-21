// fight_player and call_off_fight: the steps over the runtime's two fight tools (plan 2026-12-05-pvp-by-relationship-w2 T1).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { bodyDownError, contextFor } from "./skill-fixtures.test.ts";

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

test("a fight that began and ended partial or failed gives the runtime's error first, then the hits, the healths and that the mark stays", async () => {
  for (const status of ["partial", "failed"] as const) {
    const runtime = new FakeRuntime();
    const error = "[FIGHT_TOO_HURT] Health 5 is below engage_min_health 12";
    const fight = { ...EVIDENCE, outcome: "too_hurt", met: null, hitsLanded: 2, health: 5.000000953674316, targetHealth: 14.766666412353516, reason: error };
    runtime.failNext.fight_player = { error, status, result: { fight } };
    assert.deepEqual(await runStep(fightStep(), contextFor(runtime)), {
      status: "failed",
      detail: `${error}; fought Tom: hits landed 2, taken 1; your health 5, Tom's health 14.8; Tom stays marked: if they hit you, you hit back, until call_off_fight`,
    });
  }
});

// The walk up to a target refused as too far (plan 2026-12-05-pvp-by-relationship-w2-a3 T1).
const FAR = "[FIGHT_TARGET_FAR] Tom is 14.8 blocks away: go to them first (go_to_player).";
const calls = (runtime: FakeRuntime) => runtime.submitted.map((call) => call.tool);

/** A runtime whose first fight is refused as too far, with Tom seen `blocks` east of the bot at 0 64 0. */
function refusedFar(blocks: number): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: blocks, y: 64, z: 0 } }] };
  runtime.failNext.fight_player = { error: FAR };
  runtime.fightEvidence = EVIDENCE;
  return runtime;
}

test("a fight refused as too far walks up to the target and sends the same fight once more, saying it walked", async () => {
  const runtime = refusedFar(14.8);
  const rationales: string[] = [];
  const submit = runtime.submit.bind(runtime) as (...args: unknown[]) => ReturnType<FakeRuntime["submit"]>;
  runtime.submit = async (...args: unknown[]) => {
    rationales.push(String(args[2]));
    return submit(...args);
  };
  const result = await runStep(fightStep({ stop_when: { hits_landed: 3 } }), contextFor(runtime));
  assert.deepEqual(calls(runtime), ["fight_player", "navigate", "fight_player"]);
  assert.deepEqual(runtime.submitted[1]!.input, { x: 14, y: 64, z: 0, range: 2 });
  assert.deepEqual(runtime.submitted[2]!.input, runtime.submitted[0]!.input);
  assert.deepEqual(runtime.submitted[0]!.input, { player: "Tom", stop_when: { hits_landed: 3 } });
  assert.equal(rationales[1], rationales[0], "the walk carries the fight's own reason");
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /^walked up to Tom \(14\.8 blocks\), then fought Tom: /u);
});

test("the walk is still taken at 64 blocks, the fight's farthest stop", async () => {
  const runtime = refusedFar(64);
  assert.equal((await runStep(fightStep(), contextFor(runtime))).status, "done");
  assert.deepEqual(calls(runtime), ["fight_player", "navigate", "fight_player"]);
});

test("no walk, the refusal is the step's failure: a target past 64 blocks or with no known position, and every other refusal", async () => {
  const seen = (x: number) => [{ username: "Tom", position: { x, y: 64, z: 0 } }];
  const rows: readonly { readonly error: string; readonly players: BotSnapshot["players"] }[] = [
    { error: FAR, players: seen(64.1) },
    { error: FAR, players: [] },
    { error: FAR, players: [{ username: "Tom", position: null }] },
    { error: "[FIGHT_TARGET_NOT_LOADED] Tom is not loaded near you.", players: seen(14.8) },
    { error: "[FIGHT_NO_DAMAGE] your hits do Tom no damage.", players: seen(14.8) },
    { error: "[FIGHT_SELF] that is you.", players: seen(14.8) },
  ];
  for (const { error, players } of rows) {
    const runtime = refusedFar(14.8);
    runtime.snapshot = { ...runtime.snapshot, players };
    runtime.failNext.fight_player = { error };
    assert.deepEqual(await runStep(fightStep(), contextFor(runtime)), { status: "failed", detail: error });
    assert.deepEqual(calls(runtime), ["fight_player"], error);
  }
});

test("a status read that fails after the refusal fails the step with both reasons and no walk", async () => {
  const runtime = refusedFar(14.8);
  runtime.status = async () => { throw new Error("runtime down"); };
  const result = await runStep(fightStep(), contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: `${FAR}; could not read where Tom is: runtime down` });
  assert.deepEqual(calls(runtime), ["fight_player"]);
});

test("a stop during that status read ends the step stopped with no walk, whether the read answers or fails", async () => {
  for (const fails of [false, true]) {
    const runtime = refusedFar(14.8);
    const controller = new AbortController();
    const status = runtime.status.bind(runtime);
    runtime.status = async () => {
      controller.abort();
      if (fails) throw new Error("runtime down");
      return status();
    };
    assert.deepEqual(await runStep(fightStep(), contextFor(runtime, { signal: controller.signal })), { status: "stopped" });
    assert.deepEqual(calls(runtime), ["fight_player"]);
  }
});

test("a walk that fails ends the step failed with both reasons, and no second fight", async () => {
  const runtime = refusedFar(14.8);
  runtime.failures.navigate = "[NAVIGATION_FAILED] no path";
  const result = await runStep(fightStep(), contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: `${FAR}; walking up to Tom failed: [NAVIGATION_FAILED] no path` });
  assert.deepEqual(calls(runtime), ["fight_player", "navigate"]);
});

test("a walk that dug out of a protected area says so in the fight's detail, as go_to_player does", async () => {
  // Stopgap (test-writing T14), as `single-action.test.ts`: the `regionsOpened` shape is the navigate result's own evidence.
  const opened = { navigation: { regionsOpened: [{ heldBy: "Tom", regionId: null, owner: "Someone", peer: true }] } };
  const words = "; opened Tom's protected area (owner Someone) to leave it";
  const failed = refusedFar(14.8);
  failed.failNext.navigate = { error: "[NAVIGATION_FAILED] x", result: opened };
  assert.deepEqual(await runStep(fightStep(), contextFor(failed)), { status: "failed", detail: `${FAR}; walking up to Tom failed: [NAVIGATION_FAILED] x${words}` });
  const walked = refusedFar(14.8);
  const submit = walked.submit.bind(walked);
  walked.submit = async (tool, input) => {
    const state = await submit(tool, input);
    return tool === "navigate" && state.state === "settled" ? { ...state, result: opened } : state;
  };
  const result = await runStep(fightStep(), contextFor(walked));
  assert.equal(result.status, "done");
  assert.ok(result.status === "done" && result.detail.endsWith(words), JSON.stringify(result));
  const refusedAgain = refusedFar(14.8);
  const send = refusedAgain.submit.bind(refusedAgain);
  refusedAgain.submit = async (tool, input) => {
    const state = await send(tool, input);
    if (tool !== "navigate" || state.state !== "settled") return state;
    refusedAgain.failNext.fight_player = { error: FAR };
    return { ...state, result: opened };
  };
  assert.deepEqual(await runStep(fightStep(), contextFor(refusedAgain)), { status: "failed", detail: `${FAR}${words}` });
});

// A body the supervisor keeps down is no failed step: the work loop waits for it (`agent/step-runner.ts`).
test("a body kept down at the read after the refusal, or at a call-off, goes up to the work loop, not into a failed step", async () => {
  const runtime = refusedFar(14.8);
  const down = bodyDownError();
  runtime.status = async () => { throw down; };
  await assert.rejects(runStep(fightStep(), contextFor(runtime)), (thrown: unknown) => thrown === down);
  const calling = new FakeRuntime();
  calling.callOffFight = async () => { throw down; };
  await assert.rejects(runStep(stepSchema.parse({ skill: "call_off_fight", player: "Tom" }), contextFor(calling)), (thrown: unknown) => thrown === down);
});

test("a stop during the walk ends the step stopped: no second fight, and the skill sends no call-off", async () => {
  const runtime = refusedFar(14.8);
  runtime.durations.navigate = 100_000;
  const controller = new AbortController();
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    controller.abort();
    return wait(actionId);
  };
  assert.deepEqual(await runStep(fightStep(), contextFor(runtime, { signal: controller.signal })), { status: "stopped" });
  assert.deepEqual(calls(runtime), ["fight_player", "navigate"]);
  assert.equal(runtime.cancelled.length, 1, "the walk was cancelled once");
  assert.deepEqual(runtime.callOffs, []);
});

test("a stop during the fight that follows the walk ends the step stopped, the fight cancelled once and no call-off", async () => {
  const runtime = refusedFar(14.8);
  const controller = new AbortController();
  runtime.succeedEffects.navigate = () => {
    runtime.durations.fight_player = 100_000;
    const wait = runtime.wait.bind(runtime);
    runtime.wait = async (actionId) => {
      controller.abort();
      return wait(actionId);
    };
  };
  assert.deepEqual(await runStep(fightStep(), contextFor(runtime, { signal: controller.signal })), { status: "stopped" });
  assert.deepEqual(calls(runtime), ["fight_player", "navigate", "fight_player"]);
  assert.equal(runtime.cancelled.length, 1);
  assert.deepEqual(runtime.callOffs, []);
});

test("a second refusal fails the step with its own reason: no third fight", async () => {
  const runtime = refusedFar(14.8);
  const second = "[FIGHT_TARGET_FAR] Tom is 9.0 blocks away: go to them first (go_to_player).";
  runtime.succeedEffects.navigate = () => { runtime.failNext.fight_player = { error: second }; };
  assert.deepEqual(await runStep(fightStep(), contextFor(runtime)), { status: "failed", detail: second });
  assert.deepEqual(calls(runtime), ["fight_player", "navigate", "fight_player"]);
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
