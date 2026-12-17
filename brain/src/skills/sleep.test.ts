// The `sleep` skill: one runtime sleep, its answer as the detail, the wait for the bed window after an evening day use,
// and the bed shelter on a night BED_NO_SAFE_ZONE.
import assert from "node:assert/strict";
import test from "node:test";
import { sleepOutcomes, type SleepEvidence } from "#src/actions/sleep/contract.js";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import { SERVER_CLOCK_STOPPED_MS } from "../../../src/world/world-age.ts";
import type { ShelterHole } from "../shelter/resume.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { shelterRuntime } from "./dig-shelter.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** The runtime's refusal outside every safe zone (spec 2026-12-07-l4b-shelter-bed D2; part 2 sends it). */
const NO_SAFE_ZONE = "[BED_NO_SAFE_ZONE] A carried bed is placed only inside a protected region you may build in or in a closed pocket underground.";

/** The step's detail when a refused `sleep` starts no shelter: the refusal, then what this step does at night. */
const NOT_DUG = `${NO_SAFE_ZONE} At night, sleep digs a pocket for your carried bed itself where the ground allows.`;

/** The shelter's flat ground with a bed carried, whose first `sleep` is refused: no safe zone here. */
function bedRuntime(timeOfDay: number): FakeRuntime {
  const runtime = shelterRuntime(timeOfDay);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 4 }, { name: "white_bed", count: 1 }] };
  runtime.failNext.sleep = { error: NO_SAFE_ZONE };
  return runtime;
}

// The sleep answer as the runtime sends it (`src/actions/sleep/contract.ts`): a night call returns when the bot is out of
// bed, so the skill reports what the action observed, not a fixed "slept" (plan 2026-11-08-p4-10-upkeep-purpose-a7 Task 3,
// report 2026-11-29-p410sc-sleep-answer-analysis: a daytime respawn call was reported as `slept`).
const sleepEvidence = (observation: string, morning: boolean) => ({ asleep: false, morning, respawnSet: true, timeOfDay: 6000, placedBed: false, observation });
const wokeAtNight = "[BED_WOKE_AT_NIGHT] You are out of bed and it is still night (time of day 18000). Your respawn point is set.";

for (const [name, observation, morning] of [
  ["by day reports the respawn point it set, not slept", sleepOutcomes.daytimeRespawnSet(6000), false],
  ["by day with the bed already the respawn point reports it, not slept", sleepOutcomes.respawnAlready(6000), false],
  ["through the night reports the morning it woke in", sleepOutcomes.sleptMorning, true],
  ["by day in a thunderstorm reports the weather and the bed it saw", sleepOutcomes.inBedByDay({ thunder: true, inBed: true, timeOfDay: 6000 }), false],
] as const) test(`sleep ${name}`, async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(observation, morning) } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "done", detail: observation });
});

test("sleep that woke at night is failed with the runtime's error", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.sleep = { error: wokeAtNight, status: "partial", result: { status: "partial", error: wokeAtNight, sleep: sleepEvidence(wokeAtNight, false) } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "failed", detail: wokeAtNight });
});

test("sleep with a result it cannot read keeps the old detail", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.sleep = { result: { status: "succeeded", nonsense: true } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "done", detail: "slept" });
});

/** Runs one `sleep` step on the mocked clock; nothing of it stays behind. `ended` gets the clock time it took. */
async function runSleep(runtime: FakeRuntime, extra: Partial<SkillContext> = {}, server?: { end(): void }, ended?: (ms: number) => void) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const started = performance.now();
  const result = await clock.settle(runStep({ skill: "sleep" }, contextFor(runtime, extra)), 120_000);
  ended?.(performance.now() - started);
  server?.end();
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer left behind");
  const calls = runtime.submitted.length;
  await clock.advance(60_000);
  assert.equal(runtime.submitted.length, calls, "an ended step calls nothing more");
  return result;
}

const tools = (runtime: FakeRuntime) => runtime.submitted.map((call) => call.tool);
const raw = (runtime: FakeRuntime, operation: string) => runtime.submitted.filter((call) => call.tool === "raw_action" && call.input.operation === operation).map((call) => call.input);

/** Runs a `sleep` step answered BED_NO_SAFE_ZONE and stops it at its first dig: the calls made, and the result. */
async function untilFirstDig(runtime: FakeRuntime, server?: { end(): void }) {
  const controller = new AbortController();
  const dug = runtime.succeedEffects.raw_action!;
  runtime.succeedEffects.raw_action = (input) => { dug(input); controller.abort(); };
  return await runSleep(runtime, { signal: controller.signal }, server);
}

