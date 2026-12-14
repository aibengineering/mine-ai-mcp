// Publication and failure boundaries of private socket generations, using real filesystem answers.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readlink, readdir, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { acquireDaemonOwnership } from "./daemon-ownership.ts";
import { daemonListens, exchange } from "./daemon-client.ts";
import { serveSocket, type SocketHandlers } from "./daemon-socket.ts";
import { createSocketEndpoint } from "./socket-endpoint.ts";

const handlers: SocketHandlers = { submit: () => { throw new Error("no trial requested"); }, status: () => "ok", requestStop: () => {}, isStopping: () => false, touch: () => {} };

test("an injected generation root leaves HOME untouched", async () => {
  const dir = await mkdtemp("/dev/shm/endpoint-home-");
  const home = join(dir, "home");
  const root = join(dir, "generations");
  await mkdir(home);
  try {
    const code = `import { createSocketEndpoint } from ${JSON.stringify(import.meta.resolve("./socket-endpoint.ts"))};
      const endpoint = await createSocketEndpoint(${JSON.stringify(join(dir, "d.sock"))}, undefined, ${JSON.stringify(root)});
      await endpoint.dispose();`;
    // limit: whole test including child took 59–62 ms in three runs (WSL, 2026-12-03); 10 s detects a hung child.
    const child = spawnSync(process.execPath, ["-e", code], { env: { ...process.env, HOME: home }, timeout: 10_000 });
    assert.equal(child.status, 0, child.stderr.toString());
    assert.deepEqual(await readdir(home), []);
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("publication follows listen and disposal cannot traverse or delete the public alias", async () => {
  const dir = await mkdtemp("/dev/shm/endpoint-");
  const path = join(dir, "parent", "d.sock");
  const endpoint = await createSocketEndpoint(path, undefined, join(dir, "generations"));
  const server = net.createServer(socket => socket.end());
  try {
    assert.equal(existsSync(path), false);
    await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(endpoint.listenPath, done); });
    assert.equal(existsSync(path), false, "binding never publishes before listen succeeds");
    await endpoint.publish();
    assert.equal(await daemonListens(path), true);
    assert.equal(await readlink(path), endpoint.listenPath);
    assert.deepEqual(await readdir(dirname(path)), ["d.sock"], "publication leaves no staging directory");
    await rm(path);
    const foreign = join(dir, "foreign");
    await writeFile(foreign, "untouched");
    await symlink(foreign, path);
    await new Promise<void>(done => server.close(() => done()));
    await Promise.all([endpoint.dispose(), endpoint.dispose()]);
    assert.equal(existsSync(foreign), true);
    assert.equal(await readlink(path), foreign);
    assert.equal(existsSync(dirname(endpoint.listenPath)), false);
  } finally {
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    await endpoint.dispose(); await rm(dir, { recursive: true, force: true });
  }
});

test("a stale regular file is replaced, but a live competing endpoint is preserved", async () => {
  const dir = await mkdtemp("/dev/shm/endpoint-stale-");
  const path = join(dir, "d.sock");
  const guard = await acquireDaemonOwnership(path);
  try {
    await writeFile(path, "stale");
    const server = await serveSocket(path, handlers, guard, join(dir, "generations"));
    try {
      await assert.rejects(serveSocket(path, handlers, guard, join(dir, "generations")), /already listens/u);
      const replies: unknown[] = [];
      const session = await exchange(path, { type: "status" }, reply => replies.push(reply));
      await session.closed;
      assert.deepEqual(replies, [{ type: "status", text: "ok" }]);
      assert.equal(typeof await readlink(path), "string");
    } finally { await server.close(); }
  } finally { await guard.release(); await rm(dir, { recursive: true, force: true }); }
});

test("bind and publication failures close private listeners, preserve prior names and log real cleanup trouble", async () => {
  const dir = await mkdtemp("/dev/shm/endpoint-fail-");
  const path = join(dir, "d.sock");
  const guard = await acquireDaemonOwnership(path);
  try {
    await writeFile(join(dir, "leftover"), "x");
    await assert.rejects(rmdir(dir), { code: "ENOTEMPTY" });
    for (const mode of ["bind", "publish", "publish-cleanup"] as const) {
      const logs: unknown[] = [];
      let generation = "";
      let listener: net.Server | undefined;
      const listen = net.Server.prototype.listen;
      // Observe the real generation, then provoke actual EADDRINUSE or EISDIR rather than inventing OS answers.
      const patched = mock.method(net.Server.prototype, "listen", function(this: net.Server, ...args: unknown[]) {
        generation = args[0] as string;
        listener = this;
        if (mode === "bind") writeFileSync(generation, "occupied");
        if (mode === "publish-cleanup") writeFileSync(join(dirname(generation), "unexpected"), "leftover");
        return Reflect.apply(listen, this, args);
      });
      if (mode !== "bind") await mkdir(path);
      else await writeFile(path, "prior stale file");
      try {
        await assert.rejects(serveSocket(path, { ...handlers, cleanupFailed: (error: unknown) => { logs.push(error); throw new Error("logger failed"); } }, guard, join(dir, "generations")),
          error => (error as NodeJS.ErrnoException).code === (mode === "bind" ? "EADDRINUSE" : "EISDIR"));
        assert.equal(listener?.listening, false);
        assert.equal(await daemonListens(generation), false);
        assert.equal(existsSync(dirname(generation)), mode === "publish-cleanup");
        assert.equal(logs.length, mode === "publish-cleanup" ? 1 : 0);
        if (mode === "publish-cleanup") assert.equal((logs[0] as NodeJS.ErrnoException).code, "ENOTEMPTY");
        if (mode !== "bind") assert.deepEqual(await readdir(path), []);
        else assert.equal(existsSync(path), true, "bind failure preserves the previous public name");
      } finally { patched.mock.restore(); }
      await rm(path, { recursive: true });
      await rm(dirname(generation), { recursive: true, force: true });
    }
  } finally { await guard.release(); await rm(dir, { recursive: true, force: true }); }
});
