/** Plan item face rays and infer collision offsets from continuous constraints. */
import type { IndexedData } from "minecraft-data";
import { horizontalOffset } from "../../../../src/world/block-offset.ts";
import type { LocalPoint } from "../subject.ts";

export interface OffsetCandidate {
  readonly name: string;
  readonly stateId: number;
  readonly shape: readonly number[];
}

export const CONTACT_EPSILON = 1e-7;
export const CONTACT_PROTOCOL = "server-item-contact-v1";
export const CONTACT_FIXTURE = "stone-y-61/dirt-y-60/default-y-59";
export interface FaceReading {
  readonly cell: LocalPoint; readonly shape: readonly number[]; readonly axis: 0 | 2;
  readonly edge: "min" | "max"; readonly face: number; readonly unchanged: boolean;
}
export interface MeasuredMaximum { readonly xz: number; readonly interval: readonly [number, number]; readonly uncertainty: number }
export type OffsetVerdict = "none" | MeasuredMaximum | "unmeasured" | "unfit";
export interface FaceRay {
  readonly cell: LocalPoint; readonly shape: readonly number[]; readonly axis: 0 | 2; readonly edge: "min" | "max";
  readonly start: LocalPoint; readonly velocity: LocalPoint; readonly face: number; readonly far: number;
  readonly range: readonly [number, number];
}