// 11999 is the last day tick before the evening, 12000 its first, 13000 the game's night.
for (const [timeOfDay, digs] of [[11_999, false], [12_000, true], [13_000, true]] as const) {
  test(`a BED_NO_SAFE_ZONE answer at ${timeOfDay} ${digs ? "starts the bed shelter (first dig request seen)" : "fails with the refusal, no dig"}`, async () => {
    const runtime = bedRuntime(timeOfDay);
    const result = await untilFirstDig(runtime);
    assert.deepEqual(tools(runtime), digs ? ["sleep", "raw_action"] : ["sleep"]);
    assert.deepEqual(raw(runtime, "dig"), digs ? [{ operation: "dig", x: 0, y: 63, z: 0 }] : []);
    assert.deepEqual(result, digs ? { status: "stopped" } : { status: "failed", detail: NOT_DUG });
  });
}

// Off the overworld the runtime sends no phase: 12200 is no evening there (dig-shelter.test.ts, F19).
test("a BED_NO_SAFE_ZONE answer off the overworld fails with the refusal, no dig", async () => {
  const runtime = bedRuntime(13_000);
  runtime.snapshot = { ...runtime.snapshot, clock: { phase: null, timeOfDay: 12_200, minutesUntilChange: null } };
  assert.deepEqual(await runSleep(runtime), { status: "failed", detail: NOT_DUG });
  assert.deepEqual(tools(runtime), ["sleep"]);
});

test("a BED_HOSTILES_NEARBY answer at night fails as today, no dig", async () => {
  const runtime = bedRuntime(13_000);
  const hostiles = "[BED_HOSTILES_NEARBY] A zombie is near the bed.";
  runtime.failNext.sleep = { error: hostiles };
  assert.deepEqual(await runSleep(runtime), { status: "failed", detail: hostiles });
  assert.deepEqual(tools(runtime), ["sleep"]);
});

test("no bed carried: the free bed walk as today, one runtime sleep and nothing dug", async () => {
  const runtime = bedRuntime(13_000);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 4 }] };
  delete runtime.failNext.sleep;
  runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(sleepOutcomes.sleptMorning, true) } };
  assert.deepEqual(await runSleep(runtime), { status: "done", detail: sleepOutcomes.sleptMorning });
  assert.deepEqual(runtime.submitted, [{ tool: "sleep", input: {} }]);
});

// By day with no bed carried and the nearest free bed out of reach, the runtime names that bed: the step's failure with its words, whatever
// the hour (dusk 12000 included: no bed is carried, so no bed shelter is dug for it), and one runtime call only. The runtime
// sends the code only before 12542, so 11999 (day) and 12000 (the evening, where a BED_NO_SAFE_ZONE digs) are the rows.
for (const timeOfDay of [11_999, 12_000]) {
  test(`a BED_OUT_OF_REACH_BY_DAY answer at ${timeOfDay} fails with its words: no dig, no second sleep`, async () => {
    const farBed = sleepOutcomes.farBedByDay({ x: 12, y: 64, z: 0 }, 12, 0);
    const runtime = shelterRuntime(timeOfDay);
    runtime.failNext.sleep = { error: farBed };
    assert.deepEqual(await runSleep(runtime), { status: "failed", detail: farBed });
    assert.deepEqual(tools(runtime), ["sleep"]);
  });
}

// A refusal that starts no shelter: only the skill's own look at the signal turns it into `stopped`.
test("a stop during a refused sleep answers stopped, not the refusal", async () => {
  const runtime = bedRuntime(13_000);
  const controller = new AbortController();
  runtime.failNext.sleep = { error: "[BED_HOSTILES_NEARBY] A zombie is near the bed.", effect: () => controller.abort() };
  assert.deepEqual(await runSleep(runtime, { signal: controller.signal }), { status: "stopped" });
  assert.deepEqual(tools(runtime), ["sleep"]);
});

