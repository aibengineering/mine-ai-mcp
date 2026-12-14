// Real client transport evidence through Mine Labs trial ownership.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { MinecraftServer, scenarioSchema, spawnClientAhead } from "mine-labs";
import { runScenarioTrial } from "../../../node_modules/mine-labs/src/trial/run.ts";
import { ClientsAhead } from "./client-ahead.ts";
import { spec } from "./pool-fixtures.ts";
import { ownPlacement, SchedulerRig } from "./scheduler-rig.ts";
import { Scheduler, type SubmissionEvent } from "./scheduler.ts";
import { exitCodeOf } from "./submit-args.ts";

/** Prove no client callbacks fired while the child's fake clock passed old deadlines. */
function assertTeardown(lines: string[]): void {
  const messages = lines.map(line => JSON.parse(line));
  const start = messages.findIndex(message => message.type === "log" && message.message === "teardown baseline");
  const end = messages.findIndex(message => message.type === "log" && message.message === "teardown complete");
  assert.ok(start >= 0 && end === start + 1, JSON.stringify(messages));
  assert.equal(messages.slice(end + 1).some(message => ["finish", "transportFailure", "log"].includes(message.type)), false);
}

/** Use the native adapter with the completion-only RCON answers of trial-terminal-evidence.test.ts. */
function completionServer(root: string): MinecraftServer {
  const server = new MinecraftServer({ version: "1.21.4", host: "127.0.0.1", worldDir: join(root, "world"), gamePort: 1,
    rconPort: 0, rconPassword: "x", worldType: "flat", structures: false, operators: [] }, "unused.jar", () => {},
  { gamePort: 0, rconPort: 0, release() {} });
  server.rcon = { command: async (command: string) => command === "time query gametime" ? "The time is 100" : "",
    executeChecked: async () => "", playerOnline: async () => true, preparePlayerMetrics: async () => {}, playerDeaths: async () => 0,
    transportFailures: 0, failureSince: () => undefined } as unknown as NonNullable<typeof server.rcon>;
  return server;
}

for (const rate of [20, 10]) for (const second of ["disconnect", "recover", "cancel"] as const) {
test(`real client loss then ${second} reaches the scheduler at ${rate} tps`, async () => {
  const root = await mkdtemp("/dev/shm/scenario-transport-scheduler-");
  const rig = new SchedulerRig();
  for (let index = 0; index < 2; index++) await rig.pool.startServer(spec({ kind: "single", key: "k" }), rig.clock).ready;
  const events: SubmissionEvent[] = [], attempts: string[] = [], reasons: (string | undefined)[] = [], closed: Promise<unknown>[] = [];
  const outcomes: string[] = [];
  const firstResult = Promise.withResolvers<void>();
  let cancelSubmission = () => {};
  const children: ReturnType<typeof spawnClientAhead>[] = [];
  const wire: string[][] = [], released: string[] = [];
  const release = rig.pool.finishTrial.bind(rig.pool);
  rig.pool.finishTrial = (...args) => { released.push(args[0]); release(...args); };
  const ahead = new ClientsAhead({ config: rig.config, log: () => {} });
  const scheduler = new Scheduler({ pool: rig.pool, config: rig.config, now: () => rig.clock, clientsAhead: ahead, log: () => {},
    runIo: { open: async () => ({ log: () => {}, close: async () => {} }), writeResult: async () => {} },
    runTrial: async input => {
      attempts.push(input.server.id);
      await mkdir(input.runDir, { recursive: true });
      const server = completionServer(root);
      const mode = second === "cancel" ? "cancel" : attempts.length === 1 ? "disconnect" : second;
      const scenario = { ...input.scenario, client: { ...input.scenario.client, env: { ...input.scenario.client.env, TEST_MODE: mode } } };
      const result = await runScenarioTrial({ ...input, scenario, server, arrangeSettleMs: 0, settle: async () => {},
        clientProvider: (client, username) => {
          assert.equal(username, input.scenario.players[0]!.name);
          const process = input.clientProvider?.(client, username);
          assert.ok(process, "scheduler provider must hand over a prebooted client");
          children.push(process);
          closed.push(process.closed);
          const lines: string[] = []; wire.push(lines);
          const takeOver = process.takeOver.bind(process);
          process.takeOver = sink => takeOver(event => {
            if (event.stream === "stdout" && event.line.startsWith("{")) {
              lines.push(event.line);
              const message = JSON.parse(event.line);
              if (second === "cancel" && message.type === "log" && message.message === "waiting for cancellation") cancelSubmission();
            }
            sink(event);
          });
          return process;
        } });
      reasons.push(result.clientTransportFailure);
      outcomes.push(result.outcome);
      firstResult.resolve();
      return result;
    } });
  const scenario = scenarioSchema.parse({ name: "transport", players: [{ name: "Fletcher" }],
    client: { command: process.execPath, args: ["test", "--timeout", "30000", "./tests/minecraft/shared/fixtures/scenario-transport-client.ts"],
      env: { TEST_MODE: "disconnect", TEST_RATE: String(rate) } }, goal: { kind: "completion" } });
  const handle = scheduler.submit({ entries: [{ name: "transport", scenario, placement: ownPlacement("k", false) }],
    repeat: 1, maxLanes: null, lock: false, hold: false, outDir: root, emit: event => events.push(event) });
  assert.equal(ahead.spawn(handle.id, scenario.client), null);
  if (second !== "cancel") assert.equal(ahead.spawn(handle.id, scenario.client), null);
  cancelSubmission = () => handle.cancel("operator request");
  try {
    scheduler.onSample({ cpuBusy: 0.2, memAvailableMb: 28_000, threads: 24 }, rig.clock);
    await firstResult.promise;
    await rig.settle();
    scheduler.onSample({ cpuBusy: 0.2, memAvailableMb: 28_000, threads: 24 }, rig.clock);
    const summary = await handle.finished;
    await Promise.all(closed);
    assert.ok(children.every(child => child.child.exitCode === 0));
    for (const lines of wire) assertTeardown(lines);
    if (second === "cancel") {
      assert.deepEqual([summary.runs, summary.cancelled, summary.passed], [1, 1, 0]);
      assert.equal(attempts.length, 1);
      assert.deepEqual(reasons, [undefined]);
      assert.deepEqual(released, attempts);
      assert.equal(wire[0]!.map(line => JSON.parse(line)).some(message => message.type === "transportFailure"), false);
      return;
    }
    assert.equal(attempts.length, 2, JSON.stringify({ reasons, events, summary }));
    assert.equal(closed.length, 2, "both children came through the scheduler's provider");
    assert.notEqual(attempts[0], attempts[1]);
    const loss = "client 'Fletcher': Minecraft connection ended: I/O loss";
    assert.deepEqual(reasons, [loss, second === "disconnect" ? loss : undefined]);
    assert.deepEqual(released, attempts);
    const first = wire[0]!.map(line => JSON.parse(line));
    assert.ok(first.some(message => message.type === "log" && message.message === `fake server advanced ${rate * 2} ticks`));
    const transport = first.findIndex(message => message.type === "transportFailure");
    assert.equal(first[transport]?.reason, "Minecraft connection ended: I/O loss");
    assert.ok(transport >= 0 && first.findIndex(message => message.type === "finish") > transport);
    assert.equal(first.filter(message => message.type === "transportFailure").length, 1);
    if (second === "disconnect") {
      assert.deepEqual([summary.runs, summary.failed, summary.infra, summary.passed], [1, 1, 1, 0]);
      assert.equal(exitCodeOf({ type: "done", ...summary } as Parameters<typeof exitCodeOf>[0]), 3);
    } else {
      assert.deepEqual([summary.runs, summary.failed, summary.passed, summary.retried], [1, 0, 1, 1]);
      assert.equal(events.find(event => event.type === "result")?.retried, loss);
      assert.equal(outcomes[1], "pass");
      assert.equal(wire[1]!.map(line => JSON.parse(line)).some(message => message.type === "transportFailure"), false);
      assert.equal(exitCodeOf({ type: "done", ...summary } as Parameters<typeof exitCodeOf>[0]), 0);
    }
  } finally {
    handle.cancel("test cleanup");
    await handle.finished;
    await Promise.all(closed);
    await rm(root, { recursive: true, force: true });
  }
});
}

