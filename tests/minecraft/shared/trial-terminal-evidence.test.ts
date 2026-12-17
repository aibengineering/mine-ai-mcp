// Native trial terminal provenance through the real client protocol and scheduler boundary.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { spawn } from "bun";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { watch } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { MinecraftServer, scenarioSchema, spawnClientAhead, loadScenario, type ClientAhead, type ScenarioTrialOptions } from "mine-labs";
import { runScenario, runScenarioTrial, runVerificationTrial } from "../../../node_modules/mine-labs/src/trial/run.ts";
import { createFakeClock, createFakeServer } from "../../../src/test-support/fake-bot/index.js";
import { startDaemon } from "./daemon.ts";
import { FakeFactory } from "./fake-servers.ts";
import { loadScenarioServerConfig } from "./config.ts";
import { observeResidualTerminal } from "../drivers/residual-terminal.ts";
import { rejectTerminalEvidence } from "../terminal-rejection.ts";

const requestName = "trial-terminal-request.json";
const ackName = "trial-terminal-ack.json";
const finalName = "trial-terminal.json";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Only the documented client JSONL handshake is constructed (client/process.ts); no game packets. */
function protocolClient(events: string[], stop: () => void, complete: boolean,
  control?: (command: string, send: (type: string, extra?: object) => void) => boolean | void) {
  const closed = Promise.withResolvers<void>();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null });
  let sink: Parameters<ClientAhead["takeOver"]>[0];
  const send = (type: string, extra = {}) => sink({ stream: "stdout", line: JSON.stringify({ type, ...extra }) });
  child.stdin.on("data", data => {
    const command = JSON.parse(String(data));
    if (control?.(command.type, send)) return;
    if (command.type === "init") send("ready");
    if (command.type === "arranged") send("prepared");
    if (command.type === "start") { events.push("start"); if (complete) send("finish", { completion: { status: "succeeded" } }); }
    if (command.type === "stop") {
      events.push("stop"); child.exitCode = 0; child.emit("exit", 0, null);
      child.stdin.end(); child.stdout.end(); child.stderr.end(); child.emit("close", 0, null); closed.resolve();
      stop();
    }
  });
  return { child: child as unknown as ClientAhead["child"], closed: closed.promise, spawnError: () => undefined,
    recentOutput: () => [], takeOver(next) { sink = next; return 0; } } satisfies ClientAhead;
}

interface FixtureOptions {
  fault?: string; ack?: string; cancel?: string; opted?: boolean; runDir?: string; noCompletion?: boolean;
  rejection?: string; retain?: boolean; rate?: number; negative?: Record<string, unknown> | string;
  cutoff?: () => void;
  clientLoss?: boolean;
}

/** Extend the protocol fixture with the actual host, using its existing injected connection/preparation seam. */
async function trialClient(options: FixtureOptions, events: string[], stop: () => void, completed: () => void) {
  const hostScene = options.rejection === "host" ? await loadScenario(`tests/minecraft/scenarios/bucket/raised-step-fall-rescue-${options.rate ?? 20}.yaml`) : undefined;
  const scenario = scenarioSchema.parse({ name: "terminal", players: [{ name: "Actor" }], params: hostScene?.params,
    client: hostScene ? { command: process.execPath, args: ["--preload", resolve("tests/minecraft/drivers/regression-launch.test.ts"), resolve("tests/minecraft/client-host.ts"), resolve("tests/minecraft/drivers/raised-step-fall-rescue.ts")],
      env: { REGRESSION_LAUNCH_CONTROL: "1", REGRESSION_LAUNCH_RATE: String(options.rate), MINE_AI_RAISED_STEP_TERMINAL: "1", MINE_AI_RAISED_STEP_INSTRUMENT: "" } }
      : { command: "unused", env: options.opted === false ? {} : { MINE_AI_RAISED_STEP_TERMINAL: "1" } }, goal: { kind: "completion" } });
  const ahead = hostScene ? spawnClientAhead(scenario.client) : protocolClient(events, stop, !options.noCompletion, (command, send) => {
    if (options.clientLoss && command === "start") send("transportFailure", { reason: "Minecraft connection ended: I/O loss" });
  });
  if (hostScene) {
    ahead.child.once("close", () => events.push("stop"));
    const takeOver = ahead.takeOver.bind(ahead);
    ahead.takeOver = sink => takeOver(event => {
      if (event.stream === "stdout" && JSON.parse(event.line).type === "finish") completed();
      sink(event);
    });
  }
  return { scenario, ahead };
}

