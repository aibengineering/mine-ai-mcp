// The mining work done where the body stands: prepare and break a target in reach, pour onto a pool, scoop cast water back.
import type { Bot } from "mineflayer";
import { asVec3, cellKey } from "../../../utils/index.js";
import { STANDING_EYE_HEIGHT } from "../../../world/block-visibility.js";
import { botEyesInWater } from "../../../world/eyes-in-water.js";
import { isLiquidSource, sourceInSight } from "../../../world/liquid.js";
import type { BlockPosition, BreakBlockInPlaceResult } from "../../index.js";
import { liveBlockReader } from "../../mineflayer/world.js";
import { settleInWaterForDig } from "../../steering/hold-water-position.js";
import { castOntoPool } from "./cast-obsidian.js";
import { hasWetFace, IN_WATER_PREFIX } from "./drowned-target.js";
import { breaksFromHere, castStance, isDropTarget, waterStance, waterStanceNeedsPreparation } from "./mine-target-goal.js";
import type { MineBlockTarget, MineRequest } from "./mine-process.js";
import type { MineTargeting } from "./mine-targeting.js";
import { clearMiningWater } from "./mining-water.js";
import { castTouchingSources, sealLavaFaces, stepEndsBeforeSwing } from "./mining-seal.js";
import { standsOnBlock } from "./target-safety.js";

/** A swing that failed: the support re-reads, the stance is refused, anything else refuses the block. */
function refuseFailedSwing(
  bot: Bot,
  targeting: MineTargeting,
  target: MineBlockTarget,
  swing: Extract<BreakBlockInPlaceResult, { status: "failed" }>,
): void {
  if (swing.cause === "support") {
    targeting.lastReason = swing.reason;
    targeting.refresh();
  } else if (swing.cause === "stance") targeting.excludeBlockStance(target, bot.entity.position.floored(), swing.reason);
  else targeting.blacklist(target, swing.reason);
}

async function breakTargetInPlace(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  target: MineBlockTarget,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (refreshDependentStance(bot, targeting, target.position)) return;
  const workingFeet = bot.entity.position.floored();
  targeting.attemptedWork = true;
  if (await castTouchingSources(bot, request, targeting, target.position, signal)) return;
  signal?.throwIfAborted();
  const water = await clearMiningWater(bot, target.position, request.placeInto, request.cast, signal);
  signal?.throwIfAborted();
  if (refreshDependentStance(bot, targeting, target.position)) return;
  if (water !== null) {
    const world = { blockAt: liveBlockReader(bot), revision: 0, subscribe: () => () => {} };
    if (target.drained && hasWetFace(world, target.position)) {
      targeting.blacklist(target, `${IN_WATER_PREFIX}the drain failed: ${water}`);
      return;
    }
    // Preparation can move the bot in a current. Reject the stance we tried,
    // not the lower cell it sank into while the water was being isolated.
    targeting.excludeBlockStance(target, workingFeet, water);
    return;
  }
  if (stepEndsBeforeSwing(bot, request, targeting, target)) return;
  const seal = await sealLavaFaces(bot, request, target.position, signal);
  signal?.throwIfAborted();
  if (refreshDependentStance(bot, targeting, target.position)) return;
  if (seal !== null) {
    if (seal.body === "own") targeting.excludeBlockStance(target, bot.entity.position.floored(), seal.reason);
    else targeting.blacklist(target, seal.reason, seal.body ?? undefined);
    return;
  }
  if (stepEndsBeforeSwing(bot, request, targeting, target)) return;
  const swing = await request.breakInPlace({ movements: request.movements, position: target.position, retainSupport: true, signal });
  // A swing that answers a refusal as the bot dies must not record one: the abort ends the step first.
  signal?.throwIfAborted();
  if (swing.status === "failed") {
    refuseFailedSwing(bot, targeting, target, swing);
    return;
  }
  targeting.refresh();
}

/** Re-select a working stance when preparation moved the body onto the target's support. */
function refreshDependentStance(bot: Bot, targeting: MineTargeting, position: BlockPosition): boolean {
  if (!standsOnBlock(bot, position)) return false;
  targeting.lastReason = `the target at ${cellKey(position)} supports the body; approach from a supported bank`;
  targeting.refresh();
  return true;
}

