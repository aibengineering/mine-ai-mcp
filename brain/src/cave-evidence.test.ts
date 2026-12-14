// Step-local classification of collect receipts, including interrupted collections.
import assert from "node:assert/strict";
import test from "node:test";
import { createCaveEvidence } from "./cave-evidence.ts";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import { runtimeFailureSchema } from "#src/actions/action.ts";

const receipt = { mode: "inherited" as const, boldness: "steady" as const, exposure: 1, effectiveCaution: 1,
  weighed: true, notWeighed: null, brokeCave: 1, brokeOpen: 0, brokeUnknown: 0, openInReach: true,
  caveInReach: true, passedOverCave: 0, passedOverNearest: null };
function result(runs: readonly object[], status: "succeeded" | "partial" | "cancelled" = "succeeded") {
  return { status, ...(status === "succeeded" ? {} : { error: "stopped" }), collected: { requested: 2, gained: 1,
    gainedByItem: { stone: 1 }, blocksBroken: 1, brokenAt: [], caves: { ...receipt, sameNeed: null, runs } } };
}

test("receipts retain individual weights and duplicate delivery is not counted", () => {
  const evidence = createCaveEvidence(false);
  const first = result([receipt, { ...receipt, exposure: 0.52, effectiveCaution: 0.68, brokeCave: 0, brokeOpen: 1, passedOverCave: 1 }], "partial");
  evidence.record(first); evidence.record(first);
  const caves = evidence.snapshot()!;
  assert.deepEqual([caves.byChoice, caves.avoided, caves.forced, caves.expectedCount], [1, 1, 0, 2]);
  assert.ok(Math.abs(caves.expectedSum - 0.32) < 1e-10);
  evidence.record(result([{ ...receipt, mode: "numeric", boldness: undefined, caution: 0.5, exposure: 0.52, effectiveCaution: 0.26 }], "cancelled"));
  assert.ok(Math.abs(evidence.snapshot()!.expectedSum - 1.06) < 1e-10);
  const identical = createCaveEvidence(false);
  const one = result([receipt]);
  identical.record(one); identical.record(one);
  assert.deepEqual([identical.snapshot()!.byChoice, identical.snapshot()!.expectedCount, identical.snapshot()!.brokeCave], [1, 1, 1]);
  identical.record(structuredClone(one));
  assert.deepEqual([identical.snapshot()!.byChoice, identical.snapshot()!.expectedCount, identical.snapshot()!.brokeCave], [2, 2, 2]);
});

test("accepted trips are choices, forced trips and unknown breaks do not establish avoidance", () => {
  const accepted = createCaveEvidence(true);
  accepted.record(result([{ ...receipt, openInReach: false }]));
  assert.deepEqual([accepted.snapshot()!.byChoice, accepted.snapshot()!.forced], [1, 0]);
  const evidence = createCaveEvidence(false);
  evidence.record(result([{ ...receipt, openInReach: false }, { ...receipt, brokeCave: 0, brokeOpen: 1, brokeUnknown: 1, passedOverCave: 1 }]));
  assert.deepEqual([evidence.snapshot()!.byChoice, evidence.snapshot()!.avoided, evidence.snapshot()!.forced, evidence.snapshot()!.expectedCount], [0, 0, 1, 0]);
});

test("legacy and missing receipts remain absent", () => {
  const evidence = createCaveEvidence(false);
  evidence.record(undefined); evidence.record({ status: "succeeded", collected: {} });
  const current = result([]);
  const { caves, ...collected } = current.collected;
  const legacy = { ...current, collected };
  assert.equal(collectBlockResultSchema.safeParse(legacy).success, true);
  evidence.record(legacy);
  const failed = { ...legacy, status: "failed", error: "no cave receipt" };
  assert.equal(collectBlockResultSchema.safeParse(failed).success, true);
  evidence.record(failed);
  assert.equal(evidence.snapshot(), undefined);
  for (const status of ["failed", "cancelled"] as const) {
    const failure = { kind: "runtime_failure", status, error: "runtime unavailable" };
    assert.equal(runtimeFailureSchema.safeParse(failure).success, true);
    evidence.record(failure);
    assert.equal(evidence.snapshot(), undefined);
  }
  evidence.record(current);
  const { runs: _runs, ...summary } = caves;
  evidence.record({ ...current, collected: { ...collected, caves: summary } });
  assert.equal(evidence.snapshot(), undefined);
});

test("snapshots retain independent invocation receipts across resumes and mutations", () => {
  const evidence = createCaveEvidence(false);
  const risk = { curveVersion: "overworld-v1" as const, danger: 1, factor: 1, chance: 0.15, draw: 0.1, playSafe: true };
  const first = { ...receipt, exposure: 0.24, risk, passedOverNearest: { x: 1, y: 2, z: 3, distance: 4 } };
  const zero = { ...receipt, exposure: 0.98, risk: { ...risk, chance: 0.9, draw: 0.99, playSafe: false },
    brokeCave: 0, openInReach: false };
  const body = result([first, zero], "partial");
  evidence.record(body); evidence.record(body);
  evidence.record(result([{ ...receipt, mode: "numeric", boldness: undefined, caution: 0.5 }]));
  const journal = evidence.snapshot()!;
  assert.equal(journal.runs?.length, 3);
  assert.deepEqual(journal.runs?.map((run) => [run.exposure, run.risk?.draw, run.mode]),
    [[0.24, 0.1, "inherited"], [0.98, 0.99, "inherited"], [1, undefined, "numeric"]]);
  risk.draw = 0.7; first.passedOverNearest.x = 9;
  const later = evidence.snapshot()!;
  (later.runs![0]!.risk as { draw: number }).draw = 0.8;
  (later.runs![0]!.passedOverNearest as { x: number }).x = 8;
  assert.equal(journal.runs![0]!.risk!.draw, 0.1);
  assert.equal(journal.runs![0]!.passedOverNearest!.x, 1);
  assert.equal(evidence.snapshot()!.runs![0]!.risk!.draw, 0.1);
  assert.equal(journal.runs![2]!.risk, undefined);
});

test("a refused-end run is counted once, as refused", () => {
  const evidence = createCaveEvidence(false);
  evidence.record(result([{ ...receipt, refusedEnd: true, refusedCave: 2, brokeCave: 0, brokeOpen: 1, passedOverCave: 2,
    openInReach: false }]));
  const caves = evidence.snapshot()!;
  assert.deepEqual([caves.refused, caves.avoided, caves.forced, caves.byChoice], [1, 0, 0, 0]);
});

test("a run that broke a cave block before the refusal counts as forced, not refused", () => {
  const evidence = createCaveEvidence(false);
  evidence.record(result([{ ...receipt, refusedEnd: true, refusedCave: 2, brokeCave: 1, openInReach: false }], "partial"));
  const caves = evidence.snapshot()!;
  assert.deepEqual([caves.refused, caves.forced, caves.avoided], [0, 1, 0]);
});

test("a run that saw far caves but succeeded is not refused", () => {
  const evidence = createCaveEvidence(false);
  evidence.record(result([{ ...receipt, refusedCave: 3, brokeCave: 0, brokeOpen: 2, passedOverCave: 3 }]));
  const caves = evidence.snapshot()!;
  assert.deepEqual([caves.refused, caves.avoided], [0, 1]);
});

test("an old receipt without the refusal fields counts no refusals", () => {
  const evidence = createCaveEvidence(false);
  evidence.record(result([{ ...receipt, brokeCave: 0, brokeOpen: 1, passedOverCave: 1 }]));
  assert.equal(evidence.snapshot()!.refused, 0);
});
