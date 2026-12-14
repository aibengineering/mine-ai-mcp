/** Loaded standing cells that can guide a crystal bow approach. */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { exactBlockGoal, type Goal, type WorldView } from "../../../navigation/index.js";
import { monotonicNow } from "../../../utils/index.js";
import { CHUNK_WIDTH, loadedColumns } from "../../../world/chunks.js";
import { standingCell } from "../../positioning/combat/geometry.js";

const MINIMUM_SHOT_RANGE_SQUARED = 13 ** 2;
// Vanilla only sends the crystal's explosion packet below 4096 squared blocks.
const EXPLOSION_RECEIPT_RANGE_SQUARED = 64 ** 2;
const OPENING_LIMIT = 32;
const SLICE_MS = 8; // Same scheduling cadence as navigation search.
const SECTION_VOLUME = CHUNK_WIDTH ** 3;
const SECTION_MASK = CHUNK_WIDTH - 1;

interface PackedSection {
  readonly solidBlockCount: number;
  readonly data: { readonly value?: number };
  get(position: Vec3): number;
}

interface ChunkColumn {
  readonly minY: number;
  readonly sections: readonly (PackedSection | undefined)[];
}

interface OpeningSearch {
  readonly bot: Bot;
  readonly world: WorldView;
  readonly target: Vec3;
  readonly revision: string;
  readonly signal: AbortSignal;
  readonly obsolete: () => boolean;
  readonly eligible: (cell: Vec3) => boolean;
}

interface OpeningAttempt extends OpeningSearch {
  readonly settle: () => Promise<void>;
  readonly interrupted: () => boolean;
}

type OpeningResult = { readonly kind: "ready"; readonly goal: Goal } |
  { readonly kind: "changed" } | { readonly kind: "failed"; readonly reason: string };

/** Retry transient snapshot invalidations without keeping the approach body forever. */
export async function crystalOpeningAttempt(search: OpeningAttempt): Promise<OpeningResult> {
  // One snapshot and two fresh attempts tolerate transient drift without an endless rescan (QW7, 2026-12-03).
  for (let attempt = 0; attempt < 3; attempt++) {
    await search.settle();
    search.signal.throwIfAborted();
    if (search.interrupted()) return { kind: "changed" };
    const goal = await crystalOpeningGoal(search);
    if (goal) return { kind: "ready", goal };
    if (search.interrupted()) return { kind: "changed" };
  }
  return { kind: "failed", reason: "[CRYSTAL_OPENING_UNSTABLE] Three opening scans were invalidated before a navigation goal was ready. Let position and footing settle, then retry the crystal request." };
}

/** The feet must be outside the blast and inside the explosion receipt range. */
export function inCrystalFiringBand(distanceSquared: number): boolean {
  return distanceSquared >= MINIMUM_SHOT_RANGE_SQUARED && distanceSquared < EXPLOSION_RECEIPT_RANGE_SQUARED;
}

/** Distance to the nearest possible centred feet in a section. */
function nearestFeetDistanceSquared(point: Vec3, origin: Vec3): number {
  const axis = (value: number, first: number) => Math.max(first - value, value - (first + CHUNK_WIDTH - 1), 0);
  return axis(point.x, origin.x) ** 2 + axis(point.y, origin.y) ** 2 + axis(point.z, origin.z) ** 2;
}

/** Snapshot the loaded domain and put the nearest possible openings first. */
function firingSections(bot: Bot, start: Vec3, target: Vec3) {
  return loadedColumns<ChunkColumn>(bot.world).flatMap(({ chunkX, chunkZ, column }) =>
    column.sections.flatMap((section, index) => {
      if (!section?.solidBlockCount) return [];
      const origin = new Vec3(chunkX * CHUNK_WIDTH + 0.5, column.minY + index * CHUNK_WIDTH + 1, chunkZ * CHUNK_WIDTH + 0.5);
      if (nearestFeetDistanceSquared(target, origin) >= EXPLOSION_RECEIPT_RANGE_SQUARED) return [];
      const farthestAxis = (value: number, first: number) => Math.max(Math.abs(first - value), Math.abs(first + CHUNK_WIDTH - 1 - value));
      if (farthestAxis(target.x, origin.x) ** 2 + farthestAxis(target.y, origin.y) ** 2 + farthestAxis(target.z, origin.z) ** 2 <
        MINIMUM_SHOT_RANGE_SQUARED) return [];
      return [{ chunkX, chunkZ, index, origin, distance: nearestFeetDistanceSquared(start, origin) }];
    })).sort((left, right) => left.distance - right.distance);
}

