// The work loop asks the order check after an order's finished step; its "finished" ends the order (plan
// 2026-12-10-order-completion-a8 T37): at agent level over a LlmMind with scripted models on the fake clock, and
// `orderCheckDue` / `askOrderCheck` directly over a stub host.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BrainEvent } from "../brain-log.ts";
import { ModelUnavailable } from "../chat-model.ts";
import { LlmMind } from "../llm-mind.ts";
import type { Objective, StepRecord } from "../mind.ts";
import type { OrderCheckAnswer, OrderCheckInput } from "../order-end-check.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { applyBuilds, levelingWorld } from "../skills/skill-fixtures.test.ts";
import { ScriptedModel, scriptedMind } from "../testing-model.ts";
import type { AgentOptions } from "./agent-options.ts";
import { clockUntil, journaledAgent, onClock, say, type Scope } from "./agent-fixtures.test.ts";
import { askOrderCheck, orderCheckDue, type OrderEndHost } from "./order-end.ts";
import { CARRY, FETCH, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { newWork, type Work } from "./work.ts";

const DIRT = { step: { skill: "collect_block", block: "dirt", count: 2 } };
type ObjectiveEvent = Extract<BrainEvent, { readonly kind: "objective" }>;
const finishedEvents = (events: readonly BrainEvent[]): ObjectiveEvent[] => events.filter((event): event is ObjectiveEvent => event.kind === "objective" && event.event === "finished");

/** The agent over a mind with a check model: its models are scripted by the test. */
function checkedAgent(scope: Scope, runtime: FakeRuntime, options: Partial<AgentOptions> = {}) {
  const tiers = scriptedMind();
  const check = new ScriptedModel("check");
  const mind = new LlmMind({ chat: tiers.chat, action: tiers.action, planner: tiers.planner, check });
  const logs: string[] = [];
  const agent = journaledAgent(scope, runtime, {}, { mind, log: (line) => logs.push(line), ...options });
  return { agent: agent.agent, events: agent.events, chat: tiers.chat, action: tiers.action, planner: tiers.planner, check, logs };
}

test("a check that says finished ends the order with the steps that ended done, and the next order is taken without another work call", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const { agent, events, chat, action, check } = checkedAgent(scope, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 2 dirt" }, { say: "Right after.", route: "later", request: "come to Bob" }, { say: "Done, Steve!" }, { say: "Here I am, Bob." });
  action.reply(DIRT, { done: "I am next to Bob" });
  const release = check.hold(); // Bob's order is queued behind Steve's while its check is asked
  check.reply({ finished: true });
  await clock.settle(agent.handle(say("Steve", "get me 2 dirt")), 10_000);
  await clockUntil(clock, () => check.requests.length === 1);
  await clock.settle(agent.handle(say("Bob", "come here when you can")), 10_000);
  release();
  await clockUntil(clock, () => finishedEvents(events).length === 2);
  assert.deepEqual(finishedEvents(events).map(({ text, outcome, detail }) => [text, outcome, detail]), [["collect 2 dirt", "done", "collect 2 dirt"], ["come to Bob", "done", "I am next to Bob"]]);
  assert.equal(check.requests.length, 1, "asked once, for the order that took a step");
  assert.equal(action.requests.length, 2, "one work request for the first order, one for the second");
  assert.match(action.requests[1]?.[1]?.content ?? "", /Objective \(asked by Bob\): "come to Bob"/u);
}));

test("a check that says it goes on gives the work call a fresh status, and the model's own done ends the order", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const { agent, events, chat, action, check } = checkedAgent(scope, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 2 dirt" }, { say: "Got it!" });
  action.reply(DIRT, { done: "collected 2 dirt, and more" });
  const release = check.hold();
  check.reply({ finished: false });
  await clock.settle(agent.handle(say("Steve", "get me 2 dirt")), 10_000);
  await clockUntil(clock, () => check.requests.length === 1);
  runtime.snapshot = { ...runtime.snapshot, health: 11 };
  release();
  await clockUntil(clock, () => finishedEvents(events).length === 1);
  assert.equal(check.requests.length, 1);
  assert.equal(finishedEvents(events)[0]?.detail, "collected 2 dirt, and more");
  assert.equal(action.requests.length, 2);
  assert.match(action.requests[1]?.[1]?.content ?? "", /health 11\/20/u, "the work call reads the status taken after the check");
  assert.match(action.requests[0]?.[1]?.content ?? "", /health 20\/20/u);
}));

