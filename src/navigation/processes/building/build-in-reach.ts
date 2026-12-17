/** The work of a build within reach of where the bot stands: digging the wrong cells, placing the missing ones, using the others. */
import type { Bot } from "mineflayer";
import { createTurnYield } from "../../../utils/turn-yield.js";
import type { MovementPolicy } from "../../index.js";
import type { BuildRequest, BuildTargeting } from "./build-process.js";
import { digCell } from "./dig-cell.js";
import { placeCell } from "./place-cell.js";
import { useCell } from "./use-cell.js";

/**
 * Baritone's builder breaks and places in reach before it will consider
 * pathing anywhere. Lowest first, refreshing after each so a cell placed this
 * pass supports the next; a cell that fails is refused for the run.
 */
export async function workInReach(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  movements: MovementPolicy,
  signal?: AbortSignal,
): Promise<boolean> {
  let worked = false;
  const turn = createTurnYield("build work in reach", request.turnYield);
  for (;;) {
    await turn();
    signal?.throwIfAborted();
    if (request.stopSignal?.aborted) return worked;
    // Looked at after the turn: the bot has usually just arrived, or packets handled during the turn changed the
    // cells or the inventory, so what is in reach, occupied, or enclosing is not what the last look said.
    targeting.refresh();
    const target = targeting
      .targets()
      .find((cell) => targeting.reaches(cell.position) && targeting.canWorkFrom(cell, bot.entity.position));
    if (!target) return worked;
    const state = targeting.stateOf(target);
    const workBefore = targeting.workDone;
    if (state.kind === "diggable") await digCell(bot, request, targeting, movements, target, state.holds, signal);
    else if (state.kind === "placeable") {
      // The body moved off before the click: where it stands now is for the caller's next look (the route), not this loop's.
      if (!(await placeCell(bot, request, targeting, target, state, signal))) return worked;
    } else if (state.kind === "usable") {
      if (!(await useCell(bot, targeting, target, signal))) return worked;
    } else {
      // A cell within reach that still reads as unloaded is nothing to work on.
      return worked;
    }
    // Nothing dug, placed, used or newly given up on: the same cell would be picked again for ever (run 54).
    if (targeting.workDone === workBefore) return worked;
    worked = true;
  }
}