/** RCON seams from native run.test.ts: completion goal needs only presence and gametime, no physics answer. */
async function fixture(options: FixtureOptions = {}) {
  const root = options.runDir ?? await mkdtemp("/dev/shm/trial-terminal-");
  const artifacts = join(root, "artifacts");
  await mkdir(artifacts, { recursive: true });
  const abort = new AbortController();
  const started = Promise.withResolvers<void>();
  const hostCompleted = Promise.withResolvers<void>();
  const events: string[] = [];
  const error = new Error("client stop failed");
  let transportFailure: string | undefined;
  const stop = () => {
    participant?.close();
    if (options.cancel === "cleanup") abort.abort("during cleanup");
    if (options.cancel === "transport") transportFailure = "disconnected";
    if (options.fault === "stop" || options.fault?.includes("+stop")) throw error;
  };
  const rcon = { command: async (command: string) => command === "time query gametime" ? "The time is 100" : "",
    executeChecked: async () => "", playerOnline: async () => true, preparePlayerMetrics: async () => {}, playerDeaths: async () => 0,
    transportFailures: 0, failureSince: () => transportFailure };
  // The actual client's init schema requires a positive port; the injected bot never connects or binds it.
  const server = new MinecraftServer({ version: "1.21.4", host: "127.0.0.1", worldDir: join(root, "world"), gamePort: options.rejection === "host" ? 1 : 0,
    rconPort: 0, rconPassword: "x", worldType: "flat", structures: false, operators: [] }, "unused.jar", () => {}, { gamePort: 0, rconPort: 0, release() {} });
  server.rcon = rcon as unknown as NonNullable<typeof server.rcon>;
  const { scenario, ahead } = await trialClient(options, events, stop, hostCompleted.resolve);
  let request: Record<string, unknown> | undefined;
  let ack: Record<string, unknown> | undefined;
  let reading: Promise<void> | undefined;
  let observerError: unknown;
  const observer = watch(artifacts, (_event, name) => {
    if (name !== requestName || reading || options.fault?.startsWith("request-rename")) return;
    reading = (async () => {
      const raw = await readFile(join(artifacts, requestName), "utf8");
      request = JSON.parse(raw);
      events.push("cutoff");
      options.cutoff?.();
      if (options.rejection) {
        if (options.rejection === "close") participant!.close();
        else if (options.rejection !== "host") rejectTerminalEvidence({ artifacts, scenario: "terminal", error: new Error(options.rejection) });
        if (options.rejection !== "both") return;
      }
      if (options.negative !== undefined) {
        const negative = typeof options.negative === "string" ? options.negative : JSON.stringify({ version: 1, runDir: root, scenario: "terminal", error: "capture failed", token: request!.token, requestDigest: digest(raw), ...options.negative });
        await writeFile(join(artifacts, "trial-terminal-rejected.json"), negative); return;
      }
      if (options.ack === "participant") return;
      if (options.cancel === "request") abort.abort("before ack");
      if (options.ack === "missing") { abort.abort("missing ack bound"); return; }
      ack = { version: 1, token: request!.token, runDir: resolve(root), scenario: request!.scenario, requestDigest: digest(raw),
        lastAdmissibleFrame: 7, lastAdmissiblePacket: 9, lastAdmissibleEpoch: 2, cutoffDigest: digest("sealed stream") };
      if (options.ack === "wrong") ack.token = "wrong";
      if (options.ack === "digest") ack.requestDigest = digest("other request");
      if (options.ack === "negative") ack.lastAdmissiblePacket = -1;
      if (options.ack === "overflow") ack.lastAdmissibleFrame = Number.MAX_SAFE_INTEGER + 1;
      if (options.ack === "zero") ack.lastAdmissiblePacket = 0;
      if (options.ack === "malformed") ack = {};
      await writeFile(join(artifacts, `${ackName}.tmp`), JSON.stringify(ack));
      await rename(join(artifacts, `${ackName}.tmp`), join(artifacts, ackName));
    })().catch(error => { observerError = error; abort.abort(error); });
  });
  let participant: ReturnType<typeof observeResidualTerminal> | undefined;
  if (options.rejection === "close" || options.ack === "participant") participant = observeResidualTerminal({ artifacts, scenario: "terminal", signal: abort.signal,
    seal: () => { if (options.rejection === "close") participant!.close(); return { lastAdmissibleFrame: 0, lastAdmissiblePacket: 0, lastAdmissibleEpoch: 0, digest: digest("real prefix") }; }, flush() {}, fail() {} });
  const opts: ScenarioTrialOptions = { scenario, server, runDir: root, onPrepared: () => { if (options.cancel === "prepared") abort.abort("before start"); }, log: line => {
    if (line.startsWith("goal satisfied") && options.cancel === "goal") abort.abort("after goal");
  }, signal: abort.signal, clientProvider: () => ahead, arrangeSettleMs: 0, settle: async () => {}, onStarted: async () => {
    if (options.rejection === "host") events.push("start");
    if (options.fault?.startsWith("request-write")) await mkdir(join(artifacts, `${requestName}.tmp`));
    if (options.fault?.startsWith("request-rename")) await mkdir(join(artifacts, requestName));
    if (options.fault?.startsWith("final-write")) await mkdir(join(artifacts, `${finalName}.tmp`));
    if (options.fault?.startsWith("final-rename")) await mkdir(join(artifacts, finalName));
    if (options.fault === "acquisition") { await rm(artifacts, { recursive: true }); await writeFile(artifacts, "not a directory"); }
    started.resolve();
  } };
  return { root, artifacts, events, opts, abort, error, started, hostCompleted, closed: ahead.closed, request: () => request, ack: () => ack,
    failTransport: () => { transportFailure = "disconnected"; },
    async dispose() { observer.close(); participant?.close(); await reading; assert.equal(observerError, undefined); if (!options.retain) await rm(root, { recursive: true, force: true }); } };
}

