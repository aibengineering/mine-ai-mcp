// The outcome line says why a hide was refused and what a hide the bot died in had built (plan 2026-12-11-l5-hurt-no-food
// Task 2, D4); a receipt recorded before them renders as it did.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SURVIVAL_POLICY } from "../policy/contract.js";
import type { Facts } from "../state/answered.js";
import type { SurvivalReceipt, SurvivalStatus } from "./contract.js";
import { formatSurvivalOutcome } from "./format.js";

const status: SurvivalStatus = {
  summary: "unknown",
  request: null,
  owner: { current: null, reserved: null, connected: true, transfer: null },
  dangers: [], response: null, decisions: [], budgets: [], answered: [],
  observations: { missing: [], stale: [] },
  policy: { revision: "revision-id", defaults: DEFAULT_SURVIVAL_POLICY, effective: DEFAULT_SURVIVAL_POLICY,
    overrides: [], encounter: null, response: null, settling: false, lastChange: "Default policy.", constraint: null },
  vitals: { health: 6, food: 4, air: null, inWater: false },
  runtime: { liveness: "observed_in_process", observedAt: 1234, physicsObservedAt: 1233 },
};

const receipt = (evidence: Facts): SurvivalReceipt => ({ kind: "outcome", source: "hostile_reflex", status, evidence });
const WHY = "no block to cap a shelter, and stone drops nothing without a pickaxe";
const inputs = (shelter?: Facts): Record<string, Facts> => ({ decision: { inputs: { policy: { fight_margin: 1.5 }, ...(shelter ? { shelter } : {}) } } });
/** The r54 receipt of a fatal hide: no `shelter` in its inputs, `hide: null`. */
const R54 = { outcome: { response: "hide", outcome: "bot_died", healthBefore: 6, healthAfter: 0, hide: null,
  error: "The bot died during this response." }, ...inputs() };
const R54_LINE = "hostile: bot died; health 6 → 0/20; The bot died during this response.";

// Each side of the one condition (`closes` false with a reason): only that row adds the reason; the r54 receipt has no `shelter`.
for (const [name, shelter, tail] of [
  ["a receipt recorded before the shell estimate (no `shelter`) renders byte for byte", undefined, ""],
  ["an unbuildable shell with its reason ends with the reason", { closes: false, why: WHY, path: "shaft" }, `; shelter: ${WHY}`],
  ["a shell that could close adds nothing, even with a reason text", { closes: true, why: WHY, path: "shaft" }, ""],
  ["an unbuildable shell with no reason adds nothing", { closes: false, why: null, path: "shaft" }, ""],
] as const) test(name, () => {
  assert.equal(formatSurvivalOutcome(receipt({ ...R54, ...inputs(shelter) })), `${R54_LINE}${tail}`);
});

test("a fatal hide's counts follow the outcome, capped or not", () => {
  const died = (hide: Facts) => formatSurvivalOutcome(receipt({ ...R54, outcome: { ...R54.outcome, hide } }));
  assert.equal(died({ kind: "failed", dug: 3, walled: 2, capped: true }), `${R54_LINE}; shelter dug 3, walled 2, capped`);
  assert.equal(died({ kind: "failed", dug: 1, walled: 0, capped: false }), `${R54_LINE}; shelter dug 1, walled 0`);
});

test("a hide that ended some other way shows no fatal counts", () => {
  const outcome = { ...R54.outcome, outcome: "capability_limit", hide: { kind: "failed", dug: 3, walled: 2, capped: false } };
  assert.doesNotMatch(formatSurvivalOutcome(receipt({ ...R54, outcome })), /shelter dug/);
});

test("the shelter's reason comes before the fatal counts", () => {
  const outcome = { ...R54.outcome, hide: { kind: "failed", dug: 0, walled: 0, capped: false } };
  assert.equal(formatSurvivalOutcome(receipt({ outcome, ...inputs({ closes: false, why: WHY }) })),
    `${R54_LINE}; shelter: ${WHY}; shelter dug 0, walled 0`);
});
