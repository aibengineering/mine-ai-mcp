/**
 * An offline model of a navigation scene: its blocks (the YAML's `geometry` fills, the flat world under them, the blocks a
 * leg asks the server for), the sky and block light the game gives them (a light level falls by one a cell through
 * non-solid cells; open sky is 15; a torch is 14: `contract-measurements-light-armour-ticks.md`, the light bullet), and the
 * cheapest walk between two cells with and without the price of a dark cell (plan 2026-12-11-l5-death-trips-a2, Task 2:
 * 4 ticks a block, 4 more for a dark cell). It is how a scene is shown to prefer the tunnel before the price and the open
 * way after it without a server; the numbers of a real run come from the red runs. Never imported by a driver.
 */
import type { Scenario } from "mine-labs";
import { HOSTILE_CONTACT_RANGE } from "../../../src/survival/perception/combat/threats.ts";
import { isDarkLight, wayTouched, type Box, type NavLeg, type NavScene, type Point } from "./nav-scene.ts";

/** Ticks of an ordinary sprinted block (`HORIZONTAL_TICKS_PER_BLOCK`) and of the price of a dark cell. */
const BLOCK_TICKS = 4;
const DARK_TICKS = 4;
const FLOOR_Y = -61;
const FEET_Y = -60;
const MARGIN = 18;
const TORCH_LIGHT = 14;
/** Blocks that are no wall for the walk and for light. */
const TRANSPARENT = new Set(["air", "torch", "cave_air"]);

export interface SceneModel {
  readonly origin: Point;
  readonly size: Point;
  readonly solid: Uint8Array;
  readonly sky: Uint8Array;
  readonly block: Uint8Array;
  readonly hour: NavScene["hour"];
  /** Cells below the flat floor that the scene's `geometry` empties (a pocket in the dirt), as `x,y,z`; the model holds no cell there. */
  readonly pockets: ReadonlySet<string>;
}

interface Placed { readonly from: Point; readonly to: Point; readonly name: string }

function placedBlocks(scenario: Scenario, params: NavScene, legIndex: number): Placed[] {
  const fills = (scenario.geometry as readonly { fill?: { block: string; from: Point; to: Point } }[]).map((entry) => {
    if (!entry.fill) throw new Error("the model reads fill entries of `geometry` only");
    return { from: entry.fill.from, to: entry.fill.to, name: entry.fill.block };
  });
  const runtime = params.legs.slice(0, legIndex + 1).flatMap((leg) => [
    ...leg.fills.map(({ from, to, block }) => ({ from, to, name: block })),
    ...leg.place.map(({ at, block }) => ({ from: at, to: at, name: block })),
  ]);
  return [...fills, ...runtime];
}

const lowHigh = (blocks: readonly Placed[], axis: 0 | 1 | 2) => [
  Math.min(...blocks.map((b) => Math.min(b.from[axis], b.to[axis]))), Math.max(...blocks.map((b) => Math.max(b.from[axis], b.to[axis]))),
] as const;

/** The model of `scenario`: its geometry, and the blocks legs 0..`legIndex` ask the server for (none by default). */
export function buildSceneModel(scenario: Scenario, params: NavScene, legIndex = -1): SceneModel {
  const blocks = placedBlocks(scenario, params, legIndex);
  const [x0, x1] = lowHigh(blocks, 0), [, y1] = lowHigh(blocks, 1), [z0, z1] = lowHigh(blocks, 2);
  const origin: Point = [x0 - MARGIN, FLOOR_Y, z0 - MARGIN];
  const size: Point = [x1 - x0 + 1 + 2 * MARGIN, Math.max(y1, FEET_Y) + 3 - FLOOR_Y, z1 - z0 + 1 + 2 * MARGIN];
  const cells = size[0] * size[1] * size[2];
  const solid = new Uint8Array(cells), torch = new Uint8Array(cells);
  const at = (x: number, y: number, z: number) => ((x - origin[0]) * size[1] + (y - origin[1])) * size[2] + (z - origin[2]);
  for (let x = 0; x < size[0]; x++) for (let z = 0; z < size[2]; z++) solid[at(x + origin[0], FLOOR_Y, z + origin[2])] = 1;
  const pockets = new Set<string>();
  for (const { from, to, name } of blocks) {
    for (let x = Math.min(from[0], to[0]); x <= Math.max(from[0], to[0]); x++) for (let y = Math.min(from[1], to[1]); y <= Math.max(from[1], to[1]); y++)
      for (let z = Math.min(from[2], to[2]); z <= Math.max(from[2], to[2]); z++) {
        if (y < FLOOR_Y) { if (TRANSPARENT.has(name)) pockets.add(`${x},${y},${z}`); continue; }
        solid[at(x, y, z)] = TRANSPARENT.has(name) ? 0 : 1;
        torch[at(x, y, z)] = name === "torch" ? 1 : 0;
      }
  }
  const model = { origin, size, solid, pockets, hour: params.hour, sky: new Uint8Array(cells), block: new Uint8Array(cells) };
  fillLight(model, torch);
  return model;
}

