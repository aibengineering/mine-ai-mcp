// Tests of the no-gain watch's sampling hooks (plan 2026-11-07-p4-02c T2; the stop itself is held by agent/work-loop.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "./actions.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.js";
import { GAIN_SAMPLE_MS, watchGain } from "./gain-watch.ts";
import type { BotSnapshot } from "./runtime-client.ts";
import { FakeRuntime, steppedClocks, until } from "./testing.ts";

const HUNT: Step = { skill: "hunt", mob: "glow_squid", drop: "ink_sac", count: 8 };

function watched(extra: { readonly onSnapshot?: readonly ((snapshot: BotSnapshot) => void)[] } = {}) {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  const logs: string[] = [];
  const watch = watchGain(HUNT, runtime.snapshot, controller, { runtime, log: (line) => logs.push(line), minutes: 5, sampleMs: 5, ...extra });
  return { runtime, controller, logs, watch };
}

test("each sampled snapshot reaches every onSnapshot listener", async (t) => {
  const first: BotSnapshot[] = [];
  const second: BotSnapshot[] = [];
  const { watch } = watched({ onSnapshot: [(snapshot) => first.push(snapshot), (snapshot) => second.push(snapshot)] });
  t.after(watch.stop);
  await until(() => first.length >= 2 && second.length >= 2);
  assert.deepEqual(first.slice(0, 2), second.slice(0, 2));
  assert.equal(first[0]?.health, 20);
});

test("a throwing listener is logged and the others still run", async (t) => {
  const seen: BotSnapshot[] = [];
  const { watch, logs } = watched({ onSnapshot: [() => { throw new Error("listener broke"); }, (snapshot) => seen.push(snapshot)] });
  t.after(watch.stop);
  await until(() => seen.length >= 1 && logs.length >= 1);
  assert.match(logs[0] ?? "", /listener broke/u);
});

test("a controller aborted by another silences it: no stall text, no relabelled reason, no more listeners", async (t) => {
  const clocks = steppedClocks(t);
  const seen: BotSnapshot[] = [];
  const { watch, controller } = watched({ onSnapshot: [(snapshot) => seen.push(snapshot)] });
  t.after(watch.stop);
  await until(() => seen.length >= 1);
  controller.abort(new Error("you died during this step at 1 2 3"));
  const sampled = seen.length;
  clocks.monotonic(6 * 60_000);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(watch.stalled(), null, "6 minutes with nothing gained after another abort is not a stall");
  assert.match((controller.signal.reason as Error).message, /you died/u);
  assert.equal(seen.length, sampled, "the sampler stops reading once the step is aborted");
});

// A `sleep` step answers only when the bot is out of bed, minutes later: a sleeper whose clock advances is alive
// (plan 2026-11-08-p4-10-upkeep-purpose-a7 Task 3, report 2026-11-29-p410sc-sleep-answer-analysis; the 5-minute stop
// of every other step is held by `work-loop.test.ts`). The fake clock is installed: a sample every GAIN_SAMPLE_MS (30 s),
// the stop at 5 minutes after the last sign of life.
const SLEEP: Step = { skill: "sleep" };
type Clock = NonNullable<BotSnapshot["clock"]>;
const SAMPLES_PER_MINUTE = 60_000 / GAIN_SAMPLE_MS;

/** A sleep step watched on the installed fake clock; `show` is what the next status sample reads, `sample` moves one sample on. */
function sleepWatched(step: Step, start: Partial<Clock>) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const runtime = new FakeRuntime();
  const clockOf = (patch: Partial<Clock>): Clock => ({ phase: "night", minutesUntilChange: 10, ...patch });
  runtime.snapshot = { ...runtime.snapshot, clock: clockOf(start) };
  const controller = new AbortController();
  const watch = watchGain(step, runtime.snapshot, controller, { runtime, log: () => {}, minutes: 5, sampleMs: GAIN_SAMPLE_MS });
  return {
    watch,
    controller,
    [Symbol.dispose]: () => { watch.stop(); timers[Symbol.dispose](); },
    show: (patch: Partial<Clock>) => { runtime.snapshot = { ...runtime.snapshot, clock: clockOf(patch) }; },
    sample: (count = 1) => clock.advance(count * GAIN_SAMPLE_MS),
  };
}

test("a sleeping step whose time of day advances is never stalled, over three limits", async () => {
  using sleeper = sleepWatched(SLEEP, { sleeping: true, timeOfDay: 14_000 });
  const { watch, show, sample } = sleeper;
  for (let step = 1; step <= 15 * SAMPLES_PER_MINUTE; step += 1) {
    show({ sleeping: true, timeOfDay: 14_000 + step * 300 });
    await sample();
    assert.equal(watch.stalled(), null, `sample ${step} (${step / SAMPLES_PER_MINUTE} minutes): a sleeper whose clock advances is alive`);
  }
});

test("a sleeping step stalls one full limit after its last advancing sample", async () => {
  using sleeper = sleepWatched(SLEEP, { sleeping: true, timeOfDay: 14_000 });
  const { watch, show, sample } = sleeper;
  for (let step = 1; step <= 6; step += 1) {
    show({ sleeping: true, timeOfDay: 14_000 + step * 600 });
    await sample();
  }
  await sample(5 * SAMPLES_PER_MINUTE - 1);
  assert.equal(watch.stalled(), null, "4.5 minutes after the last advancing sample");
  await sample();
  assert.notEqual(watch.stalled(), null, "5 minutes after the last advancing sample is the limit");
});

for (const [name, step, start, show] of [
  ["a frozen time of day (a stopped server)", SLEEP, { sleeping: true, timeOfDay: 14_000 }, () => ({ sleeping: true, timeOfDay: 14_000 })],
  ["out of bed with the time advancing", SLEEP, { sleeping: true, timeOfDay: 14_000 }, (n: number) => ({ sleeping: false, timeOfDay: 14_000 + n * 600 })],
  ["the time of day absent", SLEEP, { sleeping: true, timeOfDay: 14_000 }, () => ({ sleeping: true })],
  ["a go_to step with a sleeping, advancing clock", { skill: "go_to", x: 1, y: 64, z: 1 } as Step, { sleeping: true, timeOfDay: 14_000 }, (n: number) => ({ sleeping: true, timeOfDay: 14_000 + n * 600 })],
] as const) test(`${name} is no sign of life: stalled at the limit`, async () => {
  using sleeper = sleepWatched(step, start);
  const { watch, controller, show: set, sample } = sleeper;
  for (let n = 1; n < 5 * SAMPLES_PER_MINUTE; n += 1) {
    set(show(n));
    await sample();
  }
  assert.equal(watch.stalled(), null, "4.5 minutes is under the limit");
  set(show(5 * SAMPLES_PER_MINUTE));
  await sample();
  assert.notEqual(watch.stalled(), null, "5 minutes is the limit");
  assert.match((controller.signal.reason as Error).message, /the action gave no sign of life for 5 minutes/u);
});

test("the same silence with no abort still stalls (the control of the case above)", async (t) => {
  const clocks = steppedClocks(t);
  const { watch, controller } = watched();
  t.after(watch.stop);
  clocks.monotonic(6 * 60_000);
  await until(() => watch.stalled() !== null);
  assert.match((controller.signal.reason as Error).message, /nothing gained in 5 minutes/u);
});
