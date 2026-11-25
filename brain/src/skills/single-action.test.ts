// Tests of the collect_block step: what it asks of the tool, and the next step after the tool passed claimed blocks over.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** The runtime's failure when every oak_log in reach lay inside another's claim (src/actions/collect-block/contract.ts `claimsPassedOver`). */
const CLAIMS_PASSED_OVER = "[NO_REACHABLE_MATCHING_TARGETS] Every loaded oak_log block was found but none could be reached. Last routing stop: inside a place claimed by a sign (\"Tom\"); set ignore_claims: true to take them anyway, or look elsewhere";

const collectInputs = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "collect_block").map((call) => call.input);

test("after the tool passed claimed blocks over, the collect_block step with ignore_claims reaches the tool with ignore_claims: true", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.collect_block = { error: CLAIMS_PASSED_OVER };
  const refused = await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log", count: 2 }), contextFor(runtime));
  assert.equal(refused.status, "failed");
  assert.deepEqual(collectInputs(runtime)[0], { block_name: "oak_log", count: 2, max_distance: 64 }, "absent unless asked");
  assert.match(refused.status === "failed" ? refused.detail : "", /set ignore_claims: true to take them anyway/u);
  const taken = await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log", count: 2, ignore_claims: true }), contextFor(runtime));
  assert.equal(taken.status, "done");
  assert.deepEqual(collectInputs(runtime).at(-1), { block_name: "oak_log", count: 2, max_distance: 64, ignore_claims: true });
});