/** Three distinct absolute seeds, including a positive extreme that exposes either clamp. */
export function measurementCells(origin: LocalPoint): LocalPoint[] {
  const cells: LocalPoint[] = [];
  for (let x = -5; x <= 5; x += 1) for (let z = -5; z <= 5; z += 1) cells.push([origin[0] + x, origin[1] - 59, origin[2] + z]);
  const seen = new Set<string>();
  const distinct = cells.filter(([x, , z]) => {
    const offset = horizontalOffset(x, z, 0.25);
    if (offset.x === -0.25 && offset.z === -0.25) return false;
    const key = JSON.stringify(offset);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const extreme = distinct.find(([x, , z]) => {
    const offset = horizontalOffset(x, z, 0.25);
    return offset.x === 0.25 || offset.z === 0.25;
  });
  if (!extreme || distinct.length < 3) throw new Error("arena has no three distinct seeds including an unclamped 0.25 axis");
  return [extreme, ...distinct.filter((cell) => cell !== extreme)].slice(0, 3);
}

/** Default states whose one collision box is horizontally off centre. */
export function candidates(registry: IndexedData): OffsetCandidate[] {
  return registry.blocksArray.flatMap((block) => {
    const states = registry.blockCollisionShapes.blocks[block.name];
    const id = Array.isArray(states) ? states[block.defaultState - block.minStateId] : states;
    const shapes = id === undefined ? undefined : registry.blockCollisionShapes.shapes[id];
    const box = shapes?.length === 1 ? shapes[0] : undefined;
    return box && ((box[0]! + box[3]!) / 2 !== 0.5 || (box[2]! + box[5]!) / 2 !== 0.5)
      ? [{ name: block.name, stateId: block.defaultState, shape: [...box] }] : [];
  });
}

/** Cover every possible translated centre, midpoint first, endpoints included. */
export function firstRows(block: OffsetCandidate, cell: LocalPoint, width: number): number[] {
  if (!(width > 0) || !Number.isFinite(width)) throw new Error("invalid item width");
  const shift = horizontalOffset(cell[0], cell[2], 0.25).z + 0.25;
  const start = cell[2] + (block.shape[2]! + block.shape[5]!) / 2;
  const count = Math.max(1, Math.ceil(shift / width));
  return [...new Set([start + shift / 2, ...Array.from({ length: count + 1 }, (_, i) => start + shift * i / count)])];
}

/** Outside the whole possible translated box; first-tick travel clears its far side. */
export function faceRay(block: OffsetCandidate, cell: LocalPoint, axis: 0 | 2, edge: "min" | "max", row: number): FaceRay {
  const shape = block.shape, sign = edge === "min" ? 1 : -1;
  const shift = horizontalOffset(cell[0], cell[2], 0.25)[axis === 0 ? "x" : "z"] + 0.25;
  const lo = cell[axis] + shape[axis]!, hi = cell[axis] + shape[axis + 3]! + shift;
  const face = cell[axis] + shape[axis + (edge === "max" ? 3 : 0)]!;
  const start: [number, number, number] = [cell[0], cell[1] + (shape[1]! + shape[4]!) / 2, cell[2]];
  const velocity: [number, number, number] = [0, 0, 0];
  start[axis] = sign > 0 ? lo - 1 : hi + 1; start[axis === 0 ? 2 : 0] = row;
  velocity[axis] = sign * (hi - lo + 3);
  return { cell, shape, axis, edge, start, velocity, face, far: sign > 0 ? hi : lo, range: [face, face + shift] };
}

interface PositionSample { readonly position: readonly number[]; readonly exists: boolean }
interface ContactSamples { readonly start: PositionSample; readonly first: PositionSample; readonly second: PositionSample }
export type ContactOutcome = { kind: "hit"; face: number } | { kind: "miss" } | { kind: "unmeasured" | "unfit"; reason: string };
/** A miss requires actual passage; an unresolved or unstable item supplies no face. */
export function classifyContact(ray: FaceRay, contact: ContactSamples, width: number, unchanged: boolean): ContactOutcome {
  const unknown = (reason: string): ContactOutcome => ({ kind: "unmeasured", reason });
  if (!unchanged) return unknown("default state changed");
  const samples = [contact.start, contact.first, contact.second];
  if (samples.some(s => !s.exists || s.position.length !== 3 || !s.position.every(Number.isFinite))) return unknown("item absent or invalid");
  if (contact.start.position.some((value, axis) => Math.abs(value - ray.start[axis]!) > CONTACT_EPSILON)) return unknown("start differs");
  if (samples.some(s => s.position.some((v, axis) => axis !== ray.axis && Math.abs(v - ray.start[axis]!) > CONTACT_EPSILON))) return unknown("orthogonal/y drift");
  const sign = Math.sign(ray.velocity[ray.axis]);
  if ([contact.first, contact.second].every(s => sign * (s.position[ray.axis]! - ray.far) > width / 2 + CONTACT_EPSILON)) return { kind: "miss" };
  if (Math.abs(contact.first.position[ray.axis]! - contact.second.position[ray.axis]!) > CONTACT_EPSILON) return unknown("unresolved moving item");
  if (Math.abs(sign * (contact.second.position[ray.axis]! - ray.far) - width / 2) <= CONTACT_EPSILON) return unknown("far-bound passage unresolved");
  if ([contact.first, contact.second].every(s => Math.abs(s.position[ray.axis]! - ray.start[ray.axis]) <= CONTACT_EPSILON)) return unknown("commanded motion not observed");
  const face = contact.second.position[ray.axis]! + sign * width / 2;
  if (face < ray.range[0] - CONTACT_EPSILON || face > ray.range[1] + CONTACT_EPSILON) return { kind: "unfit", reason: "contact outside possible face interval" };
  return { kind: "hit", face };
}

/** Inverse bounds of monotone clamp(raw,-m,m)+m, including the zero plateau. */
function lowerMaximum(raw: number, delta: number): number {
  return raw >= 0 ? (delta <= 2 * raw ? delta / 2 : delta - raw) : delta <= 0 ? 0 : delta - raw;
}
function upperMaximum(raw: number, delta: number): number {
  return raw >= 0 ? (delta <= 2 * raw ? delta / 2 : delta - raw) : delta < 0 ? -Infinity : delta === 0 ? -raw : delta - raw;
}

/** All twelve faces at three distinct absolute seeds constrain a continuous feasible interval. */
export function verdict(readings: readonly FaceReading[]): OffsetVerdict {
  if (readings.some(r => !r.unchanged || !Number.isFinite(r.face))) return "unmeasured";
  const groups = new Map<string, Set<string>>();
  for (const r of readings) {
    const key = JSON.stringify(r.cell), group = groups.get(key) ?? new Set<string>();
    group.add(`${r.axis}/${r.edge}`); groups.set(key, group);
  }
  const seeds = new Set(readings.map(r => JSON.stringify(horizontalOffset(r.cell[0], r.cell[2], 0.25))));
  if (groups.size < 3 || seeds.size < 3 || [...groups.values()].some(g => g.size !== 4)) return "unmeasured";
  const constraints = readings.map(r => ({ raw: horizontalOffset(r.cell[0], r.cell[2], 0.25)[r.axis === 0 ? "x" : "z"],
    delta: r.face - r.cell[r.axis] - r.shape[r.axis + (r.edge === "max" ? 3 : 0)]! }));
  if (constraints.every(c => Math.abs(c.delta) <= CONTACT_EPSILON)) return "none";
  let lo = 0, hi = 0.25;
  for (const { raw, delta } of constraints) {
    lo = Math.max(lo, lowerMaximum(raw, delta - CONTACT_EPSILON));
    hi = Math.min(hi, upperMaximum(raw, delta + CONTACT_EPSILON));
  }
  if (lo > hi) return "unfit";
  const extreme = constraints.find(c => c.raw === 0.25);
  if (!extreme) return "unmeasured";
  const xz = Math.max(lo, Math.min(hi, extreme.delta / 2)), uncertainty = Math.max(xz - lo, hi - xz);
  if (!(xz > 0 && xz <= 0.25) || uncertainty > CONTACT_EPSILON) return "unmeasured";
  return { xz, interval: [lo, hi], uncertainty };
}

export interface MeasurementSummary { readonly protocol: string; readonly version: string; readonly blocks: Readonly<Record<string, { readonly verdict: OffsetVerdict }>> }
export function validMaximum(value: MeasuredMaximum): boolean {
  const [lo, hi] = value.interval;
  return [value.xz, lo, hi, value.uncertainty].every(Number.isFinite) && value.xz > 0 && value.xz <= 0.25
    && lo >= 0 && lo <= value.xz && value.xz <= hi && hi <= 0.25 && value.uncertainty >= 0 && value.uncertainty <= CONTACT_EPSILON
    && Math.max(value.xz - lo, hi - value.xz) <= value.uncertainty + Number.EPSILON;
}

/** Numeric tolerance applies only to proven maxima; protocol/version/positive identities remain exact. */
export function matchesMeasuredTable(note: MeasurementSummary, table: Readonly<Record<string, Readonly<Record<string, number>>>>): boolean {
  if (note.protocol !== CONTACT_PROTOCOL || !note.version || !Object.hasOwn(table, note.version)) return false;
  const positives = Object.entries(note.blocks).filter(([, p]) => typeof p.verdict === "object");
  const shipped = table[note.version]!;
  if (Object.values(note.blocks).some(p => p.verdict === "unfit") || positives.length !== Object.keys(shipped).length) return false;
  return positives.every(([name, p]) => {
    const v = p.verdict as MeasuredMaximum, m = shipped[name];
    return validMaximum(v) && m !== undefined && Number.isFinite(m) && m > 0 && m <= 0.25
      && m + CONTACT_EPSILON >= v.interval[0] && m - CONTACT_EPSILON <= v.interval[1]
      && v.xz >= m - 2 * CONTACT_EPSILON && v.xz <= m + 2 * CONTACT_EPSILON;
  });
}
