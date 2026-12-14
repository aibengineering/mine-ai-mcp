import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "bun";
import { createTerminalEvidence } from "../../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { CLIENT_HOST_PROTOCOL } from "../client-boot-marker.ts";
import { clientTupleOf } from "./client-ahead.ts";
import { GameruleDefaultsCache, ProbeFailed } from "./gamerule-defaults.ts";
import type { InPlace, ScenarioMirror, Snapshot } from "./mirror.ts";
import { decodeDaemonMessage, type DaemonMessage } from "./protocol.ts";
import { SchedulerRig } from "./scheduler-rig.ts";
import type { ScenarioServer } from "./scenario-server.ts";
import { ScriptedClients } from "./scripted-clients.ts";
import { sourceRootOf } from "./source-root.ts";
import { handleSubmit } from "./submission-handler.ts";
import { BenchState } from "./bench-canary.ts";
import type { SubmitMessage } from "./protocol.ts";
import type { SubmissionSpec, SubmissionSummary } from "./scheduler-types.ts";
import { startDaemon } from "./daemon.ts";
import { loadScenarioServerConfig } from "./config.ts";
import { FakeFactory, freshGameruleReply } from "./fake-servers.ts";

// check-reads: tests/minecraft/contract/scenarios/air-supply-under-water.yaml, tests/minecraft/templates/**/*.yaml
const CONTRACT_DIR = fileURLToPath(new URL("../contract/scenarios", import.meta.url));
const ONE_FILE = join(CONTRACT_DIR, "air-supply-under-water.yaml");

function canarySetup(real = false) {
  const context = setup();
  const bench = new BenchState();
  const calls: SubmissionSpec[] = [];
  const done = Promise.withResolvers<SubmissionSummary>();
  const submit = context.rig.scheduler.submit.bind(context.rig.scheduler);
  context.rig.scheduler.submit = spec => {
    calls.push(spec);
    return !real && calls.length === 1 ? { id: 900, finished: done.promise, cancel: () => done.resolve({ runs: 1, passed: 0, failed: 0, cancelled: 1 }) } : submit(spec);
  };
  context.rig.scheduler.waitReport = () => "the canary waits for admission";
  const message: SubmitMessage = { type: "submit", paths: [ONE_FILE], out: "/tmp/out", repeat: 2, lanes: null, lock: false,
    env: { MINE_AI_SUBMIT_FEATURES: "classes,canary", MINE_AI_SUBMIT_CANARY: ONE_FILE } };
  return { ...context, base: { ...context.base, bench, stateDir: "/tmp/bench" }, bench, calls, done, message };
}

test("real submit keeps terminal acquisition on originals and the bench canary keeps the other client env", async () => {
  const root = mkdtempSync("/dev/shm/canary-terminal-");
  const socketPath = join(root, "daemon.sock");
  const yaml = join(root, "original.yaml");
  writeFileSync(yaml, JSON.stringify({ name: "original", world: { type: "default" }, players: [{ name: "Actor" }],
    client: { command: "unused", env: { MINE_AI_SCENARIO_EVIDENCE: "yaml" } }, goal: { kind: "completion" } }));
  const factory = new FakeFactory();
  factory.onCreate = server => { server.defaultReply = freshGameruleReply; };
  const seen: { terminal: string | undefined; evidence: string | undefined; source: string | undefined; trace: string | undefined }[] = [];
  const daemon = await startDaemon({ socketPath, generationRoot: join(root, "generations"), config: loadScenarioServerConfig({ MINE_AI_SCENARIO_SAMPLE_EVERY_MS: "20" }),
    stateDir: join(root, "state"), portBlock: { first: 24900, last: 24939 }, log: () => {}, factory,
    machine: { read: async () => ({ cpuBusy: 0.1, memAvailableMb: 28_000, threads: 24 }) }, residentMbOf: async () => 0,
    runIo: { open: async () => ({ log: () => {}, close: async () => {} }), writeResult: async () => {} },
    runTrial: async input => {
      const env = input.scenario.client.env;
      seen.push({ terminal: env.MINE_AI_RAISED_STEP_TERMINAL, evidence: env.MINE_AI_SCENARIO_EVIDENCE, source: env.MINE_AI_SOURCE_HEAD, trace: env.MINE_AI_DIG_TRACE });
      // Exercise Mine Labs' real entry predicate before the simulated trial can pass.
      createTerminalEvidence(input);
      await input.onPrepared();
      input.deferReset(async () => {});
      return { scenario: input.scenario.name!, outcome: "pass", elapsedMs: 1, goal: { state: "passed", detail: "ok" }, goalText: "" };
    },
  });
  try {
    const child = spawn([process.execPath, "tests/minecraft/shared/submit.ts", yaml, "--repeat", "2", "--socket", socketPath, "--out", join(root, "runs")],
      { env: { ...process.env, MINE_AI_RAISED_STEP_TERMINAL: "1", MINE_AI_SCENARIO_EVIDENCE: "submitter", MINE_AI_SOURCE_HEAD: "submitter-head", MINE_AI_DIG_TRACE: "/tmp/trace" }, stdout: "pipe", stderr: "pipe" });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    assert.equal(exit, 0, stdout + stderr);
    assert.deepEqual(seen, [
      { terminal: undefined, evidence: "submitter", source: "submitter-head", trace: "/tmp/trace" },
      { terminal: "1", evidence: "yaml", source: "submitter-head", trace: "/tmp/trace" },
      { terminal: "1", evidence: "yaml", source: "submitter-head", trace: "/tmp/trace" },
    ]);
  } finally { await daemon.stop(); rmSync(root, { recursive: true, force: true }); }
});

