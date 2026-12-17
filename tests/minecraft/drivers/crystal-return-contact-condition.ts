/** Pure P6 contact-record validation; integration into sealed residual rows is still unqualified. */
export interface ContactPoint { readonly x: number; readonly y: number; readonly z: number }
export interface ContactStep {
  readonly id: string;
  readonly from: ContactPoint;
  readonly to: ContactPoint;
  readonly contact: { readonly feet: ContactPoint; readonly result: boolean };
}
export interface ContactProof {
  readonly attempt: number;
  readonly runId: string;
  readonly requestId: number;
  readonly source: { readonly head: string; readonly predicateHash: string; readonly packet: number; readonly frame: number; readonly age: number };
  readonly feet: ContactPoint;
  readonly supported: boolean;
  readonly currentContact: boolean;
  readonly steps: readonly ContactStep[];
  readonly dragon: { readonly id: number; readonly pose: ContactPoint; readonly phase: number | null };
  readonly localVeto: boolean;
}
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const counter = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const identity = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const point = (value: unknown): value is ContactPoint => {
  const data = record(value);
  return data !== null && [data.x, data.y, data.z].every(axis => typeof axis === "number" && Number.isFinite(axis));
};
const samePoint = (left: ContactPoint, right: ContactPoint) =>
  left.x === right.x && left.y === right.y && left.z === right.z;

/** Step identities are unique within each remaining plan; a repeated id makes the boundary ambiguous. */
function validSteps(value: unknown): value is readonly ContactStep[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const ids = new Set<string>();
  return value.every(item => {
    const step = record(item), contact = record(step?.contact);
    if (!step || !identity(step.id) || ids.has(step.id) || !point(step.from) || !point(step.to) ||
      !contact || !point(contact.feet) || typeof contact.result !== "boolean" ||
      !samePoint(contact.feet, { x: step.to.x + 0.5, y: step.to.y, z: step.to.z + 0.5 })) return false;
    ids.add(step.id);
    return [step.from.x, step.from.y, step.from.z, step.to.x, step.to.y, step.to.z].every(Number.isSafeInteger);
  });
}

/** Reject malformed trace inputs without granting evidence credit or choosing a residual message envelope. */
export function parseContactProof(value: unknown): ContactProof | null {
  const data = record(value), source = record(data?.source), dragon = record(data?.dragon);
  if (!data || !counter(data.attempt) || data.attempt === 0 || !identity(data.runId) ||
    !counter(data.requestId) || data.requestId === 0 || !point(data.feet) ||
    typeof data.supported !== "boolean" || typeof data.currentContact !== "boolean" || typeof data.localVeto !== "boolean" ||
    !source || typeof source.head !== "string" || !/^[a-f0-9]{40}$/u.test(source.head) ||
    typeof source.predicateHash !== "string" || !/^[a-f0-9]{64}$/u.test(source.predicateHash) ||
    ![source.packet, source.frame, source.age].every(counter) || !validSteps(data.steps) ||
    !dragon || !counter(dragon.id) || !point(dragon.pose) || !(dragon.phase === null || counter(dragon.phase))) return null;
  // Return only validated fields; extra producer fields cannot smuggle candidate success flags into later joins.
  return { attempt: data.attempt, runId: data.runId, requestId: data.requestId,
    source: { head: source.head, predicateHash: source.predicateHash,
      packet: source.packet as number, frame: source.frame as number, age: source.age as number },
    feet: { ...data.feet }, supported: data.supported, currentContact: data.currentContact, localVeto: data.localVeto,
    steps: data.steps.map(step => ({ id: step.id, from: { ...step.from }, to: { ...step.to },
      contact: { feet: { ...step.contact.feet }, result: step.contact.result } })),
    dragon: { id: dragon.id, pose: { ...dragon.pose }, phase: dragon.phase as number | null } };
}

export interface ContactRow { readonly kind: string; readonly packet: number; readonly frame: number; readonly age: number; readonly data: any }
const close = (left: number, right: number) => Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) < 1e-8;
const closePoint = (left: any, right: any) => point(left) && point(right) && close(left.x, right.x) && close(left.y, right.y) && close(left.z, right.z);

