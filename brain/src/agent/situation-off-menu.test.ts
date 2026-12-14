// A step the situation menu hid on purpose is asked again and never run; every other pick off the menu runs as before.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { CARRY, FETCH, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

const DIG = { step: { skill: "dig_shelter" as const } };
const SLEEP = { step: { skill: "sleep" as const } };
const DONE = { done: "that is all" };
const CARRIED_BED = [{ name: "white_bed", count: 1, families: ["bed"] }];
const BEDTIME = { inventory: CARRIED_BED, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1, sleeping: false } } satisfies Partial<BotSnapshot>;
const notOffered = (reason: string) => ` Your last answer {"skill":"dig_shelter"} was not offered: dig an emergency shelter here: ${reason}. Choose one of the options listed above.`;
const NOT_OFFERED_FOR_THE_BED = notOffered("sleep digs a shelter for your carried bed");

const prompt = (h: ReturnType<typeof setup>, call: number): string => h.action.requests[call]?.at(-1)?.content ?? "";
const records = (h: ReturnType<typeof setup>, event: string) => h.situations().filter((entry) => entry.event === event);
const tools = (h: ReturnType<typeof setup>) => h.runtime.submitted.map((call) => call.tool).filter((tool) => tool !== "send_message");

test("a hidden dig at bedtime is asked again with its reason, and the sleep then chosen runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.agent["situations"].underCover = async () => true;
  h.runtime.snapshot = { ...h.runtime.snapshot, ...BEDTIME };
  h.action.reply(DIG, SLEEP, DONE);
  try {
    await h.start();
    await reaches(clock, () => tools(h).includes("sleep"));
    assert.deepEqual(tools(h), ["sleep"], "the hidden dig sent nothing");
    const [refused, ...others] = records(h, "refused");
    assert.deepEqual(others, []);
    assert.equal(refused!.choiceForm, '{"skill":"dig_shelter"}');
    assert.equal(refused!.reason, "dig an emergency shelter here: sleep digs a shelter for your carried bed");
    assert.equal(refused!.eventId, records(h, "raised")[0]!.eventId);
    assert.equal(records(h, "decided")[0]!.choiceForm, '{"skill":"sleep"}');
    assert.equal(prompt(h, 0).includes("was not offered"), false, "the first request is as before");
    assert.equal(prompt(h, 1), prompt(h, 0).replace(/(- What you can do now[^\n]*)/u, `$1${NOT_OFFERED_FOR_THE_BED}`));
  } finally { await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a second hidden pick ends bedtime as carried on, and the ordinary step goes on to its next action", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.agent["situations"].underCover = async () => true;
  h.runtime.durations.collect_block = 1;
  let finishStep!: () => void;
  const stepHeld = new Promise<void>((resolve) => { finishStep = resolve; });
  const wait = h.runtime.wait.bind(h.runtime);
  h.runtime.wait = async (actionId) => { await stepHeld; return wait(actionId); };
  const work = ordinary(h, "Alice");
  // The second pick carries a parameter the hidden form does not name: it is still the dig.
  h.action.reply(FETCH, DIG, { step: { skill: "dig_shelter", minutes: 5 } }, DONE);
  try {
    await h.start();
    await reaches(clock, () => tools(h).includes("collect_block"));
    const running = work.running!.controller;
    await h.sample(BEDTIME);
    await reaches(clock, () => records(h, "decided").length === 1);
    await flush();
    assert.deepEqual(records(h, "refused").map((entry) => entry.choiceForm), ['{"skill":"dig_shelter"}', '{"skill":"dig_shelter","minutes":5}']);
    assert.deepEqual(records(h, "decided").map((entry) => [entry.answer, entry.choiceForm]), [["no usable answer", null]]);
    assert.equal(records(h, "ended")[0]!.detail, "no usable answer");
    assert.equal(h.action.requests.length, 3, "the work's own call and two for the event");
    assert.equal(running.signal.aborted, false);
    assert.deepEqual(h.stack, [work], "no step was pushed");
    assert.equal(h.chat.requests.some((turns) => turns.at(-1)!.content.includes("carried on")), true, "the requester is told");
    finishStep();
    await reaches(clock, () => h.action.requests.length === 4);
    assert.equal(prompt(h, 3).includes("- Event:"), false, "the work tier is asked about its own objective");
    assert.deepEqual(tools(h), ["collect_block"]);
  } finally { finishStep(); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a pick off the menu that was not hidden runs as before, beside a hidden one", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  decisions.underCover = async () => true;
  // A home 3 blocks away hides the dig: the menu holds a hidden form while another step is picked.
  h.agent["memory"].knownPlaces = () => [{ name: "Home", detail: "", own: true, house: { size: "small", style: "medieval", door: { x: 3, y: 64, z: 0 }, facing: "north", materials: {} } }];
  h.runtime.snapshot = { ...h.runtime.snapshot, position: { x: 0, y: 64, z: 0 }, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 } };
  h.action.reply(FETCH);
  try {
    await decisions.watch.observe(h.runtime.snapshot);
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    assert.equal(records(h, "requested")[0]!.hidden?.length, 1);
    assert.deepEqual(records(h, "refused"), []);
    assert.equal(records(h, "decided")[0]!.choiceForm, JSON.stringify(FETCH.step));
    assert.deepEqual(h.stack.at(-1)?.planned, { kind: "step", step: FETCH.step, thought: "" });
  } finally { decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

/** A low-health event at night whose work is a `sleep` in its bed shelter, so the dig is hidden; raised by hand, without the agent's loops. */
async function lowHealthInSleepShelter(clock: FakeClock) {
  const h = setup(clock);
  const decisions = h.agent["situations"];
  decisions.underCover = async () => true;
  const work = ordinary(h);
  const sleeping = new AbortController();
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 } };
  await decisions.watch.observe(h.runtime.snapshot);
  work.running = { step: { skill: "sleep" }, controller: sleeping, shelterPhase: true };
  h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
  const raise = () => decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
  const stop = async () => { decisions.stopFor(null); await h.stop(); };
  return { h, decisions, work, sleeping, raise, stop };
}

// The menu is rebuilt before the second request: the correction speaks of that menu, not of the one first asked.
for (const [change, step, reason] of [
  ["stays", "sleep", "sleep is running"],
  ["becomes a dig", "dig_shelter", "dig_shelter is running"],
  ["ends, so the dig is offered", null, null],
] as const) test(`a refused dig and a rebuilt menu: the running sleep shelter ${change}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, work, sleeping, raise, stop } = await lowHealthInSleepShelter(clock);
  h.action.reply(DIG, CARRY);
  const release = h.hold();
  try {
    raise();
    await reaches(clock, () => h.action.requests.length === 1);
    if (step !== "sleep") work.running = step === null ? null : { step: { skill: step }, controller: sleeping };
    release();
    await clock.settle(decisions.settled(), 20_000);
    assert.equal(prompt(h, 1).includes('dig an emergency shelter here: {"skill":"dig_shelter"}'), reason === null);
    assert.equal(prompt(h, 1).includes("was not offered"), reason !== null);
    if (reason !== null) assert.equal(prompt(h, 1).includes(notOffered(reason)), true);
    assert.equal(records(h, "decided")[0]!.answer, "carried on");
    assert.equal(sleeping.signal.aborted, false);
    assert.deepEqual(h.stack, [work]);
  } finally { release(); await stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

// The model gets two repairs of an unreadable reply: its third bad one makes one unusable answer.
const UNREADABLE = ["not json", "not json", "not json"] as const;
for (const [order, replies] of [
  ["an unreadable answer then a hidden pick", [...UNREADABLE, DIG, CARRY]],
  ["a hidden pick then an unreadable answer", [DIG, ...UNREADABLE, CARRY]],
] as const) test(`${order} are the two unusable answers`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, decisions, raise, stop } = await lowHealthInSleepShelter(clock);
  h.action.reply(...replies);
  try {
    raise();
    await clock.settle(decisions.settled(), 20_000);
    assert.equal(records(h, "decided")[0]!.answer, "no usable answer");
    assert.equal(h.action.requests.length, 4, "the spare reply is never asked for");
  } finally { await stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});
