// Real socket generations: displacement, shutdown and restart through the configured endpoint.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { link, lstat, mkdtemp, readlink, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { once } from "node:events";
import net from "node:net";
import { createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { loadScenarioServerConfig } from "./config.ts";
import { startDaemon, type Daemon } from "./daemon.ts";
import { FakeFactory } from "./fake-servers.ts";
import { acquireDaemonOwnership } from "./daemon-ownership.ts";
import { daemonListens, exchange } from "./daemon-client.ts";
import { serveSocket, type SocketHandlers, type SocketServer } from "./daemon-socket.ts";

const handlers: SocketHandlers = { submit: () => { throw new Error("no trial requested"); }, status: () => "successor", requestStop: () => {}, isStopping: () => false, touch: () => {} };

/** Reads the public protocol through a real connection, including its completion. */
async function status(path: string): Promise<string> {
  let text = "";
  const session = await exchange(path, { type: "status" }, reply => { if (reply.type === "status") text = reply.text; });
  await session.closed;
  return text;
}

/** Simulates removal of this pair's public names; hardlinks only keep old-code cleanup reachable. */
async function displacedPair(): Promise<void> {
  const dir = await mkdtemp("/dev/shm/socket-pair-");
  const path = join(dir, "d.sock");
  const oldGuard = await acquireDaemonOwnership(path);
  let old: SocketServer | undefined;
  let next: SocketServer | undefined;
  let nextGuard: Awaited<ReturnType<typeof acquireDaemonOwnership>> | undefined;
  const accepted = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let disconnected = 0;
  try {
    old = await serveSocket(path, { ...handlers, submit: () => {
      accepted.resolve(); return { finished: finished.promise, connectionClosed: () => { disconnected++; finished.resolve(); } };
    } }, oldGuard, join(dir, "generations"));
    const active = await exchange(path, { type: "submit", paths: ["/unused"], out: dir, repeat: 1, lanes: 1, lock: false, env: {} }, () => {});
    await accepted.promise;
    await link(path, join(dir, "old.sock"));
    const oldInode = (await stat(`${path}.lock`)).ino;
    await unlink(path);
    await unlink(`${path}.lock`);
    nextGuard = await acquireDaemonOwnership(path);
    assert.notEqual((await stat(`${path}.lock`)).ino, oldInode);
    next = await serveSocket(path, handlers, nextGuard, join(dir, "generations"));
    await link(path, join(dir, "next.sock"));
    assert.equal(await status(path), "successor");
    await old.close();
    await active.closed;
    await old.close();
    assert.equal(disconnected, 1, "an accepted submission ends once on repeated close");
    await oldGuard.release();
    assert.equal(await daemonListens(path), true, "replacement endpoint must survive the old daemon stop");
    assert.equal(await status(path), "successor");
  } finally {
    finished.resolve();
    await old?.close();
    await next?.close();
    await oldGuard.release();
    await nextGuard?.release();
    await rm(dir, { recursive: true, force: true });
  }
}

test("three concurrent displaced generations keep their successors reachable after old close", async () => {
  const pairs = await Promise.allSettled(Array.from({ length: 3 }, () => displacedPair()));
  for (const pair of pairs) if (pair.status === "rejected") console.error(pair.reason);
  assert.equal(pairs.filter(pair => pair.status === "fulfilled").length, 3, "all three replacement endpoints survive");
});

for (const bytes of [106, 107, 108, 117]) {
  test(`${bytes}-byte override publishes an exact alias, stops and restarts across filesystems`, async () => {
    const dir = await mkdtemp("/dev/shm/socket-length-");
    const root = await mkdtemp("/tmp/socket-length-");
    const path = join(dir, "s".repeat(bytes - Buffer.byteLength(dir) - 1));
    const guard = await acquireDaemonOwnership(path);
    let server: SocketServer | undefined;
    try {
      server = await serveSocket(path, { ...handlers, requestStop: () => { void server!.close(); } }, guard, root);
      assert.equal(Buffer.byteLength(path), bytes);
      assert.equal(existsSync(path), true);
      const generation = await readlink(path);
      assert.ok(Buffer.byteLength(generation) < 106);
      assert.notEqual((await stat(dirname(generation))).dev, (await stat(dir)).dev);
      assert.equal(await status(path), "successor");
      const session = await exchange(path, { type: "stop" }, () => {});
      await session.closed;
      await server.close();
      assert.equal(await daemonListens(path), false);
      assert.equal((await lstat(path)).isSymbolicLink(), true);
      assert.equal(existsSync(generation), false);
      server = await serveSocket(path, handlers, guard, root);
      assert.equal(await status(path), "successor");
    } finally { await server?.close(); await guard.release(); await rm(dir, { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); }
  });
}

test("real ENOTEMPTY cleanup logs once, settles both daemon surfaces, closes clients and releases ownership", async () => {
  const dir = await mkdtemp("/dev/shm/socket-cleanup-");
  const path = join(dir, "d.sock");
  const logs: string[] = [];
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const input = {
    socketPath: path, generationRoot: join(dir, "generations"), stateDir: join(dir, "state"), portBlock: { first: 22_800, last: 22_839 },
    config: loadScenarioServerConfig({}), log: (line: string) => { logs.push(line); }, factory: new FakeFactory(),
    runTrial: async (): Promise<never> => { throw new Error("no trial requested"); },
    machine: { read: async () => ({ cpuBusy: 0, memAvailableMb: 20_000, threads: 24 }) },
  };
  const daemon = await startDaemon(input);
  let generation: string | undefined;
  let client: net.Socket | undefined;
  let next: Daemon | undefined;
  try {
    generation = await readlink(path);
    await writeFile(join(dirname(generation), "unexpected"), "real leftover");
    client = net.connect(path);
    await once(client, "connect");
    let closes = 0;
    client.on("close", () => { closes++; });
    const closed = once(client, "close");
    await link(`${path}.lock`, `${path}.old.lock`);
    await unlink(path); await unlink(`${path}.lock`);
    next = await startDaemon({ ...input, stateDir: join(dir, "next") });
    await Promise.all([daemon.stop(), daemon.stopped, daemon.stop(), closed]);
    assert.equal(closes, 1);
    assert.equal(logs.filter(line => line.includes("ENOTEMPTY")).length, 1);
    assert.equal(await daemonListens(generation), false);
    const released = await acquireDaemonOwnership(`${path}.old`);
    await released.release();
    await daemon.stop();
    assert.equal(await status(path), "0 running, 0 queued, servers: none");
    await next.stop();
    await clock.advance(60_001, 60_001);
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(logs.filter(line => line.includes("ENOTEMPTY")).length, 1);
  } finally {
    client?.destroy(); await daemon.stop(); await next?.stop();
    if (generation) await rm(dirname(generation), { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});
