// Situation stop safety: safe place, pending stop and the dusk ask.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { stepSchema } from "../actions.ts";
import { createFakeServer } from "../../../src/test-support/fake-bot/fake-server.ts";
import { CARRY, FETCH, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { newWork } from "./work.ts";

const UNSAFE = [
  ["in a boat", { vehicle: { id: 12, name: "oak_boat" } }],
  ["while swimming", { footing: { onGround: true, inWater: true, inLava: false } }],
  ["in lava", { footing: { onGround: true, inWater: false, inLava: true } }],
  ["mid-fall", { footing: { onGround: false, inWater: false, inLava: false } }],
  ["with unknown footing", { footing: undefined }],
  ["with unknown footing and a known vehicle", { footing: undefined, vehicle: { id: 12, name: "oak_boat" } }],
  ["while asleep", { clock: { timeOfDay: 13_000, phase: "night", minutesUntilChange: 10_459 / 1_200, sleeping: true } }],
] as const;

for (const [where, change] of UNSAFE) test(`an answer ${where} waits for a fresh land read`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await reaches(clock, () => work.running !== null);
    await h.night();
    // The raising sample was on land; only the answer's new read sees the hazard.
    h.runtime.snapshot = { ...h.runtime.snapshot, ...change };
    answer();
    await reaches(clock, () => h.stack.length === 2);
    await flush();
    assert.equal(work.running?.controller.signal.aborted, false, "a stale land sample cannot authorize a stop");
    assert.equal(h.runtime.submitted.some((call) => call.tool === "navigate"), false);
    await h.sample({ vehicle: null, footing: { onGround: true, inWater: false, inLava: false }, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } });
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(work.steps[0]?.outcome, "interrupted");
    assert.equal(h.runtime.cancelled.length, 1);
  } finally { await h.stop(); }
});

// `sleep` is not here: a chosen step ends it (a7 Design C), tested in sleep-stop.test.ts.
for (const skill of ["eat", "equip", "equip best", "dig_shelter"] as const) test(`an answer during ${skill} lets the step finish, even before sleeping metadata arrives`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  const controller = new AbortController();
  const step = skill === "equip best" ? stepSchema.parse({ skill: "equip", best: true }) : skill === "equip" ? { skill, item: "iron_sword" } as const : skill === "eat" ? { skill, food: "bread" } as const : { skill };
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
  work.running = { step, controller };
  h.action.reply(HOME);
  h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
  await clock.settle(h.agent["situations"].settled(), 20_000);
  assert.equal(controller.signal.aborted, false);
  work.running = null;
  await h.start();
  try {
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(controller.signal.aborted, false, "the finished protected step's pending stop is gone");
  } finally { await h.stop(); }
});

for (const tps of [20, 10, 0]) test(`${tps || "stopped"} tps: a delayed safety read cannot stop a replacement step`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const server = createFakeServer(clock, { ticksPerSecond: tps || 20 });
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
  const old = new AbortController();
  work.running = { step: FETCH.step, controller: old };
  const held = h.runtime.holdNextStatus();
  h.action.reply(HOME);
  try {
    h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(held.started, 20_000);
    const replacement = new AbortController();
    work.running = { step: FETCH.step, controller: replacement };
    if (tps === 0) server.stop();
    const age = server.age;
    await clock.advance(2_000);
    assert.equal(server.age - age, tps * 2);
    held.release();
    await flush();
    h.agent["situations"].observe(h.runtime.snapshot);
    await flush();
    assert.equal(old.signal.aborted, false);
    assert.equal(replacement.signal.aborted, false);
    assert.equal(clock.pendingGlobalTimers(), 0);
  } finally { held.release(); server.stop(); await h.stop(); }
});

