/** Verify the immutable source closure, ordered residual stream and original native finalization offline. */
import assert from "node:assert/strict";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { assertResidualTerminal, type ResidualCutoff } from "./residual-terminal.ts";
import { assertResidualDependencies } from "./residual-input.ts";

const ROW_KINDS = ["start", "frame", "packet", "prediction", "message", "death", "receipt", "navigation", "call",
  "response", "call-error", "query", "answer", "runtime-ended", "cutoff"] as const;
const RUNTIME_KINDS: ReadonlySet<string> = new Set(["receipt", "navigation", "call", "response", "call-error", "query", "answer"]);
export type ResidualKind = typeof ROW_KINDS[number];
/** `live-at-cutoff`: the producer settled the trial (timeout, stall, failed goal) while the driver still ran. */
export type RuntimeBoundary = "ended" | "live-at-cutoff";
export interface ResidualRow { seq: number; kind: ResidualKind; age: number; frame: number; packet: number; epoch: number; data: any }

export const residualDigest = (text: string) => createHash("sha256").update(text).digest("hex");
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

/** Refuse malformed client observations rather than turning missing data into a valid witness. */
export function verifyInitialSnapshot(snapshot: unknown): void {
  assert.ok(snapshot && typeof snapshot === "object", "snapshot missing");
  const data = snapshot as Record<string, unknown>;
  const position = (value: unknown) => {
    assert.ok(value && typeof value === "object", "snapshot position missing");
    const point = value as Record<string, unknown>;
    for (const axis of ["x", "y", "z"]) assert.ok(typeof point[axis] === "number" && Number.isFinite(point[axis]), "snapshot position");
    return point;
  };
  assert.equal(typeof data.dimension, "string", "snapshot dimension");
  assert.ok(typeof data.health === "number" && Number.isFinite(data.health), "snapshot health");
  assert.equal(typeof data.onGround, "boolean", "snapshot grounding");
  const feet = position(data.position);
  assert.ok(Array.isArray(data.cells) && data.cells.length === 5, "snapshot cells");
  data.cells.forEach((value: unknown, i: number) => {
    assert.ok(value && typeof value === "object", "snapshot cell");
    const cell = value as Record<string, unknown>, point = position(cell.position);
    assert.equal(point.x, Math.floor(feet.x as number), "snapshot cell x");
    assert.equal(point.y, Math.floor(feet.y as number) - 3 + i, "snapshot cell y");
    assert.equal(point.z, Math.floor(feet.z as number), "snapshot cell z");
    assert.ok((cell.name === null && cell.stateId === null) ||
      (typeof cell.name === "string" && Number.isSafeInteger(cell.stateId)), "snapshot cell state");
  });
  assert.ok(Array.isArray(data.entities), "snapshot entities");
  const ids = new Set<number>();
  for (const value of data.entities) {
    assert.ok(value && typeof value === "object", "snapshot entity");
    const entity = value as Record<string, unknown>;
    assert.ok(typeof entity.id === "number" && Number.isSafeInteger(entity.id) && !ids.has(entity.id), "snapshot entity id");
    ids.add(entity.id);
    assert.ok(entity.name === null || typeof entity.name === "string", "snapshot entity name");
    position(entity.position);
  }
}

/** One frozen file: inside the captured tree, unchanged, and importing only other frozen files. */
function assertFrozenFile(root: string, name: string, files: Record<string, string>): void {
  assert.ok(!path.isAbsolute(name) && !name.split(/[\\/]/u).includes(".."), "source path escape");
  const file = path.join(root, name);
  assert.equal(realpathSync(file), file, "source symlink/escape");
  assert.ok(statSync(file).isFile(), "source is not a file");
  const text = readFileSync(file, "utf8");
  assert.equal(residualDigest(text), files[name], `source digest: ${name}`);
  if (!/\.[cm]?[jt]s$/u.test(name)) return;
  assertResidualDependencies(root, file, text, files);
}