test("native cleanup settles close and host rejection without trial cancellation at both rates", async () => {
  for (const rate of [20, 10]) for (const rejection of ["close", "host"]) {
    const rig = await fixture({ rejection, rate, ...(rejection === "close" ? { fault: "stop" } : {}) });
    const clock = createFakeClock({ mode: "mocked" }), server = createFakeServer(clock, { ticksPerSecond: rate });
    using _timers = clock.install();
    const running = runScenarioTrial(rig.opts); void running.catch(() => {});
    try {
      await rig.started.promise;
      // Host: real child startup precedes its 250 ms goal poll. Both cases: the cutoff's file work is awaited, not clock-bounded.
      if (rejection === "host") { await rig.hostCompleted.promise; await clock.advance(250); }
      await assert.rejects(running, /terminal.*(closed|requires.*instrument)/iu);
      if (rejection === "host") assert.equal(clock.now(), 250, "only the native goal poll advances; no trial backstop");
      assert.equal(rig.abort.signal.aborted, false);
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.qualified, false); assert.equal(final.ack, null);
      if (rejection === "close") assert.deepEqual(final.errors.slice(1), [rig.error.message]);
      if (rejection === "host") { assert.equal(final.outcome, "fail"); assert.match(final.goal.detail, /requires.*instrument/iu); await rig.closed; }
      assert.equal(rig.events.filter(event => event === "stop").length, 1); assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
      await clock.advance(180_000); assert.equal(clock.pendingGlobalTimers(), 0);
    } finally { rig.abort.abort(); await running.catch(() => {}); server.stop(); await rig.dispose(); }
  }
});

test("premeasurement setup failures retain their native diagnostic without inventing a cutoff", async () => {
  for (const rate of [20, 10]) {
    const rig = await fixture(), clock = createFakeClock({ mode: "mocked" }), server = createFakeServer(clock, { ticksPerSecond: rate });
    rig.opts.server.rcon!.command = async () => { throw new Error("original setup failure"); };
    try {
      await assert.rejects(runScenarioTrial(rig.opts), /original setup failure/u);
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.error, "original setup failure"); assert.equal(final.outcome, "error");
      assert.equal(final.qualified, false); assert.equal(final.ack, null); assert.equal(final.requestDigest, undefined);
      await assert.rejects(readFile(join(rig.artifacts, requestName)), /ENOENT/u);
      assert.equal(rig.abort.signal.aborted, false); assert.deepEqual(rig.events, []);
    } finally { server.stop(); await rig.dispose(); }
  }
});

test("negative records fail closed and retain the product diagnostic at both rates", async () => {
  const mutations = [{}, { version: 2 }, { runDir: "/foreign" }, { scenario: "foreign" }, { token: "foreign" },
    { requestDigest: "wrong" }, { token: null }, { requestDigest: null }, { token: undefined }, { requestDigest: undefined }, { error: null }, "{"];
  for (const rate of [20, 10]) for (const negative of mutations) {
    const rig = await fixture({ negative }), clock = createFakeClock({ mode: "mocked" }), server = createFakeServer(clock, { ticksPerSecond: rate });
    rig.opts.server.rcon!.command = async command => command === "time query gametime" ? `The time is ${server.gameTime}` : "";
    try {
      await assert.rejects(runScenarioTrial(rig.opts), /reject|JSON/u, JSON.stringify(negative));
      assert.equal(clock.now(), 0, "filesystem answers consume no trial-clock budget");
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.qualified, false); assert.equal(final.ack, null); assert.equal(final.outcome, "pass");
      assert.equal(rig.abort.signal.aborted, false); assert.deepEqual(rig.events, ["start", "cutoff", "stop"]);
      assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
    } finally { rig.abort.abort(); server.stop(); await rig.dispose(); }
  }
});

