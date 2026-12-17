/** Usage: bun tests/minecraft/contract/block-offset-table.ts <actual-results.json> */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import minecraftData from "minecraft-data";
import createBlock from "prismarine-block";
import { z } from "zod";
import { measuredObjects } from "../../../src/world/measured-lines.ts";
import { candidates, verdict, validMaximum, classifyContact, faceRay, CONTACT_PROTOCOL, CONTACT_FIXTURE, type MeasurementSummary, type FaceReading, type OffsetCandidate, type OffsetVerdict } from "./checks/block-offset-plan.ts";
import { parseContactSnapshot, assertContactControl } from "./checks/block-offset-entity.ts";
import { blockArgument, type LocalPoint } from "./subject.ts";

const point = z.tuple([z.number(), z.number(), z.number()]);
const status = z.strictObject({ present: z.boolean(), raw: z.number() });
const fixture = z.strictObject({ cell: point, properties: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  commands: z.array(z.string()).length(2), before: z.boolean(), after: z.boolean(), barrier: z.array(status).length(1),
  cleanup: z.array(status).length(1), value: z.string().optional() });
const maximum = z.strictObject({ xz: z.number().positive().max(0.25), interval: z.tuple([z.number().min(0), z.number().max(0.25)]), uncertainty: z.number().min(0).max(1e-7) }).refine(validMaximum);
const outcome = z.union([z.enum(["none", "unmeasured", "unfit"]), maximum]);
const face = z.strictObject({ cell: point, shape: z.array(z.number()).length(6), axis: z.union([z.literal(0), z.literal(2)]), edge: z.enum(["min", "max"]), face: z.number(), unchanged: z.boolean() });
const part = z.strictObject({ stateId: z.number().int(), shape: z.array(z.number()).length(6), verdict: outcome,
  readings: z.array(z.unknown()), faces: z.array(face), fixtures: z.array(fixture).length(3), reasons: z.array(z.string()) });
const dimensions = z.strictObject({ width: z.number().positive(), height: z.number().positive().lt(0.5) });
export const censusSchema = z.strictObject({
  kind: z.literal("block-offset"), protocol: z.literal(CONTACT_PROTOCOL), fixture: z.literal(CONTACT_FIXTURE), version: z.string().min(1),
  dimensions, uncertainty: z.literal(1e-7), started: z.number().int().nonnegative(), ended: z.number().int().positive(), stationaryTicks: z.number().int().positive(),
  cells: z.array(point).length(3), controls: z.unknown(), blocks: z.record(z.string(), part),
});

/** Pure numeric projection for mathematical tests; the production CLI also requires full server evidence. */
export function tableFromVerdicts(note: MeasurementSummary): Record<string, Record<string, number>> {
  assert.ok(note.version && note.protocol === CONTACT_PROTOCOL, "invalid version or protocol");
  const table: Record<string, number> = {};
  for (const [name, { verdict: value }] of Object.entries(note.blocks).sort(([a], [b]) => a.localeCompare(b))) {
    const parsed = outcome.parse(value);
    assert.notEqual(parsed, "unfit", `${name}: unfit collision evidence`);
    if (typeof parsed === "object") table[name] = parsed.xz;
  }
  return { [note.version]: table };
}

/** Validate authoritative snapshot presence, raw doubles, times and owned cleanup. */
export function validateContact(value: unknown): asserts value is ReturnType<typeof contactSchema.parse> {
  const contact = contactSchema.parse(value);
  validateSamples(contact);
}
/** Controls share acquisition fields but have a deliberately different ray schema. */
function validateSamples(contact: z.infer<typeof contactSchema> | z.infer<typeof controlSchema>): void {
  for (const sample of [contact.start, contact.first, contact.second]) {
    assert.deepEqual(parseContactSnapshot(sample.raw), { position: sample.position, motion: sample.motion, time: sample.time });
    assert.ok(sample.exists && sample.presence.every(p => p.present) && sample.status.every(p => p.present), "snapshot presence missing");
  }
  assert.ok(contact.cleanup.confirmed && contact.cleanup.answer.every(p => !p.present), "owned cleanup unconfirmed");
  assert.ok(contact.start.time <= contact.motionBefore && contact.motionBefore <= contact.motionAfter
    && contact.motionAfter < contact.first.time && contact.first.time < contact.second.time, "invalid acquisition times");
}
const rayShape = { start: point, velocity: point, axis: z.union([z.literal(0), z.literal(2)]), face: z.number() };
const faceRaySchema = z.strictObject({ ...rayShape, cell: point, shape: z.array(z.number()).length(6), edge: z.enum(["min", "max"]), far: z.number(), range: z.tuple([z.number(), z.number()]) });
const sample = z.strictObject({ raw: z.string(), position: point, motion: point, time: z.number().int(), exists: z.literal(true), presence: z.array(status).length(1), status: z.array(status).length(2) });
const acquisition = { start: sample, first: sample, second: sample, motionBefore: z.number(), motionAfter: z.number(), since: z.number(), tag: z.string().min(1),
  cleanup: z.strictObject({ confirmed: z.literal(true), answer: z.array(status).length(2) }), sent: z.array(z.string()).min(1),
  queries: z.array(z.strictObject({ commands: z.array(z.string()), answer: z.array(status).optional() })),
  snapshots: z.array(z.strictObject({ sample: z.number().int(), raw: z.string() })).length(3) };
