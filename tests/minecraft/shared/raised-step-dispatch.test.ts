// Actual directed YAML placement and scheduler arguments reach the native terminal producer.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadScenario } from "mine-labs";
import { createTerminalEvidence } from "../../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { laneOf } from "../arena/lanes.ts";
import { settingsOf } from "../arena/settings.ts";
import { shiftScenario } from "../arena/shift-scenario.ts";
import { loadScenarioServerConfig } from "./config.ts";
import { FakeFactory } from "./fake-servers.ts";
import { placeScenario } from "./placement.ts";
import { ServerPool } from "./pool.ts";
import { Scheduler, type SubmissionEvent, type SubmissionHandle } from "./scheduler.ts";
import type { TrialRunInput } from "./trial.ts";
import { acknowledge, createDispatchTrial, digest, dispatchServer, submissionCleanup, type DispatchSubmission, type DispatchTrial } from "./raised-step-dispatch-phases.ts";

for (const rate of [20, 10]) test(`dispatch RCON reads the shared clock without creating ticks at ${rate} tps`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using rig = dispatchServer(clock, rate, "unused-world");
  const read = () => rig.server.rcon!.command("time query gametime");
  assert.equal(await read(), "The time is 0");
  assert.equal(await read(), "The time is 0");
  await clock.advance(1_000);
  assert.equal(await read(), `The time is ${rate}`);
  rig.stop();
  await clock.advance(1_000);
  assert.equal(await read(), `The time is ${rate}`);
});

