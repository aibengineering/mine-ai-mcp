/** Defensive parser/order controls use explicit data, not fabricated native game observations. */
import assert from "node:assert/strict";
import test from "node:test";
import { judge, parseContactProof, type ContactProof, type ContactRow } from "./crystal-return-contact-condition.ts";

/** A data input for the validator only; no native exposure or predicate geometry is asserted. */
function proof(): ContactProof {
  return { attempt: 1, runId: "return-1", requestId: 7,
    source: { head: "a".repeat(40), predicateHash: "b".repeat(64), packet: 4, frame: 2, age: 20 },
    feet: { x: 0.5, y: 64, z: 0.5 }, supported: true, currentContact: false,
    steps: [{ id: "step-1", from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 },
      contact: { feet: { x: 1.5, y: 64, z: 0.5 }, result: true } }],
    dragon: { id: 45, pose: { x: 8, y: 66, z: 0 }, phase: 6 }, localVeto: false };
}

test("the contact parser retains a serializable literal observation without inferring a native result", () => {
  const input = proof();
  assert.deepEqual(parseContactProof(JSON.parse(JSON.stringify(input))), input);
});

test("missing, malformed and ambiguous proof data never acquires an observation identity", () => {
  for (const value of [null, [], {}, "{}", { ...proof(), dragon: null }, { ...proof(), steps: [] }])
    assert.equal(parseContactProof(value), null);
  for (const key of Object.keys(proof())) {
    const value: Record<string, unknown> = { ...proof() }; delete value[key];
    assert.equal(parseContactProof(value), null, key);
  }
  for (const count of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(parseContactProof({ ...proof(), source: { ...proof().source, packet: count } }), null);
    assert.equal(parseContactProof({ ...proof(), attempt: count }), null);
  }
  for (const field of ["supported", "currentContact", "localVeto"])
    assert.equal(parseContactProof({ ...proof(), [field]: "false" }), null, field);
  assert.equal(parseContactProof({ ...proof(), attempt: 0 }), null);
  assert.equal(parseContactProof({ ...proof(), runId: "" }), null);
  assert.equal(parseContactProof({ ...proof(), feet: { x: NaN, y: 64, z: 0 } }), null);
  assert.equal(parseContactProof({ ...proof(), steps: [...proof().steps, ...proof().steps] }), null);
  assert.equal(parseContactProof({ ...proof(), source: { ...proof().source, predicateHash: "unknown" } }), null);
});

/** Literal protocol/parser inputs, not evidence that a native dragon ever occupied these poses. */
function witness(veto: boolean): ContactRow[] {
  const rows: ContactRow[] = []; let packet = 0, frame = 0;
  const add = (kind: string, data: any) => { if (kind === "packet") packet++; if (kind === "frame") frame++;
    rows.push({ kind, data, packet, frame, age: 20 }); };
  const feet = { x: -3.5, y: 64, z: 0.5 }, pose = { x: 8, y: 66, z: 0 };
  const step = { id: "step-1", from: { x: -4, y: 64, z: 0 }, to: { x: -3, y: 64, z: 0 },
    contact: { feet: { x: -2.5, y: 64, z: 0.5 }, result: true } };
  add("start", { snapshot: { dimension: "the_end", health: 20, entities: [{ id: 45, name: "ender_dragon", position: pose }] } });
  add("call", { id: 1, action: "destroy_end_crystal", input: { entity_id: 50, weapon: "melee", approach: "staircase" } });
  add("packet", { name: "entity_destroy", value: { entityIds: [50] } });
  add("packet", { name: "sync_entity_position", value: { entityId: 45, ...pose, yaw: 180 } });
  add("packet", { name: "entity_metadata", value: { entityId: 45, metadata: [{ key: 16, value: 6 }] } });
  add("frame", { position: feet, health: 20, onGround: true });
  const owner = { requestId: 7, current: "destroy_end_crystal" };
  add("navigation", { event: { kind: "run_started", runId: "return-1" }, owner });
  const p = { ...proof(), feet, source: { ...proof().source, packet, frame, age: 20 }, steps: [step], localVeto: veto,
    dragon: { id: 45, pose, phase: 6, yaw: 0, phaseKey: 16 },
    observation: JSON.stringify({ clouds: [], projectiles: [], bodies: [{ id: 45, position: pose, yaw: 0, phase: 6, head: { x: 8, y: 65, z: 6.5 } }] }) };
  add("message", { source: "driver", kind: "local", message: JSON.stringify({ kind: "contact-proof", proof: p }) });
  add("navigation", { event: veto ? { kind: "route_refused", runId: "return-1", planId: null } :
    { kind: "route_committed", runId: "return-1", planId: "plan-1", plan: { steps: [step] } }, owner });
  if (!veto) add("navigation", { event: { kind: "step_started", runId: "return-1", planId: "plan-1", stepId: step.id }, owner });
  add("receipt", { source: "body", kind: "claim", status: { request: { requestId: 7 }, owner: { current: "destroy_end_crystal", reserved: null } } });
  add("receipt", { source: "body", kind: "claim", status: { request: { requestId: 7 }, owner: { current: null, reserved: null } } });
  add("response", { id: 1, result: { requestId: 7, result: { status: "failed", error: "Local contact stop", combat: {
    outcome: "stopped", crystal: { weapon: "melee", usedWeapon: "melee", approach: "staircase", phase: "returning",
      melee: { abortReason: "dragon_contact" } } } } } });
  add("query", { id: "return-ground", condition: "entity @s[nbt={OnGround:1b}]" });
  add("answer", { id: "return-ground", answer: { matched: true } });
  add("call", { id: 2, action: "navigate", input: { x: -4, y: 64, z: 0 } });
  add("receipt", { source: "body", kind: "claim", status: { request: { requestId: 8 }, owner: { current: "navigate", reserved: null } } });
  add("receipt", { source: "body", kind: "claim", status: { request: { requestId: 8 }, owner: { current: null, reserved: null } } });
  add("response", { id: 2, result: { requestId: 8, result: { status: "succeeded", navigation: {
    startDimension: "the_end", endDimension: "the_end", end: feet } } } });
  add("runtime-ended", {}); return rows;
}

