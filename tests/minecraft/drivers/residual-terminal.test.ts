/** The residual consumer seals real evidence before the native producer may stop its clients. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import * as fs from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { scenarioSchema } from "mine-labs";
import { createTerminalEvidence } from "../../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { createFakeBot, createFakeClock, createFakeServer } from "../../../src/test-support/fake-bot/index.ts";
import { serverPacedSignal } from "../../../src/world/server-paced.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";
import { observeResidualTerminal, assertResidualTerminal } from "./residual-terminal.ts";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const requestName = "trial-terminal-request.json", ackName = "trial-terminal-ack.json";
const cutoff = { lastAdmissibleFrame: 7, lastAdmissiblePacket: 9, lastAdmissibleEpoch: 2, digest: digest("real prefix") };
const result = { scenario: "residual", outcome: "pass" as const, elapsedMs: 0, goal: { state: "passed" as const, detail: "done" }, goalText: "done" };

/** Files are the real producer protocol; no Minecraft/OS outcome is supplied by a stand-in. */
async function fixture() {
  const root = await mkdtempDisposable("/dev/shm/residual-terminal-");
  const artifacts = path.join(root.path, "artifacts");
  mkdirSync(artifacts);
  const stop = new AbortController();
  const errors: unknown[] = [], events: string[] = [];
  const options = { artifacts, scenario: "residual", signal: stop.signal,
    seal: (_requestDigest: string) => { events.push("seal"); return cutoff; },
    flush: () => { events.push("flush"); }, fail: (error: unknown) => { errors.push(error); } };
  const request = { version: 1, token: "unique", runDir: root.path, scenario: "residual", outcome: "pass", measurementStarted: true, cancelled: false, transportFailure: null };
  return { root, artifacts, stop, errors, events, options, request,
    publish: (value: unknown = request) => writeFileSync(path.join(artifacts, requestName), JSON.stringify(value)),
    ack: () => JSON.parse(readFileSync(path.join(artifacts, ackName), "utf8")),
    [Symbol.asyncDispose]: async () => { stop.abort(); await root[Symbol.asyncDispose](); } };
}

