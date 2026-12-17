import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { createFakeRuntimeChild } from "../../../src/test-support/fake-runtime-child.ts";
import { loadScenarioServerConfig } from "./config.ts";
import { daemonListens, exchange } from "./daemon-client.ts";
import { startDaemon, type Daemon, type DaemonOptions } from "./daemon.ts";
import { FakeFactory } from "./fake-servers.ts";
import { acquireDaemonOwnership, assertDaemonOwnership, type DaemonOwnership, type OwnershipPorts } from "./daemon-ownership.ts";
import { serveSocket, type SocketHandlers } from "./daemon-socket.ts";
import { settlesWithin } from "./settles-within.ts";

const handlers: SocketHandlers = { submit: () => { throw new Error("no submission"); }, status: () => "ok", requestStop: () => {}, isStopping: () => false, touch: () => {} };

function options(dir: string): DaemonOptions {
  return {
    socketPath: join(dir, "d.sock"), generationRoot: join(dir, "generations"), stateDir: join(dir, "state"),
    config: loadScenarioServerConfig({ MINE_AI_SCENARIO_WORLD_RAM: "0", MINE_AI_SCENARIO_WORLD_TEMPLATE: "0" }),
    portBlock: { first: 24_080, last: 24_119 }, log: () => {}, factory: new FakeFactory(),
    runTrial: async () => { throw new Error("no trial requested"); },
    machine: { read: async () => ({ cpuBusy: 0, memAvailableMb: 20_000, threads: 24 }) },
  };
}

async function restartWithStatus(input: DaemonOptions): Promise<void> {
  const next = await startDaemon(input);
  try {
    let status = "";
    const session = await exchange(input.socketPath, { type: "status" }, reply => { if (reply.type === "status") status = reply.text; });
    await session.closed;
    assert.equal(status, "0 running, 0 queued, servers: none");
  } finally { await next.stop(); }
}

