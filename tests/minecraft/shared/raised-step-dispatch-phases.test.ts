// Fault controls for native phase driving, frozen terminal reads and joined cancellation.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { loadScenario } from "mine-labs";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { loadScenarioServerConfig } from "./config.ts";
import { FakeFactory } from "./fake-servers.ts";
import { placeScenario } from "./placement.ts";
import { ServerPool } from "./pool.ts";
import { Scheduler, type SubmissionEvent } from "./scheduler.ts";
import { acknowledge, createDispatchTrial, submissionCleanup, type DispatchSubmission, type DispatchTrial } from "./raised-step-dispatch-phases.ts";

type Options = Partial<Parameters<typeof createDispatchTrial>[2]>;
type Fixture = Parameters<Parameters<typeof withFixture>[1]>[0];

/** Use one scheduler per submission so each admitted trial retains its handle association. */
function submission(rig: Omit<Fixture, "submit">, options: Options) {
  const entered = Promise.withResolvers<DispatchTrial>(), deathWaiting = Promise.withResolvers<void>();
  const events: SubmissionEvent[] = [], clientEvents: string[] = [], trials: DispatchTrial[] = [];
  let settled = false;
  const scheduler = new Scheduler({ pool: rig.pool, config: rig.config, now: rig.clock.now,
    log: line => { if (line.includes("waiting up to")) deathWaiting.resolve(); },
    runIo: { open: async () => ({ log: () => {}, close: async () => {} }), writeResult: async () => {} },
    runTrial: async input => {
      const trial = createDispatchTrial(rig.clock, input, { rate: rig.rate, worldDir: join(rig.root, `world-${rig.submissions.length}`),
        events: clientEvents, cancel: () => handle.cancel("fixture error"), onRequest: async text => { trial.ackText = await acknowledge(input, text); }, ...options });
      trials.push(trial); rig.trials.push(trial); rig.drains.push(trial.phases.driveToCutoff); entered.resolve(trial);
      return await trial.run();
    } });
  const handle = scheduler.submit({ entries: [{ name: rig.scenario.name!, scenario: rig.scenario, placement: rig.placement }],
    repeat: 1, maxLanes: null, lock: false, hold: false, outDir: rig.root, emit: event => events.push(event) });
  rig.submissions.push({ handle, trials });
  void handle.finished.then(() => { settled = true; });
  scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, rig.clock.now());
  return { handle, entered: entered.promise, events, clientEvents, deathWaiting: deathWaiting.promise, settled: () => settled };
}

/** Assert the pool boundary first, but always repair a deliberately broken cleanup before restoring globals. */
async function stopJoined(rig: Omit<Fixture, "submit">, stop: () => Promise<void>) {
  try { assert.ok(rig.groups.every(group => group.settled()), "pool stop must follow both submission joins"); }
  finally {
    await Promise.allSettled(rig.drains.map(drain => drain()));
    await Promise.allSettled(rig.submissions.map(({ handle }) => handle.finished));
    await stop();
  }
}