test("the judge refuses contradictory outcomes, selected geometry and ownership without throwing on omissions", () => {
  for (const veto of [false, true]) {
    assert.deepEqual(judge(witness(veto)), { condition: true, exercised: true, success: veto });
    for (const kind of ["message", "packet", "frame", "navigation", "receipt", "response", "call", "runtime-ended"])
      assert.equal(judge(witness(veto).filter(row => row.kind !== kind)).success, false, kind);
    for (const kind of ["message", "packet", "frame", "navigation"])
      assert.equal(judge(witness(veto).filter(row => row.kind !== kind)).exercised, false, kind);
    for (const key of ["requestId", "packet", "frame", "age"] as const) for (const direction of [-1, 1]) {
      const rows = witness(veto), local = rows.find(row => row.kind === "message")!, value = JSON.parse(local.data.message);
      const target = key === "requestId" ? value.proof : value.proof.source; target[key] += direction;
      local.data.message = JSON.stringify(value); assert.equal(judge(rows).exercised, false, `${key}/${direction}`);
    }
    for (const fault of ["owner", "conflict", "vanished", "airborne", "unsupported", "current-contact", "run", "step-id",
      "from", "to", "death", "stop-omitted", "no-exposure", "same-phase-moved", "harmless-revision"]) {
      // Only admission has an independent committed step id/from; a pre-commit veto preserves its proposed plan.
      if (veto && ["step-id", "from"].includes(fault)) continue;
      const rows = witness(veto), local = rows.find(row => row.kind === "message")!, value = JSON.parse(local.data.message);
      if (fault === "owner") rows.find(row => row.kind === "navigation")!.data.owner.requestId = 99;
      if (fault === "conflict") rows.splice(rows.indexOf(local), 0, structuredClone(local));
      if (fault === "vanished") rows[0]!.data.snapshot.entities = [];
      if (fault === "airborne") rows.find(row => row.kind === "frame")!.data.onGround = false;
      if (fault === "unsupported") value.proof.supported = false;
      if (fault === "current-contact") value.proof.currentContact = true;
      if (fault === "run") value.proof.runId = "other";
      if (fault === "step-id") value.proof.steps[0].id = "other";
      if (fault === "from" || fault === "to") value.proof.steps[0][fault].x++;
      if (fault === "death") rows.push({ ...rows.at(-1)!, kind: "death", data: {} });
      if (fault === "stop-omitted") rows.splice(rows.indexOf(local) + 2, 0, { ...local, kind: "navigation", data: {
        owner: { requestId: 7, current: "destroy_end_crystal" }, event: { kind: "step_started", runId: "return-1", planId: "p", stepId: "step-1" } } });
      if (fault === "no-exposure") value.proof.steps[0].contact.result = false;
      if (fault === "same-phase-moved") value.proof.dragon.pose.x++;
      if (fault === "harmless-revision") { const observation = JSON.parse(value.proof.observation);
        observation.projectiles = [{ id: 9 }]; value.proof.observation = JSON.stringify(observation); }
      local.data.message = JSON.stringify(value);
      if (["death", "stop-omitted"].includes(fault)) assert.equal(judge(rows).success, false, fault);
      else assert.equal(judge(rows).exercised, fault === "harmless-revision", fault);
    }
  }
  const failures: string[] = [];
  for (const veto of [false, true]) for (const fault of ["cancelled", "missing-stop", "not-stopped", "runtime-stop",
    "missing-local-cause", "next-runtime", "next-missing", "next-unproved-refusal", "endpoint", "sample-point",
    "selected-owner", "selected-action", "selected-age", "later-commit", "null-log", "primitive-log", "missing-envelope"]) {
    const rows = witness(veto), local = rows.find(row => row.kind === "message")!, value = JSON.parse(local.data.message);
    const response = rows.find(row => row.kind === "response")!.data.result;
    const next = rows.find(row => row.kind === "response" && row.data.id === 2)!.data.result;
    if (fault === "cancelled") response.result.status = "cancelled";
    if (fault === "missing-stop") delete response.result;
    if (fault === "missing-envelope") delete rows.find(row => row.kind === "response")!.data.result;
    if (fault === "not-stopped") response.result.combat.outcome = "crystal_destroyed";
    if (fault === "runtime-stop") response.result.kind = "runtime_failure";
    if (fault === "missing-local-cause") delete response.result.combat.crystal.melee.abortReason;
    if (fault === "next-runtime") next.result = { status: "failed", kind: "runtime_failure", error: "stalled" };
    if (fault === "next-missing") delete next.result;
    if (fault === "next-unproved-refusal") next.result.status = "failed";
    if (fault === "sample-point") value.proof.steps[0].contact.feet.x -= 0.1;
    if (fault === "endpoint") {
      value.proof.steps[0].to.x = -40;
      const commit = rows.find(row => row.kind === "navigation" && row.data.event.kind === "route_committed");
      if (commit) commit.data.event.plan.steps[0].to.x = -40;
    }
    const selected = rows.find(row => row.kind === "navigation" && row.data.event.kind === (veto ? "route_refused" : "step_started"))!;
    if (fault === "selected-owner") selected.data.owner = { requestId: 8, current: "navigate" };
    if (fault === "selected-action") selected.data.owner = { requestId: 7, current: "navigate" };
    if (fault === "selected-age") rows[rows.indexOf(selected)] = { ...selected, age: 21 };
    if (fault === "later-commit" && !veto) {
      const commit = structuredClone(rows.find(row => row.kind === "navigation" && row.data.event.kind === "route_committed")!);
      commit.data.event.plan.steps[0].to.x = -40; rows.splice(rows.indexOf(selected), 0, commit);
    }
    if (fault === "null-log" || fault === "primitive-log") rows.splice(rows.indexOf(local), 0,
      { ...local, data: { ...local.data, message: fault === "null-log" ? "null" : "42" } });
    local.data.message = JSON.stringify(value);
    try {
      const actual = judge(rows), unrelated = fault.endsWith("log") || (fault === "later-commit" && veto);
      if (unrelated) assert.deepEqual(actual, { condition: true, exercised: true, success: veto });
      else if (["endpoint", "sample-point", "selected-owner", "selected-action", "selected-age", "later-commit"].includes(fault))
        assert.equal(actual.exercised, false);
      else assert.equal(actual.success, false);
    } catch (error) { failures.push(`${veto}/${fault}: ${String(error)}`); }
  }
  assert.deepEqual(failures, []);
  const refused = witness(true), nextResponse = refused.find(row => row.kind === "response" && row.data.id === 2)!;
  Object.assign(nextResponse.data.result.result, { status: "failed", error: "Route refused" });
  refused.splice(refused.indexOf(nextResponse), 0, { ...nextResponse, kind: "navigation", data: {
    event: { kind: "route_refused", runId: "next-run", planId: null }, owner: { requestId: 8, current: "navigate" } } });
  assert.equal(judge(refused).success, true, "action-owned safe refusal retains next-action credit");
  const remaining = witness(false), local = remaining.find(row => row.kind === "message")!;
  const commit = remaining.find(row => row.kind === "navigation" && row.data.event.kind === "route_committed")!;
  const prior = { id: "previous", from: { x: -5, y: 64, z: 0 }, to: { x: -4, y: 64, z: 0 } };
  commit.data.event.plan.steps.unshift(prior);
  remaining.splice(remaining.indexOf(commit), 1);
  remaining.splice(remaining.indexOf(local), 0, commit, { ...commit, data: { owner: commit.data.owner,
    event: { kind: "step_completed", runId: "return-1", stepId: "previous" } } });
  assert.equal(judge(remaining).exercised, true, "post-step proof joins the remaining suffix of the prior committed plan");
});
