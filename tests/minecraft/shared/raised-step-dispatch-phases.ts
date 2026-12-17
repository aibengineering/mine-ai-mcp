// Native dispatch fixture: drive timer phases while real terminal I/O keeps one frozen clock.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { watch } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { MinecraftServer, type ClientAhead } from "mine-labs";
import { runScenarioTrial } from "../../../node_modules/mine-labs/src/trial/run.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { createFakeServer } from "../../../src/test-support/fake-bot/fake-server.ts";
import type { ServerPool } from "./pool.ts";
import type { SubmissionHandle } from "./scheduler.ts";
import type { TrialRunInput } from "./trial.ts";

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Record an observed native transition without a rejection or an extra timer. */
function barrier() {
  const ready = Promise.withResolvers<void>();
  return { promise: ready.promise, reached: false, resolve() { this.reached = true; ready.resolve(); } };
}

/** Pump only native timer segments; completion also releases setup/disposal failures. */
export function createDispatchPhases(clock: FakeClock, input: TrialRunInput) {
  const metrics = barrier(), arranged = barrier(), started = barrier(), goal = barrier(), skipped = barrier(), completed = barrier();
  let boundary: number | undefined, drive: Promise<void> | undefined;
  const until = (phase: ReturnType<typeof barrier>) => Promise.race([phase.promise, skipped.promise, completed.promise]);
  const run = async () => {
    await until(metrics);
    if (metrics.reached && !skipped.reached && !completed.reached) await clock.settle(until(arranged), 10_000);
    await until(started);
    if (started.reached && !skipped.reached && !completed.reached) await clock.settle(until(goal), 10_000);
  };
  return {
    metrics: () => metrics.resolve(), arranged: () => arranged.resolve(), started: () => started.resolve(),
    completed: () => completed.resolve(),
    metricsReached: metrics.promise, clientArranged: arranged.promise, measurementEnded: goal.promise, phaseSkipped: skipped.promise, completion: completed.promise,
    isArranged: () => arranged.reached, isCompleted: () => completed.reached,
    boundary: () => boundary,
    log(line: string) {
      input.log(line);
      if (line.startsWith("goal still spans:")) { boundary = clock.now(); goal.resolve(); }
      if (line.startsWith("run error:") || line.startsWith("trial cancelled:")) { boundary = clock.now(); skipped.resolve(); }
    },
    driveToCutoff() { if (!drive) { drive = run(); void drive.catch(() => {}); } return drive; },
  };
}

/** Construct the injected RCON boundary shared by isolated and overlapping trials. */
export function dispatchServer(clock: FakeClock, rate: number, worldDir: string, failureSince: () => string | undefined = () => undefined, metrics: () => void = () => {}) {
  const server = new MinecraftServer({ version: "1.21.4", host: "127.0.0.1", worldDir, gamePort: 0, rconPort: 0,
    rconPassword: "x", worldType: "flat", structures: false, operators: [] }, "unused.jar", () => {}, { gamePort: 0, rconPort: 0, release() {} });
  const serverClock = createFakeServer(clock, { ticksPerSecond: rate, startAge: 0 });
  server.rcon = { command: async (command: string) => command === "time query gametime" ? `The time is ${serverClock.gameTime}` : "",
    executeChecked: async () => "", playerOnline: async () => true, preparePlayerMetrics: async () => { metrics(); },
    playerDeaths: async () => 0, countPlayerItems: async () => 1, transportFailures: 0, failureSince } as unknown as NonNullable<typeof server.rcon>;
  return { server, stop: () => serverClock.stop(), [Symbol.dispose]: () => serverClock.stop() };
}

/** Answer the native client protocol synchronously, including its actual arranged command. */
function client(events: string[], onStart: () => void, onArranged: () => void): ClientAhead {
  const closed = Promise.withResolvers<void>();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null });
  let sink: Parameters<ClientAhead["takeOver"]>[0];
  const send = (type: string, extra = {}) => sink({ stream: "stdout", line: JSON.stringify({ type, ...extra }) });
  child.stdin.on("data", data => {
    const command = JSON.parse(String(data));
    if (command.type === "init") send("ready");
    if (command.type === "arranged") { onArranged(); send("prepared"); }
    if (command.type === "start") { events.push("start"); onStart(); send("finish", { completion: { status: "succeeded" } }); }
    if (command.type === "stop") { events.push("stop"); child.exitCode = 0; child.emit("exit", 0, null); child.stdin.end(); child.stdout.end(); child.stderr.end(); child.emit("close", 0, null); closed.resolve(); }
  });
  return { child: child as unknown as ClientAhead["child"], closed: closed.promise, spawnError: () => undefined,
    recentOutput: () => [], takeOver(next) { sink = next; return 0; } };
}

type DispatchOptions = {
  rate: number; worldDir: string; events: string[]; cancel: () => void;
  onStart?: () => void; failureSince?: () => string | undefined; cancelOnError?: boolean;
  readRequest?: (file: string) => Promise<string>; onRequest?: (text: string) => Promise<void>;
  readFinal?: (file: string) => Promise<string>;
  inject?: (stage: "setup" | "before-arranged" | "metrics" | "prepared", input: TrialRunInput) => void;
};