test("pre-request duplicates and simultaneous rejection never block or certify an interleaved healthy run", async () => {
  const rigs = await Promise.all([fixture(), fixture({ rejection: "both" }), fixture({ ack: "participant" })]);
  try {
    for (const error of [new Error("FIRST"), new Error("SECOND")]) rejectTerminalEvidence({ artifacts: rigs[0]!.artifacts, scenario: "terminal", error });
    await Promise.all(rigs.map((rig, index) => index < 2 ? assert.rejects(runScenarioTrial(rig.opts), /terminal evidence rejected/u) : runScenarioTrial(rig.opts)));
    assert.match(JSON.parse(await readFile(join(rigs[0]!.artifacts, "trial-terminal-rejected.json"), "utf8")).error, /FIRST/u);
    for (const [index, rig] of rigs.entries()) {
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.qualified, index === 2); assert.equal(rig.abort.signal.aborted, false);
      assert.equal(rig.events.filter(event => event === "stop").length, 1); assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
      if (index < 2) assert.equal(final.ack, null);
      else { assert.equal(final.ack.token, rig.request()!.token); assert.equal(final.ack.requestDigest, digest(await readFile(join(rig.artifacts, requestName), "utf8"))); }
    }
    assert.notEqual(rigs[1]!.request()!.token, rigs[2]!.request()!.token);
    await assert.rejects(readFile(join(rigs[0]!.artifacts, requestName)), /ENOENT/u);
  } finally { await Promise.all(rigs.map(rig => rig.dispose())); }
});

test("native producer obtains acknowledged cutoff before stopping and finalizes its owned cleanup", async () => {
  const rig = await fixture();
  try {
    let closed = false;
    void rig.opts.clientProvider!(rig.opts.scenario.client, "Actor")!.closed.then(() => { closed = true; });
    await Promise.resolve();
    assert.equal(closed, false, "client pipes stay open before the native stop");
    const result = await runScenarioTrial(rig.opts);
    assert.equal(closed, true, "native stop closes its owned client");
    assert.deepEqual(rig.events, ["start", "cutoff", "stop"], "native producer must await the cutoff before client stop");
    const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
    assert.equal(result.outcome, "pass");
    assert.equal(final.qualified, true);
    assert.equal(final.measurementStarted, true);
    assert.deepEqual(final.ack, rig.ack());
    assert.equal(final.requestDigest, digest(await readFile(join(rig.artifacts, requestName), "utf8")));
    assert.equal(final.cleanupScope, "non-reused-clients");
    assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
    await assert.rejects(runScenarioTrial(rig.opts), /unique run directory/u, "a duplicate invocation never overwrites its terminal witness");
  } finally { await rig.dispose(); }
});

test("terminal I/O failures reject after client cleanup and preserve the primary failure", async () => {
  for (const clientLoss of [false, true]) for (const fault of clientLoss
    ? ["acquisition", "final-write", "final-rename", "final-write+stop", "final-rename+stop"]
    : ["request-write", "request-rename", "final-write", "final-rename", "request-rename+stop"]) {
    const rig = await fixture({ fault, clientLoss });
    try {
      await assert.rejects(runScenarioTrial(rig.opts), error => {
        assert.ok(error instanceof Error);
        const failure = error as Error & { cleanupErrors: unknown[]; result?: import("mine-labs").RunResult };
        assert.ok([error, ...failure.cleanupErrors].some(cause => /EISDIR|EEXIST/u.test(String(cause))));
        if (fault.includes("+stop")) assert.ok(failure.cleanupErrors.includes(rig.error));
        if (clientLoss) {
          assert.equal(failure.result?.clientTransportFailure, "client 'Actor': Minecraft connection ended: I/O loss");
          if (fault.includes("+stop")) assert.match(failure.result!.cleanupFailure!, /client stop failed/u);
        }
        return true;
      }, fault);
      assert.equal(rig.events.filter(event => event === "stop").length, 1, fault);
      assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0, fault);
    } finally { await rig.dispose(); }
  }
});

test("wrong, stale and missing acknowledgements cannot certify a product pass", async () => {
  for (const ack of ["wrong", "missing", "stale", "digest", "negative", "overflow", "malformed"]) {
    const rig = await fixture({ ack });
    try {
      if (ack === "stale") await writeFile(join(rig.artifacts, ackName), JSON.stringify({ version: 1, token: "old" }));
      await assert.rejects(runScenarioTrial(rig.opts), /ack|terminal/u);
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.qualified, false);
      assert.equal(final.finalized, false);
      assert.equal(rig.events.filter(event => event === "stop").length, 1);
      assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
    } finally { await rig.dispose(); }
  }
});