/** The 6 neighbours of a cell index, as index offsets inside the grid (the caller checks the edges). */
function neighbours(model: SceneModel, index: number): number[] {
  const [, sy, sz] = model.size;
  const z = index % sz, y = Math.floor(index / sz) % sy, x = Math.floor(index / (sz * sy));
  const out: number[] = [];
  if (x > 0) out.push(index - sy * sz); if (x < model.size[0] - 1) out.push(index + sy * sz);
  if (y > 0) out.push(index - sz); if (y < sy - 1) out.push(index + sz);
  if (z > 0) out.push(index - 1); if (z < sz - 1) out.push(index + 1);
  return out;
}

/** Spread `light` (seeded) through the non-solid cells, one level less each cell. */
function spread(model: SceneModel, light: Uint8Array, seeds: readonly number[]): void {
  const buckets: number[][] = Array.from({ length: 16 }, () => []);
  for (const index of seeds) buckets[light[index]!]!.push(index);
  for (let level = 15; level >= 2; level--) {
    for (const index of buckets[level]!) {
      if (light[index] !== level) continue;
      for (const next of neighbours(model, index)) if (!model.solid[next] && light[next]! < level - 1) { light[next] = level - 1; buckets[level - 1]!.push(next); }
    }
  }
}

function fillLight(model: SceneModel, torch: Uint8Array): void {
  const [sx, sy, sz] = model.size;
  const skySeeds: number[] = [], blockSeeds: number[] = [];
  for (let x = 0; x < sx; x++) for (let z = 0; z < sz; z++) {
    let covered = false;
    for (let y = sy - 1; y >= 0; y--) {
      const index = (x * sy + y) * sz + z;
      if (model.solid[index]) covered = true;
      else if (!covered) { model.sky[index] = 15; skySeeds.push(index); }
      if (torch[index]) { model.block[index] = TORCH_LIGHT; blockSeeds.push(index); }
    }
  }
  spread(model, model.sky, skySeeds);
  spread(model, model.block, blockSeeds);
}

const indexOf = (model: SceneModel, [x, y, z]: Point) => ((x - model.origin[0]) * model.size[1] + (y - model.origin[1])) * model.size[2] + (z - model.origin[2]);
const insideModel = (model: SceneModel, [x, y, z]: Point) => x >= model.origin[0] && y >= model.origin[1] && z >= model.origin[2] &&
  x < model.origin[0] + model.size[0] && y < model.origin[1] + model.size[1] && z < model.origin[2] + model.size[2];

export function solidAt(model: SceneModel, cell: Point): boolean {
  if (cell[1] <= FLOOR_Y) return !model.pockets.has(cell.join(","));
  return insideModel(model, cell) ? model.solid[indexOf(model, cell)] === 1 : false;
}

/** Sky and block light of a cell; a cell above the model is open sky. */
export function lightOf(model: SceneModel, cell: Point): { sky: number; block: number } {
  if (!insideModel(model, cell)) return { sky: cell[1] >= FLOOR_Y ? 15 : 0, block: 0 };
  const index = indexOf(model, cell);
  return { sky: model.sky[index]!, block: model.block[index]! };
}

const walkable = (model: SceneModel, x: number, z: number) =>
  solidAt(model, [x, FLOOR_Y, z]) && !solidAt(model, [x, FEET_Y, z]) && !solidAt(model, [x, FEET_Y + 1, z]);

/** The price rule of Task 2: by day no light at all; at night, in the overworld, no block light. */
const isDark = (model: SceneModel, x: number, z: number) => isDarkLight(lightOf(model, [x, FEET_Y, z]), model.hour);

interface Walk { readonly cost: number; readonly cells: readonly (readonly [number, number])[] }

/** A binary min-heap of `[priority, x, z]`. */
class Frontier {
  readonly #items: [number, number, number][] = [];
  get size() { return this.#items.length; }
  push(item: [number, number, number]): void {
    const items = this.#items;
    items.push(item);
    for (let at = items.length - 1; at > 0;) {
      const parent = (at - 1) >> 1;
      if (items[parent]![0] <= items[at]![0]) break;
      [items[parent], items[at]] = [items[at]!, items[parent]!];
      at = parent;
    }
  }
  pop(): [number, number, number] {
    const items = this.#items, top = items[0]!, last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      for (let at = 0;;) {
        const [left, right] = [2 * at + 1, 2 * at + 2];
        let least = at;
        if (left < items.length && items[left]![0] < items[least]![0]) least = left;
        if (right < items.length && items[right]![0] < items[least]![0]) least = right;
        if (least === at) break;
        [items[least], items[at]] = [items[at]!, items[least]!];
        at = least;
      }
    }
    return top;
  }
}