for (const rate of [20, 10]) for (const mode of ["normal", "abort", "transport", "deadline", "observer"] as const) test(`directed ${rate} tps ${mode} reaches native terminal with own-server ownership`, async () => {
  const scenario = await loadScenario(`tests/minecraft/scenarios/bucket/raised-step-fall-rescue-${rate}.yaml`);
  scenario.client.env.MINE_AI_RAISED_STEP_TERMINAL = "1";
  const placement = placeScenario(scenario, {});
  assert.equal(placement.kind, "own");
  if (placement.kind !== "own") throw new Error("directed scenario placed in a lane");
  assert.equal(placement.reusable, false); assert.equal(placement.exclusive, true);
  assert.match(placement.reason, /exclusive/u);
  assert.equal(settingsOf(scenario, {}).settings.tickRate, rate);
  assert.ok(scenario.setup.includes(`tick rate ${rate}`)); assert.ok(scenario.reset.includes(`tick rate ${rate}`));
  assert.equal(shiftScenario(scenario, laneOf(1)).ok, false);
  const root = await mkdtemp("/dev/shm/raised-step-dispatch-");
  try {
    await using _root = { [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
    const clock = createFakeClock({ mode: "mocked", startMs: 100_000 });
    using _timers = clock.install();
    const factory = new FakeFactory(), config = loadScenarioServerConfig({ MINE_AI_SCENARIO_MAX_PLAYERS: "12" });
    const pool = new ServerPool(factory, config, () => {}), events: SubmissionEvent[] = [], phases: string[] = [];
    let entered = Promise.withResolvers<TrialRunInput>();
    let startedAt = 0;
    let observedSignal: AbortSignal | undefined, cancelSubmission = () => {};
    const submissions: DispatchSubmission[] = [], trials: DispatchTrial[] = [];
    let admission = Promise.withResolvers<DispatchTrial>();
    await using _submissions = submissionCleanup(pool, submissions);
    let settlements = 0;
    const retryQueued = Promise.withResolvers<void>();
    const scheduler = new Scheduler({
      pool, config, now: clock.now, log: line => { if (line.includes("back in the queue")) retryQueued.resolve(); },
      runIo: { open: async () => ({ log: () => {}, close: async () => {} }), writeResult: async () => {} },
      runTrial: async input => {
          startedAt = clock.now();
          entered.resolve(input);
          observedSignal = input.signal; assert.equal(input.signal.aborted, false);
          let transportFailure: string | undefined;
          const trial = createDispatchTrial(clock, input, { rate, worldDir: join(root, "world"), events: phases, cancel: () => cancelSubmission(),
            failureSince: () => transportFailure, cancelOnError: mode !== "transport",
            onStart: () => { if (mode === "abort") cancelSubmission(); if (mode === "transport") transportFailure = "disconnected"; },
            readRequest: file => readFile(mode === "observer" ? join(input.runDir, "artifacts", "missing-request") : file, "utf8"),
            onRequest: async text => { if (mode !== "deadline" && !input.signal.aborted) trial.ackText = await acknowledge(input, text); } });
          trials.push(trial); admission.resolve(trial);
          // A transport retry is admitted by the next scheduler sample, with its own phases.
          if (mode === "transport") void trial.phases.driveToCutoff().catch(() => cancelSubmission());
          try {
            const result = await trial.run();
            if (mode === "transport") assert.fail("known transport loss must reject acquisition");
            return result;
          } catch (error) {
            if (mode === "transport" && !input.signal.aborted) assert.match(String(error), /terminal acquisition unavailable/u);
            throw error;
          }
      },
    });
    const handle = scheduler.submit({ entries: [{ name: scenario.name!, scenario, placement }], repeat: 1, maxLanes: null,
      lock: false, hold: false, outDir: root, emit: event => events.push(event) });
    submissions.push({ handle, trials });
    void handle.finished.then(() => { settlements++; });
    cancelSubmission = () => handle.cancel(`control ${mode}`);
    scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, 100_000);
    const input = await entered.promise, trial = await admission.promise;
    assert.equal(input.arena, undefined); assert.equal(input.reuseServer, false);
    assert.equal(input.scenario.client.env.MINE_AI_RAISED_STEP_TERMINAL, "1");
    assert.equal(settingsOf(input.scenario, {}).settings.tickRate, rate);
    await trial.phases.driveToCutoff();
    if (mode === "transport") {
      await retryQueued.promise;
      scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, clock.now());
    }
    if (mode === "normal" || mode === "deadline" || mode === "observer") {
      try { await trial.request; } catch (error) { if (mode !== "observer") throw error; }
    }
    if (mode === "deadline") {
      const bound = 10_000 * (20 / rate) * 2 + config.trialSlackMs;
      await clock.advance(startedAt + bound - clock.now() - 1, startedAt + bound - clock.now() - 1);
      assert.equal(input.signal.aborted, false);
      await clock.advance(1);
      assert.equal(input.signal.aborted, true);
      assert.equal(input.signal.reason, "wall-clock bound");
    }
    const summary = await handle.finished;
    const { requestText, finalText, ackText, observerError } = trials.at(-1)!;
    if (mode === "observer") assert.match(String(observerError), /ENOENT/u);
    else if (observerError !== undefined) throw observerError;
    assert.ok(trial.ahead); await trial.ahead.closed;
    assert.equal(clock.now(), mode === "deadline" ? startedAt + 10_000 * (20 / rate) * 2 + config.trialSlackMs : trials.at(-1)!.phases.boundary());
    assert.equal(summary.passed, mode === "normal" ? 1 : 0); assert.equal(factory.requests.length, mode === "transport" ? 2 : 1);
    assert.equal(phases.filter(phase => phase === "stop").length, mode === "transport" ? 2 : 1);
    const final = JSON.parse(finalText);
    assert.equal(final.qualified, mode === "normal");
    if (mode === "transport") {
      assert.equal(final.transportFailure, "disconnected"); assert.equal(final.ack, null); assert.equal(final.requestDigest, undefined);
      assert.deepEqual(phases, ["start", "stop", "start", "stop"]); assert.equal(requestText, ""); assert.equal(ackText, "");
      assert.equal(summary.infra, 1); assert.equal(summary.failed, 1); assert.equal(observedSignal!.aborted, false);
      const event = events.find(event => event.type === "result")!;
      assert.equal(event.class, "infra"); assert.equal(event.outcome, "error"); assert.match(event.error!, /terminal acquisition unavailable/u);
      assert.equal(final.runDir, resolve(event.runDir)); assert.equal(final.scenario, scenario.name);
    }
    if (mode === "normal") {
      assert.deepEqual(phases, ["start", "cutoff", "stop"]);
      const request = JSON.parse(requestText), ack = JSON.parse(ackText);
      for (const artifact of [request, ack, final]) {
        assert.equal(artifact.runDir, resolve(input.runDir)); assert.equal(artifact.scenario, scenario.name); assert.equal(artifact.token, request.token);
      }
      assert.equal(ack.requestDigest, digest(requestText)); assert.equal(final.requestDigest, ack.requestDigest); assert.deepEqual(final.ack, ack);
    }
    assert.equal(getEventListeners(observedSignal!, "abort").length, 0);
    assert.equal(events.filter(event => event.type === "result").length, 1);
    pool.reap(clock.now(), new Set());
    assert.equal(factory.created[0]?.stopped, true);
    entered = Promise.withResolvers<TrialRunInput>();
    admission = Promise.withResolvers<DispatchTrial>();
    const nextTrials = trials.length;
    const next = scheduler.submit({ entries: [{ name: scenario.name!, scenario, placement }], repeat: 1, maxLanes: null,
      lock: false, hold: false, outDir: root, emit: event => events.push(event) });
    submissions.push({ handle: next, trials: [] });
    void next.finished.then(() => { settlements++; });
    cancelSubmission = () => next.cancel("next admission cleanup");
    scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, clock.now());
    const nextInput = await entered.promise, nextTrial = await admission.promise;
    submissions.at(-1)!.trials.push(nextTrial);
    submissions[0]!.trials.splice(nextTrials);
    assert.notEqual(nextInput.server.id, input.server.id);
    next.cancel("next admission cleanup");
    await nextTrial.phases.driveToCutoff();
    await next.finished; await _submissions[Symbol.asyncDispose]();
    if (mode !== "observer" && nextTrial.observerError !== undefined) throw nextTrial.observerError;
    const count = events.length; await clock.advance(180_001, 180_001);
    assert.equal(events.length, count); assert.equal(settlements, 2);
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
  } catch (error) {
    if (error instanceof SuppressedError) console.error("cleanup failure", error.error, "original failure", error.suppressed);
    throw error;
  }
});

