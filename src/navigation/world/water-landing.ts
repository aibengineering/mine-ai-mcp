import { footprintColumns, PLAYER_HALF_WIDTH, PLAYER_STANDING_HEIGHT, PLAYER_STEP_HEIGHT, PLAYER_VELOCITY_EPSILON } from "../../world/player-physics.js";
import type { BlockObservation, BlockPosition, Position3, WorldView } from "./world.js";
import { isDry, isSafeSupport } from "./block-geometry.js";

type LandingWorld = Pick<WorldView, "blockAt">;
type HorizontalAxis = "x" | "z";
interface Interval { min: number; max: number }
type Footprint = Record<HorizontalAxis, Interval>;

export interface WaterLanding {
  readonly cell: BlockPosition;
  readonly ticks: number;
  readonly drop: number;
}
/**
 * Deliberately admits full safe floors with open air above; partial/waterlogged supports need separate qualification.
 *
 * A waterloggable floor is refused because the pour never reaches the cell: a
 * bucket aimed at the top face of leaves, a slab or stairs fills that block
 * instead of placing a source above it, and the body lands dry on a floor that
 * still stops it. A live 32-block bucket drop onto oak leaves was fatal.
 */
export function waterableLanding(world: Pick<WorldView, "blockAt">, cell: BlockPosition): boolean {
  const floor = world.blockAt(cell.x, cell.y - 1, cell.z);
  const feet = world.blockAt(cell.x, cell.y, cell.z);
  const head = world.blockAt(cell.x, cell.y + 1, cell.z);
  return floor.kind === "loaded" && floor.geometry.fullCube && isSafeSupport(floor) &&
    !floor.traits.waterlogged && !floor.traits.waterloggable && !floor.traits.falling &&
    feet.kind === "loaded" && feet.traits.empty && feet.traits.liquid === null && !feet.traits.waterlogged && !feet.traits.damaging &&
    head.kind === "loaded" && head.traits.empty && head.traits.liquid === null && !head.traits.waterlogged && !head.traits.damaging;
}
/** Conservative swept body clearance: a wall or partial ledge invalidates the free-flight forecast. */
function clearBodySweep(world: Pick<WorldView, "blockAt">, from: Position3, to: Position3): boolean {
  for (let x = Math.floor(Math.min(from.x, to.x) - 0.299); x <= Math.floor(Math.max(from.x, to.x) + 0.299); x++)
    for (let z = Math.floor(Math.min(from.z, to.z) - 0.299); z <= Math.floor(Math.max(from.z, to.z) + 0.299); z++)
      for (let y = Math.floor(Math.min(from.y, to.y) + 0.001); y <= Math.floor(Math.max(from.y, to.y) + 1.799); y++) {
        const block = world.blockAt(x, y, z);
        if (block.kind === "unloaded" || block.collisionShapes.length || block.traits.liquid || block.traits.damaging) return false;
      }
  return true;
}

function nearestWaterable(world: LandingWorld, contacts: BlockPosition[], { x, z }: Position3) {
  const distance = (cell: BlockPosition) => (cell.x + 0.5 - x) ** 2 + (cell.z + 0.5 - z) ** 2;
  return contacts.filter(cell => waterableLanding(world, cell)).sort((a, b) => distance(a) - distance(b))[0];
}

function freeFlightFloor(world: LandingWorld, from: Position3, to: Position3, y: number) {
  const contacts: BlockPosition[] = [];
  for (let x = Math.floor(Math.min(from.x, to.x) - 0.299); x <= Math.floor(Math.max(from.x, to.x) + 0.299); x++)
    for (let z = Math.floor(Math.min(from.z, to.z) - 0.299); z <= Math.floor(Math.max(from.z, to.z) + 0.299); z++) {
      const floor = world.blockAt(x, y - 1, z);
      if (floor.kind === "unloaded") return null;
      if (floor.collisionShapes.length || floor.traits.liquid) contacts.push({ x, y, z });
    }
  return contacts;
}

/** Include raised corners reached by the unrestricted horizontal step. */
function freeFlightContact(world: LandingWorld, from: Position3, to: Position3): BlockPosition | "unloaded" | null | undefined {
  for (let y = Math.floor(from.y) + 1; y >= Math.floor(to.y); y--) {
    if (y > from.y + 0.001 || y < to.y - 0.001) continue;
    const contacts = freeFlightFloor(world, from, to, y);
    if (!contacts) return "unloaded";
    if (!contacts.length) continue;
    const arrivals = contacts.filter(({ x, z }) =>
      x + 1 > to.x - 0.299 && x < to.x + 0.299 && z + 1 > to.z - 0.299 && z < to.z + 0.299);
    const cell = nearestWaterable(world, arrivals, to);
    return cell && clearBodySweep(world, from, { ...to, y: cell.y }) ? cell : null;
  }
}

