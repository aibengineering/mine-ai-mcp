/** Per-run terminal records: a participant's registration, its acknowledgement check and a published rejection. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";

export type TerminalIo = Pick<typeof fs, "openSync" | "writeFileSync" | "fsyncSync" | "closeSync" | "linkSync" | "unlinkSync" | "readFileSync" | "existsSync">;
interface Identity { readonly artifacts: string; readonly scenario: string }
interface Request { readonly token: string; readonly requestDigest: string }

const requestName = "trial-terminal-request.json", ackName = "trial-terminal-ack.json";
const rejectionName = "trial-terminal-rejected.json", participantName = "trial-terminal-participant.json";
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Name, message, cause and aggregate members, cycle-safe; a cleanup error reads the same way. */
function describeError(error: unknown, seen = new Set<unknown>()): string {
  if (!(error instanceof Error)) return String(error);
  if (seen.has(error)) return "[cycle]";
  seen.add(error);
  const parts = [`${error.name}: ${error.message}`];
  if (error.cause !== undefined) parts.push(`cause: ${describeError(error.cause, seen)}`);
  if (error instanceof AggregateError) parts.push(`errors: [${error.errors.map(member => describeError(member, seen)).join("; ")}]`);
  return parts.join(" | ");
}

function readJson(file: string, io: TerminalIo): unknown | undefined {
  if (!io.existsSync(file)) return undefined;
  return JSON.parse(io.readFileSync(file, "utf8"));
}

function requireIdentity(record: Record<string, unknown>, identity: Identity, runDir: string): void {
  assert.equal(record.version, 1, "terminal record version");
  assert.equal(record.runDir, runDir, "terminal record run");
  assert.equal(record.scenario, identity.scenario, "terminal record scenario");
}

/** A file's exact bytes: text that is not UTF-8 throws, and the digest covers the bytes as they were written. */
function readExact(file: string, io: TerminalIo): { text: string; digest: string } | undefined {
  if (!io.existsSync(file)) return undefined;
  const bytes = io.readFileSync(file);
  return { text: strictUtf8.decode(bytes), digest: createHash("sha256").update(bytes).digest("hex") };
}

/** The published request's identity and its exact-byte digest; absent -> undefined, malformed -> throws. */
function readRequest(identity: Identity, io: TerminalIo): Request | undefined {
  const exact = readExact(path.join(identity.artifacts, requestName), io);
  if (exact === undefined) return undefined;
  const parsed = JSON.parse(exact.text) as Record<string, unknown>;
  requireIdentity(parsed, identity, path.resolve(identity.artifacts, ".."));
  assert.ok(typeof parsed.token === "string" && parsed.token.length > 0, "terminal request token");
  return { token: parsed.token, requestDigest: exact.digest };
}

/**
 * Writes complete bytes to an owned temp, then installs them with a no-replace link. Returns false when a winner
 * already holds the name; `checkWinner` then validates that winner. Every failure is kept: one is rethrown as it
 * is, several join in an AggregateError. The owned temp is removed whenever this call created it.
 */
function publishFirst(file: string, bytes: string, io: TerminalIo, checkWinner: () => void): boolean {
  const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const failures: unknown[] = [];
  const attempt = (step: () => void): void => { try { step(); } catch (error) { failures.push(error); } };
  const handle: { fd?: number } = {};
  let installed = true;
  attempt(() => { handle.fd = io.openSync(temp, "wx"); });
  const fd = handle.fd;
  if (fd !== undefined) {
    attempt(() => io.writeFileSync(fd, bytes));
    attempt(() => io.fsyncSync(fd));
    attempt(() => io.closeSync(fd));
  }
  if (failures.length === 0 && fd !== undefined) {
    try { io.linkSync(temp, file); } catch (error) {
      if (codeOf(error) !== "EEXIST") failures.push(error);
      else {
        installed = false;
        attempt(checkWinner);
      }
    }
  }
  if (fd !== undefined) attempt(() => io.unlinkSync(temp));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "terminal publication failed");
  return installed;
}

/** The participant winner must name this run and scenario at version 1; a missing winner fails. */
function checkParticipant(identity: Identity, io: TerminalIo): void {
  const record = readJson(path.join(identity.artifacts, participantName), io) as Record<string, unknown> | undefined;
  assert.ok(record !== undefined, "terminal participant winner is missing");
  requireIdentity(record, identity, path.resolve(identity.artifacts, ".."));
}

/** Records that the participant's watcher is armed; not an acknowledgement or a qualification. */
export function registerTerminalParticipant(identity: Identity, io: TerminalIo = fs): void {
  const runDir = path.resolve(identity.artifacts, "..");
  const bytes = JSON.stringify({ version: 1, runDir, scenario: identity.scenario });
  publishFirst(path.join(identity.artifacts, participantName), bytes, io, () => checkParticipant(identity, io));
}

export function hasTerminalParticipant(identity: Identity, io: TerminalIo = fs): boolean {
  if (!io.existsSync(path.join(identity.artifacts, participantName))) return false;
  checkParticipant(identity, io);
  return true;
}

/** True only when the ack names the published request's token and exact bytes; missing ack -> false. */
export function hasTerminalAcknowledgement(identity: Identity, io: TerminalIo = fs): boolean {
  const ackFile = path.join(identity.artifacts, ackName);
  if (!io.existsSync(ackFile)) return false;
  const request = readRequest(identity, io);
  assert.ok(request !== undefined, "terminal ack without a request");
  const ack = JSON.parse(io.readFileSync(ackFile, "utf8")) as Record<string, unknown>;
  requireIdentity(ack, identity, path.resolve(identity.artifacts, ".."));
  assert.equal(ack.token, request.token, "terminal ack token");
  assert.equal(ack.requestDigest, request.requestDigest, "terminal ack request digest");
  return true;
}

/** Validates the published winner against the request as it stands now, not the snapshot this publisher took. */
function checkRejection(identity: Identity, io: TerminalIo, runDir: string): void {
  const winner = readJson(path.join(identity.artifacts, rejectionName), io) as Record<string, unknown> | undefined;
  assert.ok(winner !== undefined, "terminal rejection winner is missing");
  requireIdentity(winner, identity, runDir);
  assert.equal(typeof winner.error, "string", "terminal rejection text");
  const paired = [winner.token, winner.requestDigest];
  assert.ok(paired.every(value => value === undefined) || paired.every(value => typeof value === "string"), "terminal rejection pair is partial or malformed");
  if (paired[0] === undefined) return;
  const request = readRequest(identity, io);
  assert.ok(request !== undefined, "terminal rejection pair without a request");
  assert.equal(winner.token, request.token, "terminal rejection token");
  assert.equal(winner.requestDigest, request.requestDigest, "terminal rejection request digest");
}

/** Publishes the first rejection; a pair (token, digest) appears only once a request exists. A later one validates the winner. */
export function rejectTerminalEvidence(options: Identity & { error: unknown }, io: TerminalIo = fs): void {
  const runDir = path.resolve(options.artifacts, "..");
  const request = readRequest(options, io);
  const record = { version: 1, runDir, scenario: options.scenario, error: describeError(options.error),
    ...(request === undefined ? {} : { token: request.token, requestDigest: request.requestDigest }) };
  publishFirst(path.join(options.artifacts, rejectionName), JSON.stringify(record), io, () => checkRejection(options, io, runDir));
}
