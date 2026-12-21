// Breaking what stands in one cell of a build, and counting what came out.
import type { Bot } from "mineflayer";
import { asVec3 } from "../../../utils/index.js";
import type { RefusalCause } from "../../../world/index.js";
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
  const before = bot.blockAt(asVec3(target.position));
  const changed = () => {
    const now = bot.blockAt(asVec3(target.position));
    return now?.name !== before?.name || now?.stateId !== before?.stateId;
  };
  const refuse = (reason: string, cause: RefusalCause) =>
    targeting.refuse(target, `${holds} there could not be cleared: ${reason}`, cause);
  try {
    const dug = await request.breakInPlace({ movements, position: target.position, signal });
    if (dug.status !== "broken") refuse(dug.reason, dug.cause === "policy" ? "policy" : "placement");
    // `broken` is credited only for a change seen: a break that cleared nothing would be dug again for ever (run 54).
    else if (changed()) targeting.progress.dug += 1;
    else refuse("the dig left it in place", "placement");
  } catch (error) {
    // The name only: a dig the abort cut short may have changed the block's state, and the resume digs it again.
    if (bot.blockAt(asVec3(target.position))?.name !== before?.name) targeting.progress.dug += 1;
    throw error;
  }
}
