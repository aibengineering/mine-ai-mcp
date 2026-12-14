// A body stood on a bamboo where only the server's offset box reaches it: the client must read the same stance (P4-39).
import type { Bot } from "mineflayer";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { offsetMaxOf, shiftedShapes } from "../../../src/world/block-offset.ts";
import { blockClass } from "../../../src/navigation/mineflayer/world.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Blocks around the origin, along x and z, in which the bamboo's cell is searched. */
const SEARCH_RADIUS = 8;
/** The gap the client's data box must leave to the body, and the overlap the server's box must keep with it (blocks). */
const MIN_DATA_GAP = 0.02;
const MIN_HELD_OVERLAP = 0.1;
/** How near its stance the body must read: across after the teleport, and in height once held. */
const ARRIVED_WITHIN = 0.01;
const STANDING_WITHIN = 0.05;
/** Server ticks for a block change or a teleport to reach the client. */
const ANSWER_TICKS = 40;

type Column = { readonly x: number; readonly z: number };

export interface StanceSearch {
  /** World x and z the search starts from. */
  readonly origin: Column;
  /** The block's largest offset, and its one data box (given at the offset of block 0,0,0). */
  readonly max: number;
  readonly dataBox: readonly number[];
  readonly bodyWidth: number;
}

/**
 * The body's centre on the shifted box of the block at `cell`, past the data box along one axis; null when the box did
 * not move far enough. The offset of block 0,0,0 is the smallest on both axes, so a box only moves toward +x and +z.
 */
function stanceOn(cell: Column, { max, dataBox, bodyWidth }: StanceSearch): Column | null {
  const shifted = shiftedShapes([dataBox], cell.x, cell.z, max)[0]!;
  const centre = [(shifted[0]! + shifted[3]!) / 2, (shifted[2]! + shifted[5]!) / 2];
  for (const [index, axis] of [0, 2].entries()) {
    const moved = shifted[axis]! - dataBox[axis]!;
    const reach = Math.min(shifted[axis + 3]! - shifted[axis]!, moved - MIN_DATA_GAP);
    if (reach < MIN_HELD_OVERLAP) continue;
    // Midway between the least overlap that holds and the most that still leaves the data box its gap.
    centre[index] = shifted[axis + 3]! - (MIN_HELD_OVERLAP + reach) / 2 + bodyWidth / 2;
    return { x: cell.x + centre[0]!, z: cell.z + centre[1]! };
  }
  return null;
}

/** The cell nearest the origin with such a stance, and the body's centre there; null when none is within the radius. */
export function findBambooStance(search: StanceSearch): { readonly cell: Column; readonly feet: Column } | null {
  const steps = Array.from({ length: 2 * SEARCH_RADIUS + 1 }, (_, index) => index - SEARCH_RADIUS);
  const near = steps.flatMap((dx) => steps.map((dz) => ({ dx, dz }))).sort((a, b) => Math.hypot(a.dx, a.dz) - Math.hypot(b.dx, b.dz));
  for (const { dx, dz } of near) {
    const cell = { x: search.origin.x + dx, z: search.origin.z + dz };
    const feet = stanceOn(cell, search);
    if (feet) return { cell, feet };
  }
  return null;
}

function paramsIn(arena: ArenaFrame) {
  return z.strictObject({
    /** The lane's origin at the height of the bamboo's cell. */
    origin: arenaPoint(arena),
    /** Server ticks the body must have stood on the bamboo before its stance is read. */
    holdTicks: z.number().int().positive(),
    /** Blocks east of the bamboo's column the next navigate walks to. */
    walkEast: z.number().int().positive(),
  });
}

function bambooSearch(bot: Bot, origin: Column): StanceSearch | null {
  const max = offsetMaxOf(bot.registry, "bamboo");
  if (max === null) return null;
  const dataBox = blockClass(bot).fromStateId(bot.registry.blocksByName.bamboo!.defaultState!, 0).shapes[0]!;
  return { origin, max, dataBox, bodyWidth: bot.registry.entitiesByName.player!.width! };
}

/** Send the commands and wait, on the server's clock, for the client to read their effect. */
async function arrange(context: ScenarioContext, commands: readonly string[], read: () => boolean): Promise<boolean> {
  for (const command of commands) context.bot.chat(command);
  return (await waitServerTicks(context.bot, ANSWER_TICKS, { signal: context.signal, until: read })) === "until";
}

/** Stand the body on the bamboo's top, hold it there, read the client's stance, then walk off it. */
async function standOnBambooThenWalk(context: ScenarioContext, stance: NonNullable<ReturnType<typeof findBambooStance>>,
  height: number, params: z.output<ReturnType<typeof paramsIn>>): Promise<ClientCompletion> {
  const { bot } = context;
  const { cell, feet } = stance;
  const top = height + 1;
  const bamboo = bot.entity.position.clone().set(cell.x, height, cell.z);
  const placed = await arrange(context, [`/setblock ${cell.x} ${height - 1} ${cell.z} dirt`, `/setblock ${cell.x} ${height} ${cell.z} bamboo[age=0]`],
    () => bot.blockAt(bamboo)?.name === "bamboo");
  if (!placed) return { status: "failed", detail: `the client never read the bamboo at ${bamboo}` };
  const arrived = await arrange(context, [`/tp @s ${feet.x} ${top} ${feet.z}`], () =>
    Math.hypot(bot.entity.position.x - feet.x, bot.entity.position.z - feet.z) < ARRIVED_WITHIN && Math.abs(bot.entity.position.y - top) < 0.5);
  if (!arrived) return { status: "failed", detail: `the teleport onto the bamboo never reached the client: at ${bot.entity.position}` };
  if ((await waitServerTicks(bot, params.holdTicks, { signal: context.signal })) !== "moved")
    return { status: "failed", detail: "the server clock stopped while the body stood on the bamboo" };
  const held = `at ${bot.entity.position}, onGround ${bot.entity.onGround}, on the bamboo at ${bamboo} (feet ${feet.x.toFixed(3)} ${top} ${feet.z.toFixed(3)})`;
  if (!bot.entity.onGround || Math.abs(bot.entity.position.y - top) > STANDING_WITHIN)
    return { status: "failed", detail: `the client does not stand where the server holds the body: ${held}` };
  const walked = await context.call("navigate", { x: cell.x + params.walkEast, y: height - 1, z: cell.z, range: 0, dig: false });
  if (walked.result.status !== "succeeded") return { status: "failed", detail: `the next navigate read ${walked.result.status} after standing ${held}: ${walked.summary}` };
  return { status: "succeeded", detail: `stood ${held}; then ${walked.summary}` };
}

/** One bamboo on dirt, at a cell whose offset the client's data box misses; the actor must be an operator. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = paramsIn(context.arena).parse(context.scenario.params);
  const [x, height, z] = params.origin;
  const search = bambooSearch(context.bot, { x, z });
  if (!search) return { status: "failed", detail: "no measured bamboo offset for this Minecraft version" };
  const stance = findBambooStance(search);
  if (!stance) return { status: "failed", detail: `no bamboo cell within ${SEARCH_RADIUS} blocks of ${x},${z} moves its box past the data box` };
  try {
    return await standOnBambooThenWalk(context, stance, height, params);
  } finally {
    // Below the template's reset: the lane's next trial must not find the pillar.
    for (const level of [height, height - 1]) context.bot.chat(`/setblock ${stance.cell.x} ${level} ${stance.cell.z} air`);
  }
}