const contactSchema = z.strictObject({ ...acquisition, ray: faceRaySchema });
const controlSchema = z.strictObject({ ...acquisition, ray: z.strictObject(rayShape),
  block: z.enum(["stone", "air"]), pedestal: z.boolean(), physicsEnabled: z.boolean(), before: z.literal(true), after: z.literal(true),
  cell: point, fixtureCommands: z.array(z.string()).length(2), lifecycle: z.strictObject({ since: z.number(), until: z.number(), ticks: z.number() }) });

/** A control's flags must describe the actual cell, ray and commanded pedestal. */
export function validateControl(value: unknown, width: number) {
  const raw = controlSchema.parse(value), [x, y, z] = raw.cell, axis = raw.ray.axis, sign = Math.sign(raw.ray.velocity[axis]);
  const start = [x + 0.5, y + 0.5, z + 0.5], velocity = [0, 0, 0];
  start[axis] = raw.cell[axis] + (sign > 0 ? -1 : 2); velocity[axis] = 3 * sign;
  assert.ok(sign === 1 || sign === -1);
  assert.deepEqual(raw.ray, { start, velocity, axis, face: raw.cell[axis] + (sign > 0 ? 0 : 1) });
  assert.deepEqual(raw.fixtureCommands, [`setblock ${x} ${y - 1} ${z} ${raw.pedestal ? "dirt" : "air"}`, `setblock ${x} ${y} ${z} ${raw.block}`]);
  validateSamples(raw); assertContactControl(raw, raw.block, width);
  return raw;
}
/** Identity-only matrix checks remain testable without fabricating any physics samples. */
export function validateControlIdentities(readings: readonly { block: string; pedestal: boolean; physicsEnabled: boolean; ray: { axis: number; velocity: readonly number[] } }[]) {
  const identities = new Set(readings.map(raw => JSON.stringify([raw.block, raw.pedestal, raw.physicsEnabled, raw.ray.axis, Math.sign(raw.ray.velocity[raw.ray.axis]!)])));
  assert.equal(readings.length, 32, "incomplete qualification matrix");
  assert.equal(identities.size, 32, "incomplete qualification matrix");
}
export function validateCandidateNames(blocks: Readonly<Record<string, unknown>>, expected: readonly OffsetCandidate[]) {
  assert.deepEqual(Object.keys(blocks).sort(), expected.map(b => b.name).sort(), "incomplete candidate census");
}
export function validateFaceVerdict(faces: readonly FaceReading[], value: OffsetVerdict) {
  assert.deepEqual(value, verdict(faces), "assigned maximum differs from face constraints");
}

/** Every declared face and every acquired hit agree; partial evidence cannot conceal a stable contradiction. */
export function validateAcquiredFaces(block: OffsetCandidate, measured: { readonly readings: readonly unknown[]; readonly faces: readonly FaceReading[] }, width: number, complete = true) {
  const acquired: FaceReading[] = [];
  for (const raw of measured.readings) {
    const reading = z.strictObject({ ray: faceRaySchema, before: z.boolean(), after: z.boolean().optional(), contact: contactSchema.optional(), absent: z.unknown().optional() }).parse(raw);
    const ray = reading.ray, row = ray.start[ray.axis === 0 ? 2 : 0];
    assert.deepEqual(ray, faceRay(block, ray.cell, ray.axis, ray.edge, row));
    if (complete) assert.ok(reading.before && reading.after && reading.contact && reading.absent === undefined, "incomplete acquired face");
    if (!reading.contact) continue;
    validateContact(reading.contact); assert.deepEqual(ray, reading.contact.ray);
    const hit = classifyContact(ray, reading.contact, width, reading.before && reading.after === true);
    assert.notEqual(hit.kind, "unfit", "unfit acquired contact");
    if (complete) assert.notEqual(hit.kind, "unmeasured", "unresolved acquired face");
    if (hit.kind === "hit") acquired.push({ cell: ray.cell, shape: ray.shape, axis: ray.axis, edge: ray.edge, face: hit.face, unchanged: true });
  }
  assert.ok(measured.faces.every(f => acquired.some(a => isDeepStrictEqual(a, f)))
    && acquired.every(a => measured.faces.some(f => isDeepStrictEqual(a, f))), "face/raw contact witness mismatch");
}