/** Closure imports must resolve inside this captured tree; the verifier never imports a live candidate dependency. */
async function loadFrozenCondition(root: string, manifest: any) {
  assert.equal(manifest.version, 1, "manifest version");
  assert.match(manifest.sourceHead, /^[a-f0-9]{40}$/u);
  assert.ok(manifest.files && Object.hasOwn(manifest.files, manifest.conditionEntry), "condition entry is not frozen");
  for (const name of Object.keys(manifest.files)) assertFrozenFile(root, name, manifest.files);
  // Bun 1.4.2 ignores a query suffix in its module cache: evict, so the bytes just digested are the bytes that run.
  for (const name of Object.keys(manifest.files)) delete require.cache[path.join(root, name)];
  const module = await import(pathToFileURL(path.join(root, manifest.conditionEntry)).href);
  assert.equal(typeof module.judge, "function", "condition exports no judge");
  return module.judge as (rows: readonly ResidualRow[]) => unknown;
}

/** Each row continues the sequence and carries the counters its own prefix produces. */
function parseRows(raw: string): ResidualRow[] {
  assert.ok(raw.endsWith("\n"), "incomplete JSONL tail");
  let frame = 0, packet = 0, epoch = 0;
  return raw.slice(0, -1).split("\n").map((line, index) => {
    const row: ResidualRow = JSON.parse(line);
    assert.equal(row.seq, index + 1, "row sequence");
    assert.ok(Number.isSafeInteger(row.age) && row.age >= 0, "row world age");
    if (row.kind === "frame") frame++;
    if (row.kind === "packet") packet++;
    if (row.kind === "receipt" && row.data.kind === "claim") epoch++;
    assert.deepEqual([row.frame, row.packet, row.epoch], [frame, packet, epoch], "row counters");
    assert.ok(ROW_KINDS.includes(row.kind), "row kind");
    assert.equal(row.kind === "start", index === 0, "start row");
    return row;
  });
}

/** The final row seals every byte before it and says truly whether the runtime had ended. */
function verifySeal(rows: readonly ResidualRow[], raw: string): ResidualCutoff & { requestDigest: string; runtimeBoundary: RuntimeBoundary } {
  const last = rows.at(-1)!;
  assert.equal(rows.findIndex(row => row.kind === "cutoff"), rows.length - 1, "stream is not sealed by its last row");
  const end = rows.findIndex(row => row.kind === "runtime-ended");
  assert.equal(rows.findLastIndex(row => row.kind === "runtime-ended"), end, "second runtime boundary");
  assert.ok(end < 0 || !rows.slice(end + 1).some(row => RUNTIME_KINDS.has(row.kind)), "runtime event after boundary");
  assert.equal(last.data.runtimeBoundary, end < 0 ? "live-at-cutoff" : "ended", "runtime boundary differs from stream");
  const prefix = raw.slice(0, raw.lastIndexOf("\n", raw.length - 2) + 1);
  assert.equal(last.data.prefixDigest, residualDigest(prefix), "cutoff prefix digest");
  assert.deepEqual([last.data.lastAdmissibleFrame, last.data.lastAdmissiblePacket, last.data.lastAdmissibleEpoch],
    [last.frame, last.packet, last.epoch], "cutoff counters");
  const { digest, ...data } = last.data;
  assert.equal(digest, residualDigest(JSON.stringify(data)), "cutoff digest");
  return last.data;
}

