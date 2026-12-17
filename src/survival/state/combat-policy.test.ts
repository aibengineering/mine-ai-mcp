/** The navigation danger line belongs to one connection and follows its live policy. */
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { DEFAULT_COMBAT_POLICY } from "../policy/combat/contract.js";
import { readCriticalHealth } from "./combat-policy.js";
import { SurvivalPolicyState } from "./survival-policy.js";

test("the critical-health reader uses contract defaults and the edited policy of only its own bot", async () => {
  const first = createFakeBot().bot;
  const second = createFakeBot().bot;
  assert.equal(readCriticalHealth(first), DEFAULT_COMBAT_POLICY.critical_health);
  const policy = new SurvivalPolicyState(first);
  await policy.edit({ operation: "set", expected_revision: policy.snapshot().revision,
    changes: { combat: { critical_health: 6 } }, lifetime: { kind: "session" }, reason: "my danger line" });
  assert.equal(readCriticalHealth(first), 6);
  assert.equal(readCriticalHealth(second), DEFAULT_COMBAT_POLICY.critical_health, "another connection must not inherit the override");
  const other = new SurvivalPolicyState(second);
  await other.edit({ operation: "set", expected_revision: other.snapshot().revision,
    changes: { combat: { critical_health: 12 } }, lifetime: { kind: "session" }, reason: "another danger line" });
  assert.equal(readCriticalHealth(second), 12);
  assert.equal(readCriticalHealth(first), 6, "registering another provider must not replace the first");
});