/**
 * Targets whose break the route refuses, or work attempted from a current:
 * prepare one and break it where the bot stands. A block with liquid against it comes out here —
 * a route that could clear the way to it would have to open that liquid into
 * its own path first.
 *
 * Exactly one per pass, unlike the shaft, because these are broken from beside
 * rather than from inside and their drops stay where the block was: the lake
 * fixture spent its whole break allowance on a burst of six and walked home
 * with four obsidian while ten lay on the ground.
 */
export async function sealAndBreakInReach(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  // The physical dig owns water positioning and its slower dig time.
  if (targeting.isSatisfied()) return false;
  if (targeting.broken.length >= request.maximumBreaks) return false;
  // Collect what the last one of these left on the ground first.
  if (targeting.targets().some(isDropTarget)) return false;
  const currentNeedsPreparation = waterStanceNeedsPreparation(bot);
  const target = targeting
    .targets()
    .find(
      (candidate): candidate is MineBlockTarget =>
        candidate.kind === "block" &&
        (!candidate.routeMayBreak || currentNeedsPreparation) &&
        breaksFromHere(bot, candidate, request.movements),
    );
  if (!target) return false;
  // A goal can become satisfied during a speculative search as the swimmer
  // enters this cell. Mining needs the actual floor, not the floored Y alone.
  if (!(await settleInWaterForDig(bot, liveBlockReader(bot), bot.entity.position.floored(), botEyesInWater(bot), signal))) return false;
  await breakTargetInPlace(bot, request, targeting, target, signal);
  return true;
}

/**
 * Pools the bot is standing beside: pour, and let the rescan mine what formed.
 *
 * This is the cast, and it sits here rather than in a branch of its own
 * because it is the same shape as the seal — a target the route walked to that
 * has to be worked where the bot stands. A pour that made no obsidian gives up
 * on the pool and says so; one that made some is left alone, so a lake can be
 * poured again when the first ring is not enough.
 */
export async function castInReach(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const useItem = request.cast;
  if (useItem === null || bot.entity.onGround !== true || targeting.isSatisfied()) return false;
  const feet = bot.entity.position.floored();
  const target = targeting.targets().find((candidate) => candidate.kind === "pool" && castStance(candidate, feet));
  if (target?.kind !== "pool") return false;

  const physics = {
    useItem,
    breakInPlace: request.breakInPlace,
    movements: request.movements,
    ...(signal && { signal }),
  };
  targeting.beginCast();
  let outcome;
  try {
    outcome = await castOntoPool(bot, physics, target.sources);
  } finally {
    targeting.endCast();
  }
  if (outcome.kind === "reposition") {
    targeting.excludeCastStance(target, feet, outcome.reason);
    return true;
  }
  if (outcome.kind === "failed") {
    targeting.blacklist(target, `the lava at ${cellKey(target.position)} could not be cast: ${outcome.reason}`);
    return true;
  }
  if (outcome.obsidianFormed === 0 && outcome.formationsAnswered) {
    targeting.blacklist(target, `the pour into ${cellKey(outcome.landing)} formed no obsidian`);
  }
  if (!outcome.waterRecovered) targeting.recoverWater(outcome.landing);
  targeting.refresh();
  return true;
}

/** Re-approach the known source when the original pour ray can no longer scoop it. */
export async function recoverWaterInReach(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  signal?: AbortSignal,
): Promise<boolean> {
  const target = targeting.targets().find((candidate) => candidate.kind === "water");
  if (target?.kind !== "water" || request.cast === null) return false;
  const feet = bot.entity.position.floored();
  if (
    !waterStance(bot, target, feet) ||
    !sourceInSight(bot, bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0), asVec3(target.position))
  )
    return false;
  const bucket = bot.inventory.items().find((item) => item.name === "bucket");
  if (!bucket) {
    targeting.blacklist(target, "the cast water remains in the world, but no empty bucket is carried");
    return true;
  }
  const outcome = await request.cast(bot, {
    item: bucket,
    lookAt: asVec3(target.position).offset(0.5, 0.9, 0.5),
    expectedHeldItem: "water_bucket",
    // The hand can change before the block update; a standing source would be plugged next.
    expectedCells: [{ position: target.position, matches: (block) => !isLiquidSource(bot, block, "water") }],
    ...(signal && { signal }),
  });
  if (outcome.kind === "failed") targeting.excludeWaterStance(target, feet, outcome.error);
  targeting.refresh();
  return true;
}