/** Calls and queries are answered once and runtime rows name an answered request; a live cutoff may leave calls open. */
function verifyJoins(rows: readonly ResidualRow[], live: boolean): void {
  const calls = new Map<number, boolean>(), requestIds = new Set<number>(), queries = new Set<string>(), answered = new Set<string>();
  for (const { kind, data } of rows) {
    if (kind === "call") { assert.ok(!calls.has(data.id), "duplicate call"); calls.set(data.id, false); }
    if (kind === "response" || kind === "call-error") {
      assert.equal(calls.get(data.id), false, "response has no unique request");
      calls.set(data.id, true);
    }
    if (kind === "response") {
      const id = data.result?.requestId;
      assert.ok(Number.isSafeInteger(id) && !requestIds.has(id), "response request id");
      requestIds.add(id);
    }
    if (kind === "query") { assert.ok(!queries.has(data.id), "duplicate query"); queries.add(data.id); }
    if (kind === "answer") { assert.ok(queries.has(data.id) && !answered.has(data.id), "answer without its query"); answered.add(data.id); }
  }
  const pending = [...calls.values()].filter(done => !done).length;
  if (!live) {
    assert.equal(pending, 0, "call without response");
    assert.equal(answered.size, queries.size, "query without answer");
  }
  const named = rows.map(row => row.kind === "navigation" ? row.data.owner?.requestId
    : row.kind === "receipt" ? row.data.status.request?.requestId : null);
  const unknown = new Set(named.filter(id => id != null && !requestIds.has(id)));
  assert.ok(unknown.size <= (live ? pending : 0), "unjoined native request id");
}

/** The producer's request, ack, finalization and results describe this one run and cutoff. Returns its outcome. */
function verifyNativeFinal(runDir: string, scenario: string, cutoff: ResidualCutoff & { requestDigest: string }): string {
  const artifacts = path.join(runDir, "artifacts");
  const request = readFileSync(path.join(artifacts, "trial-terminal-request.json"), "utf8"), parsed = JSON.parse(request);
  const final = readJson(path.join(artifacts, "trial-terminal.json"));
  assert.equal(parsed.runDir, runDir, "request run directory");
  assert.equal(parsed.scenario, scenario, "request scenario");
  assert.equal(cutoff.requestDigest, residualDigest(request), "cutoff request digest");
  assertResidualTerminal(request, readJson(path.join(artifacts, "trial-terminal-ack.json")), final, cutoff);
  const result = readJson(path.join(runDir, "results.json"));
  assert.equal(result.scenario, scenario, "results scenario");
  assert.equal(result.outcome, final.outcome, "results outcome");
  assert.deepEqual(result.goal, final.goal, "results goal");
  assert.equal(result.error, undefined, "results error");
  assert.equal(result.transportFailure, undefined, "results transport failure");
  return final.outcome;
}

/** Complete evidence is independent of physical success; a complete old product red still exits zero. */
export async function verifyResidual(runDir: string, manifestFile: string) {
  runDir = path.resolve(runDir);
  const manifestRaw = readFileSync(manifestFile, "utf8"), manifest = JSON.parse(manifestRaw);
  const raw = readFileSync(path.join(runDir, "artifacts", "residual.jsonl"), "utf8");
  const rows = parseRows(raw), cutoff = verifySeal(rows, raw), live = cutoff.runtimeBoundary === "live-at-cutoff";
  verifyJoins(rows, live);
  const start = rows[0]!.data;
  assert.equal(start.version, 1, "stream version");
  verifyInitialSnapshot(start.snapshot);
  assert.equal(start.runDir, runDir, "stream run directory");
  assert.equal(start.scenario, manifest.scenario, "stream scenario");
  assert.equal(start.rate, manifest.rate, "stream rate");
  assert.ok([20, 10].includes(start.rate), "unsupported rate");
  assert.equal(start.manifestDigest, residualDigest(manifestRaw), "manifest digest");
  const outcome = verifyNativeFinal(runDir, manifest.scenario, cutoff);
  assert.ok(!live || outcome !== "pass", "passing trial sealed with a live runtime");
  const judge = await loadFrozenCondition(path.join(runDir, "artifacts", "residual-source"), manifest);
  const answer: any = await judge(structuredClone(rows));
  assert.deepEqual(Object.keys(answer).sort(), ["condition", "exercised", "success"], "condition answer keys");
  for (const value of Object.values(answer)) assert.equal(typeof value, "boolean");
  const deaths = rows.filter(row => row.kind === "death").length;
  if (answer.success) {
    assert.equal(deaths, 0, "success claimed with a death");
    assert.ok(answer.exercised && answer.condition, "success without exercise and condition");
    assert.ok(!live, "success claimed with a live runtime");
  }
  return { complete: true, runtimeBoundary: cutoff.runtimeBoundary, ...answer, deaths };
}
