// Leveling a zone on request (level_area): between marker blocks, around a player, or between corners.
import type { Step } from "../actions.ts";
import { LEVEL_BLOCK_BUDGET, LEVEL_LIMITS, levelBox, levelTiles, type LevelOptions, type Zone } from "../building/terrain.ts";
import { claimsToKeepOff } from "../protected-areas.ts";
import type { Position, SignClaimFact } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { FILL_MARGIN_BELOW, levelBlockers, levelZone, type LevelCounts } from "./level-zone.ts";
import { distanceBetween, unseenPlayer, whereIs } from "./positions.ts";
import { releaseArea } from "./protect-area.ts";
import { LEVELING_LABEL, noteArea } from "./protected-areas.ts";

/**
 * How far away marker blocks are looked for: the diagonal of the widest zone, so standing anywhere in a zone she finds
 * all its corners, never two of them taken for a strip (review of plan 2026-11-29-build-scale T4: 48 missed the far
 * corners of a 64 x 64 zone).
 */
const MARKER_RANGE = Math.ceil(LEVEL_LIMITS.zoneSide * Math.SQRT2);
/** The most marker blocks a zone has: its corners. */
const MAX_MARKERS = 4;

/**
 * Levels a zone on request (owner, 2026-10-02): between the players' marker blocks, around a player, or between
 * corners. Her own region while she works, so fetching fill dirt never digs into it (ADR-012).
 */