test("three bad check replies are logged and the work call follows, the check not asked again for that step", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const { agent, events, chat, action, check, logs } = checkedAgent(scope, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 2 dirt" }, { say: "Got it!" });
  action.reply(DIRT, { done: "collected 2 dirt" });
  check.reply({ finished: "yes" }, { finished: "yes" }, { finished: "yes" });
  await clock.settle(agent.handle(say("Steve", "get me 2 dirt")), 10_000);
  await clockUntil(clock, () => finishedEvents(events).length === 1);
  assert.equal(check.requests.length, 3);
  assert.equal(action.requests.length, 2);
  assert.ok(logs.some((line) => line.startsWith('order check failed on "collect 2 dirt"')), logs.join("\n"));
}));

for (const away of [1, 2]) test(`a check model that is away ${away === 1 ? "once is asked again and its finished ends the order" : "twice in a row lets the next request go to the action model"}`, onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const { agent, events, chat, action, check } = checkedAgent(scope, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 2 dirt" }, { say: "Got it!" });
  check.unavailable(away);
  if (away === 1) check.reply({ finished: true });
  action.reply(DIRT);
  if (away === 2) action.reply({ done: "the action model ended it" });
  await clock.settle(agent.handle(say("Steve", "get me 2 dirt")), 10_000);
  await clockUntil(clock, () => finishedEvents(events).length === 1);
  assert.equal(check.requests.length, 2, "the away request(s) and, for one away, the request that answered");
  assert.equal(finishedEvents(events)[0]?.detail, away === 1 ? "collect 2 dirt" : "the action model ended it");
  assert.equal(action.requests.length, away === 1 ? 1 : 2);
}));

test("a stop while the check is held ends the order once, and the check's late finished starts no work call and journals nothing", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const { agent, events, chat, action, check } = checkedAgent(scope, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 2 dirt" }, { say: "Stopping.", route: "stop", request: "" });
  action.reply(DIRT);
  const release = check.hold();
  check.reply({ finished: true });
  await clock.settle(agent.handle(say("Steve", "Ayla, get me 2 dirt")), 10_000);
  await clockUntil(clock, () => check.requests.length === 1);
  await clock.settle(agent.handle(say("Steve", "Ayla, stop")), 10_000);
  release();
  await flush();
  await flush();
  assert.deepEqual(finishedEvents(events), []);
  assert.equal(action.requests.length, 1, "no work call after the stop");
  assert.equal(chat.requests.length, 2, "no narration of the stopped order");
  assert.deepEqual(runtime.said, ["On it.", "Stopping."]);
  assert.equal(agent.activity, "idle");
}));

test("a step that failed is not checked: the check is asked of a step that ended done only", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  runtime.failures.collect_block = "[NO_LOADED_MATCHING_TARGETS] Observed 0 loaded dirt blocks.";
  const { agent, events, chat, action, check } = checkedAgent(scope, runtime);
  chat.reply({ say: "On it.", route: "act", request: "collect 2 dirt" }, { say: "No dirt." });
  action.reply(DIRT, { give_up: "there is no dirt" });
  await clock.settle(agent.handle(say("Steve", "get me 2 dirt")), 10_000);
  await clockUntil(clock, () => finishedEvents(events).length === 1);
  assert.equal(check.requests.length, 0);
  assert.equal(action.requests.length, 2);
}));

// Live 2026-12-19 (order-names T2, count 2): "left 2 oak_log at Steve's feet (not picked up yet)" was called finished and the logs were lost.
for (const collected of [false, true]) test(`a give whose items the player ${collected ? "took is checked" : "has not taken yet is not checked: the work call decides"}`, onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 3, y: 64, z: 0 } }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_log", dropped: 2 }], recipient: { collected, collectedCount: collected ? 2 : 0 } });
  const { agent, events, chat, action, check } = checkedAgent(scope, runtime);
  chat.reply({ say: "On it.", route: "act", request: "give Steve 2 oak logs" }, { say: "Here." });
  action.reply({ step: { skill: "give_item", player: "Steve", item: "oak_log", count: 2 } });
  if (collected) check.reply({ finished: true });
  else action.reply({ done: "Steve has the logs" });
  await clock.settle(agent.handle(say("Steve", "Ayla, give me 2 oak logs")), 10_000);
  await clockUntil(clock, () => finishedEvents(events).length === 1);
  assert.equal(check.requests.length, collected ? 1 : 0);
  assert.equal(action.requests.length, collected ? 1 : 2);
}));

