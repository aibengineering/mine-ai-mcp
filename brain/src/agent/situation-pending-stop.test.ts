// A planned situation step dropped by what is pushed above it, and a pending stop re-read on every agent tick (plan w2-a3 T2, T3).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { GAIN_SAMPLE_MS } from "../gain-watch.ts";
import { FETCH, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { newWork } from "./work.ts";

// Plan w2-a3 T3: an order put above a planned situation drops its plan, as a newer situation does (the model decides again).
const decidedNight = (h: ReturnType<typeof setup>) => newWork({ text: "night", requester: null, purpose: null }, null, { info: { kind: "night", cause: "Night", raisedAt: 0 }, order: null, told: false }, { kind: "step", thought: "", step: HOME.step });

// One row per push path. `queue` is tested on a stack of situations only: with ordinary work on top it splices below
// that work and pushes nothing above the situation.
const orderPushes: { readonly how: string; readonly withGoal: boolean; readonly push: (h: ReturnType<typeof setup>) => void }[] = [
  { how: "taken", withGoal: true, push: (h) => h.agent["take"]({ text: "walk for Alice", requester: "Alice", purpose: null }) },
  { how: "queued", withGoal: false, push: (h) => h.agent["queue"]({ text: "walk for Alice", requester: "Alice", purpose: null }) },
  { how: "handed off", withGoal: true, push: (h) => h.agent["takeHandoff"]({ kind: "give", tradeId: "t1", partner: "Steve", items: [{ item: "bread", count: 5 }] }) },
];

for (const row of orderPushes) test(`an order ${row.how} above a planned situation drops that plan`, () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  if (row.withGoal) ordinary(h);
  const night = decidedNight(h);
  h.stack.push(night);
  row.push(h);
  assert.equal(night.planned, null);
  assert.equal(h.stack.at(-1)?.situation ?? null, null, "the order is the work on top, not a situation");
});

// Plan w2-a3 T2 (F2): a pending stop is re-read on every agent tick, not only when an observation drains. The live
// setup samples gain every GAIN_SAMPLE_MS (30 s), so these cases run on it, not on the 100 ms harness default.
test("an answer given mid-fall stops its step within 1.5 s of the footing turning to land, with no new sample", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { noGain: { minutes: 5, sampleMs: GAIN_SAMPLE_MS } });
  const work = ordinary(h);
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await reaches(clock, () => work.running !== null);
    const old = work.running!.controller;
    await h.night();
    h.runtime.snapshot = { ...h.runtime.snapshot, footing: { onGround: false, inWater: false, inLava: false } };
    answer();
    await reaches(clock, () => h.stack.length === 2);
    await flush();
    assert.equal(old.signal.aborted, false, "a read in mid-fall cannot stop the step");
    h.runtime.snapshot = { ...h.runtime.snapshot, footing: { onGround: true, inWater: false, inLava: false } };
    await clock.advance(1_500);
    assert.equal(old.signal.aborted, true, "the stop's next tick read the land and stopped the step");
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
  } finally { await h.stop(); }
});

test("with no stop pending, 5 s of idle work make the literal number of status reads", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { noGain: { minutes: 5, sampleMs: GAIN_SAMPLE_MS } });
  const work = ordinary(h);
  h.action.reply(FETCH);
  let reads = 0;
  const status = h.runtime.status.bind(h.runtime);
  h.runtime.status = async () => { reads += 1; return status(); };
  try {
    await h.start();
    await reaches(clock, () => work.running !== null);
    await flush();
    const before = reads;
    await clock.advance(5_000);
    assert.equal(reads - before, 0);
  } finally { await h.stop(); }
});

test("a pending stop of a sleep another event's answer chose over is read on the tick, and stops it once on land", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { noGain: { minutes: 5, sampleMs: GAIN_SAMPLE_MS } });
  const work = ordinary(h);
  const controller = new AbortController();
  let aborts = 0;
  controller.signal.addEventListener("abort", () => { aborts += 1; });
  const swimming = { onGround: false, inWater: true, inLava: false };
  h.runtime.snapshot = { ...h.runtime.snapshot, footing: swimming };
  work.running = { step: { skill: "sleep" }, controller };
  h.action.reply(HOME);
  try {
    await h.agent["situations"].raiseHits([{ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 }], Promise.resolve());
    await clock.settle(h.agent["situations"].settled(), 20_000);
    await flush();
    await h.agent["situations"].poll();
    await flush();
    assert.equal(aborts, 0, "no stop in the water");
    h.runtime.snapshot = { ...h.runtime.snapshot, footing: { onGround: true, inWater: false, inLava: false } };
    for (let tick = 0; tick < 3; tick += 1) { await clock.advance(500); await h.agent["situations"].poll(); await flush(); }
    assert.equal(aborts, 1);
  } finally { work.running = null; await h.stop(); }
});

// Not `sleep`: a step another event's answer chose ends it (`endsForChoice`), so its stop is read.
for (const skill of ["eat", "equip", "dig_shelter"] as const) test(`a pending stop during ${skill} makes no status read on the tick`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { noGain: { minutes: 5, sampleMs: GAIN_SAMPLE_MS } });
  const work = ordinary(h);
  const controller = new AbortController();
  const step = skill === "equip" ? { skill, item: "iron_sword" } as const : skill === "eat" ? { skill, food: "bread" } as const : { skill };
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
  work.running = { step, controller };
  h.action.reply(HOME);
  let reads = 0;
  const status = h.runtime.status.bind(h.runtime);
  h.runtime.status = async () => { reads += 1; return status(); };
  h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
  await clock.settle(h.agent["situations"].settled(), 20_000);
  await flush();
  try {
    // The first fallback poll reads once (nothing observed yet); the cases below count what the stop adds on top.
    await h.agent["situations"].poll();
    await flush();
    const before = reads;
    // The agent's tick (every 500 ms of clock) without the work loop, which would run the held step.
    for (let tick = 0; tick < 10; tick += 1) { await clock.advance(500); await h.agent["situations"].poll(); }
    assert.equal(controller.signal.aborted, false);
    assert.equal(reads - before, 0, "a step that finishes in place or answers the night is never stopped by a read");
  } finally { work.running = null; await h.stop(); }
});
