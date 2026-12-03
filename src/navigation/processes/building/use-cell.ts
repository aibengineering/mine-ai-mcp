// Opening or closing one cell's block by hand for a build, and refusing the cell with what the server did instead.
import type { Bot } from "mineflayer";
import { asVec3 } from "../../../utils/index.js";
import { HORIZONTAL_FACINGS, facingVector, type HorizontalFacing } from "../../../world/facing.js";
import { useBlockForState } from "../../../world/block-use.js";
import type { WorldBlock } from "../../../world/index.js";
import { holdsCell, type BuildCell, type BuildCellState } from "./build-cell.js";
import { keyOf } from "./build-enclosure.js";
import type { BuildTargeting } from "./build-process.js";

/** The uses by hand of one build request, kept across its resumes; cells by their key. */
export class CellUses {
  /** Cells a use of this request changed: one that something sets back is not used again, or the build never ends. */
  readonly landed = new Set<number>();
  /** The world age at the last click sent on each cell. */
  readonly sentAt = new Map<number, number | undefined>();
}

const SET_BACK = "it was used and something set it back (a route through it, another cell of this request, or someone else); send the same structure again once nothing else moves it";

/** What a cell that holds its block in every asked state but open or closed is: to be used, unless a use already landed. */
export function stateToUse(uses: CellUses, key: number): BuildCellState {
  return uses.landed.has(key) ? { kind: "refused", cause: "placement", reason: SET_BACK } : { kind: "usable" };
}

/** The side a facing is turned away from. */
function sideOpposite(facing: HorizontalFacing): HorizontalFacing {
  const way = facingVector(facing);
  return HORIZONTAL_FACINGS.find((other) => facingVector(other).x === -way.x && facingVector(other).z === -way.z)!;
}

/**
 * Why a use that left the cell wrong did so, read from the block before and after it: a gate its opening turned round
 * (contract check `door-hinge-and-use` V6: it keeps its facing when opened from the other side), or a block that did
 * not change. A turned gate now stands wrong, so the next call must be allowed to replace it.
 */
function leftWrong(before: WorldBlock, after: WorldBlock, target: BuildCell): string {
  const [was, is] = [before.getProperties(), after.getProperties()];
  if (is.facing !== was.facing && is.open === target.open) {
    const [now, keeps] = [String(is.facing), sideOpposite(was.facing as HorizontalFacing)];
    return `opening it from this side turns it ${now}; it keeps its facing when opened from its ${keeps} side; it now stands open facing ${now}: stand on its ${keeps} side and send the structure again with remove_wrong_blocks true`;
  }
  const stays = is.open === true ? "open" : "closed";
  return `lasting: using it by hand left it ${stays}; this block does not open by hand`;
}

/**
 * Use the cell's block until it stands open or closed as asked. A cancel after the use landed still counts it (the rule
 * of `placeCell`). Returns whether the call changed anything (a use, a refusal, or a world that changed under it), which
 * the idle-pass count needs; false when the body moved off before the click.
 */
export async function useCell(bot: Bot, targeting: BuildTargeting, target: BuildCell, signal?: AbortSignal): Promise<boolean> {
  const [position, key] = [asVec3(target.position), keyOf(target.position)];
  const before = bot.blockAt(position);
  if (before === null) return false;
  const matches = (block: WorldBlock) => holdsCell(block, target);
  const { uses } = targeting.progress;
  try {
    const used = await useBlockForState(bot, {
      block: before,
      matches,
      stillInReach: () => targeting.reaches(target.position),
      onSent: (sentAtAge) => void uses.sentAt.set(key, sentAtAge),
      ...(uses.sentAt.has(key) && { earlier: { sentAtAge: uses.sentAt.get(key) } }),
      ...(signal && { signal }),
    });
    if (used.kind === "used") {
      uses.landed.add(key);
    } else if (used.kind === "window") {
      targeting.refuse(target, "lasting: using it opens a window, not the block", "placement");
    } else if (used.kind === "unchanged") {
      const after = bot.blockAt(position);
      // Gone or replaced meanwhile: the next look at the world says what the cell is.
      if (after?.name === before.name) targeting.refuse(target, leftWrong(before, after, target), "placement");
    } else if (used.kind === "failed") {
      if (used.cause === "moved") return false;
      targeting.refuse(target, used.error, used.cause === "policy" ? "policy" : "placement");
    }
    return true;
  } catch (error) {
    const now = bot.blockAt(position);
    if (now !== null && matches(now)) uses.landed.add(key);
    throw error;
  }
}
