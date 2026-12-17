// P4-26 part 2 T1: which hide policies permit a protective (cover) hide for a bot that cannot heal.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "./contract.js";
import { permitsProtectiveHide } from "./permissions.js";

test("a protective hide is permitted by when_exposed and when_recovery_possible, never by never, whatever recover says", () => {
  const rows: [Partial<CombatPolicy>, boolean][] = [
    [{ hide: "never" }, false], [{ hide: "when_exposed" }, true], [{ hide: "when_recovery_possible" }, true],
    [{ hide: "when_recovery_possible", recover: "never" }, true], [{ hide: "never", recover: "when_possible" }, false],
  ];
  for (const [policy, allowed] of rows)
    assert.equal(permitsProtectiveHide({ ...DEFAULT_COMBAT_POLICY, ...policy }), allowed, JSON.stringify(policy));
});
