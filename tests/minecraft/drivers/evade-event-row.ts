// A survival_outcome row of one evade, shaped as read_recent_events returns it (the schema parses it); shared by the evade driver tests.
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { createFakeBot } from "../../../src/test-support/fake-bot/index.ts";

export function evadeOutcomeRow(y: number, outcome: Record<string, unknown>, source = "hostile_reflex") {
  const status = { summary: "safe" as const, request: null, owner: { current: null, reserved: null, connected: true, transfer: null },
    dangers: [], response: null, decisions: [], budgets: [], answered: [], observations: { missing: [], stale: [] },
    policy: new SurvivalPolicyState(createFakeBot().bot).snapshot(), vitals: { health: 7, food: 20, air: null, inWater: false },
    runtime: { liveness: "observed_in_process" as const, observedAt: 0, physicsObservedAt: null } };
  return { eventId: 1, botId: "Actor", type: "survival_outcome", observedAt: "2026-11-17T00:00:00.000Z", summary: "evade",
    payload: { kind: "outcome", source, evidence: { outcome: { response: "evade", finalPosition: { x: 0, y, z: 0 }, ...outcome } }, status } };
}
