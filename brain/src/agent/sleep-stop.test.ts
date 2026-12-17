// A step the model chooses ends a running `sleep` at its safe point; the sleep's own event never does (a7 Task 4, Design C).
// A `sleep` in the shelter it dug for its bed is asked to climb out instead (spec 2026-12-07-l4b-shelter-bed D5).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { shelterRuntime } from "../skills/dig-shelter.test.ts";
import { CARRY, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

type Clock = ReturnType<typeof createFakeClock>;
type Harness = ReturnType<typeof setup>;

const EAT = { step: { skill: "eat" as const, food: "bread" } };
const nightClock = (sleeping: boolean): NonNullable<BotSnapshot["clock"]> => ({ timeOfDay: 13_000, phase: "night", minutesUntilChange: 10_459 / 1_200, sleeping });
/** Just before dusk, so the running agent raises no night event of its own and only the scripted low-health answer is asked (stops read `clock.sleeping` alone). */
const preDuskClock = (sleeping: boolean): NonNullable<BotSnapshot["clock"]> => ({ timeOfDay: 11_900, phase: "day", minutesUntilChange: 642 / 1_200, sleeping });
const DRY ={ onGround: true, inWater: false, inLava: false };
const WATER = { onGround: true, inWater: true, inLava: false };

/** The next observation: set the fake's reading, let the host's safe-point stops read it, and let their answers land. */
async function observeWith(h: Harness, change: Partial<BotSnapshot>): Promise<void> {
  h.runtime.snapshot = { ...h.runtime.snapshot, ...change };
  h.agent["situations"].observe(h.runtime.snapshot);
  await flush();
  await flush();
}

/** Whether the controller is aborted within the bounded clock wait: a plain assertion message instead of a bare timeout. */
async function abortsSoon(clock: Clock, controller: AbortController): Promise<boolean> {
  await reaches(clock, () => controller.signal.aborted).catch(() => undefined);
  return controller.signal.aborted;
}

/** Ordinary work running `sleep` under `reading`, and a low-health event raised over it and answered by `answers`. */
async function lowHealthOverSleep(h: Harness, clock: Clock, reading: Partial<BotSnapshot>, answers: Parameters<Harness["action"]["reply"]>) {
  const work = ordinary(h);
  const sleeping = new AbortController();
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: nightClock(false), footing: DRY, health: 4, ...reading };
  work.running = { step: { skill: "sleep" }, controller: sleeping };
  h.action.reply(...answers);
  h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
  await clock.settle(h.agent["situations"].settled(), 20_000);
  return sleeping;
}

// The server's reading of a sleeper's footing is unmeasured: in bed, onGround false must not defer the stop.
const SLEEP_READINGS = [
  ["while the bot walks to its bed", { clock: preDuskClock(false), footing: DRY }],
  ["in bed, footing off the ground", { clock: preDuskClock(true), footing: { onGround: false, inWater: false, inLava: false } }],
] as const;

for (const [where, reading] of SLEEP_READINGS) test(`a step chosen at low health ${where} cancels the running sleep and runs`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.runtime.durations.sleep = 100_000;
  // The snapshot keeps full health: the watch raises no low-health event of its own, only the one raised below.
  h.runtime.snapshot = { ...h.runtime.snapshot, ...reading };
  h.action.reply({ step: { skill: "sleep" as const } }, EAT);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "sleep"));
    // Health drops only now, so the watch has not raised the event itself and does not end it as recovered.
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 4 };
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "eat_food")).catch(() => undefined);
    assert.equal(h.runtime.submitted.some((call) => call.tool === "eat_food"), true, "the chosen eat runs after the sleep");
    assert.equal(h.runtime.cancelled.length, 1, "the sleep action was cancelled once");
  } finally { await h.stop(); }
});