for (const rate of [20, 10]) {
  const mode = "post-finish";
  test(`client ${mode} reaches the real trial at ${rate} tps`, async () => {
    const root = await mkdtemp("/dev/shm/scenario-transport-");
    const scenario = scenarioSchema.parse({ name: "transport", players: [{ name: "Fletcher" }],
      client: { command: process.execPath, args: ["test", "--timeout", "30000", "./tests/minecraft/shared/fixtures/scenario-transport-client.ts"],
        env: { TEST_MODE: mode, TEST_RATE: String(rate) } }, goal: { kind: "completion" } });
    const ahead = spawnClientAhead(scenario.client);
    const cancel = new AbortController();
    const lines: string[] = [];
    const errors: string[] = [];
    const takeover = ahead.takeOver.bind(ahead);
    ahead.takeOver = sink => takeover(event => {
      if (event.stream === "stdout" && event.line.startsWith("{")) {
        lines.push(event.line);
      }
      else errors.push(event.line);
      sink(event);
    });
    const server = completionServer(root);
    try {
      const result = await runScenarioTrial({ scenario, server, runDir: root, log: () => {}, clientProvider: () => ahead, signal: cancel.signal,
        arrangeSettleMs: 0, settle: async () => {} });
      const messages = lines.map(line => JSON.parse(line));
      assert.ok(messages.some(message => message.type === "log" && message.message === `fake server advanced ${rate * 2} ticks`), JSON.stringify({ errors, result }));
      const transport = messages.findIndex(message => message.type === "transportFailure");
      const finish = messages.findIndex(message => message.type === "finish");
      assert.equal(messages.filter(message => message.type === "transportFailure").length, 1);
      assert.equal(result.clientTransportFailure, "client 'Fletcher': Minecraft connection ended: after success");
      assert.ok(finish >= 0 && transport > finish);
      await ahead.closed;
      assert.equal(ahead.child.exitCode, 0, JSON.stringify(errors));
      assertTeardown(lines);
    } finally {
      cancel.abort("test cleanup");
      if (ahead.child.exitCode === null && ahead.child.signalCode === null) ahead.child.kill("SIGTERM");
      await ahead.closed;
      await rm(root, { recursive: true, force: true });
    }
  });
}
