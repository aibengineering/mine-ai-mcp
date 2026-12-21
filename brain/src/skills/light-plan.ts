// Lighting a home (plan 2026-12-11-l6-light-at-home, spec D2-D3): the zones of a home, their free spots, the lights already
// there, and the grid of torches that still has to be placed. Pure: reads come in as `BlockArea`, nothing is sent to the game.
import { planTemplate } from "../building/plan.ts";
import { templateOfHouse } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import { areaKey, type BlockArea, type Position, type ProtectedArea } from "../runtime-client.ts";
import { LEVELING_LABEL } from "./protected-areas.ts";

/** The two zones a bot can light: the room inside its home, and the home's area around it. */
export type LightZone = "interior" | "area";

/** An axis-aligned box of cells, both corners inside it. */
export interface LightBox {
  readonly min: Position;
  readonly max: Position;
}

/** The area's ring around the home box on x and z: the doorstep and the way in (estimate, spec D2). */
export const HOME_AREA_RING = 8;
/** How near (blocks, square distance on x and z) an own protected area must come to the home box to be part of its area. */
export const HOME_AREA_REACH = 16;
/** The most rows of the area above and below the door: every box is cut to them, the ring keeps the home box's own rows (estimate, spec D2). */
export const HOME_AREA_HEIGHT = 6;
/** The most the area is across on x and z, centred on the door. */
export const MAX_ZONE_SIDE = 48;
/** How far (blocks, horizontal) from the door the bot reads or lights its home. */
export const HOME_LIGHT_RANGE = 48;

/** The game tags of a cell a block can be placed in; the game's own judgement of what a placed block replaces (as `claim-sign.ts`). */
const FREE_CELL_TAGS: readonly string[] = ["air", "replaceable"];
/** The game tag of leaves: a leaf top is no ground (a torch there burns away with the tree). */
const LEAVES_TAG = "leaves";

/**
 * The spacing, in blocks on x and z, of the torches of both zones, from the light of the block placed. A point's square
 * reaches half a spacing on each of two axes, so `spacing` blocks Manhattan; the other half of the light covers the
 * snap of the spot (up to half a spacing) and slopes (estimate; overworld monsters spawn only at block light 0:
 * minecraft-data 1.21.3 `loginPacket.json` `monster_spawn_block_light_limit` 0, **unverified** for our 1.21.4 server).
 * One spacing for both zones and no persona key or step field for it: the owner will parameterise it later (O2,
 * 2026-12-11: "put the same spacing for now and that's it, we will parameter this later"). Below 1 the block is too dim.
 */
export function lightSpacing(emitLight: number): number {
  return Math.floor((emitLight - 1) / 2);
}

/** The cells of a home's plan, re-planned from its record as `set-home.ts` does for its box; none when the record's template is no longer known. */
function homePlanCells({ house }: HomeRecord) {
  const template = templateOfHouse(house);
  return template === undefined ? [] : planTemplate(template, { door: house.door, facing: house.facing }, house.materials, house.shapes, house.plainRoles).cells;
}

/** The cells one above each floor cell of the home's plan: the room's standing cells, doorstep and walls not among them. */
export function roomCells(home: HomeRecord): Position[] {
  return homePlanCells(home).filter((cell) => cell.role === "floor").map(({ x, y, z }) => ({ x, y: y + 1, z }));
}

/**
 * The box a read of the room covers: the floor row (the support under the cells) up to the top of the room's air, over
 * the floor's columns.
 */
export function roomBox(home: HomeRecord): LightBox {
  const cells = homePlanCells(home);
  const floor = cells.filter((cell) => cell.role === "floor");
  const columns = new Set(floor.map((cell) => `${cell.x},${cell.z}`));
  const top = Math.max(...cells.filter((cell) => cell.role === "air" && columns.has(`${cell.x},${cell.z}`)).map((cell) => cell.y));
  return {
    min: { x: Math.min(...floor.map((cell) => cell.x)), y: Math.min(...floor.map((cell) => cell.y)), z: Math.min(...floor.map((cell) => cell.z)) },
    max: { x: Math.max(...floor.map((cell) => cell.x)), y: top, z: Math.max(...floor.map((cell) => cell.z)) },
  };
}

/** The box cut to `limit`; null when nothing of it is left. */
function cutTo(box: LightBox, limit: LightBox): LightBox | null {
  const min = { x: Math.max(box.min.x, limit.min.x), y: Math.max(box.min.y, limit.min.y), z: Math.max(box.min.z, limit.min.z) };
  const max = { x: Math.min(box.max.x, limit.max.x), y: Math.min(box.max.y, limit.max.y), z: Math.min(box.max.z, limit.max.z) };
  return min.x > max.x || min.y > max.y || min.z > max.z ? null : { min, max };
}