const overlaps = ({ min, max }: Interval, column: number) => min < column + 1 && max > column;
const span = (from: number, to = from): Interval =>
  ({ min: Math.min(from, to) - PLAYER_HALF_WIDTH, max: Math.max(from, to) + PLAYER_HALF_WIDTH });
const dryAndSafe = (block: BlockObservation): block is Extract<BlockObservation, { kind: "loaded" }> =>
  block.kind === "loaded" && isDry(block) && !block.traits.damaging && !block.traits.entangling;

function clearStandingColumn(world: LandingWorld, x: number, z: number, feet: number, head: number): boolean {
  const below = world.blockAt(x, feet - 1, z);
  if (below.kind === "loaded" && below.collisionShapes.some(box => box.maxY > 1)) return false;
  for (let y = feet; y < head; y++) {
    const block = world.blockAt(x, y, z);
    if (!dryAndSafe(block) || block.collisionShapes.length) return false;
  }
  return true;
}

function clearStandingSweep(world: LandingWorld, footprint: Footprint, feet: number, head: number): boolean {
  for (let x = Math.floor(footprint.x.min); x < footprint.x.max; x++)
    for (let z = Math.floor(footprint.z.min); z < footprint.z.max; z++)
      if (!clearStandingColumn(world, x, z, feet, head)) return false;
  return true;
}

/** Find the first contact under the original footprint, before Minecraft resolves horizontal displacement. */
function verticalContacts(world: LandingWorld, from: Position3, nextY: number, footprint: Footprint) {
  const columns = [...footprintColumns(from)].filter(({ x, z }) => overlaps(footprint.x, x) && overlaps(footprint.z, z));
  for (let y = Math.floor(from.y); y >= Math.floor(nextY) - 1; y--) {
    const contacts: BlockPosition[] = [];
    for (const { x, z } of columns) {
      const block = world.blockAt(x, y, z);
      if (y + 1 > nextY && !dryAndSafe(block)) return null;
      if (block.kind !== "loaded" || !block.collisionShapes.some(box => y + box.maxY >= nextY)) continue;
      const cell = { x, y: y + 1, z };
      if (cell.y > from.y || cell.y < nextY || !dryAndSafe(block) || !waterableLanding(world, cell)) return null;
      contacts.push(cell);
    }
    if (contacts.length)
      return clearStandingSweep(world, footprint, y + 1, from.y + PLAYER_STANDING_HEIGHT) ? contacts : null;
  }
  return null;
}

/** A terminal clip is provable when the swept transverse footprint fits in one column. */
function sideFace(world: LandingWorld, from: Position3, to: Position3, feet: number, axis: HorizontalAxis) {
  if (from[axis] === to[axis]) return null;
  const across = axis === "x" ? "z" : "x";
  const transverse = span(from[across], to[across]);
  const column = Math.floor(transverse.min);
  if (transverse.max > column + 1) return null;
  const positive = to[axis] > from[axis];
  const edge = positive ? "max" : "min";
  const start = span(from[axis])[edge], end = span(to[axis])[edge];
  const moving = span(from[axis], to[axis]);
  for (let face = positive ? Math.ceil(start) : Math.floor(start); positive ? face < end : face > end; face += positive ? 1 : -1) {
    const side = positive ? face : face - 1;
    const [x, z] = axis === "x" ? [side, column] : [column, side];
    const low = world.blockAt(x, feet, z), high = world.blockAt(x, feet + 1, z);
    if (!dryAndSafe(low) || !dryAndSafe(high)) return null;
    if (!low.collisionShapes.length && !high.collisionShapes.length) continue;
    if (![low, high].every(block => block.kind === "loaded" && block.geometry.fullCube &&
      isSafeSupport(block) && !block.traits.falling)) return null;
    moving[edge] = face;
    const swept = { x: transverse, z: transverse, [axis]: moving };
    if (!clearStandingSweep(world, swept, feet, feet + PLAYER_STANDING_HEIGHT)) return null;
    const endpoint = { ...to, y: feet, [axis]: face + (positive ? -PLAYER_HALF_WIDTH : PLAYER_HALF_WIDTH) };
    const clipped = span(endpoint[axis]);
    // Keep the touching bound exact, including on negative-axis faces (t00356 follow-up, 2026-11-26).
    clipped[edge] = face;
    return { endpoint, footprint: { x: span(endpoint.x), z: span(endpoint.z), [axis]: clipped } };
  }
  return null;
}

