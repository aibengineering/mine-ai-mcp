// Combat a3 Task 1 (settlement): a `reconsidered` evade is settled for a new response. It holds the request, creates no
// failure, no recovery or handoff credit and no cover obligation, and a cancelled one stays cancelled. The legacy evade
// results keep their verdicts byte for byte. Pure: no clock, no server, so each case runs once.
import assert from "node:assert/strict";
import test from "node:test";
import type { EncounterEvidence, EvadeResponseResult, HostileResponseResult } from "./response-result.js";
import { completeResponse, describeResponse, encounterReceipt, responseContinuation, responseFailure } from "./settlement.js";

const evidence: EncounterEvidence = {
  reason: "hurt", threats: [], healthBefore: 11, healthAfter: 11,
  finalPosition: { x: 0, y: 64, z: 0 }, finalDistances: [], killedTargetIds: [],
  attacks: 0, combatStyles: [], weaponsUsed: [], shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0,
};
const evade = { ...evidence, response: "evade" as const, elapsedMs: 4_000, elapsedTicks: 80,
  startPosition: { x: 0, y: 64, z: 0 }, goalRefreshes: 2, ends: [] };
const hide = { kind: "hide" as const, reason: "cover" as const,
  threats: [{ id: 9, name: "skeleton", position: { x: 12, y: 64, z: 0 }, distance: 12 }] };
const reconsidered: EvadeResponseResult = { ...evade, result: { kind: "reconsidered", hide } };
const live = new AbortController().signal;

test("a reconsidered evade holds the living request and is no separation: no failure, no resume, no detail, the reason names the hide", () => {
  const settled = completeResponse(reconsidered, live);
  assert.equal(settled.kind, "completed");
  assert.deepEqual(responseContinuation(settled), { kind: "hold", reason:
    "[HOSTILE_SETTLED] evade ended with reconsidered at health 11: A ranged contact joined: the evade stopped for a cover hide; the next hostile decision reads it again." });
  assert.equal(responseFailure(settled), null, "nothing is remembered as answered: the next hostile tick decides again");
  const receipt = encounterReceipt(settled);
  assert.equal(receipt.outcome, "reconsidered");
  assert.equal("detail" in receipt, false, "separation detail is only for a separated evade");
  // A dead bot returns, like every other result.
  assert.equal(responseContinuation(completeResponse({ ...reconsidered, healthAfter: 0 }, live)).kind, "return");
});

test("a reconsidered evade that was cancelled stays cancelled", () => {
  const cancel = new AbortController();
  cancel.abort(new Error("a reflex took the body"));
  const settled = completeResponse(reconsidered, cancel.signal);
  assert.equal(settled.kind, "cancelled");
  assert.equal(responseFailure(settled), null);
  assert.equal(responseContinuation(settled).kind, "return");
});

test("the hide and its selection evidence are in the described physical result", () => {
  const selection = { candidate: { boundary: "evade_reconsider", selectedIds: [7] }, settled: { boundary: "evade_reconsider", selectedIds: [7] } };
  const described = describeResponse(completeResponse({ ...evade, result: { kind: "reconsidered", hide, selection } }, live)) as
    { physical: { result: unknown } };
  assert.deepEqual(described.physical.result, { kind: "reconsidered", hide, selection });
});

test("the legacy evade results keep their verdicts", () => {
  const rows: { result: EvadeResponseResult["result"]; continuation: string; failure: string | null }[] = [
    { result: { kind: "separated" }, continuation: "resume", failure: null },
    { result: { kind: "exhausted", reason: "Still following", endedBy: "clock", clockEnd: "ticks" }, continuation: "hold", failure: "flight_ran_out" },
    { result: { kind: "exhausted", reason: "Still following", endedBy: "stopped" }, continuation: "hold", failure: "exhausted" },
    { result: { kind: "failed", reason: "Cleanup failed" }, continuation: "return", failure: "failed" },
  ];
  for (const { result, continuation, failure } of rows) {
    const settled = completeResponse({ ...evade, result } as HostileResponseResult, live);
    assert.equal(responseContinuation(settled).kind, continuation, result.kind);
    assert.equal(responseFailure(settled)?.kind ?? null, failure, result.kind);
  }
});
