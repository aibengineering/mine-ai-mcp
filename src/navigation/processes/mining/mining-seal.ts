// Deal with the lava touching a mining target from where the bot stands: pour on its sources, close the rest.
import type { Bot } from "mineflayer";
import { asVec3, cellIntersectsBody, cellKey } from "../../../utils/index.js";
import { STANDING_EYE_HEIGHT } from "../../../world/block-visibility.js";
import { isLiquidSource } from "../../../world/liquid.js";
import type { BlockPosition } from "../../index.js";
import { carriesWaterBucket, castOntoPool } from "./cast-obsidian.js";
import type { MineBlockTarget, MineRequest } from "./mine-process.js";
import { targetInSight, workingCells } from "./mine-target-goal.js";
import type { MineTargeting } from "./mine-targeting.js";
import { lavaClosuresOf, lavaFacesOf } from "./target-safety.js";

/** Why a lava face would not close, and whose body held the cell. */
export interface SealRefusal {
  readonly reason: string;
  /** `own`: the bot's body held the cell. A position: another body held that cell. Null: something else refused it. */
  readonly body: "own" | BlockPosition | null;
}

/**
 * Close every lava cell touching the target with a carried block, from where
 * the bot stands, and say why if one of them would not close. A drop that
 * would fall down an open column into lava gets a floor under the target too.
 *
 * The count is taken here, over the six neighbours, from the live world after
 * the route has ended — not from the scan that chose the target, which may be
 * seconds and several blocks stale. A face missed by the count floods the
 * mined cell, which is the one way this whole design goes wrong.
 */
export async function sealLavaFaces(
  bot: Bot,
  request: MineRequest,
  position: BlockPosition,
  signal?: AbortSignal,
): Promise<SealRefusal | null> {
  for (const cell of lavaClosuresOf(bot, position)) {
    signal?.throwIfAborted();
    const placed = await request.placeInto(bot, cell, { ...(signal && { signal }) });
    signal?.throwIfAborted();
    if (placed.kind === "failed") {
      const what = bot.blockAt(asVec3(cell))?.name === "lava" ? "the lava" : "the floor over lava";
      // The bot's own body in the cell is this stance's fault, not the block's; another body may leave the cell.
      const body = placed.cause !== "entity" ? null : cellIntersectsBody(cell, bot.entity) ? "own" : cell;
      return { reason: `${what} at ${cellKey(cell)} could not be closed: ${placed.error}`, body };
    }
  }
  return null;
}

/**
 * A lava source touching an obsidian target is more obsidian, and a seal
 * would turn it into rock: pour on it from here first. One attempt per
 * source; a pour that cannot land or forms nothing leaves it to the seal.
 * No sight line is opened, since the nearest block in the way may be the
 * target itself with lava behind it.
 */
export async function castTouchingSources(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  position: BlockPosition,
  signal?: AbortSignal,
): Promise<boolean> {
  const useItem = request.cast;
  if (useItem === null || !carriesWaterBucket(bot)) return false;
  const sources = lavaFacesOf(bot, position).filter(
    (face) => isLiquidSource(bot, bot.blockAt(asVec3(face)), "lava") && targeting.mayCastTouching(face),
  );
  if (sources.length === 0) return false;
  targeting.castTouching(sources);
  const physics = { useItem, breakInPlace: request.breakInPlace, movements: request.movements, ...(signal && { signal }) };
  targeting.beginCast();
  let outcome;
  try {
    outcome = await castOntoPool(bot, physics, sources, { openSightLine: false });
  } finally {
    targeting.endCast();
  }
  if (outcome.kind !== "cast") return false;
  if (!outcome.formationsAnswered) targeting.forgetCastTouching(sources);
  if (!outcome.waterRecovered) targeting.recoverWater(outcome.landing);
  targeting.refresh();
  return !outcome.formationsAnswered || outcome.obsidianFormed > 0 || !outcome.waterRecovered;
}

/**
 * After the drain or the seal changed the world, whether this step ends before the swing. The target must still be the
 * block the step set out to break, the body must still stand on one of its working cells (else the next pass
 * re-arrives), and the live eye must still see it: a dig this stance cannot make refuses the stance, not the block,
 * and spends no seal block (t00780: three seals after a plug that hid the only ray).
 */
export function stepEndsBeforeSwing(bot: Bot, request: MineRequest, targeting: MineTargeting, target: MineBlockTarget): boolean {
  const block = bot.blockAt(asVec3(target.position));
  const feet = bot.entity.position.floored();
  if (block === null || !request.matches(block) ||
    !workingCells(bot, target, request.movements).some((cell) => cellKey(cell) === cellKey(feet))) {
    targeting.refresh();
    return true;
  }
  if (targetInSight(bot, bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0), target.position)) return false;
  targeting.excludeBlockStance(target, feet);
  return true;
}