function terminalContact(world: LandingWorld, from: Position3, to: Position3): BlockPosition | null {
  const contacts = verticalContacts(world, from, to.y, { x: span(from.x), z: span(from.z) });
  if (!contacts?.length) return null;
  const feet = contacts[0]!.y;
  const clip = sideFace(world, from, to, feet, "x") ?? sideFace(world, from, to, feet, "z");
  if (!clip) return null;
  const remaining = contacts.filter(({ x, z }) => overlaps(clip.footprint.x, x) && overlaps(clip.footprint.z, z));
  return nearestWaterable(world, remaining, clip.endpoint) ?? null;
}

type Axis = HorizontalAxis | "y";
type BodyBox = Record<Axis, Interval>;

/** Preserve native bound-offset arithmetic instead of rebuilding a box from its rounded centre. */
function offsetBox(box: BodyBox, axis: Axis, distance: number): void {
  box[axis].min += distance;
  box[axis].max += distance;
}

/** Strict transverse overlap and full-cube offsets in native collider order. */
function clipBox(box: BodyBox, blocks: BlockPosition[], axis: Axis, distance: number): number {
  for (const block of blocks) {
    if (!(["x", "y", "z"] as const).every(other => other === axis || overlaps(box[other], block[other]))) continue;
    if (distance > 0 && box[axis].max <= block[axis]) distance = Math.min(block[axis] - box[axis].max, distance);
    else if (distance < 0 && box[axis].min >= block[axis] + 1) distance = Math.max(block[axis] + 1 - box[axis].min, distance);
  }
  return distance;
}

/** Only isolated full dry steps qualify here; existing terminal walls keep their conservative resolver. */
function stepBlocks(world: LandingWorld, footprint: Footprint, feet: number): BlockPosition[] | null | undefined {
  const blocks: BlockPosition[] = [];
  for (let z = Math.floor(footprint.z.min); z <= footprint.z.max; z++)
    for (let x = Math.floor(footprint.x.min); x <= footprint.x.max; x++) {
      const block = world.blockAt(x, feet, z);
      if (!dryAndSafe(block)) return null;
      if (!block.collisionShapes.length) continue;
      if (!waterableLanding(world, { x, y: feet + 1, z })) {
        const head = world.blockAt(x, feet + 1, z);
        return head.kind === "loaded" && head.geometry.fullCube && isSafeSupport(head) ? undefined : null;
      }
      blocks.push({ x, y: feet, z });
    }
  return blocks;
}

/** Native X then Z clipping, starting from the already resolved vertical box. */
function moveHorizontal(box: BodyBox, blocks: BlockPosition[], velocity: Position3) {
  const x = clipBox(box, blocks, "x", velocity.x);
  offsetBox(box, "x", x);
  const z = clipBox(box, blocks, "z", velocity.z);
  offsetBox(box, "z", z);
  return { box, x, z, distance: x * x + z * z };
}

/** Native compares two raised alternatives, then settles the chosen box down by its own rise. */
function raisedMove(original: BodyBox, blocks: BlockPosition[], velocity: Position3) {
  const swept = structuredClone(original);
  for (const axis of ["x", "z"] as const) swept[axis][velocity[axis] < 0 ? "min" : "max"] += velocity[axis];
  const alternatives = [swept, original].map(clearance => {
    const box = structuredClone(original);
    const rise = clipBox(clearance, blocks, "y", PLAYER_STEP_HEIGHT);
    offsetBox(box, "y", rise);
    return { ...moveHorizontal(box, blocks, velocity), rise };
  });
  const chosen = alternatives[0]!.distance > alternatives[1]!.distance ? alternatives[0]! : alternatives[1]!;
  offsetBox(chosen.box, "y", clipBox(chosen.box, blocks, "y", -chosen.rise));
  return chosen;
}