for (const end of ["the cooperative exit", "the day"] as const) {
  test(`the bed shelter gets the step's needed items, hole memory, liveness and phase hook, and ends on ${end}`, async () => {
    const runtime = bedRuntime(12_100);
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 4 }, { name: "cobblestone", count: 4 }, { name: "white_bed", count: 1 }] };
    const holes: ShelterHole[] = [];
    const phases: boolean[] = [];
    let asked = false;
    const result = await runSleep(runtime, {
      needed: () => new Set(["dirt"]),
      rememberShelter: (hole) => holes.push(hole),
      shelterPhase: (on) => phases.push(on),
      shelterExitRequested: () => asked,
      // The wait in the hole shows life: the end under test comes then.
      alive: () => {
        if (holes.length === 0) return;
        if (end === "the day") runtime.snapshot = { ...runtime.snapshot, clock: { phase: "day", timeOfDay: 23_459, minutesUntilChange: null } };
        else asked = true;
      },
    });
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.match(result.status === "done" ? result.detail : "", /climbed out/u);
    assert.deepEqual(phases, [true, false]);
    assert.deepEqual(holes, [{ x: 0, y: 64, z: 0, depth: 3, roofed: true }]);
    assert.deepEqual(raw(runtime, "place").map((input) => input.block_name), ["cobblestone"], "the roof spares the needed dirt");
    assert.equal(tools(runtime).filter((tool) => tool === "sleep").length, 1);
  });
}

test("the bed shelter keeps out of the step's protected areas", async () => {
  const runtime = bedRuntime(13_000);
  const areas = [{ regionId: 1, label: "house", owner: "Ayla", min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 100, z: 20 } }];
  const result = await runSleep(runtime, { areas });
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^no ground for a shelter with a bed: /u);
  assert.deepEqual(tools(runtime), ["sleep"]);
});

// The evening wait (review shelter-2 S1, plan 2026-12-08-l4b-review-fixes R2): the night menu offers `sleep` from 12000,
// the runtime uses a bed by day until 12542, so the step waits for the bed window and calls once more.
const BED_AT = { x: 1, y: 64, z: 0 };
const BED_NAME = "white_bed";
const respawnSetByDay: SleepEvidence = { asleep: false, morning: false, respawnSet: true, timeOfDay: 12_000, placedBed: true, bedPosition: BED_AT, observation: sleepOutcomes.daytimeRespawnSet(12_000) };
/** A day use that took the bed back: `taken`, or a take-back that did not (its words follow the day sentence). */
const takeBackByDay = (outcome: "taken" | "failed" | "kept_occupied" | "gone", words: string): SleepEvidence => ({
  asleep: false, morning: false, respawnSet: false, timeOfDay: 12_000, placedBed: false, bedTakeBack: { outcome, position: BED_AT },
  observation: `${sleepOutcomes.takeBack.dayTakeBack} ${words}`,
});
const takenBackByDay = takeBackByDay("taken", sleepOutcomes.takeBack.taken(BED_NAME, BED_AT));
const answered = (sleep: object) => ({ status: "succeeded", sleep });
const timeOf = (runtime: FakeRuntime) => runtime.snapshot.clock!.timeOfDay!;
const setTime = (runtime: FakeRuntime, timeOfDay: number) => { runtime.snapshot = { ...runtime.snapshot, clock: { phase: dayPhase(timeOfDay), timeOfDay, minutesUntilChange: null } }; };

/**
 * The status clock as the client keeps it: 20 ticks per `update_time`, every second at 20 tps, every 2 s at 10 tps.
 * `later` schedules a test's event; `end` drops the clock and any event the step did not live to see.
 */
function serverClock(runtime: FakeRuntime) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let event: ReturnType<typeof setTimeout> | undefined;
  const stop = () => clearInterval(timer);
  return {
    stop,
    end: () => { stop(); clearTimeout(event); },
    start: (tps: number) => { timer = setInterval(() => setTime(runtime, timeOf(runtime) + 20), 20_000 / tps); },
    later: (ms: number, happens: () => void) => { event = setTimeout(happens, ms); },
  };
}
type ServerClock = ReturnType<typeof serverClock>;

/**
 * A bot whose first `sleep` answers `first` and the next one the morning (`then` may swap that). The server clock starts
 * with the first answer; `calledAt` holds the time of day of each call.
 */
function eveningRuntime(timeOfDay: number, { first = respawnSetByDay, tps = 20, then }: { first?: SleepEvidence; tps?: number; then?: (runtime: FakeRuntime, server: ServerClock) => void } = {}) {
  const runtime = bedRuntime(timeOfDay);
  delete runtime.failNext.sleep;
  const server = serverClock(runtime);
  const calledAt: number[] = [];
  const seen = () => { calledAt.push(timeOf(runtime)); };
  // A day answer carries the time of day at which the runtime chose the day use (`useReachedBed`).
  runtime.succeedNext.sleep = { result: answered({ ...first, timeOfDay }), effect: () => {
    seen();
    server.start(tps);
    runtime.succeedNext.sleep = { result: answered(sleepEvidence(sleepOutcomes.sleptMorning, true)), effect: seen };
    then?.(runtime, server);
  } };
  return { runtime, server, calledAt };
}

