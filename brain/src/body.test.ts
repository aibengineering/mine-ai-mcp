import assert from "node:assert/strict";
import test from "node:test";
import { Body, INSTANT_TYPING, REFLEX_WAIT_MS, toChatLines, type ActOutcome } from "./body.ts";
import { FakeRuntime, steppedClocks, until } from "./testing.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";

test("chat lines are single-line, never commands, and fit the 256-character limit", () => {
  assert.deepEqual(toChatLines("  /op me\nplease §cnow "), ["op me please cnow"]);
  assert.deepEqual(toChatLines(" \n "), []);
  const long = toChatLines(`${"word ".repeat(150)}end`);
  assert.equal(long.length, 2);
  assert.ok(long.every((line) => line.length <= 256));
  assert.ok(long[1]!.endsWith("..."), "an answer longer than two lines ends cut");
});

test("an answer over 256 characters is split at a sentence end into two lines, not cut", () => {
  const first = `${"Je vais chercher du bois pour la maison".padEnd(210, " et")}.`;
  const second = "Ensuite je construis les murs, puis le toit !";
  assert.deepEqual(toChatLines(`${first} ${second}`), [first, second]);
  // No sentence end that fits: split at a word, and nothing is lost.
  const run = `${"word ".repeat(40)}end`;
  const words = toChatLines(`${run} ${run}`);
  assert.equal(words.length, 2);
  assert.ok(words[0]!.length <= 256 && !words[0]!.endsWith(" "));
  assert.equal(`${words[0]} ${words[1]}`, `${run} ${run}`);
});

test("a whisper is split to a shorter limit, so each line is one /tell command", () => {
  const lines = toChatLines(`${"abc. ".repeat(60)}end`, 233);
  assert.equal(lines.length, 2);
  assert.ok(lines.every((line) => line.length <= 233));
});

test("a long reply is sent as two lines in order, and a whisper goes to its player", async () => {
  const runtime = new FakeRuntime();
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  await body.say(`${"A".repeat(200)}. ${"B".repeat(100)}.`);
  assert.deepEqual(runtime.said, [`${"A".repeat(200)}.`, `${"B".repeat(100)}.`]);
  await body.say("psst", performance.now(), "Tom");
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "send_message").map((call) => call.input.to), [undefined, undefined, "Tom"]);
});


test("a result left unretrieved by an earlier brain run is settled before the new action", async () => {
  const runtime = new FakeRuntime();
  runtime.refuseNext = { state: "refused", code: "RESULT_NOT_RETRIEVED", error: "retrieve it", activeActionId: null, unretrievedActionId: "old" };
  const outcome = await new Body(runtime, () => undefined).act("navigate", { x: 1, z: 1 }, "test");
  assert.deepEqual(outcome, { status: "succeeded", error: null, code: null, preempted: false });
  assert.deepEqual(runtime.cancelled, ["old"]);
  assert.equal(runtime.submitted.length, 1);
});

test("a refusal without a blocking action is reported, not retried", async () => {
  const runtime = new FakeRuntime();
  runtime.refuseNext = { state: "refused", code: "NOT_CONNECTED", error: "offline", activeActionId: null, unretrievedActionId: null };
  const outcome = await new Body(runtime, () => undefined).act("navigate", { x: 1, z: 1 }, "test");
  assert.equal(outcome.status, "refused");
  assert.equal(outcome.code, "NOT_CONNECTED");
  assert.equal(runtime.submitted.length, 0);
});

test("a survival reflex holding the body is waited out, then the action runs", async () => {
  const runtime = new FakeRuntime();
  runtime.refuseNext = { state: "refused", code: "ACTION_BUSY", error: "body owner: hostile_reflex", activeActionId: null, unretrievedActionId: null };
  const outcome = await new Body(runtime, () => undefined).act("eat_food", { food_name: "bread" }, "test");
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["eat_food"]);
});

