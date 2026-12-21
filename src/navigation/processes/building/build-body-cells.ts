/** The cells of a build a body refused, looked at once more before the build ends short. */
import type { Bot } from "mineflayer";
import { lookAgainAtBodyCells } from "../../../world/index.js";
import { packKey } from "../../index.js";
import type { BuildRequest, BuildResult, BuildTargeting } from "./build-process.js";

/** Drop the refusal of each body-held cell the look finds free (one look per cell per block placed or dug); true when any. */
async function reopenBodyHeldCells(bot: Bot, request: BuildRequest, targeting: BuildTargeting): Promise<boolean> {
  targeting.refresh();
  const held = request.cells.flatMap((cell) => {
    const state = targeting.stateOf(cell);
    if (state.kind !== "refused" || state.cause !== "entity") return [];
    return [{ key: packKey(cell.position.x, cell.position.y, cell.position.z), cell: cell.position }];
  });
  const { progress } = targeting;
  const freed = await lookAgainAtBodyCells(bot, held, progress.bodyLooks, progress.placed + progress.dug, {
    signal: request.signal,
    stopSignal: request.stopSignal,
  });
  for (const key of freed) progress.refused.delete(key);
  if (freed.length > 0) targeting.refresh();
  return freed.length > 0;
}

/**
 * Where a build would end short for `reason`: its stopped result (a stop signal that fired during the look gives its own
 * reason), or null when a body left one of its cells and the build goes on.
 */
export async function endShortUnlessCellFreed(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  reason: string | null,
  routeStop = false,
): Promise<BuildResult | null> {
  if (await reopenBodyHeldCells(bot, request, targeting)) return null;
  if (request.stopSignal?.aborted) return targeting.result("stopped", String(request.stopSignal.reason));
  return targeting.result("stopped", reason, routeStop);
}
