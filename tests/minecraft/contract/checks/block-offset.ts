/** Qualified server item contacts; the observer stays on its remote stone floor. */
import assert from "node:assert/strict";
import createBlock from "prismarine-block";
import { Vec3 } from "vec3";
import offsets from "../../../../src/world/block-offsets.json" with { type: "json" };
import type { ContractCheck } from "../checks.ts";
import { blockArgument, type ContractSubject, type LocalPoint } from "../subject.ts";
import { createMeasureReader } from "./combat-data-measure.ts";
import { contactLifetime, qualifyItemContact, readEntityContact, readContactTime, recordContactFailure, assertObserverStationary } from "./block-offset-entity.ts";
import { candidates, measurementCells, firstRows, faceRay, classifyContact, verdict, matchesMeasuredTable, CONTACT_PROTOCOL, CONTACT_FIXTURE, CONTACT_EPSILON, type OffsetCandidate, type FaceReading, type FaceRay, type OffsetVerdict, type ContactOutcome, type MeasurementSummary } from "./block-offset-plan.ts";

/** Ordered placement and full default-state answer; an answered loss is data, a lost reply is failure. */
export async function candidateFixture<T>(subject: ContractSubject, block: OffsetCandidate, cell: LocalPoint, run: () => Promise<T>) {
  const reader = createMeasureReader(subject), at = new Vec3(...cell);
  const properties = createBlock(subject.bot.registry).fromStateId(block.stateId, 0).getProperties();
  const commands = [`setblock ${at.x} ${at.y - 1} ${at.z} dirt`, `setblock ${at.x} ${at.y} ${at.z} ${blockArgument({ name: block.name, properties })}`];
  const evidence = { cell, properties, commands, before: undefined as boolean | undefined, after: undefined as boolean | undefined,
    barrier: [] as unknown[], cleanup: [] as unknown[], value: undefined as T | undefined };
  return recordContactFailure(evidence, () => contactLifetime(async () => {
    commands.forEach(reader.send);
    evidence.barrier = await reader.read(["if entity @s"]);
    assert.ok(evidence.barrier[0] && (evidence.barrier[0] as { present: boolean }).present, "placement barrier missing observer");
    evidence.before = await subject.blockIs(at, block.name, properties);
    if (evidence.before) evidence.value = await run();
    evidence.after = await subject.blockIs(at, block.name, properties);
    return evidence;
  }, async () => {
    reader.send(`setblock ${at.x} ${at.y} ${at.z} air`);
    reader.send(`setblock ${at.x} ${at.y - 1} ${at.z} air`);
    evidence.cleanup = await reader.read(["if entity @s"]);
    assert.ok(evidence.cleanup[0] && (evidence.cleanup[0] as { present: boolean }).present, "fixture cleanup barrier missing observer");
  }));
}

type RayRecord = { ray: FaceRay; before?: boolean; after?: boolean; contact?: Awaited<ReturnType<typeof readEntityContact>>; absent?: unknown };
/** Only answered absence is candidate data; uncertain owned cleanup still fails the bench. */
export function missingContactEvidence(error: unknown): unknown {
  if (!(error instanceof Error) || !/^contact item absent at snapshot /.test(error.message) || "contactCleanupError" in error) throw error;
  return (error as Error & { contactEvidence?: unknown }).contactEvidence;
}

/** Preserve every state answer and raw acquisition, including an item disappearing mid-ray. */
async function acquireFace(subject: ContractSubject, block: OffsetCandidate, ray: FaceRay, width: number, readings: RayRecord[]) {
  const properties = createBlock(subject.bot.registry).fromStateId(block.stateId, 0).getProperties(), cell = new Vec3(...ray.cell);
  const record: RayRecord = { ray }; readings.push(record);
  return recordContactFailure(record, async () => {
    record.before = await subject.blockIs(cell, block.name, properties);
    if (!record.before) return { kind: "unmeasured" as const, reason: "default state changed before ray" };
    try { record.contact = await readEntityContact(subject, ray); }
    catch (error) {
      record.absent = missingContactEvidence(error);
    }
    record.after = await subject.blockIs(cell, block.name, properties);
    if (!record.contact) return { kind: "unmeasured" as const, reason: "item absent during ray" };
    return classifyContact(ray, record.contact, width, record.before && record.after);
  });
}

/** First contact locates a row; the other three rays recover the complete box. */
export async function measureCell(block: OffsetCandidate, cell: LocalPoint, width: number, faces: FaceReading[], acquire: (ray: FaceRay) => Promise<ContactOutcome>) {
  let first: { face: number; row: number } | undefined;
  for (const row of firstRows(block, cell, width)) {
    const outcome = await acquire(faceRay(block, cell, 0, "min", row));
    if (outcome.kind === "unmeasured" || outcome.kind === "unfit") return contactReason(outcome);
    if (outcome.kind === "hit") { first = { face: outcome.face, row }; break; }
  }
  if (!first) return "unfit: complete stable first-contact coverage missed";
  const add = (axis: 0 | 2, edge: "min" | "max", face: number) => faces.push({ cell, shape: block.shape, axis, edge, face, unchanged: true });
  add(0, "min", first.face);
  const opposite = await acquire(faceRay(block, cell, 0, "max", first.row));
  if (opposite.kind !== "hit") return opposite.kind === "miss" ? "unfit: opposite face missed" : contactReason(opposite);
  add(0, "max", opposite.face);
  for (const edge of ["min", "max"] as const) {
    const outcome = await acquire(faceRay(block, cell, 2, edge, (first.face + opposite.face) / 2));
    if (outcome.kind !== "hit") return outcome.kind === "miss" ? "unfit: transverse face missed" : contactReason(outcome);
    add(2, edge, outcome.face);
  }
  return undefined;
}