test("a canary infra once then pass on its retry verifies the bench and starts the waiting batch", async () => {
  const { rig, base, sent, calls, message, bench } = canarySetup(true);
  const mirror = new FakeMirror();
  rig.sample();
  const running = handleSubmit({ ...base, mirror }, message);
  await rig.until(() => calls.length === 1, "canary submission");
  assert.deepEqual(mirror.released, [], "the canary owns its snapshot while running");
  assert.equal(calls[0]!.repeat, 1);
  assert.equal(calls[0]!.entries[0]!.scenario.client.env.MINE_AI_SUBMIT_CANARY, undefined);
  assert.ok(calls[0]!.outDir.startsWith("/tmp/bench/canary/"));
  await sampleUntilRunning(rig, 1);
  const firstServer = rig.running[0]!.input.server.id;
  await rig.killJavaOf(0);
  rig.running[0]!.finish("fail");
  await sampleUntilRunning(rig, 1);
  assert.notEqual(rig.running[0]!.input.server.id, firstServer);
  assert.equal(calls.length, 1, "the batch still waits during the retry");
  rig.running[0]!.finish();
  await rig.until(() => calls.length === 2, "batch submission");
  assert.deepEqual(mirror.released, [1], "the completed canary releases its own snapshot");
  assert.equal(bench.isVerified(), true);
  await rig.drain();
  await running.finished;
  assert.equal(sent.filter(m => m.type === "result").length, 2, "neither canary attempt enters the batch results");
  assert.deepEqual(sent.at(-1), { type: "done", runs: 2, passed: 2, failed: 0, cancelled: 0, infra: 0 });
  assert.deepEqual(mirror.released, [1, 2], "the batch releases its separate snapshot");
  assert.ok(sent.some(m => m.type === "info" && m.text.startsWith("bench canary passed in")));
  assert.ok(sent.some(m => m.type === "wait" && m.text.includes("canary waits")));
});

test("canary non-selfMade infra blocks all trials; product, wall-bound and selfMade infra run the batch", async () => {
  for (const [resultClass, selfMade, cause] of [["infra", false, "harness broke"], ["infra", true, "rcon failed"], ["product", undefined, "goal failed"], ["product", undefined, "trial passed its wall bound (running)"]] as const) {
    const { rig, base, sent, calls, done, message } = canarySetup();
    rig.sample();
    const running = handleSubmit(base, message);
    await rig.until(() => calls.length === 1, "canary");
    const event = { type: "result", name: "canary", class: resultClass, selfMade, cause, outcome: "error", elapsedMs: 1, detail: "pending", runDir: "/r" } as const;
    calls[0]!.emit(event);
    done.resolve({ runs: 1, passed: 0, failed: 1, cancelled: 0, infra: resultClass === "infra" ? 1 : 0 });
    if (resultClass === "infra" && !selfMade) {
      await running.finished;
      assert.equal(calls.length, 1);
      assert.equal(sent.filter(m => m.type === "error").length, 1);
      assert.deepEqual(sent.at(-1), { type: "done", runs: 2, passed: 0, failed: 2, infra: 2, cancelled: 0 });
    } else {
      await rig.until(() => calls.length === 2, "batch");
      await rig.drain();
      await running.finished;
      assert.equal(sent.filter(m => m.type === "info" && m.text.includes("bench canary")).length, 1);
    }
  }
});

test("one trial, lock, absent canary and a bad canary file never gate the batch", async () => {
  for (const mode of ["single", "lock", "absent", "bad"] as const) {
    const { rig, sent, base } = setup();
    const bench = new BenchState();
    rig.sample();
    const running = handleSubmit({ ...base, bench }, { type: "submit", paths: [ONE_FILE], out: "/tmp/out", repeat: mode === "single" ? 1 : 2, lanes: null, lock: mode === "lock",
      env: { MINE_AI_SUBMIT_FEATURES: "classes,canary", ...(mode === "absent" ? {} : { MINE_AI_SUBMIT_CANARY: mode === "bad" ? "/missing.yaml" : ONE_FILE }) } });
    await rig.until(() => rig.running.length > 0, "batch trial");
    await rig.drain();
    await running.finished;
    assert.equal(sent.filter(m => m.type === "result").length, mode === "single" ? 1 : 2);
    assert.equal(bench.isVerified(), mode === "single");
    if (mode === "bad") assert.ok(sent.some(m => m.type === "info" && m.text.includes("bench canary")));
  }
});

