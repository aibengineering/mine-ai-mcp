/** Residual evidence participates in the existing native cutoff; only the producer ends measurement. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { registerTerminalParticipant, rejectTerminalEvidence } from "../terminal-rejection.ts";

export interface ResidualCutoff {
  readonly lastAdmissibleFrame: number; readonly lastAdmissiblePacket: number; readonly lastAdmissibleEpoch: number; readonly digest: string;
}
interface TerminalOptions {
  artifacts: string; scenario: string; signal: AbortSignal;
  seal(requestDigest: string): ResidualCutoff; flush(): void; fail(error: unknown): void;
  beforeReject?(error: unknown): unknown;
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const counters = ["lastAdmissibleFrame", "lastAdmissiblePacket", "lastAdmissibleEpoch"] as const;

/** The caller owns the existing bounded host signal, raw capture and sink through this rendezvous. */
export function observeResidualTerminal(options: TerminalOptions, io = fs) {
  options.signal.throwIfAborted();
  const runDir = path.resolve(options.artifacts, ".."), requestFile = path.join(options.artifacts, "trial-terminal-request.json");
  const ackFile = path.join(options.artifacts, "trial-terminal-ack.json");
  const answer = Promise.withResolvers<void>();
  void answer.promise.catch(() => {});
  let watcher: fs.FSWatcher | undefined, accepted: string | undefined, failure: unknown, closed = false, failed = false;
  const release = () => { if (closed) return; closed = true; try { watcher?.close(); } finally { options.signal.removeEventListener("abort", aborted); } };
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true; failure = error;
    try { release(); } catch (cleanup) { failure = new AggregateError([error, cleanup], "terminal cleanup failed"); }
    try { if (options.beforeReject) failure = options.beforeReject(failure); }
    catch (cleanup) { failure = new AggregateError([failure, cleanup], "terminal owner cleanup failed"); }
    if (accepted === undefined) try { rejectTerminalEvidence({ ...options, error: failure }, io); }
    catch (publication) { failure = new AggregateError([failure, publication], "terminal rejection publication failed"); }
    try { options.fail(failure); } catch (sink) { failure = new AggregateError([failure, sink], "terminal error sink failed"); }
    answer.reject(failure);
  };
  const aborted = () => fail(options.signal.reason);
  const requireOpen = () => { if (failed) throw failure; options.signal.throwIfAborted(); assert.equal(closed, false, "terminal participant closed"); };
  const check = () => {
    if (failed) throw failure;
    if (closed) return;
    try {
      let raw: string;
      try { raw = io.readFileSync(requestFile, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      if (accepted !== undefined) { assert.equal(raw, accepted, "terminal request changed"); return; }
      options.signal.throwIfAborted();
      const request = JSON.parse(raw);
      assert.equal(request?.version, 1, "terminal version"); assert.equal(request.runDir, runDir, "terminal run");
      assert.equal(request.scenario, options.scenario, "terminal scenario"); assert.ok(typeof request.token === "string" && request.token.length > 0, "terminal token");
      const requestDigest = digest(raw), cutoff = options.seal(requestDigest);
      requireOpen();
      assert.match(cutoff.digest, /^[a-f0-9]{64}$/u, "terminal cutoff digest");
      for (const key of counters) assert.ok(Number.isSafeInteger(cutoff[key]) && cutoff[key] >= 0, `terminal ${key}`);
      options.flush();
      requireOpen();
      const ack = { version: 1, token: request.token, runDir, scenario: request.scenario, requestDigest, cutoffDigest: cutoff.digest,
        ...Object.fromEntries(counters.map(key => [key, cutoff[key]])) };
      const fd = io.openSync(`${ackFile}.tmp`, "wx");
      let publicationError: unknown;
      try { io.writeFileSync(fd, JSON.stringify(ack)); io.fsyncSync(fd); } catch (error) { publicationError = error; }
      try { io.closeSync(fd); } catch (error) { publicationError = publicationError === undefined ? error : new AggregateError([publicationError, error], "terminal ack cleanup failed"); }
      if (publicationError !== undefined) throw publicationError;
      requireOpen();
      io.renameSync(`${ackFile}.tmp`, ackFile); accepted = raw; answer.resolve();
    } catch (error) { fail(error); throw failure; }
  };
  try {
    assert.equal(io.existsSync(ackFile), false, "terminal ack already exists");
    watcher = io.watch(options.artifacts, (_event, name) => { if (name === path.basename(requestFile)) try { check(); } catch { /* failure is retained and reported through the owner */ } });
    watcher.on("error", fail); options.signal.addEventListener("abort", aborted, { once: true });
    registerTerminalParticipant(options, io); check();
  } catch (error) { fail(error); throw failure; }
  return { acknowledged: answer.promise, check, reject: fail,
    close() { if (closed) return; if (accepted === undefined) fail(new Error("terminal participant closed before cutoff"));
      else try { release(); } catch (error) { fail(error); throw failure; } } };
}

/** Offline validation follows native client stop; a product red may still have complete evidence. */
export function assertResidualTerminal(raw: string, ack: Record<string, unknown>, final: Record<string, unknown>, cutoff: ResidualCutoff): void {
  const request = JSON.parse(raw);
  assert.equal(request.measurementStarted, true); assert.equal(request.cancelled, false); assert.equal(request.transportFailure, null);
  assert.ok(["pass", "fail", "timeout"].includes(request.outcome));
  for (const key of ["version", "token", "runDir", "scenario"]) { assert.equal(ack[key], request[key]); assert.equal(final[key], request[key]); }
  assert.equal(ack.requestDigest, digest(raw)); assert.equal(final.requestDigest, digest(raw));
  assert.equal(ack.cutoffDigest, cutoff.digest); for (const key of counters) assert.equal(ack[key], cutoff[key]);
  assert.deepEqual(final.ack, ack); assert.equal(final.finalized, true); assert.equal(final.qualified, true);
  assert.equal(final.measurementStarted, true); assert.equal(final.cancelled, false); assert.equal(final.transportFailure, null);
  assert.equal(final.cleanupScope, "non-reused-clients"); assert.deepEqual(final.errors, []); assert.equal(final.outcome, request.outcome);
}