// T38 (plan a8 T39): a level_area step that goes on (the zone around Tom has blocks left in other tiles), then the same
// skill on a clear patch with other coordinates, ended done whole: the order counts as no longer going on, the check is asked.
test("a step that went on is closed by a whole step of the same skill with another input: the check is asked and ends the order", onClock(async (clock, scope) => {
  const runtime = levelingWorld();
  for (const cell of ["-10,64,-10", "10,64,-10", "10,64,10"]) runtime.world.set(cell, "dirt");
  runtime.succeedEffects.build_structure = () => applyBuilds(runtime);
  const { agent, events, chat, action, check } = checkedAgent(scope, runtime);
  chat.reply({ say: "On it.", route: "act", request: "level the ground around Tom" }, { say: "Done." });
  const zone = { step: { skill: "level_area", around: "Tom", radius: 16 } };
  const patch = { step: { skill: "level_area", x1: 0, z1: 0, x2: 3, z2: 3, y: 64 } };
  action.reply(zone, patch);
  check.reply({ finished: true });
  await clock.settle(agent.handle(say("Steve", "Ayla, level the ground around Tom")), 10_000);
  await clockUntil(clock, () => finishedEvents(events).length === 1);
  const steps = events.filter((event) => event.kind === "step");
  assert.equal(steps.length, 2);
  assert.ok(steps[0]?.kind === "step" && steps[0].goesOn !== undefined, "the first step goes on");
  assert.ok(steps[1]?.kind === "step" && steps[1].outcome === "done" && steps[1].goesOn === undefined, "the second ends done whole");
  assert.notEqual(steps[0]?.kind === "step" && steps[0].step, steps[1]?.kind === "step" && steps[1].step, "another label");
  assert.equal(check.requests.length, 1, "asked once, after the whole step");
  assert.equal(action.requests.length, 2, "no work call after the check's finished");
  assert.equal(finishedEvents(events)[0]?.outcome, "done");
}));

/** The agent harness of the situation tests, over a mind with a check model; the action model is `tiers.action`. */
function situationHarness(clock: ReturnType<typeof createFakeClock>) {
  const tiers = scriptedMind();
  const check = new ScriptedModel("check");
  const h = setup(clock, { mind: new LlmMind({ chat: tiers.chat, action: tiers.action, planner: tiers.planner, check }) });
  h.runtime.durations.collect_block = 0; // the fetch step ends at once: the check is asked inside the test's waits
  h.runtime.durations.navigate = 0;
  return { h, tiers, check };
}

test("a night question raised while the check is held stops it without a bad reply: the night is decided first, then the check is asked again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, tiers, check } = situationHarness(clock);
  const work = ordinary(h, "Steve");
  tiers.action.reply(FETCH, CARRY);
  const release = check.hold();
  check.reply({ finished: true }, { finished: true });
  try {
    await h.start();
    await reaches(clock, () => check.requests.length === 1);
    await h.night();
    await reaches(clock, () => tiers.action.requests.length === 2);
    release();
    await reaches(clock, () => !h.stack.includes(work));
    assert.equal(check.requests.length, 2, "asked again once the night was decided");
    assert.equal(tiers.action.requests.length, 2, "the step and the night question; no work call");
    assert.deepEqual(h.logs.filter((line) => line.startsWith("order check failed")), []);
    assert.equal(finishedEvents(h.events).length, 1);
  } finally { release(); await h.stop(); }
});