test("native producer accepts the residual cutoff before cleanup at both rates", async () => {
    for (const rate of [20, 10]) for (const outcome of ["pass", "fail"] as const) {
      await using f = await fixture();
      const clock = createFakeClock({ mode: "mocked" });
      const server = createFakeServer(clock, { ticksPerSecond: rate, startAge: 1_000 });
      const scenario = scenarioSchema.parse({ name: "residual", client: { command: "unused", env: { MINE_AI_RAISED_STEP_TERMINAL: "1" } }, goal: { kind: "completion" } });
      const producer = createTerminalEvidence({ scenario, runDir: f.root.path, signal: f.stop.signal })!;
      producer.measurementStarted = true;
      const expectedCutoff = outcome === "pass" ? { ...cutoff, lastAdmissibleEpoch: 0 } : { ...cutoff, lastAdmissiblePacket: Number.MAX_SAFE_INTEGER };
      let closes = 0; const cleanup = new Error("successful watcher close failed");
      const io = { ...fs, watch: ((...args: Parameters<typeof fs.watch>) => {
        const watcher = fs.watch(...args), close = watcher.close.bind(watcher);
        watcher.close = () => { closes++; close(); if (outcome === "fail") throw cleanup; }; return watcher;
      }) as typeof fs.watch };
      let prefix = "before driver return";
      const consumer = observeResidualTerminal({ ...f.options, seal: requestDigest => {
        assert.equal(requestDigest, digest(readFileSync(path.join(f.artifacts, requestName), "utf8")));
        assert.equal(prefix, "packet after driver return", "only producer cutoff seals the prefix");
        f.events.push("seal"); return expectedCutoff;
      }, flush: () => { assert.equal(existsSync(path.join(f.artifacts, ackName)), false); f.events.push("flush"); } }, io);
      try {
        await clock.advance(20_000 / rate);
        assert.equal(server.gameTime, 1_020);
        assert.deepEqual(f.events, [], "a driver's return does not seal or acknowledge");
        prefix = "packet after driver return";
        await producer.cutoff({ ...result, outcome });
        await consumer.acknowledged;
        await producer.attempt(() => { f.events.push("stop"); });
        await producer.finalize({ ...result, outcome });
        const raw = readFileSync(path.join(f.artifacts, requestName), "utf8");
        const final = JSON.parse(readFileSync(path.join(f.artifacts, "trial-terminal.json"), "utf8"));
        assertResidualTerminal(raw, f.ack(), final, expectedCutoff);
        assert.deepEqual(f.events, ["seal", "flush", "stop"]);
        assert.deepEqual(f.errors, []);
        consumer.check(); // the identical request cannot seal/publish again
        assert.deepEqual(f.events, ["seal", "flush", "stop"]);
      } finally {
        if (outcome === "fail") assert.throws(() => consumer.close(), error => error === cleanup); else consumer.close();
        consumer.close(); server.stop();
      }
      assert.equal(closes, 1); assert.equal(f.errors.length, outcome === "fail" ? 1 : 0);
      assert.equal(getEventListeners(f.stop.signal, "abort").length, 0);
      await clock.advance(60_000);
      assert.equal(clock.pendingTimers(), 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
    }
});

test("defensive request identity mutations never reach seal or ack", async () => {
  for (const change of [{ version: 2 }, { token: "" }, { runDir: "/other" }, { scenario: "other" }, null]) {
    await using f = await fixture();
    const consumer = observeResidualTerminal(f.options);
    const rejected = assert.rejects(consumer.acknowledged);
    f.publish(change === null ? null : { ...f.request, ...change });
    await rejected;
    assert.deepEqual(f.events, []);
    assert.equal(existsSync(path.join(f.artifacts, ackName)), false);
    assert.equal(f.errors.length, 1);
    assert.throws(() => consumer.check());
    consumer.close(); consumer.close();
    assert.equal(getEventListeners(f.stop.signal, "abort").length, 0);
  }
});

test("invalid cutoff counters/digest and publication faults cannot acknowledge", async () => {
  for (const fault of ["negative", "fraction", "overflow", "digest", "seal", "flush", "open", "rename", "read", "write", "fsync", "close", "watch-create", "watch-error", "watch-close", "fail-sink"]) {
    await using f = await fixture();
    const invalid = fault === "negative" ? { lastAdmissibleFrame: -1 } : fault === "fraction" ? { lastAdmissiblePacket: .5 }
      : fault === "overflow" ? { lastAdmissibleEpoch: Number.MAX_SAFE_INTEGER + 1 } : fault === "digest" ? { digest: "wrong" } : {};
    if (fault === "open") mkdirSync(path.join(f.artifacts, `${ackName}.tmp`));
    const io = { ...fs };
    let closes = 0, descriptorCloses = 0, watcher: fs.FSWatcher | undefined, firstError: unknown = new Error("seal failed"), observed: unknown;
    const ackDescriptors = new Set<number>();
    io.openSync = (...args) => { const fd = fs.openSync(...args); if (String(args[0]) === path.join(f.artifacts, `${ackName}.tmp`)) ackDescriptors.add(fd); return fd; };
    const cleanup = new Error("watch cleanup failed"), sink = new Error("failure sink failed");
    io.watch = ((...args: Parameters<typeof fs.watch>) => {
      watcher = fs.watch(...args); const nativeClose = watcher.close.bind(watcher);
      watcher.close = () => { closes++; nativeClose(); if (fault === "watch-close") throw cleanup; };
      return watcher;
    }) as typeof fs.watch;
    if (fault === "watch-create") io.watch = () => fs.watch(path.join(f.artifacts, "absent"));
    io.closeSync = fd => { if (!ackDescriptors.delete(fd)) return fs.closeSync(fd); descriptorCloses++; fs.closeSync(fd); if (fault === "close") throw firstError; };
    // Real bad-descriptor errors, rather than a fabricated OS failure answer.
    if (fault === "write") { const open = io.openSync; io.openSync = (...args) => { const fd = open(...args); if (ackDescriptors.has(fd)) fs.closeSync(fd); return fd; }; }
    if (fault === "write") io.writeFileSync = (...args) => { try { fs.writeFileSync(...args); } catch (error) { firstError = error; throw error; } };
    if (fault === "fsync") io.fsyncSync = fd => { if (ackDescriptors.has(fd)) fs.closeSync(fd); try { fs.fsyncSync(fd); } catch (error) { firstError = error; throw error; } };
    if (fault === "watch-create") {
      assert.throws(() => observeResidualTerminal(f.options, io)); f.stop.abort();
      assert.equal(closes, 0); assert.equal(f.errors.length, 1); assert.equal(getEventListeners(f.stop.signal, "abort").length, 0);
      continue;
    }
    const consumer = observeResidualTerminal({ ...f.options,
      seal: () => { if (["seal", "watch-close", "fail-sink"].includes(fault)) throw firstError; return { ...cutoff, ...invalid }; },
      fail: error => { f.options.fail(error); if (fault === "fail-sink") throw sink; },
      flush: () => { if (fault === "flush") throw new Error("sink failed"); if (fault === "rename") mkdirSync(path.join(f.artifacts, ackName)); } }, io);
    const rejected = assert.rejects(consumer.acknowledged, error => {
      observed = error;
      if (fault === "watch-close" || fault === "fail-sink") assert.deepEqual((error as AggregateError).errors, [firstError, fault === "watch-close" ? cleanup : sink]);
      else if (["write", "fsync"].includes(fault)) assert.equal((error as AggregateError).errors[0], firstError);
      else if (["seal", "close", "watch-error"].includes(fault)) assert.equal(error, firstError);
      return true;
    });
    if (fault === "watch-error") watcher!.emit("error", firstError);
    else if (fault === "read") mkdirSync(path.join(f.artifacts, requestName)); else f.publish();
    await rejected;
    assert.equal(f.errors.length, 1, fault);
    if (fault !== "rename") assert.equal(existsSync(path.join(f.artifacts, ackName)), false, fault);
    assert.throws(() => consumer.check(), error => error === observed);
    consumer.close(); consumer.close(); f.stop.abort();
    assert.equal(closes, 1, fault); assert.equal(f.errors.length, 1);
    assert.equal(descriptorCloses, ["write", "fsync", "close", "rename"].includes(fault) ? 1 : 0, fault);
    assert.equal(getEventListeners(f.stop.signal, "abort").length, 0);
  }
});

test("a stopped world closes the missing-cutoff wait through its existing host budget at both rates", async () => {
  for (const rate of [20, 10]) {
    await using f = await fixture();
    const clock = createFakeClock({ mode: "manual" });
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate, startAge: 1_000 } });
    using budget = serverPacedSignal(h.bot, 3_600, { stoppedMs: DRIVER_CLOCK_STOPPED_MS, clock });
    const consumer = observeResidualTerminal({ ...f.options, signal: budget.signal });
    const rejected = assert.rejects(consumer.acknowledged, error => error === budget.signal.reason);
    h.server.stop(); await clock.advance(DRIVER_CLOCK_STOPPED_MS);
    await rejected;
    assert.equal(h.bot.time.age, 1_000); assert.equal(budget.end(), "stalled");
    f.publish(); consumer.close();
    assert.equal(existsSync(path.join(f.artifacts, ackName)), false);
    assert.equal(getEventListeners(budget.signal, "abort").length, 0);
    await clock.advance(DRIVER_CLOCK_STOPPED_MS);
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("abort and explicit close release a missing request without a late ack", async () => {
  for (const exit of ["abort", "closed", "already-aborted", "abort-seal", "abort-flush", "close-seal", "close-flush"]) {
    await using f = await fixture();
    const reason = new Error("host cancelled or stopped");
    if (exit === "already-aborted") {
      f.stop.abort(reason);
      assert.throws(() => observeResidualTerminal(f.options), error => error === reason);
      continue;
    }
    let consumer: ReturnType<typeof observeResidualTerminal>;
    const callback = (phase: string) => { f.events.push(phase); if (exit.endsWith(`-${phase}`)) { if (exit.startsWith("abort")) f.stop.abort(reason); else consumer.close(); } };
    consumer = observeResidualTerminal({ ...f.options, seal: () => { callback("seal"); return cutoff; }, flush: () => callback("flush") });
    const rejected = assert.rejects(consumer.acknowledged, exit.startsWith("abort") ? error => error === reason : /closed/u);
    if (exit.includes("-")) f.publish(); else if (exit === "abort") f.stop.abort(reason); else consumer.close();
    await rejected;
    f.publish(); consumer.close();
    assert.deepEqual(f.events, exit.endsWith("-seal") ? ["seal"] : exit.endsWith("-flush") ? ["seal", "flush"] : []);
    assert.equal(f.errors.length, 1);
    assert.equal(existsSync(path.join(f.artifacts, ackName)), false);
    assert.equal(getEventListeners(f.stop.signal, "abort").length, 0);
  }
});

test("changed duplicate and native cleanup/transport corruption fail final validation", async () => {
  await using f = await fixture();
  const consumer = observeResidualTerminal(f.options);
  f.publish(); await consumer.acknowledged;
  f.publish({ ...f.request, token: "replacement" });
  assert.throws(() => consumer.check(), /changed/u);
  assert.equal(f.errors.length, 1);
  consumer.close();
  const raw = JSON.stringify(f.request), ack = { version: 1, token: "unique", runDir: f.root.path, scenario: "residual",
    requestDigest: digest(raw), cutoffDigest: cutoff.digest, lastAdmissibleFrame: 7, lastAdmissiblePacket: 9, lastAdmissibleEpoch: 2 };
  const final = { ...ack, ack, finalized: true, qualified: true, measurementStarted: true, cancelled: false,
    transportFailure: null, errors: [], cleanupScope: "non-reused-clients", outcome: "pass" };
  assertResidualTerminal(raw, ack, final, cutoff);
  for (const bad of [{ finalized: false }, { qualified: false }, { cancelled: true }, { measurementStarted: false },
    { transportFailure: "lost" }, { errors: ["stop failed"] }, { cleanupScope: "shared" }, { token: "other" },
    { requestDigest: digest("other") }, { ack: { ...ack, lastAdmissiblePacket: 8 } }])
    assert.throws(() => assertResidualTerminal(raw, ack, { ...final, ...bad }, cutoff));
});

test("consumer setup and rejection publication failures retain local causes at both rates", async () => {
  for (const rate of [20, 10]) for (const fault of ["watch", "preexisting-ack", "negative-write", "cleanup", "local-abort"] as const) {
    await using f = await fixture();
    const clock = createFakeClock({ mode: "mocked" }), server = createFakeServer(clock, { ticksPerSecond: rate });
    const primary = new Error("original capture failure"), secondary = new Error("watcher cleanup failure");
    const local = new AbortController();
    let closes = 0;
    const io = { ...fs };
    if (fault === "watch") io.watch = () => fs.watch(path.join(f.artifacts, "absent"));
    if (fault === "preexisting-ack") writeFileSync(path.join(f.artifacts, ackName), "{}");
    if (fault === "negative-write") mkdirSync(path.join(f.artifacts, "trial-terminal-rejected.json"));
    if (fault === "cleanup" || fault === "local-abort") io.watch = ((...args: Parameters<typeof fs.watch>) => {
      const watcher = fs.watch(...args), close = watcher.close.bind(watcher); watcher.close = () => { closes++; close(); throw secondary; }; return watcher;
    }) as typeof fs.watch;
    try {
      if (["watch", "preexisting-ack"].includes(fault)) assert.throws(() => observeResidualTerminal(f.options, io));
      else {
        const consumer = observeResidualTerminal({ ...f.options, signal: fault === "local-abort" ? local.signal : f.stop.signal }, io);
        if (fault === "local-abort") local.abort(primary); else consumer.reject(primary);
        consumer.reject(new Error("later failure"));
        await assert.rejects(consumer.acknowledged, error => {
          assert.equal((error as AggregateError).errors[0], primary);
          if (fault === "cleanup" || fault === "local-abort") assert.equal((error as AggregateError).errors[1], secondary);
          else assert.match(String((error as AggregateError).errors[1]), /EISDIR/u);
          return true;
        });
        consumer.close();
        if (fault === "local-abort") {
          const scenario = scenarioSchema.parse({ name: "residual", client: { command: "unused", env: { MINE_AI_RAISED_STEP_TERMINAL: "1" } }, goal: { kind: "completion" } });
          const producer = createTerminalEvidence({ scenario, runDir: f.root.path, signal: f.stop.signal })!; producer.measurementStarted = true;
          await producer.cutoff(result);
          await assert.rejects(producer.finalize(result), /original capture failure.*watcher cleanup failure/u);
          assert.equal(f.stop.signal.aborted, false); assert.equal(closes, 1);
          f.publish(); assert.equal(existsSync(path.join(f.artifacts, ackName)), false);
          assert.equal(getEventListeners(local.signal, "abort").length, 0);
        }
      }
      if (fault !== "negative-write") assert.match(JSON.parse(readFileSync(path.join(f.artifacts, "trial-terminal-rejected.json"), "utf8")).error,
        fault === "watch" ? /ENOENT/u : fault === "preexisting-ack" ? /ack already exists/u : /original capture failure.*watcher cleanup failure/u);
      assert.equal(f.errors.length, 1); assert.equal(getEventListeners(f.stop.signal, "abort").length, 0);
      server.stop(); await clock.advance(180_000); assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
    } finally { server.stop(); }
  }
});
