import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BRAIN_LOG_FILE, BrainLog, PREVIOUS_BRAIN_LOG_FILE } from "./brain-log.ts";

function lines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("the brain log appends numbered events; a new run keeps only the previous run's log", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-log-"));
  const path = join(dir, BRAIN_LOG_FILE);
  writeFileSync(path, "{\"seq\":1}\n");
  const log = new BrainLog(path);
  log.write({ kind: "progress", objective: "get 2 dirt", fact: "gathering 2 dirt for getting 2 dirt", asked: false }, new Date("2026-10-02T18:00:00Z"));
  log.write({ kind: "combat_stance", name: "defend_and_run", by: "model", applied: true, refused: null });
  log.write({ kind: "state", stack: [], step: null, combatStance: { name: "defend_and_run", inForce: true, refused: null } });
  const made = { gained: [{ item: "dirt", count: 5 }], used: [], doneSteps: 1, stepsTaken: 2 };
  log.write({ kind: "objective", event: "finished", text: "gather", requester: null, outcome: "partly", ended: "loop", made });
  log.write({ kind: "objective", event: "finished", text: "old", requester: null, outcome: "failed" });
  const [first, second, third, current, old] = lines(path);
  assert.deepEqual(first, { seq: 1, at: "2026-10-02T18:00:00.000Z", kind: "progress", objective: "get 2 dirt", fact: "gathering 2 dirt for getting 2 dirt", asked: false });
  assert.equal(second?.seq, 2);
  assert.equal(second?.kind, "combat_stance");
  assert.deepEqual(third?.combatStance, { name: "defend_and_run", inForce: true, refused: null });
  assert.equal(current?.outcome, "partly");
  assert.equal(current?.ended, "loop");
  assert.deepEqual(current?.made, made);
  assert.equal(old?.outcome, "failed");
  assert.equal(old?.ended, undefined);
  assert.equal(old?.made, undefined);
  assert.deepEqual(lines(join(dir, PREVIOUS_BRAIN_LOG_FILE)), [{ seq: 1 }]);
});

test("past its size cap the log starts again, the full one kept as the previous log", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-log-"));
  const log = new BrainLog(join(dir, BRAIN_LOG_FILE), 300);
  for (let index = 0; index < 5; index += 1) log.write({ kind: "state", stack: [{ text: `objective ${index}`, requester: null }], step: null });
  assert.ok(lines(join(dir, BRAIN_LOG_FILE)).length < 5);
  assert.ok(lines(join(dir, PREVIOUS_BRAIN_LOG_FILE)).length > 0);
  assert.equal(lines(join(dir, BRAIN_LOG_FILE)).at(-1)?.seq, 5);
});

