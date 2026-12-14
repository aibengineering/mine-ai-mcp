/** Residual raw capture outlives driver/runtime subscriptions and seals only at the native producer cutoff. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { ScenarioContext } from "../scenario.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { observeResidualTerminal } from "./residual-terminal.ts";
import { residualDigest, verifyResidual, type ResidualKind, type RuntimeBoundary } from "./residual-verification.ts";
import { STALE_AGE_TICKS } from "../../../src/world/world-age.ts";

interface ObservationOptions { artifacts: string; scenario: string; rate: number; manifestDigest: string; signal: AbortSignal; fail(error: unknown): void }
type Terminal = ReturnType<typeof observeResidualTerminal>;

/** Capture loaded client state before any fixture action or query. */
function initialClientSnapshot(bot: Bot) {
  const feet = bot.entity.position.floored();
  const cells = Array.from({ length: 5 }, (_, i) => {
    const position = feet.offset(0, i - 3, 0), block = bot.blockAt(new Vec3(position.x, position.y, position.z));
    return { position, name: block?.name ?? null, stateId: block?.stateId ?? null };
  });
  const entities = Object.values(bot.entities).filter(entity => entity.isValid).map(entity => ({
    id: entity.id, name: entity.name ?? null, position: entity.position,
  })).sort((a, b) => a.id - b.id);
  return { dimension: bot.game.dimension, health: bot.health, onGround: bot.entity.onGround,
    position: bot.entity.position, cells, entities };
}

/** Dispose in reverse order; every disposer runs even when an earlier one throws. */
function releaseAll(disposers: (() => void)[]): void {
  const errors: unknown[] = [];
  for (const dispose of disposers.splice(0).reverse()) try { dispose(); } catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(errors, "residual cleanup failed");
}

/** Append-only ordered rows, their running counters and the byte-prefix hash the cutoff seals. */
function openResidualStream(file: string, bot: Bot, io: typeof fs) {
  io.writeFileSync(file, "", { flag: "wx" });
  const hash = createHash("sha256"), counts = { seq: 0, frame: 0, packet: 0, epoch: 0 };
  return { counts, prefixDigest: () => hash.copy().digest("hex"), append(kind: ResidualKind, data: unknown) {
    const row = { seq: ++counts.seq, kind, age: bot.time.age, frame: counts.frame, packet: counts.packet, epoch: counts.epoch, data };
    const text = JSON.stringify(row, (_key, value) => typeof value === "bigint" ? value.toString() : value) + "\n";
    io.appendFileSync(file, text);
    hash.update(text);
  } };
}

/** fsync the sealed stream, keeping the first error when closing fails too. */
function syncFile(file: string, io: typeof fs): void {
  const descriptor = io.openSync(file, "r");
  let failed: { error: unknown } | undefined;
  try { io.fsyncSync(descriptor); } catch (error) { failed = { error }; }
  try { io.closeSync(descriptor); } catch (error) { failed = failed ? { error: new AggregateError([failed.error, error], `${String(failed.error)}; residual flush cleanup failed`, { cause: failed.error }) } : { error }; }
  if (failed) throw failed.error;
}

/** One capture's lifetime: the first failure wins, and nothing seen after the ack can fail it. */
class ResidualCapture {
  readonly raw: (() => void)[] = [];
  readonly runtime: (() => void)[] = [];
  readonly coverage: (() => void)[] = [];
  readonly stream: ReturnType<typeof openResidualStream>;
  readonly options: ObservationOptions;
  terminal: Terminal | undefined;
  private failure: { error: unknown } | undefined;
  private reported = false;
  runtimeClosed = false;
  sealed = false;
  acknowledged = false;
  private closed = false;

  constructor(stream: ReturnType<typeof openResidualStream>, options: ObservationOptions) {
    this.stream = stream;
    this.options = options;
  }

  rethrow(): void { if (this.failure) throw this.failure.error; }

  check(): void {
    this.rethrow();
    this.options.signal.throwIfAborted();
    assert.equal(this.closed, false, "residual capture closed");
  }

  emit(kind: ResidualKind, data: unknown = {}): void {
    this.check();
    this.stream.append(kind, data);
  }

  /** The answer to a call that outlived the producer cutoff has no place in the sealed stream. */
  emitUnlessSealed(kind: ResidualKind, data: unknown): void { if (!this.sealed) this.emit(kind, data); }

  guard<T extends unknown[]>(operation: (...args: T) => void) {
    return (...args: T) => { if (!this.closed) try { operation(...args); } catch (error) { this.fail(error); } };
  }