test("speech runs beside the work in progress: it neither cancels it nor waits for it", async () => {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 1_000;
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const controller = new AbortController();
  let finished = false;
  const collecting = body.act("collect_block", { block_name: "oak_log", count: 10 }, "test", { signal: controller.signal }).then((outcome) => {
    finished = true;
    return outcome;
  });
  await until(() => runtime.submitted.length === 1);
  await body.say("Still chopping, one sec!");
  assert.deepEqual(runtime.said, ["Still chopping, one sec!"]);
  assert.deepEqual(runtime.cancelled, []);
  assert.equal(finished, false, "the collection is still running");
  controller.abort();
  await collecting;
});

test("a reply waits as long as typing it would take, thinking time included, and lines keep their order", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const runtime = new FakeRuntime();
  const body = new Body(runtime, () => undefined, { msPerChar: 10, maxMs: 200, sleep: (ms) => clock.sleep(ms) });
  const started = performance.now();
  const first = body.say("0123456789", started - 60);
  const second = body.say("hi");
  await clock.advance(39, 1);
  assert.deepEqual(runtime.said, []);
  await clock.advance(1, 1);
  await clock.settle(Promise.all([first, second]), 0);
  assert.deepEqual(runtime.said, ["0123456789", "hi"]);
  // The first line types 100 ms minus the 60 ms already spent thinking; "hi" was typed meanwhile.
});

test("aborting the signal cancels a non-interruptible action", async () => {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 1_000;
  const controller = new AbortController();
  const collecting = new Body(runtime, () => undefined).act("collect_block", { block_name: "oak_log" }, "test", { signal: controller.signal });
  await until(() => runtime.submitted.length === 1);
  controller.abort();
  const outcome = await collecting;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.preempted, false);
});

test("every foreground action is reported once it ends, with how long it ran, failed ones too", async () => {
  const runtime = new FakeRuntime();
  runtime.durations = { collect_block: 1 };
  runtime.failures = { craft_item: "[CRAFT_FAILED] no table" };
  const body = new Body(runtime, () => undefined);
  const seen: [string, unknown, number][] = [];
  body.onAction = (tool, input, ms) => seen.push([tool, input, ms]);
  await body.act("collect_block", { block_name: "stone", count: 1 }, "test");
  await body.act("craft_item", { items: [] }, "test");
  assert.deepEqual(seen.map(([tool, input]) => [tool, input]), [["collect_block", { block_name: "stone", count: 1 }], ["craft_item", { items: [] }]]);
  assert.ok(seen.every(([, , ms]) => ms >= 0));
});

test("a shout is sent with shout; with a whisper target it is a plain whisper", async () => {
  const runtime = new FakeRuntime();
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  await body.say("hello world", Date.now(), undefined, true);
  await body.say("psst", Date.now(), "Tom", true);
  await body.say("plain");
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "send_message").map((call) => call.input), [
    { message: "hello world", shout: true },
    { message: "psst", to: "Tom" },
    { message: "plain" },
  ]);
});

test("onAction gets the outcome: a cancelled action says so, a thrown run gives null (plan 2026-11-07-p4-02c T2)", async () => {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 1_000;
  runtime.throwNext.craft_item = "[BODY_RESTARTED] the body restarted";
  const body = new Body(runtime, () => undefined);
  const outcomes: (ActOutcome | null)[] = [];
  body.onAction = (_tool, _input, _ms, outcome) => outcomes.push(outcome);
  const controller = new AbortController();
  const collecting = body.act("collect_block", { block_name: "oak_log" }, "test", { signal: controller.signal });
  await until(() => runtime.submitted.length === 1);
  controller.abort();
  await collecting;
  await assert.rejects(body.act("craft_item", { items: [] }, "test"), /BODY_RESTARTED/u);
  assert.equal(outcomes.length, 2);
  assert.deepEqual([outcomes[0]?.status, outcomes[0]?.preempted], ["cancelled", false]);
  assert.equal(outcomes[1], null);
});

const NEVER_STARTED: ActOutcome = { status: "cancelled", error: "stopped before it started", code: null, preempted: false };

