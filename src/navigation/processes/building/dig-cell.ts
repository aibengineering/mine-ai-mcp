// Breaking what stands in one cell of a build, and counting what came out.
import type { Bot } from "mineflayer";
import { asVec3 } from "../../../utils/index.js";
import type { MovementPolicy } from "../../index.js";
import type { BuildCell } from "./build-cell.js";
import type { BuildRequest, BuildTargeting } from "./build-process.js";

/**
 * Break what blocks a cell. A reflex that aborts the attempt after the block came out still gets the dig counted
 * (spec 2026-10-18 R2: progress is kept before an abort can throw), or the resumed attempt would report less than it did.
 */
export async function digCell(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  movements: MovementPolicy,
  target: BuildCell,
  holds: string,
  signal?: AbortSignal,
): Promise<void> {
  const heldBefore = bot.blockAt(asVec3(target.position))?.name;
  try {
    const dug = await request.breakInPlace({ movements, position: target.position, signal });
    if (dug.status === "broken") targeting.progress.dug += 1;
    else targeting.refuse(target, `${holds} there could not be cleared: ${dug.reason}`, dug.cause === "policy" ? "policy" : "placement");
  } catch (error) {
    if (bot.blockAt(asVec3(target.position))?.name !== heldBefore) targeting.progress.dug += 1;
    throw error;
  }
}