/** Every fault uses the same native fixture, then checks the post-deadline resource census. */
async function withFixture(rate: number, body: (rig: {
  clock: ReturnType<typeof createFakeClock>; pool: ServerPool; config: ReturnType<typeof loadScenarioServerConfig>;
  scenario: Awaited<ReturnType<typeof loadScenario>>; placement: ReturnType<typeof placeScenario>; rate: number; root: string;
  submissions: DispatchSubmission[]; trials: DispatchTrial[]; drains: (() => Promise<void>)[];
  groups: ReturnType<typeof submission>[]; submit: (options?: Options) => ReturnType<typeof submission>;
}) => Promise<void>) {
  const root = await mkdtemp("/dev/shm/dispatch-phases-");
  await using _root = { [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
  const clock = createFakeClock({ mode: "mocked", startMs: 100_000 }); using _timers = clock.install();
  const scenario = await loadScenario(`tests/minecraft/scenarios/bucket/raised-step-fall-rescue-${rate}.yaml`);
  scenario.client.env.MINE_AI_RAISED_STEP_TERMINAL = "1";
  const config = loadScenarioServerConfig({ MINE_AI_SCENARIO_MAX_PLAYERS: "12" }), factory = new FakeFactory();
  const pool = new ServerPool(factory, config, () => {});
  const rig = { clock, pool, config, scenario, placement: placeScenario(scenario, {}), rate, root,
    submissions: [] as DispatchSubmission[], trials: [] as DispatchTrial[], drains: [] as (() => Promise<void>)[], groups: [] as ReturnType<typeof submission>[],
    submit(options: Options = {}) { const group = submission(rig, options); rig.groups.push(group); return group; } };
  let stops = 0;
  const stop = pool.stopAll.bind(pool);
  pool.stopAll = async () => { stops++; await stopJoined(rig, stop); };
  try {
    await using _submissions = submissionCleanup(pool, rig.submissions);
    await body(rig);
    await _submissions[Symbol.asyncDispose]();
  } finally {
    assert.equal(stops, 1, "repeated cleanup must stop the pool once");
    for (const [index, trial] of rig.trials.entries()) {
      if (trial.ahead) { await trial.ahead.closed; assert.equal(rig.groups[index]!.clientEvents.filter(event => event === "stop").length, 1); }
      else assert.equal(rig.groups[index]!.clientEvents.filter(event => event === "stop").length, 0);
      assert.equal(rig.groups[index]!.events.filter(event => event.type === "result").length, 1);
      assert.equal(getEventListeners(trial.input.signal, "abort").length, 0);
      assert.ok(trial.readsJoined || !trial.ahead);
    }
    const count = rig.groups.flatMap(group => group.events).length;
    await clock.advance(180_001, 180_001);
    assert.equal(rig.groups.flatMap(group => group.events).length, count);
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
  }
}

for (const rate of [20, 10]) {
  test(`held terminal observer read freezes the measurement clock at ${rate} tps`, async () => withFixture(rate, async rig => {
    const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const group = rig.submit({ readRequest: async file => { reading.resolve(); await release.promise; return readFile(file, "utf8"); } });
    const trial = await group.entered;
    try {
      const drive = trial.phases.driveToCutoff();
      assert.equal(trial.phases.driveToCutoff(), drive, "a trial shares its in-flight phase drive");
      await drive; await reading.promise;
      assert.equal(clockValue(rig), trial.phases.boundary(), "held observer read must keep the measurement clock frozen");
    } finally { release.resolve(); await group.handle.finished; }
    assert.equal(clockValue(rig), trial.phases.boundary());
    assert.equal(JSON.parse(trial.finalText).qualified, true);
  }));

  test(`cancel after metrics drains the client-arranged timer at ${rate} tps`, async () => withFixture(rate, async rig => {
    const group = rig.submit(), trial = await group.entered;
    const drain = trial.phases.driveToCutoff;
    await trial.phases.metricsReached;
    group.handle.cancel("cancel during positioned-player delay");
    try {
      await trial.phases.driveToCutoff();
      assert.equal(trial.phases.isArranged(), true, "cancelled metrics segment must observe client arranged before drain completes");
    } finally { await drain(); await group.handle.finished; }
    assert.equal(JSON.parse(trial.finalText).qualified, false);
  }));

  for (const stage of ["metrics", "prepared", "before-arranged"] as const) test(`native ${stage} failure skips unreachable phases at ${rate} tps`, async () => withFixture(rate, async rig => {
    const primary = new Error(`injected ${stage}`), finalRead = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let injectedSignal: AbortSignal | undefined, player: string | undefined, driveDone = false;
    const group = rig.submit({ inject: (at, input) => { if (at === stage) { injectedSignal = input.signal; player = input.scenario.players[0]!.name; assert.equal(input.signal.aborted, false); throw primary; } },
      readFinal: async file => { finalRead.resolve(); await release.promise; return readFile(file, "utf8"); } });
    const trial = await group.entered, drive = trial.phases.driveToCutoff();
    void drive.then(() => { driveDone = true; }, () => {});
    try {
      await finalRead.promise; await flush();
      assert.equal(driveDone, true, "skipped phase must release the driver before finalization completes");
      assert.equal(injectedSignal, trial.input.signal); assert.equal(player, rig.scenario.players[0]!.name);
      assert.equal(trial.error, primary); assert.equal(clockValue(rig), trial.phases.boundary());
    } finally { release.resolve(); await drive; }
    try {
      await Promise.race([group.handle.finished, group.deathWaiting]);
      assert.equal(trial.input.signal.aborted, true, "fixture error must cancel submission before the scheduler death wait is joined");
    } finally { group.handle.cancel("release death confirmation"); await group.handle.finished; }
    assert.equal(trial.error, primary); assert.equal(trial.requestText, "");
  }));

  test(`setup error outside native catch releases the phase driver at ${rate} tps`, async () => withFixture(rate, async rig => {
    const primary = new Error("fixture setup");
    const group = rig.submit({ inject: stage => { if (stage === "setup") throw primary; } }), trial = await group.entered;
    let done = false;
    const drive = trial.phases.driveToCutoff();
    void drive.then(() => { done = true; }, () => {});
    try { await group.handle.finished; await flush(); assert.equal(done, true, "whole-fixture completion must release a setup failure"); }
    finally { trial.phases.completed(); await drive; }
    assert.equal(trial.error, primary); assert.equal(trial.phases.isCompleted(), true);
    assert.equal(clockValue(rig), 100_000);
  }));

  test(`reader-only interleaving acknowledges a live request beside a skipped phase at ${rate} tps`, async () => withFixture(rate, async rig => {
    const first = rig.submit({ onRequest: async () => {} }), live = await first.entered;
    await live.phases.driveToCutoff(); const text = await live.request;
    const finalRead = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const primary = new Error("prepared failure"), second = rig.submit({ inject: stage => { if (stage === "prepared") throw primary; },
      readFinal: async file => { finalRead.resolve(); await release.promise; return readFile(file, "utf8"); } });
    const failed = await second.entered;
    let done = false;
    const drive = failed.phases.driveToCutoff();
    void drive.then(() => { done = true; }, () => {});
    let boundary = 0;
    try {
      await finalRead.promise; boundary = clockValue(rig); await flush();
      assert.equal(done, true, "interleaved skipped phase must release the driver before the reader acknowledges");
    } finally {
      release.resolve(); await acknowledge(live.input, text); await drive;
      await Promise.all([first.handle.finished, second.handle.finished]);
    }
    assert.equal(clockValue(rig), boundary);
    assert.equal(JSON.parse(live.finalText).qualified, true); assert.equal(JSON.parse(failed.finalText).qualified, false);
    assert.equal(failed.error, primary); assert.equal(failed.requestText, "");
  }));

  test(`cleanup joins both handles after the first drain throws at ${rate} tps`, async () => {
    const primary = new Error("before-metrics fixture failure"), secondary = new Error("cleanup drain failure");
    let caught: unknown, firstTrial: DispatchTrial | undefined;
    try {
      await withFixture(rate, async rig => {
        const first = rig.submit({ inject: stage => { if (stage === "metrics") throw primary; } });
        firstTrial = await first.entered;
        await firstTrial.phases.driveToCutoff(); await first.handle.finished;
        const second = rig.submit(), trial = await second.entered;
        await trial.phases.metricsReached;
        const drain = firstTrial.phases.driveToCutoff;
        firstTrial.phases.driveToCutoff = async () => { await drain(); throw secondary; };
        throw primary;
      });
    } catch (error) { caught = error; }
    assert.ok(caught instanceof SuppressedError);
    if (caught.error !== secondary) throw caught.error;
    assert.equal(caught.suppressed, primary, "cleanup preserves the original error object");
    assert.equal(caught.error, secondary, "cleanup retains its separate diagnostic");
    assert.equal(firstTrial!.error, primary);
  });
}

/** Keep clock assertions short enough to identify their boundary in red proofs. */
function clockValue(rig: Fixture) { return rig.clock.now(); }