  /** Gather disposal errors before publishing the first negative record or notifying its owner. */
  prepareFailure(error: unknown): { error: unknown } {
    if (this.failure) return this.failure;
    const failure = this.failure = { error };
    try { this.dispose(); } catch (cleanup) { failure.error = new AggregateError([error, cleanup]); }
    return failure;
  }

  /** The terminal's final error also retains publication failures from a reentrant raw-capture rejection. */
  terminalFailed(error: unknown): void {
    const failure = this.failure ??= { error }; failure.error = error;
    this.fail(error);
  }

  fail(error: unknown): void {
    if (this.reported || this.acknowledged) return;
    this.reported = true;
    const failure = this.prepareFailure(error);
    try { this.terminal?.reject(failure.error); } finally { this.options.fail(failure.error); }
  }

  /** The driver's last act: runtime subscriptions end here, while raw capture goes on to the cutoff. */
  endRuntime(): void {
    if (this.runtimeClosed || this.closed) return;
    this.runtimeClosed = true;
    try { this.emit("runtime-ended"); releaseAll(this.runtime); }
    catch (error) { this.fail(error); this.rethrow(); throw error; }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    releaseAll([() => releaseAll(this.raw), () => releaseAll(this.runtime)]);
  }
}

/** The raw inputs that must outlive the driver; coverage proves at the cutoff that nothing detached one. */
function listenRaw(capture: ResidualCapture, bot: Bot): void {
  const { counts } = capture.stream, seen = new WeakSet<object>();
  const listen = (emitter: any, event: string, listener: (...args: any[]) => void) => {
    emitter.on(event, listener);
    capture.raw.push(() => emitter.off(event, listener));
    capture.coverage.push(() => assert.ok(emitter.listeners(event).includes(listener), `residual listener lost: ${event}`));
  };
  const incoming = capture.guard((data: unknown, meta: { name: string }) => {
    if (data !== null && typeof data === "object") {
      if (seen.has(data)) return;
      seen.add(data);
    }
    counts.packet++;
    capture.emit("packet", { name: meta.name, value: data });
  });
  listen(bot._client, "packet", incoming);
  // Named fallback keeps the measured shared fake's native packet seam; the real protocol emits both, deduplicated by object.
  for (const name of ["block_change", "multi_block_change", "damage_event", "update_health"]) {
    listen(bot._client, name, (data: object) => incoming(data, { name }));
  }
  listen(bot, "physicsTick", capture.guard(() => {
    counts.frame++;
    capture.emit("frame", { position: bot.entity.position, onGround: bot.entity.onGround, health: bot.health });
  }));
  listen(bot, "blockUpdate", capture.guard((_old: unknown, block: any) =>
    capture.emit("prediction", block && { position: block.position, stateId: block.stateId })));
  listen(bot, "messagestr", capture.guard((message: string, kind: string) => capture.emit("message", { message, kind })));
  listen(bot, "death", capture.guard(() => capture.emit("death")));
  listen(bot, "end", capture.guard((reason: unknown) => { throw new Error(`residual transport ended: ${String(reason)}`); }));
}

/** Survival receipts and navigation events, which only exist while the driver's runtime lives. */
function listenRuntime(capture: ResidualCapture, context: ScenarioContext): void {
  if (context.onSurvivalReceipt) capture.runtime.push(context.onSurvivalReceipt(capture.guard(receipt => {
    if (receipt.kind === "claim") capture.stream.counts.epoch++;
    capture.emit("receipt", receipt);
  })));
  if (context.onNavigationEvent) capture.runtime.push(context.onNavigationEvent(
    capture.guard((event, owner) => capture.emit("navigation", { event, owner }))));
}

/** Seal at the producer's request. A driver still running is a recorded boundary, not a lost trial. */
function sealCapture(capture: ResidualCapture, bot: Bot, nativeClient: Bot["_client"], requestDigest: string) {
  capture.check();
  assert.equal(bot._client, nativeClient, "native connection replaced");
  for (const assertAttached of capture.coverage) assertAttached();
  const runtimeBoundary: RuntimeBoundary = capture.runtimeClosed ? "ended" : "live-at-cutoff";
  releaseAll(capture.runtime);
  const { counts } = capture.stream;
  const data = { requestDigest, runtimeBoundary, prefixDigest: capture.stream.prefixDigest(),
    lastAdmissibleFrame: counts.frame, lastAdmissiblePacket: counts.packet, lastAdmissibleEpoch: counts.epoch };
  const cutoff = { ...data, digest: residualDigest(JSON.stringify(data)) };
  capture.emit("cutoff", cutoff);
  capture.sealed = true;
  capture.dispose();
  return cutoff;
}

