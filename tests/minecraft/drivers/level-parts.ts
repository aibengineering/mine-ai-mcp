import { z } from "zod";
import { levelBox, levelPlan, LEVEL_BLOCK_BUDGET, partPlanFor, SUPPORT_REACH, type TerrainCell, type Zone } from "#brain/building/terrain.ts";
import { readBlockBox } from "#brain/building/read-block-box.ts";
import type { BlockArea, Position } from "#brain/runtime-client.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";

const zoneSchema = z.strictObject({ minX: z.number().int(), maxX: z.number().int(), minZ: z.number().int(), maxZ: z.number().int() });

/** The scenario's params in arena-local coordinates (`level` is a height: lanes move x and z only), read as world coordinates. */
export const levelPartsParams = (arena: ArenaFrame) => z.strictObject({
  /** The zone's corners, arena-local x and z: the walking level is set flat inside them. */
  zone: zoneSchema.transform((local) => {
    const [minX, , minZ] = arena.world([local.minX, 0, local.minZ]);
    const [maxX, , maxZ] = arena.world([local.maxX, 0, local.maxZ]);
    return { minX, maxX, minZ, maxZ };
  }),
  /** The walking level (feet height) of the zone. */
  level: z.number().int(),
  /** The most blocks one part may move, as the brain's `LEVEL_BLOCK_BUDGET`. */
  budget: z.number().int().positive().default(LEVEL_BLOCK_BUDGET),
  /** The parts the run may send before it fails (a zone that needs more is not what this scenario tests). */
  maxParts: z.number().int().positive().default(12),
  /** The gravel the setup stands on the dirt hill, from one corner to the other: it falls once the dirt under it is dug. */
  gravel: z.strictObject({ from: arenaCell(arena), to: arenaCell(arena) }),
});

const cellsSchema = z.object({ blocks: z.object({ cells: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), name: z.string() })) }) });

/**
 * Levels a zone whose ground is more than `budget` blocks to move, part by part: each step reads the zone's ground, takes the part
 * the brain's own choice gives (`partPlanFor`), and sends its batches as `build_structure` calls, until the zone is level. Fails
 * when a part moves more than the budget, when `maxParts` is not enough, or when fewer than two parts were needed (the
 * ground then does not test a part). The tools and fill fetching of `levelInside` are not run here (T7's fake tests).
 */
export const run: ScenarioRun = async (context) => {
  const params = levelPartsParams(context.arena).parse(context.scenario.params);
  const setup = await gravelStands(context, params.gravel);
  if (setup !== null) return { status: "failed", detail: setup };
  let parts = 0;
  for (;;) {
    const chosen = await nextPart(context, params.zone, params.level, params.budget);
    if (chosen.plan.batches.length === 0) {
      return parts < 2
        ? { status: "failed", detail: `the zone was level after ${parts} part(s): the ground must need at least 2 parts` }
        : { status: "succeeded", detail: `the zone is level at y ${params.level} after ${parts} parts` };
    }
    const moves = chosen.plan.dug + chosen.plan.filled;
    if (chosen.plan.floating) return { status: "failed", detail: `part x ${chosen.part.minX}..${chosen.part.maxX} z ${chosen.part.minZ}..${chosen.part.maxZ} floats even when read ${SUPPORT_REACH} deeper` };
    if (moves > params.budget) return { status: "failed", detail: `part moves ${moves} > ${params.budget}` };
    if (parts === params.maxParts) return { status: "failed", detail: `${params.maxParts} parts sent and the zone is not level yet` };
    const refused = await sendBatches(context, chosen.plan.batches);
    if (refused !== null) return { status: "failed", detail: refused };
    parts += 1;
    context.log?.(`part ${parts}: x ${chosen.part.minX}..${chosen.part.maxX} z ${chosen.part.minZ}..${chosen.part.maxZ}, ${moves} moves`);
  }
};

/** The part the next step levels: read the zone's ground and choose; when that part floats, choose again from a deeper read, as `levelInside` does. */
async function nextPart(context: ScenarioContext, zone: Zone, level: number, budget: number): Promise<{ readonly part: Zone; readonly plan: ReturnType<typeof levelPlan> }> {
  const first = await choosePart(context, zone, level, budget, 0);
  return first.plan.floating ? choosePart(context, zone, level, budget, SUPPORT_REACH) : first;
}

/** The brain's part of the zone from a read `below` deeper: `partPlanFor`, or the whole zone when it fits the budget. */
async function choosePart(context: ScenarioContext, zone: Zone, level: number, budget: number, below: number) {
  const area = await readAround(context, levelBox(zone, level), below);
  const planOf = (target: Zone) => levelPlan(target, level, area, "dirt", { below: 1 });
  const whole = planOf(zone);
  return partPlanFor(zone, whole, budget, planOf) ?? { part: zone, plan: whole };
}

/** The zone's box with one column around it, read `below` deeper, as `levelInside` reads it. */
function readAround(context: ScenarioContext, box: ReturnType<typeof levelBox>, below: number): Promise<BlockArea> {
  const min: Position = { x: box.min.x - 1, y: box.min.y - below, z: box.min.z - 1 };
  const max: Position = { x: box.max.x + 1, y: box.max.y, z: box.max.z + 1 };
  return readBlockBox(async (input) => ({ result: (await context.call("view_blocks", input)).result }), min, max);
}

/** Null when every gravel cell stands; else the failure that says the setup changed. */
async function gravelStands(context: ScenarioContext, gravel: { readonly from: Position; readonly to: Position }): Promise<string | null> {
  const cells: Position[] = [];
  for (let x = gravel.from.x; x <= gravel.to.x; x += 1) for (let y = gravel.from.y; y <= gravel.to.y; y += 1) for (let z = gravel.from.z; z <= gravel.to.z; z += 1) cells.push({ x, y, z });
  const read = cellsSchema.parse((await context.call("view_blocks", { cells })).result).blocks.cells;
  const wrong = cells.filter((cell) => !read.some((seen) => seen.x === cell.x && seen.y === cell.y && seen.z === cell.z && seen.name === "gravel"));
  return wrong.length === 0 ? null : `setup changed: no gravel at ${wrong.map(({ x, y, z }) => `${x},${y},${z}`).join("; ")}`;
}

/** Sends each batch as one `build_structure` call; null when all went through, else the refusal. */
async function sendBatches(context: ScenarioContext, batches: readonly (readonly TerrainCell[])[]): Promise<string | null> {
  for (const batch of batches) {
    const blocks = batch.map(({ x, y, z, block }) => ({ x, y, z, block_name: block }));
    const call = await context.call("build_structure", { blocks, remove_wrong_blocks: true });
    if (call.result.status !== "succeeded") return `build_structure refused a batch of ${blocks.length} cells: ${call.summary}`;
  }
  return null;
}
