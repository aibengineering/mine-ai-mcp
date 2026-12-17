import assert from "node:assert/strict";
import test from "node:test";
import { MAX_ERROR_WAIT_MS, ModelFailures, modelRetryDelay } from "./model-wait.ts";

test("the wait doubles from the poll and stops at a minute", () => {
  const full = () => 0.999999;
  const waits = [1, 2, 3, 4, 10].map((failures) => modelRetryDelay(failures, 500, full));
  assert.deepEqual(waits.map(Math.floor), [499, 999, 1999, 3999, 60_000 - 1]);
  assert.equal(modelRetryDelay(40, 500, full) <= MAX_ERROR_WAIT_MS, true);
});

test("the random factor keeps the wait between half and all of the doubled poll", () => {
  assert.equal(modelRetryDelay(3, 1_000, () => 0), 2_000);
  assert.equal(modelRetryDelay(3, 1_000, () => 0.5), 3_000);
  assert.equal(modelRetryDelay(3, 1_000, () => 0.999999) < 4_000, true);
});

test("a poll longer than the cap still waits at most the cap", () => {
  assert.equal(modelRetryDelay(1, 120_000, () => 0.999999) <= MAX_ERROR_WAIT_MS, true);
});

test("failures in a row double the wait and are logged at the 1st, 10th and 100th; a reset starts over", () => {
  const lines: string[] = [];
  const failures = new ModelFailures((line) => lines.push(line), 500, () => 0);
  const waits = Array.from({ length: 100 }, () => failures.failed(new Error("away")));
  assert.deepEqual(waits.slice(0, 3), [250, 500, 1_000]);
  assert.equal(waits[99], MAX_ERROR_WAIT_MS / 2);
  assert.deepEqual(lines, ["model unavailable (1 times): away", "model unavailable (10 times): away", "model unavailable (100 times): away"]);
  failures.reset();
  assert.equal(failures.failed(new Error("away")), 250);
  assert.equal(lines.length, 4, "the first failure after a reset is logged again");
});