const sleepCalls = (runtime: FakeRuntime) => tools(runtime).filter((tool) => tool === "sleep").length;
const morningDone = { status: "done", detail: sleepOutcomes.sleptMorning };
const firstDone = { status: "done", detail: respawnSetByDay.observation };

/** The next status read fails, later ones answer again. */
function rejectNextStatus(runtime: FakeRuntime): void {
  const read = runtime.status.bind(runtime);
  runtime.status = async () => { runtime.status = read; throw new Error("the runtime did not answer"); };
}

for (const [use, first, tps] of [
  ["a respawn point set", respawnSetByDay, 20],
  ["a respawn point set", respawnSetByDay, 10],
  ["a bed taken back", takenBackByDay, 20],
] as const) {
  test(`${use} at 12000 waits for the bed window, then sleeps (${tps} tps)`, async () => {
    const { runtime, server, calledAt } = eveningRuntime(12_000, { first, tps });
    // A death already on record is not one of this wait.
    runtime.die("Zombie");
    const aliveAt: number[] = [];
    const phases: boolean[] = [];
    const result = await runSleep(runtime, { alive: () => { aliveAt.push(timeOf(runtime)); }, shelterPhase: (on) => phases.push(on) }, server);
    assert.deepEqual(result, morningDone);
    assert.deepEqual(tools(runtime), ["sleep", "sleep"]);
    assert.ok(calledAt[1]! >= 12_542 && calledAt[1]! < 12_582, `the second call comes as the window opens, not at ${calledAt[1]}`);
    assert.ok(aliveAt.length >= 20, `a moving clock shows the step alive, seen ${aliveAt.length} times`);
    assert.equal(new Set(aliveAt).size, aliveAt.length, "alive only when the time of day moved");
    assert.deepEqual(phases, [], "she stands in no hole");
  });
}

// 11999 is no evening; 12541 is the last tick before the window, 12542 its first. A second day use brings no third call.
const dayUseAgain = { ...respawnSetByDay, observation: sleepOutcomes.respawnAlready(12_560) };
for (const [timeOfDay, calls, second] of [[11_999, 1], [12_541, 2], [12_542, 1], [12_000, 2, dayUseAgain]] as const) {
  test(`a day answer at ${timeOfDay} makes ${calls} sleep call(s)${second ? ", the second a day use again" : ""}`, async () => {
    const { runtime, server } = eveningRuntime(timeOfDay, { then: (bot) => { if (second) bot.succeedNext.sleep = { result: answered(second) }; } });
    const last = second ? { status: "done", detail: second.observation } : calls === 2 ? morningDone : firstDone;
    assert.deepEqual(await runSleep(runtime, {}, server), last);
    assert.equal(sleepCalls(runtime), calls);
  });
}

test("a failed answer at 12000 is the step's result, with no wait", async () => {
  const { runtime, server } = eveningRuntime(12_000);
  const error = "[BED_HOSTILES_NEARBY] A zombie is near the bed.";
  runtime.failNext.sleep = { error, result: { status: "failed", error, sleep: respawnSetByDay } };
  let took = 0;
  assert.deepEqual(await runSleep(runtime, {}, server, (ms) => { took = ms; }), { status: "failed", detail: error });
  assert.equal(sleepCalls(runtime), 1);
  assert.ok(took < 1_000, `no wait, not ${took} ms`);
});

for (const [name, first] of [
  ["a bot still in bed", { ...respawnSetByDay, asleep: true }],
  ["a morning", { ...respawnSetByDay, morning: true }],
  ["neither a respawn point nor a take-back", { ...respawnSetByDay, respawnSet: false }],
] as const) test(`an answer at 12000 with ${name} is the step's result, with no wait`, async () => {
  const { runtime, server } = eveningRuntime(12_000, { first });
  assert.deepEqual(await runSleep(runtime, {}, server), firstDone);
  assert.equal(sleepCalls(runtime), 1);
});