test("an infra result or probe failure invalidates a verified bench", async () => {
  for (const probeFails of [false, true]) {
    const { rig, base } = setup();
    const bench = new BenchState();
    bench.sawPass();
    rig.factory.failNextStart = !probeFails;
    rig.sample();
    const defaults = probeFails ? new GameruleDefaultsCache(async () => { throw new Error("probe missing"); }) : base.defaults;
    const running = handleSubmit({ ...base, bench, defaults }, { type: "submit", paths: [ONE_FILE], out: "/tmp/out", repeat: 1, lanes: null, lock: false, env: { MINE_AI_SUBMIT_FEATURES: "classes" } });
    if (!probeFails) {
      await rig.until(() => rig.factory.requests.length === 1 && rig.scheduler.queuedCount === 1, "retry budget consumed");
      rig.sample();
      await rig.until(() => rig.running.length === 1, "batch");
      await rig.killJavaOf(0);
      rig.running[0]!.finish("fail");
    }
    await running.finished;
    assert.equal(bench.isVerified(), false);
  }
});

test("the submitter leaves during the canary: done is cancelled and no batch is queued", async () => {
  const { rig, base, sent, calls, message } = canarySetup();
  const running = handleSubmit(base, message);
  await rig.until(() => calls.length === 1, "canary");
  running.connectionClosed();
  await running.finished;
  assert.equal(calls.length, 1);
  assert.deepEqual(sent.at(-1), { type: "done", runs: 2, passed: 0, failed: 0, cancelled: 2 });
});

test("a probe lost during canary preparation blocks the batch; a healthy next submission can run", async () => {
  const { rig, base, sent } = setup();
  const bench = new BenchState();
  const ensure = base.defaults.ensure.bind(base.defaults);
  let reads = 0;
  base.defaults.ensure = (...args) => ++reads === 2 ? Promise.reject(new ProbeFailed("1.21.4", new Error("probe transport failed"))) : ensure(...args);
  const message: SubmitMessage = { type: "submit", paths: [ONE_FILE], out: "/tmp/out", repeat: 2, lanes: null, lock: false,
    env: { MINE_AI_SUBMIT_FEATURES: "classes,canary", MINE_AI_SUBMIT_CANARY: ONE_FILE } };
  const failed = handleSubmit({ ...base, bench }, message);
  await rig.until(() => sent.some(m => m.type === "done") || rig.scheduler.queuedCount > 0, "probe verdict");
  assert.equal(rig.scheduler.queuedCount, 0);
  await failed.finished;
  assert.deepEqual(sent.at(-1), { type: "done", runs: 2, passed: 0, failed: 2, cancelled: 0, infra: 2 });
  assert.equal(sent.filter(m => m.type === "error").length, 1);
  const next = handleSubmit({ ...base, bench }, message);
  await sampleUntilRunning(rig, 1);
  rig.running[0]!.finish();
  await rig.until(() => sent.some(m => m.type === "info" && m.text.startsWith("bench canary passed")), "healthy canary");
  await rig.drain();
  await next.finished;
  assert.equal(bench.isVerified(), true);
});

test("featured and legacy submissions get compatible infra results and private variables stay out of clients", async () => {
  for (const featured of [false, true]) {
    const { rig, sent, base } = setup();
    rig.factory.failNextStart = true;
    rig.sample();
    const running = handleSubmit(base, { type: "submit", paths: [ONE_FILE], out: "/tmp/out", repeat: 1, lanes: null, lock: false,
      env: { MINE_AI_SUBMIT_FEATURES: featured ? "classes" : "", MINE_AI_SUBMIT_CANARY: "/secret" } });
    await rig.until(() => rig.factory.requests.length === 1 && rig.scheduler.queuedCount === 1, "failed lane start consumed retry budget");
    rig.sample();
    await rig.until(() => rig.running.length === 1, "trial start");
    assert.equal(rig.running[0]!.input.scenario.client.env.MINE_AI_SUBMIT_FEATURES, undefined);
    assert.equal(rig.running[0]!.input.scenario.client.env.MINE_AI_SUBMIT_CANARY, undefined);
    await rig.killJavaOf(0);
    rig.running[0]!.finish("fail");
    await running.finished;
    for (const message of sent) assert.doesNotThrow(() => decodeDaemonMessage(JSON.stringify(message)));
    assert.equal(sent.filter(message => message.type === "result").length, 1);
    assert.equal(sent.filter(message => message.type === "done").length, 1);
    const result = sent.find(m => m.type === "result");
    assert.equal(result?.type, "result");
    if (result?.type !== "result") throw new Error("missing result");
    if (featured) assert.equal(result.class, "infra");
    else { assert.equal(result.class, undefined); assert.match(result.error ?? "", /^infra: /u); }
    const done = sent.find(m => m.type === "done");
    assert.equal(done?.type === "done" && done.infra, featured ? 1 : undefined);
  }
});

