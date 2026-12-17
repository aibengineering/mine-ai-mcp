import { z } from "zod";
import { Vec3 } from "vec3";
import type { ClientCompletion } from "mine-labs/client";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

const cellSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
  block_name: z.string().min(1),
});

const requestSchema = z.strictObject({
  /** The build_structure input of the scene: submitted once, then again after the cancel. */
  input: z.looseObject({ blocks: z.array(cellSchema).min(1) }),
  /** The block the first cell to land must read before the cancel comes (a cell carrying this block name). */
  firstCellBlock: z.string().min(1),
  /** Server ticks the first cell may take to read as `firstCellBlock`, counted by the world age (a stopped clock ends it sooner). */
  firstCellWithinTicks: z.number().int().positive(),
});

/**
 * Cancel a build_structure once one of its cells reads `firstCellBlock`, then submit the same structure again: the
 * resumed call must succeed and the build must not start over on a scaffold it left behind.
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { input, firstCellBlock, firstCellWithinTicks } = requestSchema.parse(context.scenario.params);
  const structure = arenaActionInput(input, context.arena);
  const { bot } = context;
  const watched = structure.blocks
    .filter((cell) => cell.block_name === firstCellBlock)
    .map((cell) => new Vec3(cell.x, cell.y, cell.z));
  if (watched.length === 0) return { status: "failed", detail: `no cell of the structure is ${firstCellBlock}` };
  const first = context.call("build_structure", structure);
  const landed = await waitServerTicks(bot, firstCellWithinTicks, {
    until: () => watched.some((cell) => bot.blockAt(cell)?.name === firstCellBlock),
  });
  if (landed !== "until") {
    const cancel = await context.call("cancel_foreground_action", { reason: "scenario cancel: no cell of the grid landed" });
    const settled = await first;
    const why = landed === "stalled"
      ? "the server's clock stood still"
      : `no cell read ${firstCellBlock} within ${firstCellWithinTicks} server ticks (waitServerTicks adds one time-packet margin, 20 ticks)`;
    return { status: "failed", detail: `${why}; ${settled.summary}; cancel: ${cancel.summary}` };
  }
  const cancel = await context.call("cancel_foreground_action", { reason: "scenario cancel once a torch stands in the grid" });
  const cancelled = await first;
  if (cancelled.result.status === "succeeded") {
    return { status: "failed", detail: `the build finished before the cancel: ${cancelled.summary}; cancel: ${cancel.summary}` };
  }
  const resumed = await context.call("build_structure", structure);
  if (resumed.result.status !== "succeeded") {
    return { status: "failed", detail: `the resumed build read ${resumed.result.status}: ${resumed.summary}; first: ${cancelled.summary}` };
  }
  return {
    status: "succeeded",
    detail: `cancelled once a cell read ${firstCellBlock} (${cancelled.summary}); resumed: ${resumed.summary}`,
  };
}