test("a live listener protects its servers until a later restart", async () => {
  const dir = await mkdtemp("/dev/shm/ownership-live-");
  const input = options(dir);
  const listener = net.createServer(socket => socket.destroy());
  const child = spawn(process.execPath, ["-e", 'console.log("ready"); process.stdin.resume()', "--", "-jar", "server.jar"], { cwd: dir });
  const exited = once(child, "exit");
  let listening = false;
  try {
    await once(child.stdout, "data");
    await new Promise<void>((resolve, reject) => { listener.once("error", reject); listener.listen(input.socketPath, resolve); });
    listening = true;
    const pidFile = `${input.socketPath}.pids`;
    const contents = `${child.pid} ${dir}\n`;
    await writeFile(pidFile, contents);
    await assert.rejects(startDaemon(input), /another daemon already listens/u);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null, "the live daemon's server remains alive");
    assert.equal(await readFile(pidFile, "utf8"), contents);
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    listening = false;
    await restartWithStatus(input);
    const [, signal] = await exited;
    assert.equal(signal, "SIGKILL", "a later restart reaps the dead daemon's server");
    assert.equal(await readFile(pidFile, "utf8"), "");
  } finally {
    if (listening) await new Promise<void>(resolve => listener.close(() => resolve()));
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unpublished owner's actual flock refuses start before factory or listener", async () => {
  await Promise.all(Array.from({ length: 3 }, async () => {
    const dir = await mkdtemp("/dev/shm/ownership-");
    const input = options(dir);
    const holder = spawn("flock", ["-n", `${input.socketPath}.lock`, "sh", "-c", 'printf "owned\\n"; cat >/dev/null']);
    let daemon: Daemon | undefined;
    let factories = 0;
    try {
      await once(holder.stdout, "data");
      await assert.rejects(async () => {
        daemon = await startDaemon({ ...input, get factory() { factories++; return input.factory; } });
      }, /ownership|already.*daemon/u, "a held lifetime flock must refuse an unpublished competing start");
      assert.equal(factories, 0, "refusal precedes factory access");
      assert.equal(await daemonListens(input.socketPath), false);
    } finally {
      await daemon?.stop();
      const exited = once(holder, "exit");
      holder.stdin.end();
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  }));
});

test("a start paused before publication owns the lock against another start", async () => {
  const dir = await mkdtemp("/dev/shm/ownership-paused-");
  const input = options(dir);
  let checked = false;
  let daemon: Daemon | undefined;
  try {
    daemon = await startDaemon({ ...input, get factory() {
      if (!checked) {
        checked = true;
        const code = `import {startDaemon} from ${JSON.stringify(fileURLToPath(new URL("./daemon.ts", import.meta.url)))};
          import {loadScenarioServerConfig} from ${JSON.stringify(fileURLToPath(new URL("./config.ts", import.meta.url)))};
          try { const d=await startDaemon({socketPath:${JSON.stringify(input.socketPath)},stateDir:${JSON.stringify(join(dir, "other"))},config:loadScenarioServerConfig({MINE_AI_SCENARIO_WORLD_RAM:"0",MINE_AI_SCENARIO_WORLD_TEMPLATE:"0",MINE_AI_SCENARIO_MIRROR:"0"}),portBlock:{first:24080,last:24119},log:()=>{},get factory(){throw Error("competing factory accessed");}});await d.stop();process.exit(0); } catch(error) {if(error instanceof Error && error.message.startsWith("another daemon owns "))process.exit(42);console.error(error);process.exit(43);}`;
        // limit: Bun import + refused startup 114.49–119.86 ms, n=3 parallel (2026-11-27); existing 60 s cap is >500x max.
        const result = spawnSync(process.execPath, ["-e", code], { timeout: 60_000, env: { ...process.env, HOME: dir } });
        assert.equal(result.status, 42, result.stderr.toString());
      }
      return input.factory;
    } });
    assert.equal(checked, true);
  } finally { await daemon?.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("socket publication rejects absent, fabricated, wrong-path, released and dead-child ownership", async () => {
  const dir = await mkdtemp("/dev/shm/ownership-guards-");
  const path = join(dir, "d.sock");
  const guard = await acquireDaemonOwnership(path);
  const lock = await stat(`${path}.lock`);
  try {
    for (const invalid of [undefined, { release: async () => {} }]) {
      await assert.rejects(serveSocket(path, handlers, invalid as DaemonOwnership), /ownership/u);
    }
    await assert.rejects(serveSocket(join(dir, "other.sock"), handlers, guard), /ownership/u);
    assertDaemonOwnership(guard, path);
    await Promise.all([guard.release(), guard.release()]);
    await assert.rejects(serveSocket(path, handlers, guard), /ownership/u);
    assert.equal((await stat(`${path}.lock`)).ino, lock.ino, "release never deletes the lock inode");
    const next = await acquireDaemonOwnership(path);
    const socket = await serveSocket(path, handlers, next, join(dir, "generations"));
    await socket.close();
    await next.release();
  } finally { await guard.release(); await rm(dir, { recursive: true, force: true }); }
});

test("ownership startup faults clear readiness timers and child listeners", async () => {
  const dir = await mkdtemp("/dev/shm/ownership-faults-");
  try {
    const thrown = new Error("spawn failed");
    await assert.rejects(acquireDaemonOwnership(join(dir, "spawn"), { spawn: () => { throw thrown; }, after: () => () => {} }), error => error === thrown);
    for (const fault of ["error", "exit", "timeout", "ready"] as const) {
      const clock = createFakeClock({ mode: "manual" });
      const child = createFakeRuntimeChild();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const spawned = Promise.withResolvers<void>();
      stdin.once("finish", () => child.exit(0, null));
      const ports: OwnershipPorts = { after: clock.after, spawn: () => {
        spawned.resolve();
        return Object.assign(child, { stdin, stdout }) as unknown as ReturnType<OwnershipPorts["spawn"]>;
      } };
      const acquiring = acquireDaemonOwnership(join(dir, fault), ports);
      const outcome = acquiring.then(value => value, error => error as Error);
      await spawned.promise;
      if (fault === "error") EventEmitter.prototype.emit.call(child, "error", thrown);
      if (fault === "exit") child.exit(1, null);
      if (fault === "ready") stdout.write("owned\n");
      if (fault === "timeout") {
        await clock.advance(59_999, 59_999);
        assert.equal(clock.pendingTimers(), 1);
        await clock.advance(1);
      }
      const result = await outcome;
      if (fault === "ready") {
        assert.ok(!(result instanceof Error));
        child.exit(0, null);
        assert.throws(() => assertDaemonOwnership(result, join(dir, fault)), /ownership/u);
        await result.release();
      } else assert.ok(result instanceof Error);
      assert.equal(clock.pendingTimers(), 0);
      assert.equal(stdout.listenerCount("data"), 0);
      for (const event of ["error", "exit"]) assert.equal(EventEmitter.prototype.listenerCount.call(child, event), 0, `no child ${event} listener remains after ${fault}`);
      assert.equal(stdin.listenerCount("error"), 0);
      await clock.advance(60_001, 60_001);
      await child.close();
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a startup throw preserves the original error and releases ownership for the next start", async () => {
  const dir = await mkdtemp("/dev/shm/ownership-throw-");
  const input = options(dir);
  const failure = new Error("factory access failed");
  try {
    await assert.rejects(startDaemon({ ...input, get factory(): DaemonOptions["factory"] { throw failure; } }), error => error === failure);
    const blockedDir = join(dir, "blocked");
    await writeFile(blockedDir, "not a directory");
    await assert.rejects(startDaemon({ ...input, stateDir: blockedDir }), /ENOTDIR/u);
    const next = await startDaemon({ ...input, stateDir: join(dir, "next") });
    await next.stop();
    await next.stopped;
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("normal, idle and protocol completion release before both surfaces resolve, including repeated stop", async () => {
  const dir = await mkdtemp("/dev/shm/ownership-stop-");
  try {
    for (const mode of ["normal", "idle", "protocol"] as const) {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const input = options(dir);
      const daemon = await startDaemon({ ...input, config: loadScenarioServerConfig({ MINE_AI_SCENARIO_SAMPLE_EVERY_MS: "20", MINE_AI_SCENARIO_DAEMON_IDLE_MS: "100" }) });
      try {
        if (mode === "normal") await Promise.all([daemon.stop(), daemon.stop()]);
        else {
          if (mode === "protocol") {
            const session = await exchange(input.socketPath, { type: "stop" }, () => {});
            await session.closed;
          }
          await clock.advance(mode === "idle" ? 100 : 20, 20);
        }
        await daemon.stopped;
        const next = await acquireDaemonOwnership(input.socketPath);
        await next.release();
        assert.equal(await daemonListens(input.socketPath), false);
        await daemon.stop();
        assert.equal(clock.pendingGlobalTimers(), 0);
      } finally { await daemon.stop(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a disappeared parent releases the guardian's real lock through pipe EOF", async () => {
  const dir = await mkdtemp("/dev/shm/ownership-parent-");
  const path = join(dir, "d.sock");
  const code = `import {acquireDaemonOwnership} from ${JSON.stringify(fileURLToPath(new URL("./daemon-ownership.ts", import.meta.url)))}; await acquireDaemonOwnership(${JSON.stringify(path)});console.log("owned");process.stdin.resume();process.stdin.once("end",()=>process.exit(0));`;
  const parent = spawn(process.execPath, ["-e", code]);
  try {
    await once(parent.stdout, "data");
    await assert.rejects(acquireDaemonOwnership(path), /another daemon/u);
    const exited = once(parent, "exit");
    parent.stdin.end();
    await exited;
    const next = await acquireDaemonOwnership(path);
    await next.release();
  } finally { if (parent.exitCode === null) parent.kill("SIGKILL"); await rm(dir, { recursive: true, force: true }); }
});

test("shutdown errors before closure and in the final log close the listener before releasing ownership", async () => {
  for (const beforeClose of [true, false]) {
    const dir = await mkdtemp("/dev/shm/ownership-stop-error-");
    const input = options(dir);
    const failure = new Error("shutdown log failed");
    const daemon = await startDaemon({ ...input,
      mirror: { acquire: async () => { throw new Error("unused"); }, prune: async () => {}, settled: async () => { throw new Error("mirror settle failed"); } },
      log: line => { if (beforeClose ? line.startsWith("mirror prune at stop failed:") : line === "daemon stopped") throw failure; },
    });
    try {
      const results = Promise.allSettled([daemon.stop(), daemon.stopped]);
      assert.equal(await settlesWithin(results, 10_000), true, "a shutdown failure settles both stop and stopped");
      for (const result of await results) {
        assert.equal(result.status, "rejected");
        if (result.status === "rejected") assert.equal(result.reason, failure);
      }
      assert.equal(await daemonListens(input.socketPath), false, "stop rejection must close its listener before releasing ownership");
      await assert.rejects(daemon.stop(), error => error === failure);
      await restartWithStatus(input);
    } finally { await daemon.stop().catch(() => {}); await rm(dir, { recursive: true, force: true }); }
  }
});

test("a post-bind startup exception closes its listener and timer before releasing ownership", async () => {
  const dir = await mkdtemp("/dev/shm/ownership-start-error-");
  const input = options(dir);
  const failure = new Error("startup log failed");
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  try {
    await assert.rejects(startDaemon({ ...input, log: line => { if (line.startsWith("daemon listening on")) throw failure; if (line === "daemon stopped") throw new Error("rollback log failed"); } }), error => error === failure);
    assert.equal(await daemonListens(input.socketPath), false, "failed startup must close its listener before releasing ownership");
    assert.equal(clock.pendingGlobalTimers(), 0);
    await restartWithStatus(input);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
