/** The work of a build within reach of where the bot stands: digging the wrong cells and placing the missing ones. */
import type { Bot } from "mineflayer";
import { asVec3 } from "../../../utils/index.js";
import { createTurnYield } from "../../../utils/turn-yield.js";
import type { RefusalCause } from "../../../world/index.js";
import { facingVector } from "../../../world/facing.js";
import type { BlockPosition, MovementPolicy } from "../../index.js";
import { holdsCell, type BuildCell, type BuildCellState } from "./build-cell.js";
import { BUILD_REACH, feetOf, type BuildRequest, type BuildTargeting } from "./build-process.js";

/** Whether a cell is near enough to be worked without moving. */
function withinReach(bot: Bot, position: BlockPosition): boolean {
  return feetOf(bot).distanceTo(asVec3(position)) <= BUILD_REACH;
}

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
      .find((cell) => withinReach(bot, cell.position) && targeting.canWorkFrom(cell, bot.entity.position));
    if (!target) return worked;
    const state = targeting.stateOf(target);
    const workBefore = targeting.workDone;
    if (state.kind === "diggable") await digCell(bot, request, targeting, movements, target, state.holds, signal);
    else if (state.kind === "placeable") await placeCell(bot, request, targeting, target, state, signal);
    else {
      // A cell within reach that still reads as unloaded is nothing to work on.
      return worked;
    }
    // Nothing dug, placed or newly given up on: the same cell would be picked again for ever (run 54).
    if (targeting.workDone === workBefore) return worked;
    worked = true;
  }
}

/**
 * Break what blocks a cell. A reflex that aborts the attempt after the block came out still gets the dig counted
 * (spec 2026-10-18 R2: progress is kept before an abort can throw), or the resumed attempt would report less than it did.
 */
async function digCell(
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

/** Put the cell's block down; an abort after the block landed still counts the placement (same rule as `digCell`). */
async function placeCell(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  target: BuildCell,
  state: Extract<BuildCellState, { kind: "placeable" }>,
  signal?: AbortSignal,
): Promise<void> {
  const item = bot.inventory.items().find((candidate) => candidate.name === target.blockName)!;
  try {
    const placed = await request.place({
      item,
      support: state.support,
      face: state.face,
      expectedCells: [target.position],
      matches: (block) => holdsCell(block, target),
      ...(target.facing !== undefined && { lookDirection: facingVector(target.facing) }),
      ...(target.half !== undefined && { half: target.half }),
      signal,
    });
    if (placed.kind === "placed") targeting.progress.placed += 1;
    else targeting.refuse(target, placed.error, placed.cause ?? "placement");
  } catch (error) {
    const block = bot.blockAt(asVec3(target.position));
    if (block !== null && holdsCell(block, target)) targeting.progress.placed += 1;
    throw error;
  }
}
