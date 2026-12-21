// Putting one cell's block down for a build, and counting what the server did.
import type { Bot } from "mineflayer";
import { asVec3 } from "../../../utils/index.js";
import { facingVector } from "../../../world/facing.js";
import type { WorldBlock } from "../../../world/index.js";
import { clickHalf, hingeClick, holdsCell, singleOfDouble, takesTwoSlabs, withoutForeignHinge, withoutOpen, type BuildCell, type BuildCellState } from "./build-cell.js";
import type { BuildRequest, BuildTargeting } from "./build-process.js";

/**
 * Put the cell's block down; an abort after the block landed still counts the placement (same rule as `digCell`). The
 * reach was judged before the placement's equip and turn: it is judged again at the send (`stillInReach`), and a body that
 * moved off leaves the cell as it was, to be worked again from where the route puts the bot, not refused. Returns whether
 * the call changed anything (a placement or a refusal), which the idle-pass count needs.
 */
export async function placeCell(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  target: BuildCell,
  state: Extract<BuildCellState, { kind: "placeable" }>,
  signal?: AbortSignal,
): Promise<boolean> {
  const item = bot.inventory.items().find((candidate) => candidate.name === target.blockName)!;
  const { facing, hinge } = withoutForeignHinge(bot.registry, target);
  // A double slab is two placements: the first answers with a single slab (any type of the block), the second merges
  // into it and answers with the double the cell asks.
  const there = bot.blockAt(asVec3(target.position));
  const merges = there !== null && singleOfDouble(there, target);
  const firstOfTwo = !merges && takesTwoSlabs(bot.registry, target);
  // A block is put down closed and used afterwards (`useCell`): the placement is not judged on open or closed.
  const matches = (block: WorldBlock) => (firstOfTwo ? block.name === target.blockName : holdsCell(block, withoutOpen(target)));
  const half = clickHalf(state.support, target);
  try {
    const placed = await request.place({
      item,
      support: state.support,
      face: state.face,
      expectedCells: [target.position],
      matches,
      ...(merges && { merges }),
      stillInReach: () => targeting.reaches(target.position),
      ...(facing !== undefined && { lookDirection: facingVector(facing) }),
      ...(half !== undefined && { half }),
      ...(facing !== undefined && hinge !== undefined && { click: hingeClick(facing, hinge) }),
      signal,
    });
    if (placed.kind === "placed") {
      targeting.progress.placed += 1;
      return true;
    }
    if (placed.cause === "moved") return false;
    targeting.refuse(target, placed.error, placed.cause ?? "placement");
    return true;
  } catch (error) {
    const block = bot.blockAt(asVec3(target.position));
    if (block !== null && matches(block)) targeting.progress.placed += 1;
    throw error;
  }
}
