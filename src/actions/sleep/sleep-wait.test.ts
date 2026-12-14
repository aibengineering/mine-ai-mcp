/**
 * The night sleep lasts until the bot is out of bed (plan 2026-11-08-p4-10-upkeep-purpose-a7 Task 2, Design A). The night is kept by
 * `playersSleepingPercentage: 101` (no share skips it, contract check `bed-wake-at-dawn`: the server wakes a lone sleeper at the dawn),
 * so every wait here is the server's, paced by world age, at 20 and at 10 ticks a second.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { type FakeBotOptions, type FakeHarness, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { ticksUntilDay } from "../../world/daylight.js";
import { SERVER_ANSWER_TICKS } from "../../world/world-age.js";
import { sleepOutcomes } from "./contract.js";
import { beginSleep, executeSleep } from "./sleep.js";
import { DAY, NIGHT, bedCells, fakeNavigation, sleeper } from "./sleep-fixtures.test.js";

const RATES = [20, 10] as const;
const BED_FOOT = new Vec3(2, 64, 0);
/** A time of day past the window's end (23458, `daylight.ts`) and past the sky the fake's server wakes a sleeper at (`skyDarken` under 4: a held 23459 is still dark enough). */
const DAWN = 23_500;

/** A bot in a bed room at `timeOfDay` on a server that never skips the night, running at `ticksPerSecond`. */
function nightRoom(timeOfDay: number, ticksPerSecond: number, extra: FakeBotOptions = {}): FakeHarness {
  return sleeper({ cells: bedCells("red_bed", BED_FOOT), ...extra, server: { timeOfDay, ticksPerSecond, playersSleepingPercentage: 101, ...extra.server } });
}

/** Where a case stands, for its failure message: the fake clock, the world age the client knows, and its time of day. */
const at = (h: FakeHarness, what: string): string => `${what}: clock ${h.clock.now()} ms, world age ${h.bot.time.age}, time of day ${h.bot.time.timeOfDay}`;

/** Whether `promise` has settled yet, readable between clock steps. */
function watch(promise: Promise<unknown>): { readonly settled: boolean } {
  const state = { settled: false };
  void promise.then(() => void (state.settled = true), () => void (state.settled = true));
  return state;
}

/** The world age at which the bot's `event` was last heard. */
function ageAtEvent(h: FakeHarness, event: "sleep" | "wake"): { age: number | null } {
  const heard = { age: null as number | null };
  h.bot.on(event, () => void (heard.age = h.bot.time.age));
  return heard;
}

/**
 * STOPGAP (code-changes.md: a fake answers only measured answers): the shared fake has no day-cycle-off server, whose world age moves on while its
 * time of day stands still (`time.js:30-36`: the client reads the absolute time). Every time packet is followed by one that puts the day time back,
 * which is what the client hears from such a server. It waits for a fake option and a contract check on a server whose day cycle is off.
 */
function holdDayTime(h: FakeHarness, timeOfDay: number): { set(next: number): void } {
  let held = timeOfDay;
  let resetting = false;
  h.server.onTimePacket(() => {
    if (resetting) return;
    resetting = true;
    try {
      h.server.setDayTime(held);
    } finally {
      resetting = false;
    }
  });
  h.server.setDayTime(held);
  return { set: (next) => { held = next; h.server.setDayTime(next); } };
}

/** After an exit, no listener stays on the bot or its connection and no wall timer is left (T6). */
function leftNothing(h: FakeHarness, started: { added: (event: string) => number; clientAdded: (event: string) => number; timers: number }, why: string): void {
  // `bed.js` keeps its own `spawnReset` listener for as long as she is in bed (it is not ours: she leaves the bed, it goes).
  for (const event of h.bot.eventNames()) if (event !== "spawnReset") assert.equal(started.added(String(event)), 0, `${why}: bot listeners on ${String(event)}`);
  for (const event of h.bot._client.eventNames()) assert.equal(started.clientAdded(String(event)), 0, `${why}: client listeners on ${String(event)}`);
  assert.equal(h.clock.pendingGlobalTimers(), started.timers, `${why}: wall timers`);
}

/** What an exit is compared with: the listeners and timers there were before the action began. */
function beforeAction(h: FakeHarness) {
  return { added: listenersAddedSince(h.bot), clientAdded: listenersAddedSince(h.bot._client), timers: h.clock.pendingGlobalTimers() };
}