for (const during of ["its pause", "a status read"] as const) {
  test(`a stop during ${during} of the wait answers stopped`, async () => {
    const controller = new AbortController();
    const phases: boolean[] = [];
    const { runtime, server } = eveningRuntime(12_000, { then: (bot, clock) => clock.later(5_500, () => {
      if (during === "its pause") return controller.abort();
      const read = bot.status.bind(bot);
      bot.status = async () => { controller.abort(); return await read(); };
    }) });
    let took = 0;
    const result = await runSleep(runtime, { signal: controller.signal, shelterPhase: (on) => phases.push(on) }, server, (ms) => { took = ms; });
    assert.deepEqual(result, { status: "stopped" });
    assert.equal(sleepCalls(runtime), 1);
    assert.deepEqual(phases, []);
    assert.ok(took >= 5_500 && took <= 7_000, `the stop ends the wait at once, not after ${took} ms`);
  });
}

// An event at 0 ms comes before the wait; one 5.5 s into it ends it by the next read, long before the stopped-clock bound.
for (const [name, atMs, event] of [
  ["a status clock with no phase (another dimension) mid-wait", 5_500, (bot: FakeRuntime) => { bot.snapshot = { ...bot.snapshot, clock: { phase: null, timeOfDay: 12_100, minutesUntilChange: null } }; }],
  ["a skipped night mid-wait", 5_500, (bot: FakeRuntime) => setTime(bot, 0)],
  ["a rejected status read mid-wait", 5_500, rejectNextStatus],
  ["a rejected status read before the wait", 0, rejectNextStatus],
] as const) test(`${name} keeps the first answer`, async () => {
  const { runtime, server } = eveningRuntime(12_000, { then: (bot, clock) => {
    const happens = () => { clock.stop(); event(bot); };
    if (atMs === 0) happens();
    else clock.later(atMs, happens);
  } });
  let took = 0;
  assert.deepEqual(await runSleep(runtime, {}, server, (ms) => { took = ms; }), firstDone);
  assert.equal(sleepCalls(runtime), 1);
  assert.ok(took >= atMs && took <= atMs + 1_500, `ended by the read after the event, not after ${took} ms`);
});

// The server stops at once, or after 5.5 s (the client's time last moved at 5 s): the bound starts again at each move.
for (const [stopsAfterMs, lastMoveMs, aliveCalls] of [[0, 0, 0], [5_500, 5_000, 4]] as const) {
  test(`a status clock that stands still from ${stopsAfterMs} ms ends the wait at the stopped-clock bound`, async () => {
    const { runtime, server } = eveningRuntime(12_100, { then: (_bot, clock) => {
      if (stopsAfterMs === 0) clock.stop();
      else clock.later(stopsAfterMs, clock.stop);
    } });
    let alive = 0;
    let took = 0;
    assert.deepEqual(await runSleep(runtime, { alive: () => { alive++; } }, server, (ms) => { took = ms; }), firstDone);
    assert.equal(sleepCalls(runtime), 1);
    assert.ok(took >= lastMoveMs + SERVER_CLOCK_STOPPED_MS && took <= lastMoveMs + SERVER_CLOCK_STOPPED_MS + 1_500, `ended at the bound from the last move, not at ${took} ms`);
    assert.equal(alive, aliveCalls, "a stopped clock never shows the step alive");
  });
}

// No action runs during the wait, so nothing else tells the step of a death in time.
for (const [name, dies] of [
  ["a death and respawn", (bot: FakeRuntime) => bot.die("Zombie")],
  ["a read of a dead bot", (bot: FakeRuntime) => { bot.snapshot = { ...bot.snapshot, health: 0 }; }],
] as const) test(`${name} mid-wait stops the step: no second sleep`, async () => {
  const { runtime, server } = eveningRuntime(12_000, { then: (bot, clock) => clock.later(5_500, () => dies(bot)) });
  let took = 0;
  assert.deepEqual(await runSleep(runtime, {}, server, (ms) => { took = ms; }), { status: "stopped" });
  assert.equal(sleepCalls(runtime), 1);
  assert.ok(took >= 5_500 && took <= 7_000, `stopped by the read after the death, not after ${took} ms`);
});

test("a day use that ends after the window opened still sleeps", async () => {
  const { runtime, server } = eveningRuntime(12_530, { then: (bot) => setTime(bot, 12_560) });
  assert.deepEqual(await runSleep(runtime, {}, server), morningDone);
  assert.equal(sleepCalls(runtime), 2);
});