test("a low-health choice raised on top while the check is held, then the check's finished: the order is not ended by it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, tiers, check } = situationHarness(clock);
  const work = ordinary(h, "Steve");
  tiers.action.reply(FETCH, HOME, { done: "the work model ended it" });
  const release = check.hold();
  // The held call says finished; asked again once the choice is over, the check says it goes on: only the model's own done ends the order.
  check.reply({ finished: true }, { finished: false });
  const decisions = h.agent["situations"];
  try {
    await h.start();
    await reaches(clock, () => check.requests.length === 1);
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, { ...h.runtime.snapshot, health: 6 });
    await clock.settle(decisions.settled(), 20_000);
    assert.equal(h.stack.at(-1)?.situation?.info.kind, "low_health", "the choice is on top of the order");
    release();
    await reaches(clock, () => !h.stack.includes(work));
    const finished = finishedEvents(h.events).filter((event) => event.text === work.objective.text);
    assert.deepEqual(finished.map((event) => event.detail), ["the work model ended it"], "the held finished ended nothing");
    assert.equal(check.requests.length, 2, "asked again after the choice");
  } finally { release(); decisions.stopFor(null); await h.stop(); }
});

// The direct tests: a stub host over the two functions.
const order: Objective = { text: "collect 2 dirt", requester: "Steve", purpose: null };
const done: StepRecord = { step: "collect 2 dirt", outcome: "done", detail: "collected 2 dirt" };
const badReply = async (): Promise<OrderCheckAnswer> => { throw new Error("[LLM_BAD_REPLY] check: nope"); };

/** A mind that answers from `reply`, or rejects, and counts its asks. */
function stubHost(reply: (input: OrderCheckInput, signal: AbortSignal) => Promise<OrderCheckAnswer>, checksOrders = true) {
  const work = newWork(order);
  work.steps.push(done);
  const stack: Work[] = [work];
  const asked: OrderCheckInput[] = [];
  let resets = 0;
  const logs: string[] = [];
  const host: OrderEndHost = {
    options: { persona: testPersona(), mind: { checksOrders, checkOrder: (input, signal) => { asked.push(input); return reply(input, signal); } }, log: (line) => logs.push(line) },
    stack,
    settled: async () => {},
    resetModelFailures: () => { resets += 1; },
  };
  return { host, work, stack, asked, logs, resets: () => resets };
}

test("the check is due after an order's step that ended done, and not in the other cases", () => {
  const { host, work } = stubHost(async () => ({ finished: false }));
  assert.equal(orderCheckDue(host, work), true);
  const dueWith = (change: (w: Work) => void, on: OrderEndHost = host) => { const w = newWork(order); w.steps.push(done); change(w); return orderCheckDue(on, w); };
  assert.equal(dueWith((w) => { w.steps.push({ ...done, outcome: "failed" }); }), false, "the last step failed");
  assert.equal(dueWith((w) => { w.steps.push({ ...done, outcome: "interrupted" }); }), false, "the last step was interrupted");
  assert.equal(dueWith((w) => { w.steps.push({ ...done, goesOn: "tile 2 of 4" }); }), false, "the last step goes on");
  assert.equal(dueWith((w) => { w.steps.push({ ...done, unconfirmed: true }); }), false, "the last step's result is not confirmed yet");
  assert.equal(dueWith((w) => { w.steps.splice(0, 1, { ...done, unconfirmed: true }, done); }), true, "a later step ended done: the check reads both");
  assert.equal(dueWith((w) => { w.steps.splice(0, 1, { ...done, step: "build a house", goesOn: "stage 3 of 4" }, done); }), false, "an earlier goesOn is unresolved");
  assert.equal(dueWith((w) => { w.steps.length = 0; }), false, "no step yet");
  const own = newWork({ ...order, requester: null });
  own.steps.push(done);
  assert.equal(orderCheckDue(host, own), false, "an own objective");
  assert.equal(dueWith(() => {}, stubHost(async () => ({ finished: false }), false).host), false, "no check model");
  const event = newWork(order, null, { info: { kind: "night", cause: "night", raisedAt: 0 }, order: null, told: false });
  event.steps.push(done);
  assert.equal(orderCheckDue(host, event), false, "a situation event");
});

test("after a goes-on the same step is not asked again and a new done step is; a finished is not marked", async () => {
  const goesOn = stubHost(async () => ({ finished: false }));
  assert.equal(await askOrderCheck(goesOn.host, goesOn.work, new AbortController().signal), null);
  assert.equal(orderCheckDue(goesOn.host, goesOn.work), false);
  goesOn.work.steps.push({ ...done, step: "get 1 sand" });
  assert.equal(orderCheckDue(goesOn.host, goesOn.work), true);
  assert.equal(goesOn.resets(), 1);
  assert.ok(goesOn.logs.some((line) => line === 'order check on "collect 2 dirt": goes on'), goesOn.logs.join("\n"));
  const finished = stubHost(async () => ({ finished: true, summary: "collect 2 dirt" }));
  assert.deepEqual(await askOrderCheck(finished.host, finished.work, new AbortController().signal), { kind: "done", summary: "collect 2 dirt" });
  assert.equal(orderCheckDue(finished.host, finished.work), true, "the order may be set aside: asked again");
  assert.ok(finished.logs.some((line) => line === 'order check on "collect 2 dirt": finished'));
});