/** The gap in blocks between two boxes on one axis: 0 where they overlap, else the difference of the nearest faces. */
function gapOf(a: { readonly min: number; readonly max: number }, b: { readonly min: number; readonly max: number }): number {
  return Math.max(0, a.min - b.max, b.min - a.max);
}

/**
 * The boxes of the home's area: its box grown by {@link HOME_AREA_RING} on x and z, plus every protected area of `self`
 * (a leveling margin never) within {@link HOME_AREA_REACH} blocks of the home box on x and on z. Each is cut to
 * {@link HOME_AREA_HEIGHT} rows above and below the door and to {@link MAX_ZONE_SIDE} cells on x and z around the door
 * (door - 24 .. door + 23: an even width has no middle cell), and one cut to nothing is dropped. The ring comes first.
 */
export function areaBoxes(home: HomeRecord, areas: readonly ProtectedArea[], self: string): LightBox[] {
  const { door } = home;
  const reach = HOME_AREA_REACH;
  const half = MAX_ZONE_SIDE / 2;
  const limit: LightBox = {
    min: { x: door.x - half, y: door.y - HOME_AREA_HEIGHT, z: door.z - half },
    max: { x: door.x + half - 1, y: door.y + HOME_AREA_HEIGHT, z: door.z + half - 1 },
  };
  const ring: LightBox = {
    min: { x: home.min.x - HOME_AREA_RING, y: home.min.y, z: home.min.z - HOME_AREA_RING },
    max: { x: home.max.x + HOME_AREA_RING, y: home.max.y, z: home.max.z + HOME_AREA_RING },
  };
  const near = areas.filter((area) => area.owner === self && !area.label.startsWith(LEVELING_LABEL)
    && gapOf({ min: area.min.x, max: area.max.x }, { min: home.min.x, max: home.max.x }) <= reach
    && gapOf({ min: area.min.z, max: area.max.z }, { min: home.min.z, max: home.max.z }) <= reach);
  return [ring, ...near].map((box) => cutTo(box, limit)).filter((box): box is LightBox => box !== null);
}

/** Every cell of the boxes, once each (the boxes may overlap). */
export function boxCells(boxes: readonly LightBox[]): Position[] {
  const cells = new Map<string, Position>();
  for (const box of boxes) for (const cell of cellsOfBox(box)) cells.set(areaKey(cell.x, cell.y, cell.z), cell);
  return [...cells.values()];
}

function* cellsOfBox({ min, max }: LightBox): Generator<Position> {
  for (let x = min.x; x <= max.x; x += 1) {
    for (let y = min.y; y <= max.y; y += 1) for (let z = min.z; z <= max.z; z += 1) yield { x, y, z };
  }
}

function contains(box: LightBox, { x, y, z }: Position): boolean {
  return inColumn(box, x, z) && y >= box.min.y && y <= box.max.y;
}

/** Whether the column (x, z) crosses the box, at any height. */
function inColumn({ min, max }: LightBox, x: number, z: number): boolean {
  return x >= min.x && x <= max.x && z >= min.z && z <= max.z;
}

/** The home box, whose columns the area never lights (walls and roof are not ground); `planLight`'s `excluded` for the area. */
export function footprintOf(home: HomeRecord): LightBox {
  return { min: home.min, max: home.max };
}

/** The kind of the block read at a cell; undefined when the cell was not read. */
function kindAt(read: BlockArea, { x, y, z }: Position) {
  const name = read.blocks.get(areaKey(x, y, z));
  return name === undefined ? undefined : read.kinds[name];
}

/**
 * Whether a torch can stand in `cell`: it is read and known, free (the game's tags `air` or `replaceable`) and not a
 * fluid (seagrass is replaceable and holds water), the cell above is not solid, and the block below is a full cube (a
 * fluid is never one: the runtime's kinds give no block both) that is no leaves. A cell above the read is not judged but
 * one below it is a no spot: a reader gives every box one row below its lowest cell.
 */
function isSpot(read: BlockArea, cell: Position): boolean {
  const here = kindAt(read, cell);
  if (here === undefined || here.known === false || here.fluid === true || !FREE_CELL_TAGS.some((tag) => here.tags?.includes(tag) === true)) return false;
  if (kindAt(read, { ...cell, y: cell.y + 1 })?.solid === true) return false;
  const below = kindAt(read, { ...cell, y: cell.y - 1 });
  return below !== undefined && below.known !== false && below.fullCube === true && below.tags?.includes(LEAVES_TAG) !== true;
}

/**
 * The cells of `cells` where a torch can stand in `zone`: {@link isSpot}, never inside a box of another player
 * (`foreign`), and for the area never in a column of the home box's footprint (its walls and roof are not ground).
 */