/** Resolve only qualified supported steps; undefined leaves legacy flat/free-flight arithmetic unchanged. */
function supportedStep(world: LandingWorld, from: Position3, velocity: Position3, groundedFloor?: number) {
  const cut = (speed: number) => Math.abs(speed) < PLAYER_VELOCITY_EPSILON ? 0 : speed;
  const input = { x: cut(velocity.x), y: cut(velocity.y), z: cut(velocity.z) };
  const contacts = verticalContacts(world, from, groundedFloor ?? from.y + input.y, { x: span(from.x), z: span(from.z) });
  if (!contacts?.length || (groundedFloor === undefined && from.y + input.y >= contacts[0]!.y)) return undefined;
  const feet = contacts[0]!.y;
  if (from.y >= feet + 1) return undefined;
  const sweep = { x: span(from.x, from.x + velocity.x), z: span(from.z, from.z + velocity.z) };
  const blocks = stepBlocks(world, sweep, feet);
  if (!blocks || !blocks.length) return blocks === null ? null : undefined;
  if (!clearStandingSweep(world, sweep, feet + 1, from.y + PLAYER_STEP_HEIGHT + PLAYER_STANDING_HEIGHT)) return null;
  if (feet + 1 > from.y + PLAYER_STEP_HEIGHT) return null;
  if ([...footprintColumns(from)].some(({ x, z }) => !waterableLanding(world, { x, y: feet, z }))) return null;
  const original = { x: span(from.x), y: { min: from.y, max: from.y + PLAYER_STANDING_HEIGHT }, z: span(from.z) };
  if (!clearStandingSweep(world, original, Math.floor(from.y), from.y + PLAYER_STEP_HEIGHT + PLAYER_STANDING_HEIGHT)) return null;
  const lower = structuredClone(original);
  offsetBox(lower, "y", Math.max(input.y, feet - from.y));
  const ordinary = moveHorizontal(lower, blocks, input);
  const raised = raisedMove(original, blocks, input);
  // Equality belongs to ordinary, including exact negative touches (LC8a, 2026-12-03).
  const chosen = ordinary.distance >= raised.distance ? ordinary : raised;
  const to = { x: chosen.box.x.min + PLAYER_HALF_WIDTH, y: chosen.box.y.min, z: chosen.box.z.min + PLAYER_HALF_WIDTH };
  if (!clearStandingSweep(world, chosen.box, Math.floor(to.y), to.y + PLAYER_STANDING_HEIGHT)) return null;
  const supports = to.y === feet ? contacts : blocks.map(cell => ({ ...cell, y: cell.y + 1 }));
  const cell = nearestWaterable(world, supports.filter(cell => cell.y === to.y &&
    overlaps(chosen.box.x, cell.x) && overlaps(chosen.box.z, cell.z)), to) ?? null;
  return { cell, to, floor: feet, velocity: { x: chosen.x === input.x ? input.x * .91 : 0, y: -.08 * .98, z: chosen.z === input.z ? input.z * .91 : 0 } };
}

/** An elevated exact-touch result is retained only when native selected it, then continued for one move. */
function forecastSupportedStep(world: LandingWorld, from: Position3, velocity: Position3): { cell: BlockPosition; ticks: number } | null | undefined {
  const first = supportedStep(world, from, velocity);
  if (!first) return first;
  if (first.cell) return { cell: first.cell, ticks: 1 };
  const next = supportedStep(world, first.to, first.velocity, first.floor);
  return next?.cell ? { cell: next.cell, ticks: 2 } : null;
}

/** Forecast the unpowered body, using Mineflayer's post-physics velocity (the next tick's displacement). */
export function predictWaterLanding(position: Position3, velocity: Position3, world: Pick<WorldView, "blockAt">): WaterLanding | null {
  let { x, y, z } = position;
  let vx = velocity.x, vy = velocity.y, vz = velocity.z;
  let peak = y;
  for (let ticks = 1; ticks <= 100; ticks++) {
    const from = { x, y, z };
    const stepped = vy < 0 ? forecastSupportedStep(world, from, { x: vx, y: vy, z: vz }) : undefined;
    if (stepped === null) return null;
    if (stepped) return { cell: stepped.cell, ticks: ticks + stepped.ticks - 1, drop: peak - stepped.cell.y };
    const nextY = y + vy;
    x += vx;
    z += vz;
    const to = { x, y: nextY, z };
    const contact = vy < 0 ? freeFlightContact(world, from, to) : undefined;
    if (contact === "unloaded") return null;
    if (contact) return { cell: contact, ticks, drop: peak - contact.y };
    if (contact === null || !clearBodySweep(world, from, to)) {
      const cell = vy < 0 && terminalContact(world, from, to);
      return cell ? { cell, ticks, drop: peak - cell.y } : null;
    }
    y = nextY;
    peak = Math.max(peak, y);
    vx *= 0.91;
    vz *= 0.91;
    vy = (vy - 0.08) * 0.98;
  }
  return null;
}