test("beforeSubmit is asked before each action, and true sends nothing", async () => {
  const runtime = new FakeRuntime();
  const body = new Body(runtime, () => undefined);
  const asked: string[] = [];
  const told: (ActOutcome | null)[] = [];
  body.beforeSubmit = async (tool) => asked.push(tool) > 1;
  body.onAction = (_tool, _input, _ms, outcome) => told.push(outcome);
  await body.act("navigate", { x: 1, z: 1 }, "test");
  assert.deepEqual(await body.act("eat_food", { food_name: "bread" }, "test"), NEVER_STARTED);
  assert.deepEqual(asked, ["navigate", "eat_food"]);
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate"]);
  assert.deepEqual(told.at(-1), NEVER_STARTED);
});

test("an abort while beforeSubmit runs sends nothing", async () => {
  const runtime = new FakeRuntime();
  const body = new Body(runtime, () => undefined);
  const controller = new AbortController();
  body.beforeSubmit = async () => { controller.abort(); return false; };
  assert.deepEqual(await body.act("navigate", { x: 1, z: 1 }, "test", { signal: controller.signal }), NEVER_STARTED);
  assert.deepEqual(runtime.submitted, []);
});

test("an abort during the reflex wait sends nothing more", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  let tries = 0;
  runtime.submit = async () => {
    tries += 1;
    return { state: "refused", code: "ACTION_BUSY", error: "body owner: hostile_reflex", activeActionId: null, unretrievedActionId: null };
  };
  const controller = new AbortController();
  const acting = new Body(runtime, () => undefined).act("navigate", { x: 1, z: 1 }, "test", { signal: controller.signal });
  // Half way into the 1 s wait that follows the first refused answer.
  await clock.advance(500, 1);
  assert.equal(tries, 1);
  controller.abort();
  const outcome = await clock.settle(acting, 5_000);
  assert.equal(tries, 1, "nothing is sent after the abort");
  assert.deepEqual(outcome, NEVER_STARTED);
});

// Plan 2026-10-27-p1-monotonic-clock T7: WSL steps its wall clock; the typing pace and the reflex wait are durations.
test("a reply's typing wait counts monotonic time: a wall clock step back of 60 s does not stretch it", async (t) => {
  const runtime = new FakeRuntime();
  const clocks = steppedClocks(t);
  const body = new Body(runtime, () => undefined, { msPerChar: 10, maxMs: 200 });
  const saying = body.say("0123456789");
  clocks.wall(-60_000);
  const outcome = await Promise.race([saying.then(() => "said"), new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 1_500))]);
  assert.equal(outcome, "said");
  assert.deepEqual(runtime.said, ["0123456789"]);
});

test("a survival reflex holding the body is waited for REFLEX_WAIT_MS of monotonic time, however the wall clock steps", async (t) => {
  const runtime = new FakeRuntime();
  const clocks = steppedClocks(t);
  const refusal = { state: "refused", code: "ACTION_BUSY", error: "body owner: hostile_reflex", activeActionId: null, unretrievedActionId: null } as const;
  let tries = 0;
  runtime.submit = async () => {
    tries += 1;
    if (tries === 2) {
      clocks.monotonic(REFLEX_WAIT_MS + 1_000);
      clocks.wall(-REFLEX_WAIT_MS * 3);
    }
    return refusal;
  };
  const acting = new Body(runtime, () => undefined).act("eat_food", { food_name: "bread" }, "test");
  const outcome = await Promise.race([acting, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 3_000))]);
  assert.notEqual(outcome, "hung", "30 s of monotonic time passed: the wait is over");
  assert.equal((outcome as { status: string }).status, "refused");
});

test("the time an action ran, told to onAction, is monotonic: a wall clock step back of 60 s in it does not make it negative", async (t) => {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 200;
  const clocks = steppedClocks(t);
  const body = new Body(runtime, () => undefined);
  const told: number[] = [];
  body.onAction = (_tool, _input, ms) => told.push(ms);
  const acting = body.act("collect_block", { block_name: "oak_log" }, "test");
  await until(() => runtime.submitted.length === 1);
  clocks.wall(-60_000);
  await acting;
  assert.equal(told.length, 1);
  assert.ok(told[0]! >= 0 && told[0]! < 10_000, `ms ${told[0]}`);
});