test("guard, death, goal timeout and stopped age retain native outcomes at 20 and 10 tps", async () => {
  for (const rate of [20, 10]) for (const reason of ["guard", "death", "timeout", "stopped"]) {
    const rig = await fixture({ noCompletion: true });
    const clock = createFakeClock({ mode: "mocked" });
    const serverClock = createFakeServer(clock, { ticksPerSecond: rate, startAge: 0 });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    let boundary: readonly number[] = [];
    rig.opts.scenario.goal.timeout = reason === "timeout" ? 1 : 120;
    if (reason === "death") {
      rig.opts.scenario.goal = { kind: "survive", seconds: 1 };
      rig.opts.server.rcon!.playerDeaths = async () => 1;
    }
    rig.opts.server.rcon!.command = async command => command === "time query gametime" ? `The time is ${serverClock.gameTime}` : "";
    rig.opts.onStarted = () => { started.resolve(); return release.promise; };
    rig.opts.log = line => {
      if (line.startsWith("goal failed") || line.startsWith("goal not satisfied") || line.startsWith("no progress")) {
        boundary = [serverClock.gameTime, clock.now()]; settled.resolve();
      }
    };
    rig.opts.goalStallMs = 1_000;
    const running = runScenarioTrial(rig.opts);
    try {
      await started.promise;
      if (reason === "stopped") serverClock.stop();
      { using _timers = clock.install(); release.resolve(); await clock.settle(settled.promise, 60_000, 250); }
      const result = await running;
      const expected = reason === "guard" || reason === "death" ? [520, rate === 20 ? 26_000 : 52_000]
        : reason === "stopped" ? [0, 1_000] : rate === 20 ? [25, 1_250] : [22, 2_250];
      assert.deepEqual(boundary, expected, `${rate} tps ${reason}: [world tick, fake ms]`);
      if (reason === "death") assert.match(result.goal.detail, /^dead/u);
      assert.equal(result.outcome, reason === "guard" || reason === "death" ? "fail" : "timeout", `${rate} tps ${reason}`);
      assert.equal(JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8")).qualified, true);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally { release.resolve(); serverClock.stop(); await rig.dispose(); }
  }
});

test("real submit exits INFRA 3 after exactly two native rejections or finalization failures", async () => {
  for (const rejected of [false, true]) {
  const root = await mkdtemp("/dev/shm/terminal-submit-");
  const socketPath = join(root, "daemon.sock");
  const yaml = join(root, "trial.yaml");
  await writeFile(yaml, JSON.stringify({ name: "terminal", world: { type: "default" }, players: [{ name: "Actor" }],
    client: { command: "unused" }, goal: { kind: "completion" } }));
  const config = loadScenarioServerConfig({ MINE_AI_SCENARIO_SAMPLE_EVERY_MS: "20" });
  const attempts: string[][] = [];
  const results: string[] = [];
  const directories: string[] = [];
  const daemon = await startDaemon({ socketPath, generationRoot: join(root, "generations"), config, stateDir: join(root, "state"), portBlock: { first: 25200, last: 25239 },
    log: () => {}, factory: new FakeFactory(), machine: { read: async () => ({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }) },
    residentMbOf: async () => 0, runIo: { open: async () => ({ log: () => {}, close: async () => {} }), writeResult: async (_dir, result) => { results.push(result.outcome); } },
    runTrial: async input => {
      const rig = await fixture({ ...(rejected ? { rejection: "expected missing input", retain: true } : { fault: "final-rename" }), runDir: input.runDir });
      directories.push(input.runDir);
      attempts.push(rig.events);
      try { return await runScenarioTrial({ ...rig.opts, ...input, server: rig.opts.server, clientProvider: rig.opts.clientProvider, onStarted: rig.opts.onStarted, arrangeSettleMs: 0, settle: async () => {} }); }
      finally { await rig.dispose(); }
    },
  });
  try {
    const child = spawn([process.execPath, "tests/minecraft/shared/submit.ts", yaml, "--socket", socketPath, "--out", join(root, "runs")],
      { env: { ...process.env, MINE_AI_RAISED_STEP_TERMINAL: "1" }, stdout: "pipe", stderr: "pipe" });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    assert.equal(exit, 3, stdout + stderr);
    assert.match(stdout, /INFRA/u);
    assert.deepEqual(results, ["error", "error"]);
    assert.deepEqual(attempts, [["start", "cutoff", "stop"], ["start", "cutoff", "stop"]]);
    assert.equal(new Set(directories).size, 2);
    if (rejected) for (const dir of directories) {
      const record = JSON.parse(await readFile(join(dir, "artifacts/trial-terminal-rejected.json"), "utf8"));
      assert.equal(record.runDir, resolve(dir)); assert.match(record.error, /expected missing input/u);
      assert.equal(JSON.parse(await readFile(join(dir, "artifacts", finalName), "utf8")).qualified, false);
    }
  } finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
  }
});

test("cancellation at the goal, request or cleanup cannot qualify an earlier pass", async () => {
  for (const cancel of ["prepared", "goal", "request", "cleanup"]) {
    const rig = await fixture({ cancel });
    try {
      await runScenarioTrial(rig.opts).catch(error => assert.match(error.message, /terminal|ack/u));
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.qualified, false, cancel);
      assert.equal(final.cancelled, true, cancel);
      assert.equal(final.measurementStarted, cancel !== "prepared");
      assert.equal(rig.events.filter(event => event === "stop").length, 1);
    } finally { await rig.dispose(); }
  }
});

test("unsupported terminal scopes are refused before arrangement or deferred restoration", async () => {
  for (const scope of ["reuseServer", "arena", "holdPreparedWorld", "verification", "signal"] as const) {
    const rig = await fixture();
    let arranged = false;
    let handedOff = false;
    const opts = { ...rig.opts, onArranged: () => { arranged = true; }, deferReset: () => { handedOff = true; } };
    if (scope === "reuseServer") opts.reuseServer = true;
    if (scope === "arena") opts.arena = { id: "unsupported", entityBox: { minX: 0, minY: -64, minZ: 0, maxX: 10, maxY: 100, maxZ: 10 }, controlChunk: { x: 0, z: 0 } };
    if (scope === "holdPreparedWorld") opts.holdPreparedWorld = true;
    if (scope === "signal") opts.signal = undefined;
    try {
      await assert.rejects((scope === "verification" ? runVerificationTrial : runScenarioTrial)(opts), /terminal.*(scope|signal)/u);
      assert.equal(arranged, false);
      assert.equal(handedOff, false);
      assert.deepEqual(rig.events, []);
      await assert.rejects(readFile(join(rig.artifacts, finalName)), /ENOENT/u);
    } finally { await rig.dispose(); }
  }
});

test("two interleaved native runs bind separate tokens and transport health after cleanup", async () => {
  const rigs = await Promise.all([fixture({ ack: "zero" }), fixture({ cancel: "transport" })]);
  try {
    const results = await Promise.all(rigs.map((rig, index) => runScenarioTrial({ ...rig.opts, onGoalProgress: () => { if (index === 0) rig.failTransport(); } }).catch(error => {
      assert.equal(index, 0); assert.match(error.message, /terminal acquisition unavailable/u); return undefined;
    })));
    assert.equal(rigs[0]!.request(), undefined, "known transport loss never opens a cutoff wait");
    assert.ok(rigs[1]!.request()!.token, "transport loss during cleanup retains the prior request");
    for (const [index, rig] of rigs.entries()) {
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.runDir, rig.root);
      assert.equal(final.qualified, false);
      assert.equal(final.transportFailure, "disconnected");
      if (index === 1) assert.equal(results[index]!.transportFailure, "disconnected");
    }
  } finally { await Promise.all(rigs.map(rig => rig.dispose())); }
});