test("a chosen step waits for dry land while the bot is awake in water, then ends the sleep", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  try {
    const sleeping = await lowHealthOverSleep(h, clock, { footing: WATER }, [EAT]);
    await observeWith(h, { footing: WATER });
    assert.equal(sleeping.signal.aborted, false, "water is no safe point for an awake bot");
    await observeWith(h, { footing: DRY });
    assert.equal(await abortsSoon(clock, sleeping), true, "the next dry sample ends it");
  } finally { await h.stop(); }
});

for (const [where, inBed, shelterPhase] of [["on the way to bed", false, false], ["in bed", true, false], ["in its shelter", false, true]] as const) test(`the sleep's own event ending (day came) does not abort it ${where}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.durations.sleep = 100_000;
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: nightClock(false), footing: DRY };
  h.action.reply({ step: { skill: "sleep" as const } });
  try {
    await h.start();
    h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.stack.at(-1)?.situation != null && h.stack.at(-1)?.running?.step.skill === "sleep");
    const running = h.stack.at(-1)!.running!;
    const sleeping = running.controller;
    const asked: boolean[] = [];
    running.shelterPhase = shelterPhase;
    running.requestShelterExit = (requested) => { asked.push(requested); };
    await observeWith(h, { clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 1, sleeping: inBed } });
    assert.equal(sleeping.signal.aborted, false, "dawn ends the event after its own sleep returns, never by cutting it");
    assert.equal(asked.includes(true), false, "its own event asks no early climb: the shelter sees the day itself");
    assert.ok(h.stack.includes(work), "the set-aside work is still waiting under it");
  } finally { await h.stop(); }
});

test("a low-health answer to carry on leaves the sleep running", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  try {
    const sleeping = await lowHealthOverSleep(h, clock, {}, [CARRY]);
    await observeWith(h, { clock: nightClock(true) });
    assert.equal(sleeping.signal.aborted, false);
  } finally { await h.stop(); }
});

test("a sleep step whose snapshot says takingBackBed is not aborted by another situation's chosen step; once false it is", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  try {
    const taking = { ...preDuskClock(false), takingBackBed: true };
    const sleeping = await lowHealthOverSleep(h, clock, { clock: taking, footing: DRY }, [EAT]);
    await observeWith(h, { clock: taking, footing: DRY });
    assert.equal(sleeping.signal.aborted, false, "the take-back runs to its answer; the chosen eat waits");
    await observeWith(h, { clock: preDuskClock(false), footing: DRY });
    assert.equal(await abortsSoon(clock, sleeping), true, "once the take-back settled the chosen step ends the sleep");
  } finally { await h.stop(); }
});

test("a chosen eat waits behind a take-back sleep that then ends on its own, and runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.runtime.durations.sleep = 5;
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { ...preDuskClock(false), takingBackBed: true }, footing: DRY };
  h.action.reply({ step: { skill: "sleep" as const } }, EAT);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "sleep"));
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 4 };
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "eat_food")).catch(() => undefined);
    assert.equal(h.runtime.submitted.some((call) => call.tool === "eat_food"), true, "the eat runs once the sleep ended by itself");
    assert.equal(h.runtime.cancelled.length, 0, "nothing cancelled the take-back sleep");
  } finally { await h.stop(); }
});

/** A `sleep` in its bed shelter's phase under `reading`, a low-health event over it answered "eat": what it was asked. */
async function lowHealthOverShelterSleep(h: Harness, clock: Clock, reading: Partial<BotSnapshot>) {
  const work = ordinary(h);
  const sleeping = new AbortController();
  const asked: boolean[] = [];
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: nightClock(false), footing: DRY, health: 4, ...reading };
  work.running = { step: { skill: "sleep" }, controller: sleeping, shelterPhase: true, requestShelterExit: (requested) => { asked.push(requested); } };
  h.action.reply(EAT);
  h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
  await clock.settle(h.agent["situations"].settled(), 20_000);
  await observeWith(h, {});
  return { sleeping, asked };
}

// A dig drops the bot a cell: off the ground the ask still goes out, since a cooperative exit needs no safe point.
test("another event's choice during the sleep shelter falling into a dug cell asks the shelter exit and aborts nothing", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  try {
    const { sleeping, asked } = await lowHealthOverShelterSleep(h, clock, { footing: { onGround: false, inWater: false, inLava: false } });
    assert.equal(asked.at(-1), true, "the shelter is asked to end");
    assert.equal(sleeping.signal.aborted, false, "the sleep step is not cut in its hole");
  } finally { await h.stop(); }
});

test("in bed (clock.sleeping) with shelterPhase true, another event's choice aborts as today", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  try {
    const { sleeping, asked } = await lowHealthOverShelterSleep(h, clock, { clock: nightClock(true) });
    assert.equal(await abortsSoon(clock, sleeping), true, "a sleeper is woken by the cancel, as in any bed");
    assert.equal(asked.includes(true), false);
  } finally { await h.stop(); }
});

test("TB's takingBackBed skip holds in the sleep shelter: no exit is asked until the take-back settled", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  try {
    const { sleeping, asked } = await lowHealthOverShelterSleep(h, clock, { clock: { ...nightClock(false), takingBackBed: true } });
    assert.deepEqual(asked, [], "the take-back runs to its answer");
    assert.equal(sleeping.signal.aborted, false);
    await observeWith(h, { clock: nightClock(false) });
    assert.equal(asked.at(-1), true, "then the shelter is asked to end");
    assert.equal(sleeping.signal.aborted, false);
  } finally { await h.stop(); }
});

/** An agent whose ordinary work is about to sleep where the bed is refused: it digs the shelter for it at `timeOfDay`. */
function bedShelterAgent(clock: Clock, timeOfDay: number) {
  const runtime = shelterRuntime(timeOfDay);
  const h = setup(clock, { runtime });
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null, footing: DRY, vehicle: null, inventory: [{ name: "dirt", count: 4 }, { name: "white_bed", count: 1 }, { name: "bread", count: 3 }] };
  runtime.failNext.sleep = { error: "[BED_NO_SAFE_ZONE] no safe zone here" };
  h.agent["situations"].underCover = async () => true;
  const work = ordinary(h);
  h.action.reply({ step: { skill: "sleep" as const } }, EAT, CARRY);
  return { h, runtime, work };
}

// The whole path: the skill starts the bed shelter on the refusal, the runner wires its phase and exit, the host asks.
test("another event's chosen step during the bed shelter's dig phase requests the shelter exit and does not abort", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, runtime, work } = bedShelterAgent(clock, 12_100);
  // Each dig stays pending 200 wait slices: the dig phase is still open while the other event decides.
  runtime.durations.raw_action = 200;
  const digs = () => runtime.submitted.filter((call) => call.tool === "raw_action");
  try {
    await h.start();
    await reaches(clock, () => digs().length === 1).catch(() => undefined);
    assert.equal(digs().length, 1, "the refusal started the bed shelter's dig");
    const sleeping = work.running!.controller;
    assert.equal(work.running?.shelterPhase, true, "the runner records the shelter phase");
    runtime.snapshot = { ...runtime.snapshot, health: 4 };
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, runtime.snapshot);
    await clock.settle(h.agent["situations"].settled(), 20_000);
    // This agent reads `runtime`, not the harness's own fake: observe what it reads.
    h.agent["situations"].observe(runtime.snapshot);
    await flush();
    await flush();
    assert.equal(sleeping.signal.aborted, false, "the shelter is asked to end, not cut");
    await reaches(clock, () => runtime.submitted.some((call) => call.tool === "eat_food"));
    assert.deepEqual(runtime.cancelled, [], "no action was cancelled");
    assert.equal(digs().length, 1, "the asked shelter digs no further");
    assert.equal(work.steps[0]?.outcome, "done", work.steps[0]?.detail);
  } finally { await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("an abort in bed inside the bed shelter cancels the sleep and the chosen step runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // 13000: the bed window is open, so the shelter's own `sleep` call follows its digs.
  const { h, runtime } = bedShelterAgent(clock, 13_000);
  runtime.failNext.sleep = { error: "[BED_NO_SAFE_ZONE] no safe zone here", effect: () => { runtime.durations.sleep = 100_000; } };
  try {
    await h.start();
    await reaches(clock, () => runtime.submitted.filter((call) => call.tool === "sleep").length === 2);
    runtime.snapshot = { ...runtime.snapshot, health: 4, clock: nightClock(true) };
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, runtime.snapshot);
    await reaches(clock, () => runtime.submitted.some((call) => call.tool === "eat_food"));
    assert.equal(runtime.cancelled.length, 1, "the sleep in bed was cancelled once");
    assert.ok(h.events.some((event) => event.kind === "step" && event.step === "sleep" && event.outcome === "interrupted"));
  } finally { await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

// The asked shelter climbs out while the choice waits above it: the `sleep` still runs, below the top work.
test("no bedtime offer while the asked bed shelter still runs under the waiting choice", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { h, runtime, work } = bedShelterAgent(clock, 12_100);
  runtime.durations.raw_action = 5_000;
  try {
    await h.start();
    await reaches(clock, () => runtime.submitted.some((call) => call.tool === "raw_action"));
    runtime.snapshot = { ...runtime.snapshot, health: 4 };
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, runtime.snapshot);
    await clock.settle(h.agent["situations"].settled(), 20_000);
    runtime.snapshot = { ...runtime.snapshot, clock: { phase: "night", timeOfDay: 12_542, minutesUntilChange: 1, sleeping: false } };
    // The status answer, not the raw fake record: it carries the item families that name the bed.
    h.agent["situations"].observe(await runtime.status());
    await flush();
    await flush();
    assert.equal(work.running?.step.skill, "sleep", "the sleep still runs");
    assert.equal(h.situations().filter((event) => event.event === "raised" && event.situation === "bedtime").length, 0);
  } finally { await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("takingBackBed holds only a sleep: a chosen stop of another step still fires", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  const walking = new AbortController();
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { ...preDuskClock(false), takingBackBed: true }, footing: DRY, health: 4 };
  work.running = { step: { skill: "explore" as const, toward: "north" as const, chunks: 1 }, controller: walking };
  h.action.reply(EAT);
  try {
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    assert.equal(await abortsSoon(clock, walking), true, "the reflex-side stop of a non-sleep step is unchanged");
  } finally { await h.stop(); }
});

test("a planned sleep counts as sleep running, its own excepted", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  const situations = h.agent["situations"];
  try {
    assert.equal(situations.sleepRunning(), false, "no sleep chosen");
    work.planned = { kind: "step", step: { skill: "sleep" }, thought: "" };
    assert.equal(situations.sleepRunning(), true, "a chosen sleep that waits to start");
    assert.equal(situations.sleepRunning(work), false, "its own work is left out");
    work.planned = { kind: "step", step: EAT.step, thought: "" };
    assert.equal(situations.sleepRunning(), false, "another planned step is no sleep");
    work.planned = null;
    work.running = { step: { skill: "sleep" }, controller: new AbortController() };
    assert.equal(situations.sleepRunning(), true, "a running sleep, as before");
    assert.equal(situations.sleepRunning(work), false);
  } finally { await h.stop(); }
});

test("a chosen step does not end a running eat, even in bed", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  const eating = new AbortController();
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: nightClock(true), footing: DRY, health: 4 };
  work.running = { step: { skill: "eat", food: "bread" }, controller: eating };
  h.action.reply(EAT);
  try {
    h.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(h.agent["situations"].settled(), 20_000);
    await observeWith(h, {});
    assert.equal(eating.signal.aborted, false, "eat finishes in place");
  } finally { await h.stop(); }
});
