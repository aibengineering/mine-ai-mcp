// P4-26 shell scenes' judge: whether the first hostile-reflex response hides or not, on receipt shapes of hurt-no-food.test.ts.
// check-reads: tests/minecraft/p426*/scenarios/combat/shell-*.yaml
import test from "node:test";
import assert from "node:assert/strict";
import { qualifyShell, qualifyShellEnd, trialParams, type TrialEvent } from "./hurt-no-food-judge.ts";

/** An arm scene's params as its YAML declares them, with no shell fields: the boundary `expect` and `inventory` must cross. */
const armParams = { mode: "arm", hide_policy: "when_exposed", drain_food: 4, mobs: [{ type: "skeleton", at: [-6.5, -60, 0.5] }], target: [48, -60, 0], next_target: [8, -60, 8],
  observe_ticks: 600, successor_ticks: 680, foreground_ticks: 1100 };
const stubFrame = { world: (p: number[]) => p } as never;

test("expect and inventory parse only in a shell scene", () => {
  const schema = trialParams(stubFrame);
  assert.equal(schema.safeParse(armParams).success, true, "an arm scene without shell fields parses");
  assert.equal(schema.safeParse({ ...armParams, expect: "hide" }).success, false, "expect in an arm scene is refused");
  assert.equal(schema.safeParse({ ...armParams, inventory: [] }).success, false, "inventory in an arm scene is refused");
  const shell = { ...armParams, mode: "shell", expect: "hide", inventory: [{ item: "cobblestone", count: 16 }] };
  assert.equal(schema.safeParse(shell).success, true, "a shell scene with expect and inventory parses");
});

type Expect = "hide" | "no_hide";

/** A receipt in the shape hurt-no-food.test.ts builds: a claim, or an outcome whose evidence carries the decision's selection. */
function event(ordinal: number, kind: "claim" | "outcome", response: string, outcome: Record<string, unknown> = {}, selection: Record<string, unknown> = {}, requestId = 4) {
  return { ordinal, worldAge: ordinal, position: { x: 1, y: -60, z: 0 }, receipt: { kind, source: "hostile_reflex",
    status: { request: { requestId }, answered: [] } as unknown as TrialEvent["receipt"]["status"],
    evidence: kind === "claim" ? { response } : { outcome: { response, ...outcome }, decision: { selection } } as TrialEvent["receipt"]["evidence"] } };
}

const noRecovery = { inputs: { recoveryAvailable: false } };

test("the verdict follows the first pair's response and terminal outcome", () => {
  const hide = [event(1, "claim", "hide"), event(2, "outcome", "hide", { outcome: "hidden" }, noRecovery)];
  const evade = [event(1, "claim", "evade"), event(2, "outcome", "evade", { outcome: "safe_separation" }, noRecovery)];
  const capped = [event(1, "claim", "hide"), event(2, "outcome", "hide", { outcome: "capability_limit", error: "did not land below the shaft opening" }, noRecovery)];
  const died = [event(1, "claim", "hide"), event(2, "outcome", "hide", { outcome: "bot_died" }, noRecovery)];
  const table: [string, TrialEvent[], Expect, string][] = [
    ["a hide pair", hide, "no_hide", "red"],
    ["a hide pair", hide, "hide", "green"],
    ["an evade pair", evade, "no_hide", "green"],
    ["an evade pair", evade, "hide", "red"],
    ["a hide ending at capability_limit", capped, "hide", "green"],
    ["a hide ending at capability_limit", capped, "no_hide", "red"],
    ["a hide ending at bot_died", died, "hide", "green"],
    ["a hide ending at bot_died", died, "no_hide", "red"],
  ];
  for (const [name, rows, expect, verdict] of table) assert.equal(qualifyShell(rows, expect), verdict, `${name} with expect ${expect}`);
});

test("a pair with recovery available, or with no recovery input, is not counted", () => {
  const available = { inputs: { recoveryAvailable: true } };
  const unknown = { inputs: {} };
  for (const selection of [available, unknown]) {
    const rows = [event(1, "claim", "hide"), event(2, "outcome", "hide", { outcome: "hidden" }, selection)];
    assert.equal(qualifyShell(rows, "hide"), "not_counted");
    assert.equal(qualifyShell(rows, "no_hide"), "not_counted");
    assert.equal(qualifyShellEnd(rows), "not_counted");
  }
});

test("a pair that does not qualify as the first admission is not counted", () => {
  const second = [event(1, "claim", "hide"), event(1.5, "claim", "evade"), event(2, "outcome", "hide", { outcome: "hidden" }, noRecovery)];
  const responseMismatch = [event(1, "claim", "hide"), event(2, "outcome", "evade", { outcome: "safe_separation" }, noRecovery)];
  const requestMismatch = [event(1, "claim", "hide"), event(2, "outcome", "hide", { outcome: "hidden" }, noRecovery, 5)];
  const table: [string, TrialEvent[]][] = [
    ["a second claim before the first outcome", second],
    ["a claim whose outcome answers another response", responseMismatch],
    ["a claim whose outcome answers another request", requestMismatch],
    ["no claim", []],
    ["a claim with no outcome", [event(1, "claim", "hide")]],
  ];
  for (const [name, rows] of table) {
    assert.equal(qualifyShellEnd(rows), "not_counted", name);
    for (const expect of ["hide", "no_hide"] as const) assert.equal(qualifyShell(rows, expect), "not_counted", `${name} with expect ${expect}`);
  }
});

test("the shell end is hidden only for a counted hide that ended hidden", () => {
  const hidden = [event(1, "claim", "hide"), event(2, "outcome", "hide", { outcome: "hidden" }, noRecovery)];
  const outcomeRow = (response: string, outcome: string) => [event(1, "claim", response), event(2, "outcome", response, { outcome }, noRecovery)];
  const table: [string, TrialEvent[], string][] = [
    ["a hide ending hidden", hidden, "hidden"],
    ["a hide ending capability_limit", outcomeRow("hide", "capability_limit"), "not_hidden"],
    ["a hide ending bot_died", outcomeRow("hide", "bot_died"), "not_hidden"],
    ["a hide ending cancelled", outcomeRow("hide", "cancelled"), "not_hidden"],
    // `standing_down` is a status summary, not a hostile-reflex outcome: the row pins that any non-`hidden` word reads `not_hidden`.
    ["a hide ending standing_down", outcomeRow("hide", "standing_down"), "not_hidden"],
    ["a hide ending failed", outcomeRow("hide", "failed"), "not_hidden"],
    ["an evade pair", outcomeRow("evade", "safe_separation"), "not_hidden"],
    ["an evade pair reporting hidden", outcomeRow("evade", "hidden"), "not_hidden"],
    ["a fight pair", outcomeRow("fight", "target_died"), "not_hidden"],
  ];
  for (const [name, rows, end] of table) assert.equal(qualifyShellEnd(rows), end, name);
});
