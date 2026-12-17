/** The fatal-drop line of an escape prints its health the way the status text rounds it. */
import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationResult } from "../../navigation/index.js";
import { describeRefusedDrop } from "./describe-escape.js";

/** A stopped escape whose only drop is 34 health down, so the drop is fatal at any health under 34. */
function stoppedAt(health: number): Extract<NavigationResult, { status: "stopped" }> {
  return { status: "stopped", refusedDrop: { blocks: 37, damage: 34, landing: { x: 1, y: 26, z: 0 }, into: "ground" }, health, criticalHealth: 6 } as Extract<NavigationResult, { status: "stopped" }>;
}

test("a fatal drop prints a float32 health rounded to one decimal, as the status text does", () => {
  assert.match(describeRefusedDrop(stoppedAt(18.600000381469727)), /\(fatal: you have 18\.6\)\.$/u);
});

test("a fatal drop prints a whole health unchanged", () => {
  assert.match(describeRefusedDrop(stoppedAt(18)), /\(fatal: you have 18\)\.$/u);
});