/** Keep all cells and candidates, even when one stable hypothesis is contradicted. */
export async function measureBlock(subject: ContractSubject, block: OffsetCandidate, cells: readonly LocalPoint[], width: number) {
  const readings: RayRecord[] = [], faces: FaceReading[] = [], fixtures: unknown[] = [], reasons: string[] = [];
  const part = { stateId: block.stateId, shape: block.shape, verdict: "unmeasured" as OffsetVerdict, readings, faces, fixtures, reasons };
  return recordContactFailure(part, async () => {
    for (const cell of cells) {
      const fixture = await candidateFixture(subject, block, cell, () => measureCell(block, cell, width, faces, ray => acquireFace(subject, block, ray, width, readings)));
      fixtures.push(fixture);
      if (!fixture.before || !fixture.after) reasons.push(`default placement changed at ${cell.join(",")}`);
      else if (fixture.value) reasons.push(fixture.value);
    }
    part.verdict = blockVerdict(reasons, faces);
    if (part.verdict === "unmeasured" && reasons.length === 0) reasons.push("incomplete or imprecise feasible maximum");
    return part;
  });
}

function contactReason(outcome: { kind: "unmeasured" | "unfit"; reason: string }): string {
  return outcome.kind === "unfit" ? `unfit: ${outcome.reason}` : outcome.reason;
}
export function blockVerdict(reasons: readonly string[], faces: readonly FaceReading[]): OffsetVerdict {
  return reasons.some(r => r.startsWith("unfit:")) ? "unfit" : reasons.length ? "unmeasured" : verdict(faces);
}
/** Preserve partial results on transport failure; a collision contradiction never ends this loop. */
export async function collectCandidates<T>(blocks: Record<string, T>, planned: readonly OffsetCandidate[], measure: (block: OffsetCandidate) => Promise<T>) {
  for (const block of planned) blocks[block.name] = await measure(block);
}
/** Only a complete census reaches the one final contradiction/table decision. */
export function completedCensusNote(measured: MeasurementSummary, table: Parameters<typeof matchesMeasuredTable>[1]): string {
  const note = `MEASURED ${JSON.stringify(measured)}`;
  assert.ok(!Object.values(measured.blocks).some(p => p.verdict === "unfit"), `unfit collision evidence. ${note}`);
  assert.ok(matchesMeasuredTable(measured, table), `missing or differing offset table. ${note}`);
  return note;
}

export const blockOffset: ContractCheck = {
  name: "block-offset", withoutRuntime: true,
  waitsForFake: "the fake supplies no item collision faces; acquisition is qualified on the real server",
  fixture: { cells: {}, carried: {}, position: [0.5, -60, 0.5] },
  async run(subject) {
    subject.bot.clearControlStates();
    const started = await readContactTime(subject), controls = await qualifyItemContact(subject);
    const cells = measurementCells(subject.world([0, 0, 0]).toArray() as [number, number, number]);
    const blocks: Record<string, Awaited<ReturnType<typeof measureBlock>>> = {};
    const version = subject.bot.registry.version.minecraftVersion;
    assert.ok(version, "registry has no version");
    const measured = { kind: "block-offset", protocol: CONTACT_PROTOCOL, fixture: CONTACT_FIXTURE, version,
      dimensions: controls.dimensions, uncertainty: CONTACT_EPSILON, started, cells, controls, blocks, ended: 0, stationaryTicks: 0 };
    try {
      await collectCandidates(blocks, candidates(subject.bot.registry).sort((a, b) => boxVolume(a) - boxVolume(b)), async block => {
        const part = await measureBlock(subject, block, cells, controls.dimensions.width);
        console.log(`block-offset ${block.name}: ${JSON.stringify(part.verdict)} (${part.readings.length} rays)`);
        return part;
      });
      const observer = await subject.readBodyOnServer();
      assertObserverStationary(controls.observer as [number, number, number], observer.feet.toArray() as [number, number, number]);
      measured.ended = await readContactTime(subject); measured.stationaryTicks = measured.ended - started;
    } catch (error) {
      const partial = error instanceof Error ? (error as Error & { contactEvidence?: unknown }).contactEvidence : undefined;
      throw new Error(`offset acquisition failed: ${String(error)}. MEASURED ${JSON.stringify({ ...measured, partial })}`, { cause: error });
    }
    return completedCensusNote(measured, offsets);
  },
};

function boxVolume({ shape }: OffsetCandidate): number {
  return (shape[3]! - shape[0]!) * (shape[4]! - shape[1]!) * (shape[5]! - shape[2]!);
}