for (const end of ["itself", "dawn", "stop", "death"] as const) test(`a pending stop is cleared when the step ends by ${end}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.snapshot = { ...h.runtime.snapshot, footing: undefined };
  if (end === "itself" || end === "dawn") h.runtime.durations.collect_block = 100;
  h.action.reply(FETCH, HOME, HOME);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.stack.length === 2);
    assert.equal(work.running?.controller.signal.aborted, false);
    const event = h.stack[1]!;
    if (end === "dawn") h.agent["situations"].end("night", "day came", h.runtime.snapshot);
    if (end === "stop") h.agent["stopAll"]();
    if (end === "death") h.runtime.die("Zombie");
    if (end === "itself" || end === "dawn") {
      // Complete the existing action through its fake-runtime answer, without interrupting the step.
      h.runtime.durations.navigate = 0;
      await reaches(clock, () => work.steps.length > 0);
      assert.equal(work.steps[0]?.outcome, "done");
    } else {
      work.step?.abort();
      await reaches(clock, () => work.steps.length > 0);
    }
    if (end === "dawn") assert.equal(h.stack.includes(event), false);
    if (end === "stop") h.stack.push(newWork({ text: "walk", requester: null, purpose: null }, null, null, { kind: "step", thought: "", step: HOME.step }));
    await h.sample({ footing: { onGround: true, inWater: false, inLava: false } });
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(h.stack.at(-1)?.running?.controller.signal.aborted ?? false, false);
  } finally { await h.stop(); }
});

for (const ending of ["land", "dawn", "stop"] as const) test(`a failed fresh safety read retries on observe unless ${ending} ends it`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
  const controller = new AbortController();
  work.running = { step: FETCH.step, controller };
  const status = h.runtime.status.bind(h.runtime);
  let failed = false;
  h.runtime.status = () => { if (!failed) { failed = true; return Promise.reject(new Error("transport away")); } return status(); };
  h.action.reply(HOME);
  h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
  await clock.settle(h.agent["situations"].settled(), 20_000);
  await flush();
  assert.equal(controller.signal.aborted, false);
  if (ending === "dawn") h.agent["situations"].end("night", "day came", h.runtime.snapshot);
  if (ending === "stop") h.agent["situations"].stopFor("Bob");
  h.agent["situations"].observe(h.runtime.snapshot);
  await flush();
  assert.equal(controller.signal.aborted, ending === "land");
});

for (const reply of ["done", "give_up", "unusable"] as const) test(`dusk asks while the step runs; ${reply} carries on without changing work`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.durations.collect_block = 100;
  const work = ordinary(h);
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH, ...(reply === "done" ? [CARRY] : reply === "give_up" ? [{ give_up: "keep going" }] : Array(6).fill("nope")));
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    assert.equal(h.action.requests.length, 2, "the event asks beside get_items");
    assert.equal(work.running?.controller.signal.aborted, false);
    assert.deepEqual(h.runtime.cancelled, [], "raising cancels nothing");
    await clock.advance(250);
    answer();
    await reaches(clock, () => h.situations().some((event) => event.event === "decided"));
    h.hold();
    assert.deepEqual(h.stack, [work]);
    assert.equal(work.running?.controller.signal.aborted, false);
    const decided = h.situations().find((event) => event.event === "decided");
    assert.equal(decided?.answer, reply === "unusable" ? "no usable answer" : "carried on");
    assert.equal(decided?.choiceForm, reply === "unusable" ? null : '{"done":"carry on"}');
    assert.ok((decided?.latencyMs ?? 0) >= 250);
    await h.sample({ clock: { timeOfDay: 14_000, phase: "night", minutesUntilChange: 9_459 / 1_200, sleeping: false } });
    assert.equal(h.situations().filter((event) => event.event === "raised").length, 1, "one ask in the night");
    assert.equal(h.action.requests.length, reply === "unusable" ? 7 : 2);
    await reaches(clock, () => work.steps.length === 1);
    assert.equal(work.steps[0]?.outcome, "done", "the original get_items finishes normally");
  } finally { await h.stop(); }
});

test("an answer to go home pushes the situation and runs go_to with no extra model call", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.deepEqual(h.stack.map((entry) => entry.situation?.info.kind ?? "own"), ["own", "night"]);
    assert.equal(h.action.requests.length, 2);
    assert.equal(work.steps[0]?.outcome, "interrupted");
    assert.equal(h.stack[1]?.taken, 1);
  } finally { await h.stop(); }
});

test("the step ends before the answer: the next step waits", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.durations.collect_block = 20;
  h.runtime.durations.navigate = 0;
  h.runtime.walkOnNavigate = true;
  const work = ordinary(h);
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH, CARRY, HOME, { done: "arrived" });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => work.steps.length === 1);
    assert.equal(work.steps[0]?.outcome, "done");
    assert.equal(h.action.requests.length, 2, "no next decision before the event answer");
    answer();
    await reaches(clock, () => work.steps.length === 2);
    assert.equal(work.steps[1]?.outcome, "done", "the next action finishes after carry-on");
    assert.equal(h.runtime.snapshot.position.x, 100);
    assert.equal(work.running, null);
    assert.equal(work.step, null);
  } finally { await h.stop(); }
});