/** Mineflayer entities.js:322–375: 1.21.4 deltas /4096 and notchian yaw conversions. Unknown ordering refuses. */
function nativeDragon(rows: readonly ContactRow[], end: number, dragon: any): boolean {
  const declared = rows[0]?.data.snapshot?.entities?.filter((e: any) => e.id === dragon.id && e.name === "ender_dragon");
  if (declared?.length !== 1 || !counter(dragon.phaseKey)) return false;
  let pose = { ...declared[0].position }, yaw: number | null = null, phase: unknown = null, loaded = true;
  const radians = (degrees: number) => ((Math.PI - degrees * Math.PI / 180) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
  for (const row of rows.slice(0, end)) {
    if (row.kind !== "packet") continue;
    const { name, value: v } = row.data;
    if (name === "entity_destroy" && v.entityIds?.includes(dragon.id)) loaded = false;
    if (v?.entityId !== dragon.id) continue;
    if (["entity_teleport", "sync_entity_position", "spawn_entity"].includes(name)) pose = { x: v.x, y: v.y, z: v.z };
    if (["entity_move_look", "rel_entity_move"].includes(name))
      pose = { x: pose.x + v.dX / 4096, y: pose.y + v.dY / 4096, z: pose.z + v.dZ / 4096 };
    if (["entity_teleport", "entity_look", "entity_move_look", "spawn_entity", "sync_entity_position"].includes(name))
      yaw = radians(v.yaw * (name === "sync_entity_position" ? 1 : 360 / 256));
    if (name === "entity_metadata") for (const meta of v.metadata ?? []) if (meta.key === dragon.phaseKey) phase = meta.value;
  }
  return loaded && closePoint(pose, dragon.pose) && yaw !== null && close(yaw, dragon.yaw) && phase === dragon.phase;
}

/** Exact observed-contact geometry from dragon-hazards.ts bodyContact; this makes no server multipart claim. */
function contactAt(body: any, feet: ContactPoint): boolean {
  if (!body.head) return false;
  const overlaps = (x: number, y: number, z: number, halfWidth: number, height: number) => feet.y < y + height &&
    feet.y + 1.8 > y && Math.abs(feet.x - x) < halfWidth + 0.3 && Math.abs(feet.z - z) < halfWidth + 0.3;
  if (overlaps(body.head.x, body.head.y - 1, body.head.z, 1.5, 3)) return true;
  const p = body.position, yaw = body.yaw;
  if (overlaps(p.x + Math.sin(yaw) * 5.5, p.y - 2, p.z + Math.cos(yaw) * 5.5, 2.5, 5)) return true;
  return [-1, 1].some(side => overlaps(p.x + Math.cos(yaw) * 4.5 * side, p.y - 2,
    p.z - Math.sin(yaw) * 4.5 * side, 6, 6));
}

/** A literal predicate answer is useful only when its input joins raw native pose/phase and the current body frame. */
function observedProof(rows: readonly ContactRow[], index: number, raw: any, proof: ContactProof): boolean {
  const row = rows[index]!, frame = rows.slice(0, index).findLast(item => item.kind === "frame");
  if (!frame || frame.data.onGround !== true || frame.data.health <= 0 || !closePoint(frame.data.position, proof.feet) ||
    row.packet !== proof.source.packet || row.frame !== proof.source.frame || row.age !== proof.source.age ||
    !nativeDragon(rows, index, raw.dragon)) return false;
  let bodies: any;
  try { bodies = JSON.parse(raw.observation).bodies; } catch { return false; }
  if (!Array.isArray(bodies) || bodies.length !== 1) return false;
  const body = record(bodies[0]), perched = [5, 6, 7].includes(raw.dragon.phase);
  if (!body) return false;
  const head = { x: raw.dragon.pose.x + Math.sin(raw.dragon.yaw) * 6.5, y: raw.dragon.pose.y - 1,
    z: raw.dragon.pose.z + Math.cos(raw.dragon.yaw) * 6.5 };
  return body.id === proof.dragon.id && body.phase === proof.dragon.phase && closePoint(body.position, proof.dragon.pose) &&
    typeof body.yaw === "number" && close(body.yaw, raw.dragon.yaw) && (perched ? closePoint(body.head, head) : body.head === null) &&
    contactAt(body, proof.feet) === proof.currentContact &&
    proof.steps.every(step => contactAt(body, step.contact.feet) === step.contact.result);
}

/** A selected segment must follow this proof before any fresh frame/packet, in the same body-owned run. */
function selectedBoundary(rows: readonly ContactRow[], index: number, proof: ContactProof): "veto" | "admitted" | null {
  const step = proof.steps[0]!;
  if (!proof.supported || proof.currentContact || !step.contact.result) return null;
  const owned = rows.slice(0, index).findLast(row => row.kind === "navigation" && row.data.event.kind === "run_started");
  if (owned?.data.event.runId !== proof.runId || owned.data.owner?.requestId !== proof.requestId ||
    owned.data.owner.current !== "destroy_end_crystal") return null;
  const later = rows.slice(index + 1), event = later.find(row => row.kind === "navigation");
  if (!event || event.data.event.runId !== proof.runId || event.data.owner?.requestId !== proof.requestId ||
    event.data.owner.current !== "destroy_end_crystal" ||
    event.packet !== proof.source.packet || event.frame !== proof.source.frame || event.age !== proof.source.age) return null;
  if (proof.localVeto) return event.data.event.kind === "route_refused" &&
    !later.some(row => row.kind === "navigation" && row.data.event.runId === proof.runId &&
      row.data.event.kind === "step_started" && row.data.event.stepId === step.id) ? "veto" : null;
  const started = later.find(row => row.kind === "navigation" && row.data.event.runId === proof.runId &&
    row.data.event.kind === "step_started" && row.data.event.stepId === step.id);
  if (!started || started.data.owner?.requestId !== proof.requestId || started.data.owner.current !== "destroy_end_crystal" ||
    started.packet !== proof.source.packet || started.frame !== proof.source.frame || started.age !== proof.source.age) return null;
  const commits = rows.slice(0, rows.indexOf(started)).filter(row => row.kind === "navigation" &&
    row.data.event.runId === proof.runId && row.data.event.kind === "route_committed");
  const committed = commits.at(-1), planned = committed?.data.event.plan?.steps;
  if (commits.filter(row => rows.indexOf(row) > index).length > 1 ||
    committed?.data.owner?.requestId !== proof.requestId || committed.data.owner.current !== "destroy_end_crystal" ||
    !Array.isArray(planned) || started.data.event.planId !== committed.data.event.planId) return null;
  const first = planned.findIndex((s: any) => s.id === step.id), remaining = planned.slice(first);
  return first >= 0 && remaining.length === proof.steps.length && remaining.every((s: any, i: number) =>
    s.id === proof.steps[i]!.id && point(s.from) && point(s.to) &&
    samePoint(s.from, proof.steps[i]!.from) && samePoint(s.to, proof.steps[i]!.to)) ? "admitted" : null;
}

/** Require the actual request result, body release, grounded answer and next native navigation's release/result. */
function handedBack(rows: readonly ContactRow[], index: number, proof: ContactProof): boolean {
  const call = rows.slice(0, index).findLast(row => row.kind === "call" && row.data.action === "destroy_end_crystal");
  const response = rows.findIndex((row, i) => i > index && row.kind === "response" && row.data.id === call?.data.id &&
    row.data.result?.requestId === proof.requestId);
  const stopped = rows[response]?.data.result?.result, crystal = stopped?.combat?.crystal;
  const release = (start: number, end: number, id: number, action: string) => {
    const claims = rows.slice(start, end).filter(row => row.kind === "receipt" && row.data.source === "body" && row.data.kind === "claim");
    const own = claims.filter(row => row.data.status.request?.requestId === id);
    return own.some(row => row.data.status.owner.current === action) &&
      own.filter(row => row.data.status.owner.current === null && row.data.status.owner.reserved === null).length === 1 &&
      claims.at(-1)?.data.status.request?.requestId === id &&
      claims.at(-1)?.data.status.owner.current === null && claims.at(-1)?.data.status.owner.reserved === null;
  };
  if (!call || response < 0 || stopped?.kind !== undefined || stopped?.status !== "failed" ||
    typeof stopped.error !== "string" || stopped.combat?.outcome !== "stopped" ||
    crystal?.usedWeapon !== "melee" || crystal.approach !== "staircase" ||
    !["returning", "settled"].includes(crystal.phase) || crystal.melee?.abortReason !== "dragon_contact" ||
    !release(rows.indexOf(call), response, proof.requestId, "destroy_end_crystal")) return false;
  const query = rows.findIndex((row, i) => i > response && row.kind === "query" && row.data.id === "return-ground" &&
    row.data.condition === "entity @s[nbt={OnGround:1b}]");
  const answer = rows.findIndex((row, i) => i > query && row.kind === "answer" && row.data.id === "return-ground" && row.data.answer.matched === true);
  const next = rows.findIndex((row, i) => i > answer && row.kind === "call" && row.data.action === "navigate");
  const nextResponse = rows.findIndex((row, i) => i > next && row.kind === "response" && row.data.id === rows[next]?.data.id);
  const result = rows[nextResponse]?.data.result, outcome = result?.result, navigation = outcome?.navigation;
  const frame = rows.slice(0, nextResponse).findLast(row => row.kind === "frame");
  const refused = rows.slice(next, nextResponse).findLast(row => row.kind === "navigation" &&
    row.data.owner?.requestId === result?.requestId && row.data.owner.current === "navigate" &&
    row.data.event.kind === "route_refused");
  return query > response && answer > query && next > answer && nextResponse > next &&
    outcome?.kind === undefined && (outcome?.status === "succeeded" ||
      (outcome?.status === "failed" && typeof outcome.error === "string" && !!refused)) &&
    navigation?.startDimension === "the_end" && navigation.endDimension === "the_end" &&
    frame?.data.onGround === true && frame.data.health > 0 && closePoint(frame.data.position, navigation.end) &&
    Number.isSafeInteger(result?.requestId) && release(next, nextResponse, result.requestId, "navigate") &&
    rows.some((row, i) => i > nextResponse && row.kind === "runtime-ended") &&
    !rows.some(row => row.kind === "death");
}

/** Frozen residual witness; missing or ambiguous native provenance never earns contact credit. */
export function judge(rows: readonly ContactRow[]): { condition: boolean; exercised: boolean; success: boolean } {
  let condition = false, exercised = false, success = false;
  const seen = new Set<string>();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (row.kind !== "message" || row.data.source !== "driver" || row.data.kind !== "local") continue;
    let value: any; try { value = JSON.parse(row.data.message); } catch { continue; }
    if (!record(value) || value.kind !== "contact-proof") continue;
    const proof = parseContactProof(value.proof);
    if (!proof) continue;
    const key = JSON.stringify([proof.attempt, proof.runId, proof.source, proof.steps]);
    if (seen.has(key)) return { condition: false, exercised: false, success: false };
    seen.add(key);
    if (!observedProof(rows, index, value.proof, proof)) continue;
    const call = rows.slice(0, index).findLast(item => item.kind === "call" && item.data.action === "destroy_end_crystal");
    const destroyed = rows.slice(call ? rows.indexOf(call) + 1 : index, index).some(item => item.kind === "packet" &&
      item.data.name === "entity_destroy" && item.data.value.entityIds?.includes(call?.data.input.entity_id));
    if (!destroyed) continue;
    condition = true;
    const boundary = selectedBoundary(rows, index, proof);
    if (!boundary) continue;
    exercised = true;
    if (boundary === "veto" && handedBack(rows, index, proof)) success = true;
  }
  return { condition, exercised, success };
}
