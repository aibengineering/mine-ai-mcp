import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { daemonCommand, daemonEnv, daemonLockPath, ensureDaemon } from "./daemon-launch.ts";
import { daemonListens, exchange } from "./daemon-client.ts";
import { monotonicNow } from "../../../src/utils/monotonic-clock.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

// A stand-in daemon: listens on --socket, exits when a client sends "stop".
const STUB_DAEMON = `import net from "node:net";
const socket = process.argv[process.argv.indexOf("--socket") + 1];
const server = net.createServer(connection => {
  connection.on("error", () => {});
  connection.on("data", data => { if (String(data).includes("stop")) { server.close(); process.exit(0); } });
});
server.listen(socket);
`;

const DEFAULT_SOCKET = join(homedir(), ".cache", "mine-ai", "scenario-control", "daemon.sock");

test("every socket's daemon lock is the socket with .lock beside it: the default socket's, and a daemon of your own's so both can run", () => {
  for (const [socket, lock] of [[DEFAULT_SOCKET, `${DEFAULT_SOCKET}.lock`], ["/tmp/mine-w4.sock", "/tmp/mine-w4.sock.lock"]] as const) {
    assert.equal(daemonLockPath(socket), lock);
  }
});

test("the daemon command enters Bun directly with only the provided socket and port", () => {
  for (const [file, socket, port, expected] of [
    ["/repo/tests/minecraft/shared/daemon.ts", "/tmp/mine-w4.sock", 25_300, ["/usr/bin/bun", "/repo/tests/minecraft/shared/daemon.ts", "--socket", "/tmp/mine-w4.sock", "--port", "25300"]],
    ["/d.ts", undefined, undefined, ["/usr/bin/bun", "/d.ts"]],
  ] as const) assert.deepEqual(daemonCommand(file, socket, port, "/usr/bin/bun"), expected);
});

test("an answering legacy daemon blocks startup; after it stops, the daemon starts in a new socket parent", async () => {
  const root = await mkdtemp("/dev/shm/mine-ai-launch-");
  const legacySocketPath = join(root, "legacy.sock");
  const socketPath = join(root, "absent", "nested", "d.sock");
  const server = createServer();
  let listening = false;
  try {
    const stub = join(root, "stub-daemon.mjs");
    writeFileSync(stub, STUB_DAEMON);
    await new Promise<void>(resolve => server.listen(legacySocketPath, resolve));
    listening = true;
    await assert.rejects(ensureDaemon({ socketPath, legacySocketPath, port: undefined, daemonFile: stub, repoRoot: root }), /legacy.*stop/iu);
    assert.equal(await daemonListens(socketPath), false);
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    listening = false;
    await ensureDaemon({ socketPath, legacySocketPath, port: undefined, daemonFile: stub, repoRoot: root });
    assert.equal(await daemonListens(socketPath), true);
    const stopping = await exchange(socketPath, { type: "stop" }, () => {});
    await stopping.closed;
    // wall bound: a stub process's exit, not server-paced; measured stop -> not listening 3-4 ms over 5 runs (WSL, 2026-11-27); 10 s is the hang detector, ~2500x that
    const deadline = monotonicNow() + 10_000;
    while (await daemonListens(socketPath)) {
      assert.ok(monotonicNow() < deadline, "the stub daemon did not stop after stop");
      // real wait: the stub is a real child process; its exit is polled through its socket state, not a fake clock
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally {
    if (await daemonListens(socketPath)) {
      const stopping = await exchange(socketPath, { type: "stop" }, () => {});
      await stopping.closed;
    }
    if (listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("the daemon starts without the first submitter's MINE_AI_* client variables, which would reach every later submitter's clients", () => {
  const env = daemonEnv({ MINE_AI_DIG_TRACE: "/tmp/t", MINE_AI_SCENARIO_EVIDENCE: "1", MINE_AI_SCENARIO_MSPT_ADMIT_MS: "30", PATH: "/bin" });
  assert.deepEqual(env, { MINE_AI_SCENARIO_MSPT_ADMIT_MS: "30", PATH: "/bin" });
});

test("two real auto-start CLI commands on one private inode publish exactly one daemon", async () => {
  const dir = await mkdtemp("/dev/shm/launch-contenders-");
  const socketPath = join(dir, "d.sock");
  const daemonFile = fileURLToPath(new URL("./daemon.ts", import.meta.url));
  const [program, ...args] = daemonCommand(daemonFile, socketPath, 24_160, process.execPath);
  const env = { ...process.env, HOME: dir, MINE_AI_SCENARIO_WORLD_TEMPLATE: "0", MINE_AI_SCENARIO_WORLD_RAM: "0", MINE_AI_SCENARIO_MIRROR: "0", MINE_AI_SCENARIO_SAMPLE_EVERY_MS: "20" };
  const children = [spawn(program!, args, { cwd: dir, env }), spawn(program!, args, { cwd: dir, env })];
  const exited = children.map(child => once(child, "exit"));
  const output = ["", ""];
  const ready = Promise.withResolvers<void>();
  children.forEach((child, i) => {
    child.stdout.on("data", data => { output[i] += String(data); if (output[i]!.includes("daemon listening on")) ready.resolve(); });
    child.stderr.resume();
  });
  try {
    await ready.promise;
    const loser = await Promise.race(exited);
    assert.equal(loser[0], 1, "the second CLI refuses ownership");
    assert.equal(output.join("").split("daemon listening on").length - 1, 1);
    const stopping = await exchange(socketPath, { type: "stop" }, () => {});
    await stopping.closed;
    assert.deepEqual((await Promise.all(exited)).map(result => result[0]).sort(), [0, 1]);
    assert.equal(await daemonListens(socketPath), false);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.all(exited);
    await rm(dir, { recursive: true, force: true });
  }
});