/** Cheapest walk (8 moves, no cut corner) over the feet layer from `start` to the first cell `atGoal` accepts, avoiding the cells `forbidden` says. */
function cheapestWalk(model: SceneModel, start: readonly [number, number], atGoal: (x: number, z: number) => boolean, price: boolean, forbidden: (x: number, z: number) => boolean): Walk | null {
  const [sx, , sz] = model.size, [ox, , oz] = model.origin;
  const id = (x: number, z: number) => (x - ox) * sz + (z - oz);
  const cost = new Float64Array(sx * sz).fill(Infinity), from = new Int32Array(sx * sz).fill(-1);
  const open = new Frontier();
  open.push([0, start[0], start[1]]);
  cost[id(start[0], start[1])] = 0;
  let end: readonly [number, number] | null = null;
  while (open.size > 0) {
    const [spent, x, z] = open.pop();
    if (spent > cost[id(x, z)]!) continue;
    if (atGoal(x, z)) { end = [x, z]; break; }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
      const [nx, nz] = [x + dx, z + dz];
      if (nx < ox || nz < oz || nx >= ox + sx || nz >= oz + sz || !walkable(model, nx, nz) || forbidden(nx, nz)) continue;
      if (dx !== 0 && dz !== 0 && (!walkable(model, x + dx, z) || !walkable(model, x, z + dz))) continue;
      const step = (dx !== 0 && dz !== 0 ? Math.SQRT2 : 1) * BLOCK_TICKS + (price && isDark(model, nx, nz) ? DARK_TICKS : 0);
      if (spent + step < cost[id(nx, nz)]!) { cost[id(nx, nz)] = spent + step; from[id(nx, nz)] = id(x, z); open.push([spent + step, nx, nz]); }
    }
  }
  if (end === null) return null;
  const cells: [number, number][] = [];
  for (let at = id(end[0], end[1]); at !== -1; at = from[at]!) cells.push([Math.floor(at / sz) + ox, (at % sz) + oz]);
  return { cost: cost[id(end[0], end[1])]!, cells: cells.reverse() };
}

export interface PhaseCosts {
  /** The way (or ways joined by `+`) the cheapest route touches. */
  readonly best: string;
  /** The cheapest route that keeps out of every other way's boxes, per way; Infinity when there is none. */
  readonly byWay: Record<string, number>;
}

const inAny = (boxes: readonly Box[], x: number, z: number) => boxes.some(({ min, max }) => x >= min[0] && x <= max[0] && z >= min[2] && z <= max[2]);

function legGoal(params: NavScene, leg: NavLeg): readonly [number, number] {
  const { x, z } = leg.call.input as { x?: number; z?: number };
  if (typeof x === "number" && typeof z === "number") return [x, z];
  const entity = params.entities[0];
  if (!entity) throw new Error(`leg ${leg.name} has no goal`);
  return [Math.floor(entity.at[0]), Math.floor(entity.at[2])];
}

/** Where a leg starts: the scene's start, or the goal of the leg before (the walk ends there). */
function legStart(params: NavScene, leg: NavLeg): readonly [number, number] {
  const index = params.legs.indexOf(leg);
  return index === 0 ? [params.start[0], params.start[2]] : legGoal(params, params.legs[index - 1]!);
}

/**
 * What ends a leg's walk: its cell, or for a hunt (`collect_mob_drop`) any cell within the hunt's contact range of the quarry
 * (`hunt-mob.ts:685` hands `HOSTILE_CONTACT_RANGE` to `nearEntityGoal`, which measures from the feet cell's centre to the entity).
 */
function goalTest(params: NavScene, leg: NavLeg): (x: number, z: number) => boolean {
  const [gx, gz] = legGoal(params, leg);
  if (leg.call.action !== "collect_mob_drop") return (x, z) => x === gx && z === gz;
  const entity = params.entities[0]!;
  return (x, z) => Math.hypot(x + 0.5 - (entity.at[0] + 0.5), z + 0.5 - (entity.at[2] + 0.5)) <= HOSTILE_CONTACT_RANGE;
}

/** The cost of the cheapest route of one leg, before the price (today) and after it, and the way each phase picks. */
export function routeCosts(model: SceneModel, params: NavScene, leg: NavLeg): { before: PhaseCosts; after: PhaseCosts } {
  const [start, goal] = [legStart(params, leg), goalTest(params, leg)];
  const phase = (price: boolean): PhaseCosts => {
    const best = cheapestWalk(model, start, goal, price, () => false);
    const touched = best ? wayTouched(best.cells.map(([x, z]) => [x + 0.5, FEET_Y, z + 0.5]), params.ways) : [];
    const byWay: Record<string, number> = {};
    for (const name of Object.keys(params.ways)) {
      const others = Object.entries(params.ways).filter(([other]) => other !== name).flatMap(([, boxes]) => boxes);
      byWay[name] = cheapestWalk(model, start, goal, price, (x, z) => inAny(others, x, z))?.cost ?? Infinity;
    }
    return { best: touched.join("+"), byWay };
  };
  return { before: phase(false), after: phase(true) };
}