test("a reflex holding the body as the window opens delays the second sleep, and is not cancelled", async () => {
  const { runtime, server } = eveningRuntime(12_000, { then: (bot) => {
    bot.refuseNext = { state: "refused", code: "ACTION_BUSY", error: "a reflex holds the body", activeActionId: null, unretrievedActionId: null };
  } });
  assert.deepEqual(await runSleep(runtime, {}, server), morningDone);
  assert.equal(runtime.refuseNext, null, "the second call met the reflex");
  assert.equal(sleepCalls(runtime), 2);
  assert.deepEqual(runtime.cancelled, []);
});

test("a BED_NO_SAFE_ZONE answer to the second call digs the bed shelter", async () => {
  const calledAt: number[] = [];
  const { runtime, server } = eveningRuntime(12_000, { first: takenBackByDay, then: (bot, clock) => {
    bot.failNext.sleep = { error: NO_SAFE_ZONE, effect: () => { calledAt.push(timeOf(bot)); clock.stop(); } };
  } });
  assert.deepEqual(await untilFirstDig(runtime, server), { status: "stopped" });
  assert.deepEqual(tools(runtime), ["sleep", "sleep", "raw_action"]);
  assert.ok(calledAt[0]! >= 12_542, `refused inside the window, not at ${calledAt[0]}`);
});

// A take-back other than `taken` that the day answer carried stays ahead of the second answer's words (review R2 note N2,
// plan 2026-12-08-l4b-review-fixes R2b). The take-back's observation is the day sentence and the outcome's own sentence.
const brokenLeft = takeBackByDay("failed", sleepOutcomes.takeBack.failedBroken(BED_NAME, BED_AT, "the bed was broken"));

for (const tps of [20, 10] as const) test(`a take-back that failed (broken) stays ahead of the morning answer (${tps} tps)`, async () => {
  const { runtime, server, calledAt } = eveningRuntime(12_000, { first: brokenLeft, tps });
  assert.deepEqual(await runSleep(runtime, {}, server), { status: "done", detail: `${brokenLeft.observation} ${sleepOutcomes.sleptMorning}` });
  assert.equal(sleepCalls(runtime), 2);
  assert.ok(calledAt[1]! >= 12_542, `the second call comes inside the window, not at ${calledAt[1]}`);
});

test("a take-back that kept the bed stays ahead of a second answer that fails", async () => {
  const left = takeBackByDay("kept_occupied", sleepOutcomes.takeBack.keptOccupied(BED_NAME, BED_AT, "Ayla"));
  const { runtime, server } = eveningRuntime(12_000, { first: left, then: (bot) => { bot.failNext.sleep = { error: sleepOutcomes.noBedFound }; } });
  assert.deepEqual(await runSleep(runtime, {}, server), { status: "failed", detail: `${left.observation} ${sleepOutcomes.noBedFound}` });
  assert.equal(sleepCalls(runtime), 2);
});

test("a take-back that found the bed gone stays ahead of a second answer that is no safe zone", async () => {
  const left = takeBackByDay("gone", sleepOutcomes.takeBack.gone(BED_NAME, BED_AT));
  const areas = [{ regionId: 1, label: "house", owner: "Ayla", min: { x: -20, y: 0, z: -20 }, max: { x: 20, y: 100, z: 20 } }];
  const { runtime, server } = eveningRuntime(12_000, { first: left, then: (bot) => { bot.failNext.sleep = { error: NO_SAFE_ZONE }; } });
  const result = await runSleep(runtime, { areas }, server);
  assert.equal(result.status, "failed");
  assert.ok(result.status === "failed" && result.detail.startsWith(`${left.observation} no ground for a shelter with a bed: `), JSON.stringify(result));
});

test("a take-back other than taken with no second call is the first answer's words once", async () => {
  const { runtime, server } = eveningRuntime(12_000, { first: brokenLeft, then: (_bot, clock) => clock.stop() });
  assert.deepEqual(await runSleep(runtime, {}, server), { status: "done", detail: brokenLeft.observation });
  assert.equal(sleepCalls(runtime), 1);
});

test("a stop during the second call answers stopped, with no take-back words", async () => {
  const controller = new AbortController();
  const { runtime, server } = eveningRuntime(12_000, { first: brokenLeft, then: (bot) => {
    bot.failNext.sleep = { error: "[BED_HOSTILES_NEARBY] A zombie is near the bed.", effect: () => controller.abort() };
  } });
  assert.deepEqual(await runSleep(runtime, { signal: controller.signal }, server), { status: "stopped" });
  assert.equal(sleepCalls(runtime), 2);
});