test("tick rate is applied before placement and kept scenarios are named", async () => {
  const { rig, sent, base } = setup();
  const dir = mkdtempSync(join(tmpdir(), "submission-rate-"));
  try {
    const submit = rig.scheduler.submit.bind(rig.scheduler);
    let placements: { rate: number | null; key: string }[] = [];
    rig.scheduler.submit = spec => {
      placements = spec.entries.map(entry => {
        assert.equal(entry.placement.kind, "lane");
        if (entry.placement.kind !== "lane") throw new Error("expected lane placement");
        return { rate: entry.placement.settings.tickRate, key: entry.placement.key };
      });
      return submit(spec);
    };
    const text = readFileSync(ONE_FILE, "utf8").replace("../../templates/flat-single-action.yaml", fileURLToPath(new URL("../templates/flat-single-action.yaml", import.meta.url))).replace("cwd: ../..", `cwd: ${dirname(dirname(CONTRACT_DIR))}`);
    const kept = join(dir, "kept.yaml");
    writeFileSync(kept, text.replace("setup:\n", "setup:\n  - tick rate 2\n"));
    rig.sample();
    const running = handleSubmit(base, { type: "submit", paths: [ONE_FILE, kept], out: "/tmp/out", repeat: 1, lanes: null, lock: false, env: {}, tickRate: 10 });
    await rig.until(() => sent.some(m => m.type === "info" && m.text.startsWith("tick rate 10: ")), "rate summary");
    const info = sent.find(m => m.type === "info" && m.text.startsWith("tick rate 10: "));
    assert.match(info?.type === "info" ? info.text : "", /kept.*sets its own tick rate/u);
    assert.match(info?.type === "info" ? info.text : "", /1 scenarios at 10 ticks\/s, 1 kept their own/u);
    assert.equal(sent.filter(m => m.type === "info" && m.text.startsWith("tick rate 10: ")).length, 1);
    await sampleUntilRunning(rig, 2);
    assert.deepEqual(placements.map(p => p.rate).sort((a, b) => (a ?? 0) - (b ?? 0)), [2, 10]);
    assert.notEqual(placements[0]!.key, placements[1]!.key);
    await rig.drain();
    await running.finished;
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function setup() {
  const rig = new SchedulerRig();
  const sent: DaemonMessage[] = [];
  const probe: ScenarioServer = {
    id: "probe", kind: "shared", gamePort: 25_400, heapMb: 3_072, javaPid: () => null, stop: async () => {},
    command: async command => freshGameruleReply(command),
  };
  const cache = new GameruleDefaultsCache(async () => probe);
  const base = { scheduler: rig.scheduler, defaults: cache, config: rig.config, send: (message: DaemonMessage) => sent.push(message) };
  return { rig, sent, base };
}

test("a submission loads its files, queues them as lanes, and sends one result and a done per run", async () => {
  const { rig, sent, base } = setup();
  rig.sample();
  const running = handleSubmit(base, { type: "submit", paths: [ONE_FILE], out: "/tmp/out", repeat: 1, lanes: null, lock: false, env: {} });
  await rig.until(() => rig.running.length === 1, "the trial to start");
  rig.running[0]!.finish();
  await running.finished;
  const kinds = sent.map(message => message.type);
  assert.ok(kinds.includes("result"));
  assert.equal(kinds.at(-1), "done");
  const done = sent.at(-1);
  assert.deepEqual(done?.type === "done" ? [done.runs, done.passed] : [], [1, 1]);
});

test("a file that fails to load is sent as an error, counted as failed, and the others still run", async () => {
  const { rig, sent, base } = setup();
  rig.sample();
  const running = handleSubmit(base, { type: "submit", paths: [ONE_FILE, "/nonexistent/x.yaml"], out: "/tmp/out", repeat: 1, lanes: null, lock: false, env: {} });
  await rig.until(() => rig.running.length === 1, "the trial to start");
  rig.running[0]!.finish();
  await running.finished;
  assert.ok(sent.some(message => message.type === "error" && message.text.includes("nonexistent")));
  const done = sent.at(-1);
  assert.deepEqual(done?.type === "done" ? [done.runs, done.passed, done.failed] : [], [2, 1, 1]);
});

test("a submission with nothing loadable ends at once with a done and no trial", async () => {
  const { sent, base } = setup();
  const running = handleSubmit(base, { type: "submit", paths: ["/nonexistent/x.yaml"], out: "/tmp/out", repeat: 1, lanes: null, lock: false, env: {} });
  await running.finished;
  assert.equal(sent.at(-1)?.type, "done");
});

test("closing the connection cancels the submission's trials", async () => {
  const { rig, base } = setup();
  rig.sample();
  const running = handleSubmit(base, { type: "submit", paths: [ONE_FILE], out: "/tmp/out", repeat: 1, lanes: null, lock: false, env: {} });
  await rig.until(() => rig.running.length === 1, "the trial to start");
  running.connectionClosed();
  assert.equal(rig.running[0]?.input.signal.aborted, true);
  rig.running[0]!.finish("cancelled");
  await running.finished;
});

test("a scenario whose client entry cannot be resolved gets a server of its own and the rest of the submission is queued as usual", async () => {
  const { rig, sent, base } = setup();
  rig.sample();
  const folder = mkdtempSync(join(tmpdir(), "submission-client-"));
  try {
    const typo = join(folder, "typo-client.yaml");
    const templatePath = fileURLToPath(new URL("../templates/flat-single-action.yaml", import.meta.url));
    writeFileSync(typo, [
      ["../../templates/flat-single-action.yaml", templatePath],
      ["name: contract-air-supply-under-water", "name: typo-client"],
      ["cwd: ../..", "cwd: ."],
      ["- client-host.ts", "- no-such-host.ts"],
    ].reduce((text, [from, to]) => {
      assert.ok(text.includes(from!), `the contract YAML no longer holds '${from}'`);
      return text.replace(from!, to!);
    }, readFileSync(ONE_FILE, "utf8")));
    const running = handleSubmit(base, { type: "submit", paths: [ONE_FILE, typo], out: "/tmp/out", repeat: 1, lanes: null, lock: false, env: {} });
    await rig.until(() => sent.some(message => message.type === "info" && message.text.includes("scenarios:")), "the placement summary");
    const info = sent.find(message => message.type === "info" && message.text.includes("scenarios:"));
    const text = info?.type === "info" ? info.text : "";
    assert.match(text, /2 scenarios: 1 on lanes, 1 on servers of their own/u);
    assert.match(text, /own server: .*typo-client.*its client entry .*no-such-host\.ts could not be resolved \(ENOENT\)/u);
    await rig.drain();
    await running.finished;
    const done = sent.at(-1);
    assert.equal(done?.type === "done" ? done.runs : 0, 2, "both scenarios were queued and ran");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a failed gamerule probe ends both legacy and featured submissions with their respective totals", async () => {
  for (const featured of [false, true]) {
    const { rig, sent } = setup();
    const failing = new GameruleDefaultsCache(async () => { throw new Error("probe port busy"); });
    const running = handleSubmit({ scheduler: rig.scheduler, defaults: failing, config: rig.config, send: message => sent.push(message) },
      { type: "submit", paths: [ONE_FILE], out: "/tmp/out", repeat: 2, lanes: null, lock: false, env: featured ? { MINE_AI_SUBMIT_FEATURES: "classes" } : {} });
    await running.finished;
    const errors = sent.filter(message => message.type === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.text, featured ? /bench: probe server for 1\.21\.4 did not start.*probe port busy/u : /submission failed: probe port busy/u);
    assert.deepEqual(sent.at(-1), featured ? { type: "done", runs: 2, passed: 0, failed: 2, infra: 2, cancelled: 0 } : { type: "done", runs: 1, passed: 0, failed: 1, cancelled: 0 });
  }
});

// The scenario mirror (plan 2026-10-30-scenario-clients-ext4 T4): the clients of a submission start from a snapshot of their source root, or from where they are.
const TESTS_DIR = dirname(dirname(CONTRACT_DIR));
const WORKTREE = sourceRootOf(TESTS_DIR)!;
const SNAPSHOT_TIME = "2026-10-31T10:00:00.000Z";

type MirrorAnswer = { readonly kind: "snapshot" } | { readonly kind: "in-place"; readonly reason: string; readonly fallback: boolean } | { readonly kind: "throws"; readonly message: string };

/** A mirror that answers what the test says for each root and remembers what it was asked and which holds were given back. Its snapshots live in `snapshotsIn`; a test that boots clients gives a real tree. */
class FakeMirror {
  readonly acquired: { readonly cwd: string; readonly signal: AbortSignal | undefined }[] = [];
  readonly released: number[] = [];
  /** What `acquire` does when its signal aborts while it waits: nothing waits (`none`), or it answers in-place `cancelled` or a snapshot that was ready just as the submitter left. */
  waits: "none" | "cancelled-in-place" | "snapshot-anyway" = "none";
  private generations = 0;

  constructor(private readonly snapshotsIn = "/snapshots", private readonly answer: (root: string) => MirrorAnswer = () => ({ kind: "snapshot" })) {}

  /** When set, `acquire` calls its `notify` with this line before it answers, like a sync that runs long. */
  slowSyncLine: string | null = null;

  async acquire(cwd: string, signal?: AbortSignal, notify?: (line: string) => void): Promise<Snapshot | InPlace> {
    this.acquired.push({ cwd, signal });
    const root = sourceRootOf(cwd) ?? cwd;
    if (this.slowSyncLine !== null) notify?.(this.slowSyncLine);
    if (this.waits !== "none") await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
    if (this.waits === "cancelled-in-place") return { kind: "in-place", root, reason: "the submission was cancelled during the sync", fallback: false, release: () => {} };
    const answer = this.answer(root);
    if (answer.kind === "throws") throw new Error(answer.message);
    // A real sync takes a while: a snapshot comes back after a rejection of another root has already happened.
    await new Promise(resolve => setImmediate(resolve));
    if (answer.kind === "in-place") return { kind: "in-place", root, reason: answer.reason, fallback: answer.fallback, release: () => {} };
    const generation = ++this.generations;
    return {
      kind: "snapshot", root, dir: join(this.snapshotsIn, `g${generation}`), generation, syncMs: 123, startedAt: SNAPSHOT_TIME, sourceHead: "1234567890abcdef", release: () => { this.released.push(generation); },
    };
  }
}

const asMirror = (fake: FakeMirror): Pick<ScenarioMirror, "acquire"> => fake;

function withMirror() {
  const { rig, sent, base } = setup();
  const fake = new FakeMirror();
  return { rig, sent, fake, deps: { ...base, mirror: asMirror(fake) } };
}

const submitMessage = (paths: string[], overrides: Partial<Parameters<typeof handleSubmit>[1]> = {}) =>
  ({ type: "submit", paths, out: "/tmp/out", repeat: 1, lanes: null, lock: false, env: {}, ...overrides }) as Parameters<typeof handleSubmit>[1];

/** A scenario copy of the contract one whose client is not our host (so it gets a server of its own) and runs in `cwd`. */
function ownClientScenario(folder: string, name: string, cwd: string): string {
  const file = join(folder, `${name}.yaml`);
  const templatePath = fileURLToPath(new URL("../templates/flat-single-action.yaml", import.meta.url));
  writeFileSync(file, [
    ["../../templates/flat-single-action.yaml", templatePath], ["name: contract-air-supply-under-water", `name: ${name}`], ["cwd: ../..", `cwd: ${cwd}`], ["- client-host.ts", "- no-such-host.ts"],
  ].reduce((text, [from, to]) => {
    assert.ok(text.includes(from!), `the contract YAML no longer holds '${from}'`);
    return text.replace(from!, to!);
  }, readFileSync(ONE_FILE, "utf8")));
  return file;
}

/** A trial on a server of its own starts a sample after the lane's: sample (a second apart on the rig's clock) until `count` run. */
async function sampleUntilRunning(rig: SchedulerRig, count: number): Promise<void> {
  for (let samples = 0; rig.running.length < count; samples++) {
    if (samples > 400) throw new Error(`${rig.running.length} of ${count} trials running after ${samples} samples`);
    rig.clock += 1_000;
    rig.sample();
    await rig.settle();
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const infoTexts =(sent: readonly DaemonMessage[]): string[] => sent.flatMap(message => (message.type === "info" ? [message.text] : []));
const cwdsOfRunning = (rig: SchedulerRig): (string | undefined)[] => rig.running.map(trial => trial.input.scenario.client.cwd);

test("lane and own entries of one root carry the snapshot's cwd, one acquire serves them and one info line names the snapshot", async () => {
  const { rig, sent, fake, deps } = withMirror();
  const folder = mkdtempSync(join(tmpdir(), "submission-mirror-"));
  try {
    rig.sample();
    const running = handleSubmit(deps, submitMessage([ONE_FILE, ownClientScenario(folder, "own-client", TESTS_DIR)]));
    await sampleUntilRunning(rig, 2);
    assert.deepEqual(fake.acquired.map(call => call.cwd), [TESTS_DIR], "one acquire for the root both scenarios share");
    const snapshotCwd = join("/snapshots/g1", relative(WORKTREE, TESTS_DIR));
    assert.deepEqual(cwdsOfRunning(rig), [snapshotCwd, snapshotCwd], "the lane trial (shifted copy of the lifted scenario) and the own trial both run from the snapshot");
    assert.deepEqual(rig.running.map(trial => trial.input.scenario.client.env.MINE_AI_SOURCE_HEAD), ["1234567890abcdef", "1234567890abcdef"]);
    assert.ok(infoTexts(sent).includes(`clients start from snapshot g1 of ${WORKTREE} (synced in 123 ms, started ${SNAPSHOT_TIME})`), infoTexts(sent).join(" | "));
    await rig.drain();
    await running.finished;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

for (const { name, answer, line } of [
  { name: "a fallback keeps the original cwd and says why the clients start from /mnt/d", answer: { reason: "rsync exited 23: boom", fallback: true }, line: `clients start from /mnt/d for ${WORKTREE}: rsync exited 23: boom` },
  { name: "a root already on ext4 keeps its cwd and sends no fallback line", answer: { reason: `${WORKTREE} is already on ext4`, fallback: false }, line: null },
]) {
  test(`an in-place answer: ${name}`, async () => {
    const { rig, sent, deps } = withMirror();
    const mirror = new FakeMirror("/snapshots", () => ({ kind: "in-place", ...answer }));
    rig.sample();
    const running = handleSubmit({ ...deps, mirror: asMirror(mirror) }, submitMessage([ONE_FILE]));
    await rig.until(() => rig.running.length === 1, "the trial to start");
    assert.deepEqual(cwdsOfRunning(rig), [TESTS_DIR]);
    assert.deepEqual(infoTexts(sent).filter(text => text.includes("clients start from")), line === null ? [] : [line]);
    await rig.drain();
    await running.finished;
  });
}

test("a line the mirror gives while it syncs reaches the submitter as an info line before the clients start", async () => {
  const { rig, sent, fake, deps } = withMirror();
  fake.slowSyncLine = `syncing ${WORKTREE} to the client mirror ...`;
  rig.sample();
  const running = handleSubmit(deps, submitMessage([ONE_FILE]));
  await rig.until(() => rig.running.length === 1, "the trial to start");
  const texts = infoTexts(sent);
  assert.ok(texts.indexOf(fake.slowSyncLine) >= 0, texts.join(" | "));
  assert.ok(texts.indexOf(fake.slowSyncLine) < texts.findIndex(text => text.startsWith("clients start from snapshot")), "the start line comes before the end line");
  await rig.drain();
  await running.finished;
});

test("two source roots get one acquire each: the snapshot's root runs from it, the other (in place) where it is", async () => {
  const { rig, sent, deps } = withMirror();
  const folder = mkdtempSync(join(tmpdir(), "submission-roots-"));
  try {
    const otherRoot = join(folder, "other");
    const otherTests = join(otherRoot, "tests", "minecraft");
    mkdirSync(otherTests, { recursive: true });
    writeFileSync(join(otherRoot, "bun.lock"), "lock");
    const mirror = new FakeMirror("/snapshots", root => (root === WORKTREE ? { kind: "snapshot" } : { kind: "in-place", reason: "no space left", fallback: true }));
    rig.sample();
    const running = handleSubmit({ ...deps, mirror: asMirror(mirror) }, submitMessage([ONE_FILE, ownClientScenario(folder, "other-root", otherTests)]));
    await sampleUntilRunning(rig, 2);
    assert.deepEqual(mirror.acquired.map(call => call.cwd).sort(), [otherTests, TESTS_DIR].sort());
    assert.deepEqual(new Set(cwdsOfRunning(rig)), new Set([join("/snapshots/g1", relative(WORKTREE, TESTS_DIR)), otherTests]));
    assert.ok(infoTexts(sent).includes(`clients start from /mnt/d for ${otherRoot}: no space left`));
    await rig.drain();
    await running.finished;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an acquire that throws puts that root in place with its message and loses nothing of the other root: its snapshot is used and released", async () => {
  const { rig, sent, deps } = withMirror();
  const folder = mkdtempSync(join(tmpdir(), "submission-throws-"));
  try {
    const otherRoot = join(folder, "other");
    const otherTests = join(otherRoot, "tests", "minecraft");
    mkdirSync(otherTests, { recursive: true });
    writeFileSync(join(otherRoot, "bun.lock"), "lock");
    const mirror = new FakeMirror("/snapshots", root => (root === WORKTREE ? { kind: "snapshot" } : { kind: "throws", message: "EACCES: modulesHash" }));
    rig.sample();
    const running = handleSubmit({ ...deps, mirror: asMirror(mirror) }, submitMessage([ONE_FILE, ownClientScenario(folder, "other-root", otherTests)]));
    await sampleUntilRunning(rig, 2);
    assert.deepEqual(new Set(cwdsOfRunning(rig)), new Set([join("/snapshots/g1", relative(WORKTREE, TESTS_DIR)), otherTests]));
    assert.ok(infoTexts(sent).includes(`clients start from /mnt/d for ${otherRoot}: the snapshot could not be made: EACCES: modulesHash`), infoTexts(sent).join(" | "));
    await rig.drain();
    await running.finished;
    assert.deepEqual(mirror.released, [1], "the snapshot that resolved after the other root's rejection is released");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the hold is given back after the batch is done, after a cancel and after the scheduler threw", async () => {
  const done = withMirror();
  done.rig.sample();
  const finished = handleSubmit(done.deps, submitMessage([ONE_FILE]));
  await done.rig.until(() => done.rig.running.length === 1, "the trial to start");
  assert.deepEqual(done.fake.released, [], "held while the trial runs");
  await done.rig.drain();
  await finished.finished;
  assert.deepEqual(done.fake.released, [1], "released once after done");

  const cancelled = withMirror();
  cancelled.rig.sample();
  const left = handleSubmit(cancelled.deps, submitMessage([ONE_FILE]));
  await cancelled.rig.until(() => cancelled.rig.running.length === 1, "the trial to start");
  left.connectionClosed();
  cancelled.rig.running[0]!.finish("cancelled");
  await left.finished;
  assert.deepEqual(cancelled.fake.released, [1], "released after a cancel");

  const thrown = withMirror();
  thrown.rig.scheduler.submit = () => { throw new Error("scheduler refused"); };
  const failed = handleSubmit(thrown.deps, submitMessage([ONE_FILE]));
  await failed.finished;
  assert.ok(thrown.sent.some(message => message.type === "error" && message.text.includes("scheduler refused")));
  assert.deepEqual(thrown.fake.released, [1], "released after a thrown submission");
});

test("two submissions of one root run on two snapshots: their client tuples differ, so a client booted for g1 is never handed to a g2 trial", async () => {
  const { rig, deps } = withMirror();
  rig.sample();
  const first = handleSubmit(deps, submitMessage([ONE_FILE]));
  await rig.until(() => rig.running.length === 1, "the first trial");
  const second = handleSubmit(deps, submitMessage([ONE_FILE]));
  await rig.until(() => rig.running.length === 2, "the second trial");
  const [one, two] = rig.running.map(trial => clientTupleOf(trial.input.scenario.client));
  assert.notEqual(one, two);
  assert.match(one!, /snapshots\/g1\//u);
  assert.match(two!, /snapshots\/g2\//u);
  await rig.drain();
  await Promise.all([first.finished, second.finished]);
});

/** A tree the scheduler's own `runsOurClientHost` accepts: a root with `bun.lock`, our host file and the protocol stamp. */
function writeSnapshotTree(dir: string): void {
  mkdirSync(join(dir, "tests", "minecraft"), { recursive: true });
  writeFileSync(join(dir, "bun.lock"), "lock");
  writeFileSync(join(dir, "tests", "minecraft", "client-host.ts"), "export {};");
  writeFileSync(join(dir, "tests", "minecraft", "client-boot-marker.ts"), `export const CLIENT_HOST_PROTOCOL = ${CLIENT_HOST_PROTOCOL};\n`);
}

test("a lane trial's client is the one booted ahead: the shifted copy and the entry carry the same snapshot cwd", { timeout: 30_000 }, async () => {
  const clients = new ScriptedClients();
  const rig = new SchedulerRig({}, { clients });
  const folder = mkdtempSync(join(tmpdir(), "submission-ahead-"));
  try {
    writeSnapshotTree(join(folder, "g1"));
    const probe: ScenarioServer = {
      id: "probe", kind: "shared", gamePort: 25_400, heapMb: 3_072, javaPid: () => null, stop: async () => {},
      command: async command => freshGameruleReply(command),
    };
    const mirror = new FakeMirror(folder);
    const running = handleSubmit({ scheduler: rig.scheduler, defaults: new GameruleDefaultsCache(async () => probe), config: rig.config, send: () => {}, mirror: asMirror(mirror) }, submitMessage([ONE_FILE]));
    await sampleUntilRunning(rig, 1);
    assert.equal(clients.spawned[0]!.spec.cwd, join(folder, "g1", relative(WORKTREE, TESTS_DIR)), "booted from the snapshot");
    assert.equal(clientTupleOf(rig.running[0]!.input.scenario.client), clientTupleOf(clients.spawned[0]!.spec), "what the trial runs (the shifted lifted scenario) has the booted client's tuple");
    assert.equal(rig.running[0]!.clients[0], clients.spawned[0]!.ahead, "the trial took the booted client");
    await rig.drain();
    await running.finished;
  } finally {
    rig.scheduler.cancelAll("test over");
    await clients.stopAll();
    rmSync(folder, { recursive: true, force: true });
  }
});

for (const { name, waits, released } of [
  { name: "the sync gives up", waits: "cancelled-in-place", released: [] },
  { name: "the sync finishes as the submitter leaves, and its snapshot is released", waits: "snapshot-anyway", released: [1] },
] as const) {
  test(`cancel during the sync, ${name}: the signal reaches acquire, no trial is queued, done is sent, no fallback line`, async () => {
    const { rig, sent, fake, deps } = withMirror();
    fake.waits = waits;
    rig.sample();
    const running = handleSubmit(deps, submitMessage([ONE_FILE]));
    await rig.until(() => fake.acquired.length === 1, "acquire to start");
    assert.equal(fake.acquired[0]!.signal?.aborted, false);
    running.connectionClosed();
    await running.finished;
    assert.equal(fake.acquired[0]!.signal?.aborted, true);
    assert.equal(rig.scheduler.queuedCount + rig.scheduler.runningCount, 0, "no trial was queued");
    assert.equal(sent.at(-1)?.type, "done");
    assert.deepEqual(infoTexts(sent).filter(text => text.includes("clients start from /mnt/d")), [], "a submitter who left needs no fallback line");
    assert.deepEqual(fake.released, released);
  });
}