test("a night sleep at 14000 is still not answered after 40 s with the night kept, and answers succeeded with the morning once the dawn wakes her (a)", async () => {
  for (const rate of RATES) {
    const h = nightRoom(NIGHT, rate);
    using _installed = h.clock.install();
    const started = beforeAction(h);
    const run = executeSleep(h.bot, fakeNavigation, {});
    const state = watch(run);
    await h.clock.advance(40_000);
    assert.equal(state.settled, false, at(h, `${rate} tps: still pending 40 s on (the old code answered at 30 s)`));
    assert.equal(h.bot.isSleeping, true, at(h, `${rate} tps`));

    h.server.setDayTime(DAWN);
    const result = await h.clock.settle(run, 20_000);

    assert.equal(result.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.equal(result.sleep?.morning, true, at(h, `${rate} tps`));
    assert.equal(result.sleep?.asleep, false, at(h, `${rate} tps`));
    assert.equal(h.bot.isSleeping, false, at(h, `${rate} tps`));
    await h.clock.advance(60_000);
    leftNothing(h, started, `${rate} tps, answered`);
  }
});

test("a hurt wakes the sleeper at night: partial woke-at-night, settled once the world age ran 40 ticks past the wake and not before; the next call sleeps again (b)", async () => {
  for (const rate of RATES) {
    const h = nightRoom(NIGHT, rate);
    using _installed = h.clock.install();
    const woke = ageAtEvent(h, "wake");
    const run = executeSleep(h.bot, fakeNavigation, {});
    const state = watch(run);
    await h.clock.advance(2_000);
    assert.equal(h.bot.isSleeping, true, at(h, `${rate} tps, asleep before the hit`));

    h.combat.hurtBot(1, null);
    await h.clock.advance(200);
    assert.equal(h.bot.isSleeping, false, at(h, `${rate} tps, woken by the hit`));
    assert.notEqual(woke.age, null, "the wake was heard");
    while (h.bot.time.age - woke.age! < SERVER_ANSWER_TICKS) {
      assert.equal(state.settled, false, at(h, `${rate} tps: pending before 40 ticks past the wake at age ${woke.age}`));
      await h.clock.advance(100);
    }
    const result = await h.clock.settle(run, 20_000);

    assert.equal(result.status, "partial", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.ok(result.status === "partial" && result.error.startsWith("[BED_WOKE_AT_NIGHT]"), at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.ok(h.bot.time.age - woke.age! >= SERVER_ANSWER_TICKS, at(h, `${rate} tps: settled at age ${h.bot.time.age}, woke at ${woke.age}`));
    assert.equal(result.sleep?.respawnSet, true);
    assert.equal(result.sleep?.asleep, false);

    // Next action from the end state: out of bed at night, the next call sleeps again and answers at the morning.
    const next = executeSleep(h.bot, fakeNavigation, {});
    await h.clock.advance(2_000);
    assert.equal(h.bot.isSleeping, true, at(h, `${rate} tps, sleeping again`));
    h.server.setDayTime(DAWN);
    const morning = await h.clock.settle(next, 20_000);
    assert.equal(morning.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(morning)}`));
    assert.equal(morning.sleep?.morning, true);
  }
});

test("a wake heard while the client's time is still inside the bed window succeeds when the time leaves it within 40 ticks, and is woke-at-night when it stays (c)", async () => {
  for (const rate of RATES) {
    // The time leaves the window: the next regular time packet is 20 ticks on.
    const leaves = nightRoom(NIGHT, rate);
    {
      using _installed = leaves.clock.install();
      const woke = ageAtEvent(leaves, "wake");
      const run = executeSleep(leaves.bot, fakeNavigation, {});
      await leaves.clock.advance(2_000);
      leaves.server.setDayTime(23_450);
      await leaves.clock.advance(100);
      assert.equal(leaves.bot.time.timeOfDay, 23_450, at(leaves, `${rate} tps, a time inside the window`));
      await leaves.bot.wake();
      const result = await leaves.clock.settle(run, 20_000);
      assert.equal(result.status, "succeeded", at(leaves, `${rate} tps: ${JSON.stringify(result)}`));
      assert.equal(result.sleep?.morning, true, at(leaves, `${rate} tps`));
      // It answered when the time left the window (one time packet on), not after the whole 40 ticks.
      assert.ok(leaves.bot.time.age - woke.age! < SERVER_ANSWER_TICKS, at(leaves, `${rate} tps: answered at age ${leaves.bot.time.age}, woke at ${woke.age}`));
    }
    // The time stays inside it for 40 ticks (a held clock): the night did not end.
    const stays = nightRoom(NIGHT, rate);
    {
      using _installed = stays.clock.install();
      const hold = holdDayTime(stays, NIGHT);
      const woke = ageAtEvent(stays, "wake");
      const run = executeSleep(stays.bot, fakeNavigation, {});
      await stays.clock.advance(2_000);
      hold.set(23_450);
      await stays.clock.advance(100);
      await stays.bot.wake();
      await stays.clock.advance(100);
      assert.notEqual(woke.age, null, "the wake was heard");
      const result = await stays.clock.settle(run, 20_000);
      assert.equal(result.status, "partial", at(stays, `${rate} tps: ${JSON.stringify(result)}`));
      assert.ok(result.status === "partial" && result.error.startsWith("[BED_WOKE_AT_NIGHT]") && result.error.includes("23450"), at(stays, `${rate} tps: ${JSON.stringify(result)}`));
      assert.ok(stays.bot.time.age - woke.age! >= SERVER_ANSWER_TICKS, at(stays, `${rate} tps: settled at age ${stays.bot.time.age}, woke at ${woke.age}`));
    }
  }
});

test("with the world age moving and the time of day held, the sleep answers still-in-bed only after ticksUntilDay + 40 ticks, then the next movement wakes her (d)", async () => {
  const start = 20_000;
  const bound = ticksUntilDay(start) + SERVER_ANSWER_TICKS;
  for (const rate of RATES) {
    const h = nightRoom(start, rate);
    using _installed = h.clock.install();
    holdDayTime(h, start);
    const slept = ageAtEvent(h, "sleep");
    const started = beforeAction(h); // after the test's own listener, so only the action's would show
    const run = executeSleep(h.bot, fakeNavigation, {});
    const state = watch(run);
    await h.clock.advance(2_000);
    assert.notEqual(slept.age, null, "the sleep was heard");
    // 20 ticks before the bound nothing is answered (a missing + 40 would answer 40 ticks earlier): one time packet's margin.
    while (h.bot.time.age - slept.age! < bound - 20) {
      assert.equal(state.settled, false, at(h, `${rate} tps: pending ${h.bot.time.age - slept.age!} ticks after the sleep, bound ${bound}`));
      await h.clock.advance(500);
    }
    const result = await h.clock.settle(run, 60_000);

    const waited = h.bot.time.age - slept.age!;
    assert.ok(waited >= bound - 20 && waited <= bound + 40, at(h, `${rate} tps: answered ${waited} ticks after the sleep, bound ${bound}`));
    assert.equal(result.status, "partial", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.ok(result.status === "partial" && result.error.startsWith("[BED_NIGHT_NOT_OVER]"), at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.equal(result.sleep?.asleep, true);
    assert.equal(h.bot.isSleeping, true);
    await h.clock.advance(60_000);
    leftNothing(h, started, `${rate} tps, still in bed`);

    // Next action from the end state: any movement action starts by waking her.
    await h.clock.settle(prepareBotForMovement(h.bot, fakeNavigation), 20_000);
    await h.clock.advance(200); // the server's answer to the leave-bed packet reaches her one slice on
    assert.equal(h.bot.isSleeping, false, at(h, `${rate} tps, woken for the next action`));
  }
});

test("a stopped server ends the wait 20 s of clock after its last tick with the clock-stopped text, not before (e)", async () => {
  const h = nightRoom(NIGHT, 20);
  using _installed = h.clock.install();
  const run = executeSleep(h.bot, fakeNavigation, {});
  const state = watch(run);
  await h.clock.advance(2_000);
  assert.equal(h.bot.isSleeping, true);
  h.server.stop();
  const stoppedAt = h.clock.now();

  await h.clock.advance(19_000);
  assert.equal(state.settled, false, at(h, `19 s after the stop (world age ${h.server.age})`));
  const result = await h.clock.settle(run, 10_000);

  assert.ok(h.clock.now() - stoppedAt >= 19_000, at(h, "answered"));
  assert.equal(result.status, "partial", at(h, JSON.stringify(result)));
  assert.ok(result.status === "partial" && result.error.startsWith("[BED_NIGHT_NOT_OVER]") && result.error.includes("the server clock stopped"), at(h, JSON.stringify(result)));
  assert.equal(result.sleep?.asleep, true);
});

test("an abort during the wait in bed and one during the settle wait reject with their reason and leave no listener or timer, 60 s on (f)", async () => {
  for (const rate of RATES) {
    const inBed = nightRoom(NIGHT, rate);
    {
      using _installed = inBed.clock.install();
      const started = beforeAction(inBed);
      const owner = new AbortController();
      const run = executeSleep(inBed.bot, fakeNavigation, {}, owner.signal);
      const rejected = assert.rejects(run, /hunger reflex/u);
      await inBed.clock.advance(2_000);
      assert.equal(inBed.bot.isSleeping, true);
      owner.abort(new Error("hunger reflex"));
      await rejected;
      await inBed.clock.advance(60_000);
      leftNothing(inBed, started, `${rate} tps, aborted in bed`);
      assert.equal(inBed.bot.isSleeping, true, "the bot stays in bed until its next movement action wakes it");
    }
    const settling = nightRoom(NIGHT, rate);
    {
      using _installed = settling.clock.install();
      holdDayTime(settling, 23_450);
      const started = beforeAction(settling);
      const owner = new AbortController();
      const run = executeSleep(settling.bot, fakeNavigation, {}, owner.signal);
      const rejected = assert.rejects(run, /fall reflex/u);
      await settling.clock.advance(2_000);
      await settling.bot.wake();
      await settling.clock.advance(100);
      assert.equal(settling.bot.isSleeping, false, at(settling, `${rate} tps, out of bed`));
      owner.abort(new Error("fall reflex"));
      await rejected;
      await settling.clock.advance(60_000);
      leftNothing(settling, started, `${rate} tps, aborted in the settle wait`);
    }
  }
});

test("already sleeping at night waits for the morning like a sleep it started, with no bed in its evidence; by day it answers at once (g)", async () => {
  const night = nightRoom(NIGHT, 20);
  {
    using _installed = night.clock.install();
    night.bot.isSleeping = true;
    const run = executeSleep(night.bot, fakeNavigation, {});
    const state = watch(run);
    await night.clock.advance(40_000);
    assert.equal(state.settled, false, at(night, "already asleep at night, 40 s on (the old code answered at once)"));

    night.bot.isSleeping = false;
    night.server.setDayTime(DAWN);
    const result = await night.clock.settle(run, 20_000);
    assert.equal(result.status, "succeeded", at(night, JSON.stringify(result)));
    assert.equal(result.sleep?.morning, true);
    assert.equal(result.sleep?.respawnSet, true);
    assert.equal(result.sleep?.placedBed, false);
    assert.equal(result.sleep?.bedPosition, undefined);
    assert.equal(result.sleep?.warning, undefined);
  }
  const day = nightRoom(DAY, 20);
  {
    using _installed = day.clock.install();
    day.bot.isSleeping = true;
    const result = await day.clock.settle(executeSleep(day.bot, fakeNavigation, {}), 1_000);
    assert.equal(result.status, "succeeded");
    assert.equal(result.sleep?.asleep, true);
    assert.equal(result.sleep?.morning, true);
    assert.equal(result.sleep?.bedPosition, undefined);
    assert.equal(result.sleep?.observation, sleepOutcomes.alreadySleeping);
  }
});

test("a sleep by day under a thunderstorm answers at once as before, with no wait for the morning, and says the storm, the day and the bed it sees, at both rates (the day side of the bed window, a7 S1)", async () => {
  for (const rate of RATES) {
    const h = nightRoom(DAY, rate, { server: { weather: "thunder" } });
    using _installed = h.clock.install();
    const started = h.clock.now();
    const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 20_000);

    assert.equal(result.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.equal(result.sleep?.asleep, true, at(h, `${rate} tps`));
    assert.equal(result.sleep?.morning, true, at(h, `${rate} tps`));
    // The bed use and its answer take about a second of clock; a wait for the dawn (about 480 s at 20 tps) would take far longer.
    assert.ok(h.clock.now() - started < 5_000, at(h, `${rate} tps: answered ${h.clock.now() - started} ms after the call`));
    const observation = result.sleep?.observation ?? "";
    assert.ok(observation.includes("thunderstorm"), at(h, `${rate} tps: ${observation}`));
    assert.ok(observation.includes("by day"), at(h, `${rate} tps: ${observation}`));
    assert.ok(!observation.includes("morning") && !observation.includes("night"), at(h, `${rate} tps: ${observation}`));
    assert.ok(observation.includes(": in bed."), at(h, `${rate} tps: ${observation}`));
    assert.ok(observation.includes("respawn point is set"), at(h, `${rate} tps: ${observation}`));
  }
});

test("a thunderstorm sleep by day that she is out of bed by the answer says out of bed, at both rates (a7 S1, the bed the bot sees)", async () => {
  for (const rate of RATES) {
    const h = nightRoom(DAY, rate, { server: { weather: "thunder" } });
    using _installed = h.clock.install();
    // A hit as she gets into the bed wakes her before the answer, so the answer sees her out of bed.
    h.bot.once("sleep", () => h.combat.hurtBot(1, null));
    const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 20_000);

    assert.equal(result.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.equal(result.sleep?.asleep, false, at(h, `${rate} tps`));
    const observation = result.sleep?.observation ?? "";
    assert.ok(observation.includes(": out of bed."), at(h, `${rate} tps: ${observation}`));
    assert.ok(observation.includes("thunderstorm"), at(h, `${rate} tps: ${observation}`));
  }
});

test("a clear-weather sleep answered just past the window's end says by day, not a thunderstorm, at both rates (a7 S1, the late answer)", async () => {
  for (const rate of RATES) {
    const h = nightRoom(23_450, rate, { server: { weather: "clear" } });
    using _installed = h.clock.install();
    // The bed is entered in the window's last seconds: the client's time is past 23459 when the sleep answers.
    h.bot.once("sleep", () => h.server.setDayTime(23_470));
    const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 20_000);

    assert.equal(result.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    const observation = result.sleep?.observation ?? "";
    assert.ok(observation.includes("by day"), at(h, `${rate} tps: ${observation}`));
    assert.ok(!observation.includes("thunderstorm"), at(h, `${rate} tps: ${observation}`));
    assert.ok(observation.includes(": in bed."), at(h, `${rate} tps: ${observation}`));
    assert.ok(observation.includes("respawn point is set"), at(h, `${rate} tps: ${observation}`));
  }
});

test("still in bed after the window's end when the wait ends answers that the day came and the server did not wake her, never that the night did not end (the day side of the in-bed reason)", async () => {
  for (const rate of RATES) {
    // She is asleep on her own account at 23000 and the server (which holds no sleeper) never wakes her: the wait ends 40 ticks past the dawn.
    const h = nightRoom(23_000, rate);
    using _installed = h.clock.install();
    h.bot.isSleeping = true;
    const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), (600 * 1_000) / rate + 20_000);

    assert.equal(result.status, "partial", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.ok(result.status === "partial" && result.error.startsWith("[BED_NIGHT_NOT_OVER]") && result.error.includes(sleepOutcomes.stillInBedWhy.dayCameNoWake), at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.ok(!(result.status === "partial" && result.error.includes(sleepOutcomes.stillInBedWhy.nightContinues)), at(h, `${rate} tps`));
    assert.ok(result.sleep?.timeOfDay !== undefined && result.sleep.timeOfDay > 23_458, at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.equal(result.sleep?.asleep, true);
  }
});

test("a resumed sleep still in bed waits again with a bound counted from the resume, and a partial answer is not cached (h)", async () => {
  const resumedAt = 20_000;
  const bound = ticksUntilDay(resumedAt) + SERVER_ANSWER_TICKS;
  for (const rate of RATES) {
    const h = nightRoom(NIGHT, rate);
    using _installed = h.clock.install();
    const hold = holdDayTime(h, NIGHT);
    const run = beginSleep(h.bot, fakeNavigation, {}, () => {});
    // A reflex takes the body 2000 ticks into the night and gives it back with her still in bed (eating in bed waits for a contract check).
    const firstOwner = new AbortController();
    const first = run({ signal: firstOwner.signal });
    const firstRejected = assert.rejects(first, /hunger reflex/u);
    await h.clock.advance((2_000 * 1_000) / rate);
    assert.equal(h.bot.isSleeping, true, at(h, `${rate} tps, in bed when the reflex came`));
    firstOwner.abort(new Error("hunger reflex"));
    await firstRejected;

    hold.set(resumedAt);
    const slept = h.bot.time.age;
    const resumed = run({ signal: new AbortController().signal });
    const state = watch(resumed);
    while (h.bot.time.age - slept < bound - 20) {
      assert.equal(state.settled, false, at(h, `${rate} tps: pending ${h.bot.time.age - slept} ticks after the resume, bound ${bound}`));
      await h.clock.advance(500);
    }
    const result = await h.clock.settle(resumed, 60_000);

    const waited = h.bot.time.age - slept;
    assert.ok(waited >= bound - 20 && waited <= bound + 40, at(h, `${rate} tps: answered ${waited} ticks after the resume, bound ${bound}`));
    assert.equal(result.status, "partial", at(h, `${rate} tps: ${JSON.stringify(result)}`));
    assert.ok(result.status === "partial" && result.error.startsWith("[BED_NIGHT_NOT_OVER]"), at(h, JSON.stringify(result)));

    // Not cached: the next call runs again, and a morning ends it succeeded.
    const third = run({ signal: new AbortController().signal });
    await h.clock.advance(1_000);
    hold.set(DAWN);
    const morning = await h.clock.settle(third, 20_000);
    assert.equal(morning.status, "succeeded", at(h, `${rate} tps: ${JSON.stringify(morning)}`));
    assert.equal(morning.sleep?.morning, true);
  }
});