test("each failed owned client stop is retained independently", async () => {
  const rig = await fixture({ fault: "stop" });
  const secondary = new Error("second client stop failed");
  const other = protocolClient(rig.events, () => { throw secondary; }, true);
  rig.opts.scenario.players.push({ ...rig.opts.scenario.players[0]!, name: "Other" });
  const provider = rig.opts.clientProvider!;
  rig.opts.clientProvider = (spec, name) => name === "Other" ? other : provider(spec, name);
  try {
    const result = await runScenarioTrial(rig.opts);
    assert.equal(result.outcome, "error");
    assert.match(result.cleanupFailure!, /client stop failed.*second client stop failed/u);
    assert.equal(rig.events.filter(event => event === "stop").length, 2);
    assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
    assert.equal(JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8")).qualified, false);
  } finally { await rig.dispose(); }
});

// First-event collection must outlive completion and stop accepting before intentional shutdown.
for (const run of [runScenarioTrial, runVerificationTrial]) {
  for (const phase of ["ready", "prepared", "work", "goal", "old", "stop"] as const) {
    test(`${run.name} retains first transport while ${phase} is pending`, async () => {
      const rig = await fixture({ opted: false });
      const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const sends = new Map<string, (type: string, extra?: object) => void>();
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      let settled = 0;
      rig.opts.scenario.players.push({ ...rig.opts.scenario.players[0]!, name: "Other" });
      rig.opts.clientProvider = (_spec, player) => protocolClient(rig.events, () => {}, true, (command, send) => {
        sends.set(player, send);
        if (phase === "stop" && command === "stop") send("transportFailure", { reason: "intentional close" });
        if ((phase === "ready" && command === "init") || (phase === "prepared" && command === "arranged")) {
          held.resolve(); return true;
        }
        if (phase === "old" && command === "start") {
          send("finish", { completion: { status: "succeeded" } });
          send("finish", { completion: { status: "failed", detail: "duplicate" } });
          return true;
        }
      });
      if (phase === "work") rig.opts.onStarted = async () => { held.resolve(); await release.promise; };
      if (phase === "goal") rig.opts.server.rcon!.command = async command => {
        if (command !== "time query gametime") return "";
        held.resolve(); await release.promise; return "The time is 100";
      };
      const running = run(rig.opts).then(value => { settled++; return value; });
      try {
        if (!["old", "stop"].includes(phase)) {
          await held.promise;
          const first = phase === "ready" || phase === "prepared" ? "Actor" : "Other";
          sends.get(first)!("transportFailure", { reason: "Minecraft connection ended: first loss" });
          sends.get(first)!("transportFailure", { reason: "duplicate loss" });
          sends.get("Actor")!("transportFailure", { reason: "later player loss" });
          assert.equal(settled, 0, "work remains owned while the event arrives");
          if (phase !== "goal") {
            rig.abort.abort("operator request");
            sends.get("Actor")!(phase === "ready" ? "ready" : "prepared");
          }
          release.resolve();
        }
        const result = await running;
        const detail = result.clientTransportFailure;
        if (["old", "stop"].includes(phase)) assert.equal(detail, undefined);
        else assert.equal(detail, `client '${phase === "ready" || phase === "prepared" ? "Actor" : "Other"}': Minecraft connection ended: first loss`);
        assert.equal(result.outcome, ["old", "stop", "goal"].includes(phase) ? "pass" : "cancelled");
        assert.equal(settled, 1);
        assert.equal(rig.events.filter(event => event === "stop").length, phase === "ready" ? 1 : 2);
        assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
        await assert.rejects(readFile(join(rig.artifacts, finalName)), /ENOENT/u);
        await clock.advance(180_000);
        assert.equal(clock.pendingGlobalTimers(), 0);
        assert.equal(settled, 1);
      } finally { rig.abort.abort(); release.resolve(); await running.catch(() => {}); await rig.dispose(); }
    });
  }
}

test("native cutoff refuses client transport without losing the result, with cleanup faults retained", async () => {
  for (const cleanupFault of [false, true]) {
    const rig = await fixture({ ...(cleanupFault ? { fault: "stop" } : {}) });
    rig.opts.clientProvider = () => protocolClient(rig.events, () => { if (cleanupFault) throw rig.error; }, true, (command, send) => {
      if (command === "start") send("transportFailure", { reason: "Minecraft connection ended: native loss" });
      if (command === "stop") send("transportFailure", { reason: "intentional close" });
    });
    try {
      const result = await runScenarioTrial(rig.opts);
      assert.equal(result.clientTransportFailure, "client 'Actor': Minecraft connection ended: native loss");
      if (cleanupFault) assert.match(result.cleanupFailure!, /client stop failed/u);
      const final = JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8"));
      assert.equal(final.qualified, false);
      assert.equal(final.transportFailure, "client 'Actor': Minecraft connection ended: native loss");
      assert.deepEqual(rig.events, ["start", "stop"]);
      assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
    } finally { await rig.dispose(); }
  }
});

test("native cutoff freezes client evidence before the terminal acknowledgement and owned stop", async () => {
  let sendEvent: ((type: string, extra?: object) => void) | undefined;
  const rig = await fixture({ cutoff: () => { sendEvent!("transportFailure", { reason: "after cutoff" }); } });
  rig.opts.clientProvider = () => protocolClient(rig.events, () => {}, true, (_command, send) => { sendEvent = send; });
  try {
    const result = await runScenarioTrial(rig.opts);
    assert.equal(result.outcome, "pass");
    assert.equal(result.clientTransportFailure, undefined);
    assert.equal(JSON.parse(await readFile(join(rig.artifacts, finalName), "utf8")).qualified, true);
    assert.deepEqual(rig.events, ["start", "cutoff", "stop"]);
  } finally { await rig.dispose(); }
});

test("both producers retain client loss and every cleanup fault without replacing cancellation", async () => {
  for (const run of [runScenarioTrial, runVerificationTrial]) for (const lost of [false, true]) for (const cancel of [false, true]) {
    const rig = await fixture({ opted: false });
    rig.opts.clientProvider = () => protocolClient(rig.events, () => { throw rig.error; }, true, (command, send) => {
      if (lost && command === "start") send("transportFailure", { reason: "Minecraft connection ended: cleanup loss" });
    });
    rig.opts.onGoalProgress = () => { if (cancel) rig.abort.abort("operator cancelled"); };
    try {
      const result = await run(rig.opts);
      assert.equal(result.outcome, cancel ? "cancelled" : "error");
      assert.match(result.cleanupFailure!, /client stop failed/u);
      assert.equal(result.clientTransportFailure,
        lost ? "client 'Actor': Minecraft connection ended: cleanup loss" : undefined);
      assert.deepEqual(rig.events, ["start", "stop"]);
      assert.equal(getEventListeners(rig.abort.signal, "abort").length, 0);
    } finally { await rig.dispose(); }
  }
});

test("both producers retain original RCON failures even when client cleanup throws and clears server.rcon", async () => {
  for (const run of [runScenarioTrial, runVerificationTrial]) {
    const rig = await fixture({ opted: false, cancel: "transport", fault: "stop" });
    rig.opts.onGoalProgress = () => { rig.opts.server.rcon = undefined; };
    try {
      const result = await run(rig.opts);
      assert.equal(result.transportFailure, "disconnected");
      assert.match(result.cleanupFailure!, /client stop failed/u);
      assert.equal(result.clientTransportFailure, undefined);
    } finally { await rig.dispose(); }
  }
});

test("post-completion loss survives final world-goal settlement at both server rates", async () => {
  for (const run of [runScenarioTrial, runVerificationTrial]) for (const rate of [20, 10]) {
    const rig = await fixture({ opted: false });
    const clock = createFakeClock({ mode: "mocked" }), server = createFakeServer(clock, { ticksPerSecond: rate, startAge: 0 });
    const settling = Promise.withResolvers<void>(), goalSettled = Promise.withResolvers<void>();
    let queries = 0, sendEvent: ((type: string, extra?: object) => void) | undefined;
    rig.opts.scenario.goal = { kind: "all", goals: [{ kind: "completion" }, { kind: "survive", seconds: 1 }] };
    rig.opts.clientProvider = () => protocolClient(rig.events, () => {}, true, (_command, send) => { sendEvent = send; });
    rig.opts.server.rcon!.command = async command => {
      if (command !== "time query gametime") return "";
      if (++queries === 3) { sendEvent!("transportFailure", { reason: "Minecraft connection ended: after finish" }); settling.resolve(); }
      return `The time is ${server.gameTime}`;
    };
    rig.opts.onGoalProgress = goal => { if (goal.state === "passed") goalSettled.resolve(); };
    const running = run(rig.opts);
    try {
      await settling.promise;
      { using _timers = clock.install(); await clock.settle(goalSettled.promise, 6_000, 250); }
      const result = await running;
      assert.equal(result.outcome, "pass");
      assert.equal(result.clientTransportFailure, "client 'Actor': Minecraft connection ended: after finish");
      assert.ok(server.gameTime >= 40);
      assert.equal(clock.now(), rate === 20 ? 2_000 : 4_000);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally { rig.abort.abort(); await running.catch(() => {}); server.stop(); await rig.dispose(); }
  }
});

test("an immediate arena restore is attempted after client cleanup fails, retaining both faults and transport", async () => {
  for (const lost of [false, true]) {
    const rig = await fixture({ opted: false });
    let restoring = false, finished = false, reloads = 0, clears = 0;
    rig.opts.reuseServer = true;
    rig.opts.scenario.reset = ["fill 0 -60 0 1 -59 1 air"];
    rig.opts.clientProvider = () => protocolClient(rig.events, () => { restoring = true; throw rig.error; }, true, (command, send) => {
      if (lost && command === "start") send("transportFailure", { reason: "Minecraft connection ended: restore loss" });
    });
    // Measured Fire -20 and consumed-effect replies: scenario-lane-frame.md, 2026-11-16 restore probe.
    rig.opts.onGoalProgress = () => { finished = true; };
    rig.opts.server.rcon!.command = async command => {
      if (command.startsWith("kill ")) { clears++; if (finished) throw new Error("entity clear failed"); }
      if (command.endsWith(" active_effects")) return "Found no elements matching active_effects";
      return command.endsWith(" Fire") ? "Actor has the following entity data: -20s"
        : command === "time query gametime" ? "The time is 100" : "";
    };
    rig.opts.server.rcon!.executeChecked = async command => {
      if (restoring && command === "reload") { reloads++; throw new Error("arena restore failed"); }
      return "";
    };
    try {
      const result = await runScenarioTrial(rig.opts);
      assert.equal(result.outcome, "error");
      for (const diagnostic of ["entity clear failed", "client stop failed", "arena restore failed"]) {
        assert.ok(result.cleanupFailure!.includes(diagnostic));
      }
      assert.equal(result.clientTransportFailure, lost ? "client 'Actor': Minecraft connection ended: restore loss" : undefined);
      assert.equal(reloads, 1);
      assert.equal(clears, 2, "arrangement and owned final entity clear both ran");
      assert.deepEqual(rig.events, ["start", "stop"]);
    } finally { await rig.dispose(); }
  }
});

test("isolated native callers retain acquisition errors across server release", async () => {
  const rig = await fixture();
  await mkdir(join(rig.artifacts, `${finalName}.tmp`));
  rig.opts.server.rcon!.command = async () => { throw new Error("arrangement failed before its settle wait"); };
  const releaseError = new Error("server release failed");
  const create = mock.method(MinecraftServer, "create", async () => rig.opts.server);
  const start = mock.method(rig.opts.server, "start", async () => {});
  const stop = mock.method(rig.opts.server, "stop", async () => { throw releaseError; });
  try {
    await assert.rejects(runScenario(rig.opts), error => {
      assert.match((error as Error).message, /arrangement failed before its settle wait/u);
      const cleanup = (error as Error & { cleanupErrors: unknown[] }).cleanupErrors;
      assert.match(String(cleanup[0]), /EISDIR|EEXIST/u); assert.equal(cleanup[1], releaseError);
      return true;
    });
  } finally { create.mock.restore(); start.mock.restore(); stop.mock.restore(); await rig.dispose(); }
});