/** Every candidate uses the same substrate and full default properties at exactly the planned cells. */
export function validateFixtures(block: OffsetCandidate,
  measured: { readonly fixtures: ReadonlyArray<z.infer<typeof fixture>>; readonly verdict: OffsetVerdict },
  cells: readonly LocalPoint[], version: string) {
  const properties = createBlock(version).fromStateId(block.stateId, 0).getProperties();
  assert.deepEqual(measured.fixtures.map(f => f.cell), cells);
  for (const f of measured.fixtures) {
    assert.deepEqual(f.properties, properties);
    const [x, y, z] = f.cell;
    assert.deepEqual(f.commands, [`setblock ${x} ${y - 1} ${z} dirt`, `setblock ${x} ${y} ${z} ${blockArgument({ name: block.name, properties: f.properties })}`]);
    assert.ok(f.barrier[0]!.present && f.cleanup[0]!.present, "fixture barrier or cleanup unconfirmed");
    if (measured.verdict !== "unmeasured") assert.ok(f.before && f.after && f.value === undefined, "unstable fixture supplied a verdict");
  }
}

/** The census span matches its stationary ticks, and its item is the one the qualification run measured. */
export function validateCensusAgreement(note: Pick<z.infer<typeof censusSchema>, "started" | "ended" | "stationaryTicks" | "dimensions">,
  qualified: { readonly dimensions: z.infer<typeof dimensions> }) {
  assert.equal(note.ended - note.started, note.stationaryTicks, "census span differs from stationary ticks");
  assert.deepEqual(qualified.dimensions, note.dimensions, "census item differs from the qualified item");
}

/** One candidate's recorded part: identity, fixtures, witnessed faces and the verdict they imply. */
export function validateBlockPart(block: OffsetCandidate, value: unknown, cells: readonly LocalPoint[], version: string, width: number) {
  const measured = part.parse(value);
  assert.equal(measured.stateId, block.stateId, "state differs from the registry default"); assert.deepEqual(measured.shape, block.shape);
  assert.notEqual(measured.verdict, "unfit", `${block.name}: unfit; refusing table`);
  validateFixtures(block, measured, cells, version);
  validateAcquiredFaces(block, measured, width, measured.verdict !== "unmeasured");
  if (measured.verdict === "unmeasured") { assert.ok(measured.reasons.length, "unmeasured reason missing"); return; }
  assert.equal(measured.reasons.length, 0, "measured verdict carries a reason"); assert.equal(measured.faces.length, 12, "face count differs from twelve");
  for (const face of measured.faces) {
    assert.ok(cells.some(c => isDeepStrictEqual(c, face.cell)), "face outside the census cells"); assert.deepEqual(face.shape, block.shape);
  }
  validateFaceVerdict(measured.faces, measured.verdict);
  assert.ok(measured.readings.length >= 12, "no acquired faces");
}

/** Full qualified census only: legacy, partial and fabricated empty-reading envelopes are refused. */
function validateMeasurement(value: unknown) {
  const note = censusSchema.parse(value), registry = minecraftData(note.version), expected = candidates(registry);
  validateCandidateNames(note.blocks, expected);
  const controls = z.strictObject({ kind: z.literal("block-offset-assay"), protocol: z.literal(CONTACT_PROTOCOL), calibration: z.literal(false),
    dimensions, uncertainty: z.literal(1e-7), readings: z.array(controlSchema).length(32), started: z.number(), ended: z.number(),
    observer: point, stationaryTicks: z.number(), nonRayTicks: z.number() }).parse(note.controls);
  validateCensusAgreement(note, controls);
  for (const raw of controls.readings) validateControl(raw, note.dimensions.width);
  validateControlIdentities(controls.readings);
  for (const block of expected) validateBlockPart(block, note.blocks[block.name], note.cells, note.version, note.dimensions.width);
  return note;
}

function resultMeasurements(results: unknown): unknown[] {
  if (typeof results === "string") return measuredObjects(results);
  return results !== null && typeof results === "object" ? Object.values(results).flatMap(resultMeasurements) : [];
}
export function tableFromResults(results: unknown): Record<string, Record<string, number>> {
  const notes = resultMeasurements(results).filter(p => p !== null && typeof p === "object" && "kind" in p && p.kind === "block-offset");
  assert.ok(notes.length, "no block-offset measurement");
  assert.ok(notes.every(p => isDeepStrictEqual(p, notes[0])), "conflicting block-offset measurements");
  const first = validateMeasurement(notes[0]);
  return tableFromVerdicts(first);
}

if (import.meta.main) {
  const [file] = process.argv.slice(2);
  if (!file || process.argv.length !== 3) throw new Error("Usage: bun tests/minecraft/contract/block-offset-table.ts <actual-results.json>");
  const table = tableFromResults(JSON.parse(readFileSync(file, "utf8")));
  const target = new URL("../../../src/world/block-offsets.json", import.meta.url);
  writeFileSync(target, `${JSON.stringify(table, null, 2)}\n`);
  console.log(`Wrote ${target.pathname}: ${JSON.stringify(table)}`);
}