type DispatchState = {
  phases: ReturnType<typeof createDispatchPhases>; input: TrialRunInput; request: Promise<string>; ahead: ClientAhead | undefined;
  requestText: string; finalText: string; ackText: string; error: unknown; observerError: unknown; readsJoined: boolean;
};

/** Freeze the clock through the real request read and join it even when the observer fails. */
function observeRequest(clock: FakeClock, state: DispatchState, options: DispatchOptions, request: ReturnType<typeof Promise.withResolvers<string>>): AsyncDisposable {
  let reading: Promise<void> | undefined;
  const fail = (error: unknown) => { state.observerError = error; request.reject(error); options.cancel(); };
  const watcher = watch(join(state.input.runDir, "artifacts"), (_event, name) => {
    if (name !== "trial-terminal-request.json" || reading) return;
    reading = (async () => {
      const text = await (options.readRequest ?? (file => readFile(file, "utf8")))(join(state.input.runDir, "artifacts", name));
      assert.equal(clock.now(), state.phases.boundary(), "terminal request read must keep the measurement clock frozen");
      state.requestText = text; options.events.push("cutoff"); request.resolve(text);
      await options.onRequest?.(text);
    })().catch(fail);
  });
  watcher.on("error", fail);
  return { async [Symbol.asyncDispose]() {
    try { watcher.close(); } finally { await reading; state.readsJoined = true; }
  } };
}

/** A setup throw may precede the terminal producer; every other read failure remains evidence. */
async function readFinal(file: string, read = (path: string) => readFile(path, "utf8")): Promise<string> {
  try { return await read(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return ""; }
}

/** Arm the real observer before publication and join every read before completing the fixture. */
export function createDispatchTrial(clock: FakeClock, input: TrialRunInput, options: DispatchOptions) {
  const phases = createDispatchPhases(clock, input), request = Promise.withResolvers<string>();
  void request.promise.catch(() => {});
  const state: DispatchState = { phases, input, request: request.promise, ahead: undefined,
    requestText: "", finalText: "", ackText: "", error: undefined, observerError: undefined, readsJoined: false };
  const inject = (stage: Parameters<NonNullable<DispatchOptions["inject"]>>[0]) => {
    try { options.inject?.(stage, input); } catch (error) { state.error ??= error; throw error; }
  };
  const run = async () => {
    try {
      inject("setup");
      const artifacts = join(input.runDir, "artifacts"); await mkdir(artifacts, { recursive: true });
      await mkdir(options.worldDir, { recursive: true });
      using rig = dispatchServer(clock, options.rate, options.worldDir, options.failureSince, () => { inject("metrics"); phases.metrics(); });
      const execute = rig.server.rcon!.executeChecked.bind(rig.server.rcon);
      rig.server.rcon!.executeChecked = async (...args) => { inject("before-arranged"); return execute(...args); };
      await using _watcher = observeRequest(clock, state, options, request);
      try {
        return await runScenarioTrial({ ...input, server: rig.server, arrangeSettleMs: 0, settle: async () => {},
          clientProvider: () => state.ahead = client(options.events, options.onStart ?? (() => {}), phases.arranged),
          onPrepared: async () => { inject("prepared"); await input.onPrepared(); }, onStarted: phases.started, log: phases.log });
      } finally {
        state.finalText = await readFinal(join(artifacts, "trial-terminal.json"), options.readFinal);
      }
    } catch (error) {
      state.error ??= error; request.reject(error);
      if (options.cancelOnError !== false) options.cancel();
      throw state.error;
    } finally { phases.completed(); }
  };
  return Object.assign(state, { run });
}

/** Publish own or foreign acknowledgements through the same real rename boundary. */
export async function acknowledge(input: TrialRunInput, text: string) {
  const request = JSON.parse(text), ack = JSON.stringify({ version: 1, token: request.token, runDir: request.runDir, scenario: request.scenario,
    requestDigest: digest(text), lastAdmissibleFrame: 1, lastAdmissiblePacket: 1, lastAdmissibleEpoch: 0, cutoffDigest: digest("sealed") });
  const file = join(resolve(input.runDir), "artifacts", "trial-terminal-ack.json");
  await writeFile(`${file}.tmp`, ack); await rename(`${file}.tmp`, file);
  return ack;
}

export type DispatchTrial = ReturnType<typeof createDispatchTrial>;
export type DispatchSubmission = { handle: SubmissionHandle; trials: DispatchTrial[] };

/** Cancel all handles, collect every drain/join, and stop the pool after all joins. */
async function joinSubmissions(pool: ServerPool, submissions: DispatchSubmission[]): Promise<void> {
  for (const { handle } of submissions) handle.cancel("test cleanup");
  const outcomes = await Promise.allSettled(submissions.map(async ({ handle, trials }) => {
    const drains = await Promise.allSettled(trials.map(trial => trial.phases.driveToCutoff()));
    await handle.finished;
    for (const drain of drains) if (drain.status === "rejected") throw drain.reason;
  }));
  try {
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  } finally { await pool.stopAll(); }
}

/** Explicit post-deadline checks and scope disposal join the same cleanup, including its failure. */
export function submissionCleanup(pool: ServerPool, submissions: DispatchSubmission[]): AsyncDisposable {
  let disposal: Promise<void> | undefined;
  return { [Symbol.asyncDispose]() { return disposal ??= joinSubmissions(pool, submissions); } };
}