export async function levelArea(context: SkillContext, step: Extract<Step, { skill: "level_area" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  let zone: Zone;
  let level = step.y;
  const keep = new Set<string>();
  if (step.markers !== undefined) {
    const here = snapshot.position;
    const nearest = await context.runtime.findBlocks(step.markers, MAX_MARKERS + 1);
    const found = nearest.filter((at) => distanceBetween(at, here) <= MARKER_RANGE);
    // Five of the kind in reach are a wall or a row, not the corners: refused before any block moves, and the order is
    // told which corners to give instead.
    if (found.length > MAX_MARKERS) {
      const listed = nearest.map((at) => `${at.x} ${at.y} ${at.z}`).join(", ");
      return { status: "failed", detail: `found more than ${MAX_MARKERS} ${step.markers} within ${MARKER_RANGE} blocks, the nearest at ${listed}: markers must be the only blocks of their kind around the zone; if ${MAX_MARKERS} of these are the corners, or the order gave corners, use "x1","z1","x2","z2" with "y"` };
    }
    if (found.length < 2) {
      // Where the farther ones are, so the next step can walk there (live 2026-10-02: 66 blocks away after her own
      // goal, she went to her own position six times).
      const farther = nearest.filter((at) => distanceBetween(at, here) > MARKER_RANGE).slice(0, 2);
      const hint = farther.length === 0 ? "" : `; the nearest farther ones are at ${farther.map((at) => `${at.x} ${at.y} ${at.z}`).join(" and ")}: go near them first`;
      return { status: "failed", detail: `found ${found.length === 0 ? "no" : "only one"} ${step.markers} within ${MARKER_RANGE} blocks: the zone needs two corners${hint}` };
    }
    zone = { minX: Math.min(...found.map((at) => at.x)), maxX: Math.max(...found.map((at) => at.x)), minZ: Math.min(...found.map((at) => at.z)), maxZ: Math.max(...found.map((at) => at.z)) };
    for (const at of found) keep.add(`${at.x},${at.y},${at.z}`);
    level ??= Math.min(...found.map((at) => at.y));
  } else if (step.around !== undefined) {
    // The first look fixes the place for the whole objective (the player may walk or fly away between two steps).
    const fixed = context.levelSites?.get(step.around.toLowerCase());
    const seen = fixed ?? whereIs(snapshot, step.around, context.self);
    if (seen === null) return { status: "failed", detail: `cannot see ${step.around} to level the ground around them: ${unseenPlayer(snapshot, step.around, context.requester)}` };
    const site = { x: Math.floor(seen.x), y: Math.floor(seen.y), z: Math.floor(seen.z) };
    if (fixed === undefined) context.levelSites?.set(step.around.toLowerCase(), site);
    zone = { minX: site.x - step.radius, maxX: site.x + step.radius, minZ: site.z - step.radius, maxZ: site.z + step.radius };
    level ??= site.y;
  } else if (step.x1 !== undefined && step.z1 !== undefined && step.x2 !== undefined && step.z2 !== undefined) {
    zone = { minX: Math.min(step.x1, step.x2), maxX: Math.max(step.x1, step.x2), minZ: Math.min(step.z1, step.z2), maxZ: Math.max(step.z1, step.z2) };
  } else {
    return { status: "failed", detail: "level_area needs markers, a player to level around, or x1, z1, x2, z2 corners" };
  }
  if (level === undefined) return { status: "failed", detail: "level_area with corners needs the walking level y" };
  const [width, depth] = [zone.maxX - zone.minX + 1, zone.maxZ - zone.minZ + 1];
  const { zoneSide } = LEVEL_LIMITS;
  if (width > zoneSide || depth > zoneSide) return { status: "failed", detail: `the zone is ${width} by ${depth}: at most ${zoneSide} by ${zoneSide} at a time` };
  // One layer under the level: a flat floor, bridged over a pond or a ravine, not columns hanging into it (owner,
  // 2026-10-02: "a flat platform of 1 level").
  const options: TileOptions = { keep, below: 1, budget: LEVEL_BLOCK_BUDGET, part: true, ...(step.fill !== undefined && { fillWith: step.fill }) };
  // Others' sign claims are kept off unless the step says otherwise (spec 2026-11-25-sign-claims D6).
  const claims = claimsToKeepOff(context, step.ignore_claims);
  const size = `${width}x${depth}`;
  if (levelTiles(zone).length === 1) return levelOneTile(context, zone, level, zoneWords(zone, level), { ...options, claims });
  return levelTiled(context, { zone, level, size, from: snapshot.position }, options, claims);
}

/** A zone in the words of a result: its size, its corners and its walking level (`48x48 (x 16..63, z -76..-29) at y 73`). */
function zoneWords(zone: Zone, level: number): string {
  return `${zone.maxX - zone.minX + 1}x${zone.maxZ - zone.minZ + 1} (x ${zone.minX}..${zone.maxX}, z ${zone.minZ}..${zone.maxZ}) at y ${level}`;
}

/** The options every tile of one step levels with (the step's claims are checked once, over the whole zone). */
type TileOptions = LevelOptions & { readonly fillWith?: string; readonly part: true };

/** A zone of one tile; when the step leveled only a part of it, the result says what is left and that the step goes on. */
async function levelOneTile(context: SkillContext, zone: Zone, level: number, what: string, options: TileOptions & { readonly claims: readonly SignClaimFact[] }): Promise<SkillResult> {
  let counts: LevelCounts = { moved: 0, left: 0 };
  const result = await levelZone(context, zone, level, what, { ...options, report: (got) => { counts = got; } });
  if (result.status !== "done" || counts.part === undefined) return result;
  return { status: "done", detail: `${result.detail}; about ${blocks(counts.rest)} left to move in it: send the same level_area step again to go on`, goesOn: partKey(counts.part) };
}

/** "60 blocks", "1 block". */
function blocks(count = 0): string {
  return `${count} block${count === 1 ? "" : "s"}`;
}

/** What tells one leveled part from the next in `goesOn`: all four sides, since a cell left behind keeps the first ones. */
function partKey(part: Zone): string {
  return `part ${part.minX},${part.minZ},${part.maxX},${part.maxZ}`;
}

/** A zone of several tiles one step levels: its size (`64x48`) and walking level, and where she stands. */
interface TiledZone {
  readonly zone: Zone;
  readonly level: number;
  readonly size: string;
  readonly from: Pick<Position, "x" | "z">;
}

/**
 * One `level_area` step over a zone bigger than a tile (plan 2026-11-29-build-scale): the whole zone's areas and
 * claims first, so a zone that cannot be leveled fails before a tile moves a block; then the zone held as her own
 * leveling area while the nearest tile that still moves blocks is leveled, so a tile's fill is never dug out of a tile
 * leveled before (a tile's own margin covers only 4 blocks around it).
 */
async function levelTiled(context: SkillContext, job: TiledZone, options: TileOptions, claims: readonly SignClaimFact[]): Promise<SkillResult> {
  const { zone, level, size } = job;
  const blocked = await levelBlockers(context, zone, level, zoneWords(zone, level), { claims });
  if (blocked !== null) return blocked;
  const held = await context.runtime.protectRegion({
    min: { x: zone.minX, y: level - FILL_MARGIN_BELOW, z: zone.minZ },
    max: levelBox(zone, level).max,
    label: `${LEVELING_LABEL}zone ${size}`,
    reason: "Keep my own digging for fill out of the zone I am leveling tile by tile.",
  });
  if (held.status === "failed") return { status: "failed", detail: `could not set the zone aside: ${held.error}` };
  noteArea(context, held.area);
  try {
    return await levelNearestTile(context, job, options, held.area.regionId);
  } finally {
    await releaseArea(context, held.area.regionId);
  }
}

/**
 * Levels the tiles nearest first until one moves blocks (a whole tile, or a part of one over the block budget) or
 * fails; a tile that moved none (already level, or left with only cells it may not dig) is counted as checked and the
 * next one is tried. No progress is stored: the world is the record, and the same step again finds the tiles leveled
 * before already level.
 */
async function levelNearestTile(context: SkillContext, job: TiledZone, options: TileOptions, zoneRegion: number): Promise<SkillResult> {
  const tiles = tilesNearestFirst(levelTiles(job.zone), job.from);
  let left = 0;
  for (const [index, tile] of tiles.entries()) {
    if (context.signal.aborted) return { status: "stopped" };
    let counts: LevelCounts = { moved: 0, left: 0 };
    const what = `tile ${index + 1} of ${tiles.length} (x ${tile.minX}..${tile.maxX}, z ${tile.minZ}..${tile.maxZ}) of ${zoneWords(job.zone, job.level)}`;
    const result = await levelZone(context, tile, job.level, what, { ...options, claims: [], report: (got) => { counts = got; } }, [], [zoneRegion]);
    if (result.status !== "done") return result;
    left += counts.left;
    if (counts.moved === 0) continue;
    if (counts.part !== undefined) {
      return { status: "done", detail: `${result.detail}; about ${blocks(counts.rest)} left in this tile, ${index} of ${tiles.length} tiles level before it: send the same level_area step again until it says the whole zone is level`, goesOn: `tile ${tile.minX},${tile.minZ} ${partKey(counts.part)}` };
    }
    const checked = index + 1;
    if (checked === tiles.length) return { status: "done", detail: `${result.detail}; ${wholeZoneLevel(job, left)}` };
    return { status: "done", detail: `${result.detail}; ${checked} of ${tiles.length} tiles checked: the others may still need leveling: send the same level_area step again until it says the whole zone is level`, goesOn: `tile ${tile.minX},${tile.minZ}` };
  }
  return { status: "done", detail: wholeZoneLevel(job, left) };
}

/** The tiles by the squared horizontal distance of their middle from `from`, nearest first (ties keep their order). */
function tilesNearestFirst(tiles: readonly Zone[], from: Pick<Position, "x" | "z">): Zone[] {
  const distance = (tile: Zone) => ((tile.minX + tile.maxX + 1) / 2 - from.x) ** 2 + ((tile.minZ + tile.maxZ + 1) / 2 - from.z) ** 2;
  return [...tiles].sort((a, b) => distance(a) - distance(b));
}

/** "the whole 64x48 (x 0..63, z 0..47) at y 70 zone is level", with the cells the tiles left because she may not dig them. */
function wholeZoneLevel(job: TiledZone, left: number): string {
  const except = left === 0 ? "" : ` except ${left} cell${left === 1 ? "" : "s"} it may not dig`;
  return `the whole ${zoneWords(job.zone, job.level)} zone is level${except}`;
}