export function zoneSpots(read: BlockArea, cells: readonly Position[], home: HomeRecord, zone: LightZone, foreign: readonly ProtectedArea[]): Position[] {
  return cells.filter((cell) => isSpot(read, cell)
    && !foreign.some((area) => contains(area, cell))
    && (zone === "interior" || !inColumn(footprintOf(home), cell.x, cell.z)));
}

/** A cell giving light, and how much (game data: the block kind's `emitLight`). */
export interface PlacedLight {
  readonly at: Position;
  readonly emitLight: number;
}

/**
 * The lights of the read that count for a zone: for the room only those inside its walls, for the area every one but
 * those inside the home's box (a wall stops light).
 */
export function zoneLights(read: BlockArea, home: HomeRecord, zone: LightZone): PlacedLight[] {
  const room = roomBox(home);
  const lights: PlacedLight[] = [];
  for (const [key, name] of read.blocks) {
    const emitLight = read.kinds[name]?.emitLight ?? 0;
    if (emitLight <= 0) continue;
    const [x, y, z] = key.split(",").map(Number) as [number, number, number];
    const at = { x, y, z };
    if (zone === "interior" ? contains(room, at) : !contains(home, at)) lights.push({ at, emitLight });
  }
  return lights;
}

/**
 * What a zone still needs: `uncovered` are the spots chosen for the grid points no light reaches (each counts as a light
 * of the block's own for the points after it), `noSpot` the uncovered points with no place to stand a torch, `points`
 * all the grid points of the zone.
 */
export interface LightPlan {
  readonly uncovered: readonly Position[];
  readonly noSpot: number;
  readonly points: number;
}

const manhattan = (a: Position, b: Position) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);

/** The spot nearest the point within `radius` on x and z, ties to the cell nearest the door's height, then the lowest x, z, y. */
function nearestSpot(byColumn: ReadonlyMap<string, readonly Position[]>, point: Position, radius: number, doorY: number): Position | undefined {
  const near: Position[] = [];
  for (let dx = -radius; dx <= radius; dx += 1) for (let dz = -radius; dz <= radius; dz += 1) near.push(...byColumn.get(`${point.x + dx},${point.z + dz}`) ?? []);
  const across = (spot: Position) => (spot.x - point.x) ** 2 + (spot.z - point.z) ** 2;
  return near.sort((a, b) => across(a) - across(b) || Math.abs(a.y - doorY) - Math.abs(b.y - doorY) || a.x - b.x || a.z - b.z || a.y - b.y)[0];
}

/**
 * Grid points every `spacing` blocks on x and z from the zone's min corner, kept where a box of the zone stands. In order
 * (x, then z) a point is covered when a light `L` (one read, or one this plan chose) leaves its light at the point's
 * square: `manhattan(L, point) + spacing <= L.emitLight - 1`, the point at the door's height. An uncovered point takes
 * the spot nearest it within half a spacing ({@link nearestSpot}); none counts as `noSpot`. No light computation.
 * `zone` is where the grid stands and its anchor, not the spots: a furnished corner still anchors the grid. A point in a
 * column of `excluded` (the home's footprint for the area, which {@link zoneSpots} gives no spot) is no point of the zone.
 */
export function planLight(spots: readonly Position[], lights: readonly PlacedLight[], spacing: number, emitLight: number, doorY: number, zone: readonly LightBox[], excluded: readonly LightBox[] = []): LightPlan {
  if (!(spacing >= 1)) throw new Error(`[LIGHT_SPACING] a light grid needs a spacing of at least 1 block, got ${spacing}`);
  const byColumn = new Map<string, Position[]>();
  for (const spot of spots) byColumn.set(`${spot.x},${spot.z}`, [...byColumn.get(`${spot.x},${spot.z}`) ?? [], spot]);
  const from = { x: Math.min(...zone.map((box) => box.min.x)), z: Math.min(...zone.map((box) => box.min.z)) };
  const to = { x: Math.max(...zone.map((box) => box.max.x)), z: Math.max(...zone.map((box) => box.max.z)) };
  const radius = Math.floor(spacing / 2);
  const shining: PlacedLight[] = [...lights];
  const uncovered: Position[] = [];
  let [noSpot, points] = [0, 0];
  for (let x = from.x; x <= to.x; x += spacing) {
    for (let z = from.z; z <= to.z; z += spacing) {
      if (!zone.some((box) => inColumn(box, x, z)) || excluded.some((box) => inColumn(box, x, z))) continue;
      points += 1;
      const point = { x, y: doorY, z };
      if (shining.some((light) => manhattan(light.at, point) + spacing <= light.emitLight - 1)) continue;
      const spot = nearestSpot(byColumn, point, radius, doorY);
      if (spot === undefined) noSpot += 1;
      else { uncovered.push(spot); shining.push({ at: spot, emitLight }); }
    }
  }
  return { uncovered, noSpot, points };
}