for (const rate of [20, 10]) for (const cross of [false, true]) test(`directed ${rate} tps interleaved ${cross ? "cross" : "own"} acknowledgements`, async () => {
  const scenario = await loadScenario(`tests/minecraft/scenarios/bucket/raised-step-fall-rescue-${rate}.yaml`);
  scenario.client.env.MINE_AI_RAISED_STEP_TERMINAL = "1";
  const placement = placeScenario(scenario, {});
  const root = await mkdtemp("/dev/shm/raised-step-interleaved-");
  try {
    await using _root = { [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
    const clock = createFakeClock({ mode: "mocked", startMs: 100_000 });
    using _timers = clock.install();
    const factory = new FakeFactory(), config = loadScenarioServerConfig({ MINE_AI_SCENARIO_MAX_PLAYERS: "12" });
    const pool = new ServerPool(factory, config, () => {});
    const handles: SubmissionHandle[] = [], events: SubmissionEvent[][] = [[], []];
    const submissions: DispatchSubmission[] = [], admissions = [Promise.withResolvers<DispatchTrial>(), Promise.withResolvers<DispatchTrial>()];
    await using _submissions = submissionCleanup(pool, submissions);
    const inputs: TrialRunInput[] = [], trials: DispatchTrial[] = [], phases: string[][] = [[], []], failures: unknown[] = [];
    let settlements = 0;
    const scheduler = new Scheduler({
      pool, config, now: clock.now, log: () => {},
      runIo: { open: async () => ({ log: () => {}, close: async () => {} }), writeResult: async () => {} },
      runTrial: async input => {
        const index = inputs.push(input) - 1;
        const trial = createDispatchTrial(clock, input, { rate, worldDir: join(root, `world-${index}`), events: phases[index]!,
          cancel: () => handles[index]?.cancel("terminal refusal") });
        trials[index] = trial; submissions[index]!.trials.push(trial); admissions[index]!.resolve(trial);
        try {
          return await trial.run();
        } catch (error) {
          failures[index] = error;
          handles[index]?.cancel("terminal refusal");
          throw error;
        }
      },
    });
    for (let index = 0; index < 2; index++) {
      const handle = scheduler.submit({ entries: [{ name: scenario.name!, scenario, placement }], repeat: 1, maxLanes: null,
        lock: false, hold: false, outDir: root, emit: event => events[index]!.push(event) });
      handles.push(handle);
      submissions.push({ handle, trials: [] });
      void handle.finished.then(() => { settlements++; });
    }
    scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, clock.now());
    const first = await admissions[0]!.promise;
    await first.phases.driveToCutoff(); await first.request;
    scheduler.onSample({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }, clock.now());
    const second = await admissions[1]!.promise;
    await second.phases.driveToCutoff();
    const texts = await Promise.all(trials.map(trial => trial.request));
    assert.equal(inputs.length, 2);
    assert.notEqual(inputs[0]!.server.id, inputs[1]!.server.id);
    assert.notEqual(inputs[0]!.runDir, inputs[1]!.runDir);
    const parsed = texts.map(text => JSON.parse(text));
    assert.notEqual(parsed[0].token, parsed[1].token);
    for (let index = 0; index < 2; index++) {
      const source = cross ? 1 - index : index;
      await acknowledge(inputs[index]!, texts[source]!);
    }
    const boundary = clock.now();
    const summaries = await Promise.all(handles.map(handle => handle.finished));
    assert.equal(clock.now(), boundary);
    for (let index = 0; index < 2; index++) {
      const input = inputs[index]!, request = parsed[index];
      const final = JSON.parse(await readFile(join(input.runDir, "artifacts", "trial-terminal.json"), "utf8"));
      assert.equal(input.arena, undefined); assert.equal(input.reuseServer, false);
      assert.equal(final.qualified, !cross);
      assert.equal(summaries[index]!.passed, cross ? 0 : 1);
      assert.equal(events[index]!.filter(event => event.type === "result").length, 1);
      assert.equal(phases[index]!.filter(phase => phase === "stop").length, 1);
      await trials[index]!.ahead!.closed;
      assert.equal(getEventListeners(input.signal, "abort").length, 0);
      if (cross) assert.match(String(failures[index]), /terminal ack mismatches/u);
      else {
        const ack = JSON.parse(await readFile(join(input.runDir, "artifacts", "trial-terminal-ack.json"), "utf8"));
        for (const record of [request, ack, final]) {
          assert.equal(record.token, request.token); assert.equal(record.runDir, resolve(input.runDir)); assert.equal(record.scenario, scenario.name);
        }
        assert.equal(ack.requestDigest, digest(texts[index]!)); assert.equal(final.requestDigest, ack.requestDigest); assert.deepEqual(final.ack, ack);
      }
    }
    pool.reap(clock.now(), new Set()); await _submissions[Symbol.asyncDispose]();
    assert.equal(factory.created.length, 2);
    assert.ok(factory.created.every(server => server.stopped));
    const count = events.flat().length; await clock.advance(180_001, 180_001);
    assert.equal(events.flat().length, count); assert.equal(settlements, 2);
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
  } catch (error) {
    if (error instanceof SuppressedError) console.error("cleanup failure", error.error, "original failure", error.suppressed);
    throw error;
  }
});

test("directed YAML refuses reused or lane terminal ownership before acquiring resources", async () => {
  for (const rate of [20, 10]) {
    const scenario = await loadScenario(`tests/minecraft/scenarios/bucket/raised-step-fall-rescue-${rate}.yaml`);
    scenario.client.env.MINE_AI_RAISED_STEP_TERMINAL = "1";
    const signal = new AbortController().signal;
    const base = { scenario, signal, runDir: "/dev/shm/unused-directed-scope" };
    const arena = { id: "lane", entityBox: { minX: 0, minY: -64, minZ: 0, maxX: 10, maxY: 100, maxZ: 10 }, controlChunk: { x: 0, z: 0 } };
    assert.throws(() => createTerminalEvidence({ ...base, reuseServer: true }), /terminal evidence scope/u);
    assert.throws(() => createTerminalEvidence({ ...base, arena }), /terminal evidence scope/u);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
});