/** The ack ends the terminal's watcher and abort listener, so a later client stop is no capture failure. */
function closeOnAcknowledgement(capture: ResidualCapture, terminal: Terminal): void {
  void terminal.acknowledged.then(() => {
    try { terminal.close(); } catch { /* the terminal already reported it through capture.fail */ }
    capture.acknowledged = true;
  }, () => {});
}

/** The owner's view of the terminal: the capture's first error, never the "closed before cutoff" that follows it. */
function reportingFirstError(capture: ResidualCapture, terminal: Terminal): Terminal {
  const acknowledged = terminal.acknowledged.catch(error => { capture.rethrow(); throw error; });
  void acknowledged.catch(() => {});
  return { acknowledged, close: terminal.close, reject: terminal.reject, check() {
    capture.rethrow();
    try { terminal.check(); } catch (error) { capture.rethrow(); throw error; }
  } };
}

/** The driver's context with each action request and its answer recorded in order. */
function recordCalls(capture: ResidualCapture, context: ScenarioContext): ScenarioContext {
  let calls = 0;
  return { ...context, log: message => {
    try {
      capture.check();
      assert.equal(capture.runtimeClosed, false, "local log after runtime boundary");
      assert.equal(capture.sealed, false, "local log after cutoff");
      capture.emit("message", { message, kind: "local", source: "driver" });
      context.log?.(message);
    } catch (error) { capture.fail(error); capture.rethrow(); throw error; }
  }, call: async (action, input) => {
    capture.check();
    assert.equal(capture.runtimeClosed, false);
    const id = ++calls;
    capture.emit("call", { id, action, input });
    let result: Awaited<ReturnType<ScenarioContext["call"]>>;
    try { result = await context.call(action, input); }
    catch (error) { capture.emitUnlessSealed("call-error", { id, error: String(error) }); throw error; }
    capture.emitUnlessSealed("response", { id, result });
    return result;
  } };
}

/** Correlated server queries: the row precedes the send, an id is used once, a stale matched reply fails the capture. */
function serverQueries(capture: ResidualCapture, context: ScenarioContext) {
  const used = new Set<string>(), { bot } = context;
  return async (condition: string, id: string) => {
    try {
      capture.check();
      assert.equal(capture.runtimeClosed, false);
      assert.equal(used.has(id), false, "duplicate residual query");
      used.add(id);
      const age = bot.time.age;
      capture.emit("query", { id, condition });
      const answer = await readResumeObservation({ ...context, signal: capture.options.signal }, condition, id);
      capture.check();
      assert.ok(!answer.matched || (answer.tick >= age && answer.tick <= bot.time.age + STALE_AGE_TICKS), "stale residual query");
      capture.emit("answer", { id, answer });
      return answer;
    } catch (error) { capture.fail(error); capture.rethrow(); throw error; }
  };
}

/** No capture timer or body owner: the existing host signal bounds the rendezvous and correlated queries. */
export function observeResidual(context: ScenarioContext, options: ObservationOptions, io = fs) {
  options.signal.throwIfAborted();
  assert.ok([20, 10].includes(options.rate));
  assert.match(options.manifestDigest, /^[a-f0-9]{64}$/u);
  const bot = context.bot, nativeClient = bot._client, file = path.join(options.artifacts, "residual.jsonl");
  const capture = new ResidualCapture(openResidualStream(file, bot, io), options);
  let terminal: Terminal;
  try {
    capture.emit("start", { version: 1, runDir: path.resolve(options.artifacts, ".."), scenario: options.scenario,
      rate: options.rate, manifestDigest: options.manifestDigest, username: bot.username, entityId: bot.entity.id,
      snapshot: initialClientSnapshot(bot) });
    listenRaw(capture, bot);
    listenRuntime(capture, context);
    terminal = capture.terminal = observeResidualTerminal({ ...options, beforeReject: error => capture.prepareFailure(error).error, fail: error => capture.terminalFailed(error),
      seal: requestDigest => sealCapture(capture, bot, nativeClient, requestDigest), flush: () => syncFile(file, io) });
    closeOnAcknowledgement(capture, terminal);
  } catch (error) { capture.fail(error); capture.rethrow(); throw error; }
  return { context: recordCalls(capture, context), terminal: reportingFirstError(capture, terminal),
    check: () => capture.check(), probe: serverQueries(capture, context), runtimeEnded: () => capture.endRuntime(),
    close() { capture.terminal?.close(); capture.dispose(); } };
}

if (import.meta.main) {
  try { assert.equal(process.argv[2], "--verify"); const answer = await verifyResidual(process.argv[3]!, process.argv[4]!); console.log(JSON.stringify(answer)); }
  catch (error) { console.error(String(error)); process.exitCode = 2; }
}