test("another work on top during the call: nothing is decided or marked, and the check is due again", async () => {
  const held = stubHost(async () => ({ finished: true, summary: "x" }));
  held.host.settled = async () => { held.stack.push(newWork(order)); };
  assert.equal(await askOrderCheck(held.host, held.work, new AbortController().signal), null);
  assert.equal(held.resets(), 0);
  held.stack.pop();
  assert.equal(orderCheckDue(held.host, held.work), true);
});

test("an abort during the call: a mind that rejects rejects with it, one that answers late gives null; either way nothing is marked", async () => {
  const controller = new AbortController();
  const rejecting = stubHost((_input, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); }));
  const pending = askOrderCheck(rejecting.host, rejecting.work, controller.signal);
  controller.abort(new Error("night question"));
  await assert.rejects(pending, /night question/u);
  assert.equal(orderCheckDue(rejecting.host, rejecting.work), true);
  assert.deepEqual(rejecting.logs, []);

  const late = new AbortController();
  const answering = stubHost(async () => { late.abort(); return { finished: true, summary: "x" }; });
  assert.equal(await askOrderCheck(answering.host, answering.work, late.signal), null);
  assert.equal(orderCheckDue(answering.host, answering.work), true);
  assert.equal(answering.resets(), 0);
});

test("an error that finds another work on top or the call aborted: no log, no mark, due again", async () => {
  const other = stubHost(badReply);
  other.host.settled = async () => { other.stack.push(newWork(order)); };
  assert.equal(await askOrderCheck(other.host, other.work, new AbortController().signal), null);
  assert.deepEqual(other.logs, []);
  other.stack.pop();
  assert.equal(orderCheckDue(other.host, other.work), true);

  const late = new AbortController();
  const aborted = stubHost(badReply);
  aborted.host.settled = async () => { late.abort(); };
  assert.equal(await askOrderCheck(aborted.host, aborted.work, late.signal), null);
  assert.deepEqual(aborted.logs, []);
  assert.equal(orderCheckDue(aborted.host, aborted.work), true);
});

test("the model away: asked again, and at the second time in a row on a step the work call is let run", async () => {
  const away = stubHost(async () => { throw new ModelUnavailable("away"); });
  const signal = new AbortController().signal;
  await assert.rejects(askOrderCheck(away.host, away.work, signal), ModelUnavailable);
  assert.equal(orderCheckDue(away.host, away.work), true, "once away: still due");
  await assert.rejects(askOrderCheck(away.host, away.work, signal), ModelUnavailable);
  assert.equal(orderCheckDue(away.host, away.work), false, "twice away: the work call runs");
  assert.equal(away.work.checkAway, 0);
});

test("a failed check is logged and marks its step, and an away count does not carry over it to the next step", async () => {
  const replies: (() => OrderCheckAnswer)[] = [() => { throw new ModelUnavailable("away"); }, () => { throw new Error("[LLM_BAD_REPLY] check: nope"); }, () => { throw new ModelUnavailable("away"); }];
  const h = stubHost(async () => replies.shift()!());
  const signal = new AbortController().signal;
  await assert.rejects(askOrderCheck(h.host, h.work, signal), ModelUnavailable);
  assert.equal(await askOrderCheck(h.host, h.work, signal), null);
  assert.ok(h.logs.some((line) => line.startsWith('order check failed on "collect 2 dirt": Error: [LLM_BAD_REPLY]')), h.logs.join("\n"));
  assert.equal(orderCheckDue(h.host, h.work), false, "the failed step is marked");
  h.work.steps.push({ ...done, step: "get 1 sand" });
  await assert.rejects(askOrderCheck(h.host, h.work, signal), ModelUnavailable);
  assert.equal(orderCheckDue(h.host, h.work), true, "one away on the new step is not the second in a row");
});