/** Keep hints local to the attempt, yielding before the next cell after each compute slice. */
export async function crystalOpeningGoal(search: OpeningSearch): Promise<Goal | null> {
  const { bot, target, signal, obsolete, eligible, world, revision } = search;
  signal.throwIfAborted();
  const start = bot.entity.position.clone();
  const startCell = start.floored();
  const openings: { cell: Vec3; distance: number }[] = [];
  const local = new Vec3(0, 0, 0);
  const sections = firingSections(bot, start, target);
  const invalidated = () => {
    signal.throwIfAborted();
    return obsolete() || !bot.entity.position.floored().equals(startCell);
  };
  const invalidatedAfterTurn = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    return invalidated();
  };
  // Give observations a turn after taking the snapshot and before its first packed read.
  if (await invalidatedAfterTurn()) return null;
  let sliceStarted = monotonicNow();
  for (const { chunkX, chunkZ, index, origin, distance } of sections) {
    if (openings.length === OPENING_LIMIT && distance > openings.at(-1)!.distance) break;
    const column = bot.world.getColumn(chunkX, chunkZ) as unknown as ChunkColumn | undefined;
    const section = column?.sections[index];
    if (!section?.solidBlockCount) continue;
    for (let cellIndex = 0; cellIndex < SECTION_VOLUME; cellIndex++) {
      const sliceDue = monotonicNow() - sliceStarted >= SLICE_MS;
      if (sliceDue && await invalidatedAfterTurn()) return null;
      if (sliceDue) sliceStarted = monotonicNow();
      local.set(cellIndex & SECTION_MASK, cellIndex >> 8, (cellIndex >> 4) & SECTION_MASK);
      const state = section.data.value ?? section.get(local);
      if (bot.registry.blocksByStateId[state]?.boundingBox !== "block") continue;
      const feet = origin.plus(local);
      if (!inCrystalFiringBand(feet.distanceSquared(target))) continue;
      const distanceFromStart = feet.distanceSquared(start);
      if (openings.length === OPENING_LIMIT && distanceFromStart >= openings.at(-1)!.distance) continue;
      const cell = feet.floored();
      if (!standingCell(world, cell) || !eligible(cell)) continue;
      openings.push({ cell, distance: distanceFromStart });
      openings.sort((left, right) => left.distance - right.distance);
      if (openings.length > OPENING_LIMIT) openings.pop();
    }
  }
  if (invalidated()) return null;
  return guidedCrystalGoal(revision, openings.map(({ cell }) => cell), eligible);
}

/** A sampled cell prices the route; any supported live position can finish it. */
function guidedCrystalGoal(revision: string, cells: readonly Vec3[], eligible: OpeningSearch["eligible"]): Goal {
  const hints = cells.map(exactBlockGoal);
  return { resolve: observed => {
    const estimates = hints.map(hint => hint.resolve(observed)).flatMap(hint => hint.kind === "active" ? [hint.heuristic] : []);
    const estimate: (typeof estimates)[number] = node => {
      if (!estimates.length) return 0;
      let best = Number.POSITIVE_INFINITY;
      for (const value of estimates) best = Math.min(best, value(node));
      return best;
    };
    return { kind: "active", revision, heuristic: estimate, progress: estimate,
      isSatisfied: ({ feet }, view) => {
        const cell = new Vec3(feet.x, feet.y, feet.z);
        return standingCell(view, cell) && eligible(cell);
      } };
  } };
}
