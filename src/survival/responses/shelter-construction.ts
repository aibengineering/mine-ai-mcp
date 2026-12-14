// The steps of building a shelter: the shaft, the ring, the cap, one pass at a time.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { selectHarvestTool } from "../../navigation/mineflayer/movement-policy.js";
import { nativeDigTicks } from "../../navigation/index.js";
import { monotonicNow } from "../../utils/index.js";
import { findPlacementSupport } from "../../world/index.js";
import { occupiedCell } from "../../world/placement.js";
import { foreignRegionAt, regionRefusalText } from "../../world/protected-regions.js";
import { MS_PER_ON_TIME_TICK } from "../../world/world-age.js";
import { isInFire, isInLava } from "../perception/body.js";
import { recoveryAvailable } from "../perception/combat/recovery.js";
import { permitsHide, permitsProtectiveHide } from "../policy/combat/permissions.js";
import { buildProtection } from "../positioning/combat/build-protection.js";
import {
  centerShelterCell,
  constructionChanged,
  holdShelterGuard,
  type KnockEnd,
  ownShelterFooting,
  repelShelterIntruder,
  sealShelterCell,
  type ShelterBuild,
  type ShelterShaft,
  shelterBlocks,
  shelterDeadlineFailure,
  shelterHazard,
  shelterLiquidFailure,
  type StepEnd,
  type StepFailure,
  waitForShelterTicks,
} from "./shelter-build.js";
import {
  diggable,
  enclosedInPlace,
  floorHoldsCentre,
  marginCells,
  nearestThreatDirection,
  shelterFeet,
  shelterIntruder,
  SIDES,
  sidesByThreat,
  solid,
} from "./shelter-cells.js";
import { describeShelterRefusal } from "./shelter-refusal.js";

/** How far down the bot digs: three cells put its head below anything that walks, and out of a skeleton's line. */
export const HIDE_DEPTH = 3;
/**
 * Blocks for walling in where the bot stands: four sides at feet height, four
 * at head height, an eave, and the cap. With that many carried the ring is
 * built instead of the shaft; with fewer, the shaft is dug and the ring is
 * the fallback for ground that will not take one.
 */
export const WALL_IN_BLOCKS = 10;
/** Existing observed-fall budget: a descent must reach a grounded position before construction continues. */
const DESCENT_TICKS = 20;


type DigBlock = Parameters<Bot["dig"]>[0];

/**
 * Dig `block` with the hide's signal tied to the dig: an abort ends the pending dig (`stopDigging`, as
 * `positioning/fire-clearance.ts`), so a cancelled hide never leaves the bot digging on. The look comes first and apart:
 * a `stopDigging` during Mineflayer's own look is a no-op and the dig would start after it.
 */
async function digUntilAborted(bot: Bot, block: DigBlock, signal: AbortSignal): Promise<void> {
  await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true);
  signal.throwIfAborted();
  const stopDigging = () => bot.stopDigging();
  signal.addEventListener("abort", stopDigging, { once: true });
  try {
    await bot.dig(block, "ignore");
  } finally {
    signal.removeEventListener("abort", stopDigging);
  }
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);

/**
 * The failure that stops the shaft before a cell the bot cannot dig in the time the hide has left, or null. The shaft is
 * dug only when too few blocks are carried to wall in (`WALL_IN_BLOCKS`), so skipping a cell leaves no shelter: the hide
 * ends here, with the cells already dug named, and the decision answers with the next response. The time is the game's
 * own dig time for the held tool (`bot.digTime`), no table of blocks.
 */
function slowShaftCellFailure(build: ShelterBuild, block: DigBlock): StepFailure | null {
  const diggingMs = nativeDigTicks(build.bot.digTime(block)) * MS_PER_ON_TIME_TICK;
  const leftMs = Math.max(0, build.constructionDeadline - monotonicNow());
  if (diggingMs <= leftMs) return null;
  return {
    kind: "failed",
    error:
      `shaft cell ${block.name} digs in ${seconds(build.bot.digTime(block))} s, ${seconds(leftMs)} s left` +
      `; ${seconds(diggingMs)} s including the server answer${shaftAlreadyDug(build)}. ` +
      `A faster tool, another spot or ${WALL_IN_BLOCKS} blocks to wall in with would let the hide finish.`,
  };
}

/**
 * What the failure of a shaft cell says about the cells before it: the bot stands in them. The cells of the shaft record are
 * those; a cell abandoned by a displaced body (`isDisplacedBeforeLanding`) is counted in `build.dug` but is not one it stands in.
 */
function shaftAlreadyDug(build: ShelterBuild): string {
  const standingIn = build.shaft?.descended ?? 0;
  return standingIn > 0 ? `; ${standingIn} shaft ${standingIn === 1 ? "cell" : "cells"} already dug, the bot stands in them` : "";
}

/**
 * The failure that stops the shaft before a cell inside another owner's protected region, or null (ADR-012; the bot's own
 * regions never refuse). Like a slow cell, skipping the cell leaves no shelter: the hide ends here, with the cells already
 * dug named, and the decision answers with the next response.
 */
function foreignRegionShaftFailure(build: ShelterBuild, block: DigBlock): StepFailure | null {
  const region = foreignRegionAt(build.bot, block.position);
  if (region === null) return null;
  const { x, y, z } = block.position;
  return {
    kind: "failed",
    error:
      `shaft cell ${block.name} at (${x}, ${y}, ${z}) is ${regionRefusalText(region)}${shaftAlreadyDug(build)}. ` +
      `Another spot or ${WALL_IN_BLOCKS} blocks to wall in with would let the hide finish.`,
  };
}

/** After a knock in the shaft: take the same cell again while the body kept it, else restart the pass or end the hide. */
function resumeShaft(build: ShelterBuild, standing: Vec3, knock: KnockEnd): "retry" | StepEnd {
  if (knock !== "recovered") return knock;
  return constructionStopped(build) ?? (shelterFeet(build.bot).equals(standing) ? "retry" : "again");
}

/**
 * Break the shaft cell below as an owned phase: a knock stops the dig and is recovered. "broke" leaves the body to drop
 * into the cell; a cell that broke before the stop is counted even when the body left the column or the hide ends. A stop
 * after the finish was sent rejects the dig of a cell the server may already have broken, so the world read after the
 * recovery says which (P4-26 T3 review, 2026-12-05).
 */
async function breakShaftCell(build: ShelterBuild, block: DigBlock, standing: Vec3): Promise<"broke" | "blocked" | "retry" | StepEnd> {
  const { bot, options: { signal } } = build;
  const dig = await ownShelterFooting(build, async (knocked) => {
    try {
      await digUntilAborted(bot, block, AbortSignal.any([signal, knocked]));
      return true;
    } catch {
      signal.throwIfAborted();
      return false;
    }
  });
  if (dig.knock === null) return dig.value ? "broke" : "blocked";
  if (!dig.value && diggable(bot.blockAt(block.position))) return resumeShaft(build, standing, dig.knock);
  const feet = shelterFeet(bot);
  if (dig.knock === "recovered" && feet.x === standing.x && feet.z === standing.z) return "broke";
  build.dug += 1;
  return dig.knock === "recovered" ? "again" : dig.knock;
}

/**
 * Whether a cell that broke but was not landed in is the cell of a body that was pushed off its column (P4-26, plan
 * 2026-12-11-l5-hurt-no-food-a1 D5): a knock the footing reflex released at once moved it onto the next cell's solid ground,
 * so no knock is pending. The open cell stays counted in `build.dug`, no shaft record exists, and the next pass digs the
 * shaft in the cell the body is in. Not a restart: a shaft that already landed (the next pass would end in `shaft geometry
 * changed`), a body still in its column (it did not fall) and a build that has abandoned `HIDE_DEPTH` cells.
 */
function isDisplacedBeforeLanding(build: ShelterBuild, standing: Vec3): boolean {
  if (build.shaft !== undefined || build.dug >= HIDE_DEPTH) return false;
  const feet = shelterFeet(build.bot);
  return feet.x !== standing.x || feet.z !== standing.z;
}

/**
 * Whether the body's feet cell is one column from `standing` (the next column in either axis or both): every counted push of
 * a knock is one column, and the walk back crosses one cell. A body two or more columns away is restarted where it stands.
 */
function oneColumnOff(bot: ShelterBuild["bot"], standing: Vec3): boolean {
  const feet = shelterFeet(bot);
  return Math.max(Math.abs(feet.x - standing.x), Math.abs(feet.z - standing.z)) === 1;
}

/** Dig one cell of the shaft and drop into it: "dug", "blocked" when the ground will not take it, "retry" after a knock. */
async function digShelterShaftCell(build: ShelterBuild): Promise<"dug" | "blocked" | "retry" | StepEnd> {
  const { bot, options, itemUse } = build;
  const { signal, threatContext } = options;
  const standing = shelterFeet(bot);
  const below = bot.blockAt(standing.offset(0, -1, 0));
  const under = bot.blockAt(standing.offset(0, -2, 0));
  if (!diggable(below) || !solid(under)) return "blocked";
  const foreign = foreignRegionShaftFailure(build, below);
  if (foreign) return foreign;
  const centered = await centerShelterCell(build, standing);
  if (typeof centered !== "boolean") return resumeShaft(build, standing, centered);
  if (shelterIntruder(bot, threatContext)) return "again";
  if (!centered) return { kind: "failed", error: "The bot could not centre over the shelter shaft" };
  const tool = selectHarvestTool(bot, below);
  itemUse.lowerShield();
  if (tool && bot.heldItem?.name !== tool.name) await bot.equip(tool, "hand");
  signal.throwIfAborted();
  if (constructionChanged(build, standing)) return "again";
  const slow = slowShaftCellFailure(build, below);
  if (slow) return slow;
  const broke = await breakShaftCell(build, below, standing);
  if (broke !== "broke") return broke;
  const landedBelow = () => bot.entity.onGround && bot.entity.position.y <= standing.y - 0.5;
  // Nothing falls once the body is grounded in another column (a knock moved it onto the next cell's ground): the wait ends there.
  const groundedOffColumn = () => bot.entity.onGround && (shelterFeet(bot).x !== standing.x || shelterFeet(bot).z !== standing.z);
  const settle = async (stops: () => boolean) => {
    for (let waited = 0; waited < DESCENT_TICKS && !stops() && monotonicNow() < build.constructionDeadline; waited += 1) {
      await waitForShelterTicks(build, 1, "construction");
    }
  };
  await settle(() => landedBelow() || groundedOffColumn());
  build.dug += 1;
  // A body one column off with no shaft landed in walks back over the cell it just dug and drops into it (P4-26, plan a2 D6):
  // the restart below costs the time under fire the second arrow needs.
  if (!landedBelow() && !build.shaft && oneColumnOff(bot, standing)) {
    const back = await centerShelterCell(build, standing);
    if (typeof back !== "boolean" && back !== "recovered") return back;
    await settle(landedBelow);
  }
  if (!landedBelow()) {
    if (isDisplacedBeforeLanding(build, standing)) return "again";
    return { kind: "failed", error: `Dug at ${below.position}, but the bot did not land below the shaft opening` };
  }
  build.shaft = { origin: build.shaft?.origin ?? standing, bottom: shelterFeet(bot), descended: (build.shaft?.descended ?? 0) + 1, complete: false };
  return "dug";
}

/** The shaft failure of a body that is not in the column the build dug, with the cells it knows (a fresh shaft would dig beneath nothing it dug). */
function shaftGeometryFailure(build: ShelterBuild, shaft: ShelterShaft): StepFailure {
  const { origin, bottom } = shaft;
  const feet = shelterFeet(build.bot);
  const cells = `${build.dug} shaft ${build.dug === 1 ? "cell" : "cells"} dug from ${origin.x},${origin.y},${origin.z} down to ${bottom.x},${bottom.y},${bottom.z}`;
  const reason = `shaft geometry changed: the bot stands at ${feet.x},${feet.y},${feet.z}, outside its shaft (${cells})`;
  return {
    kind: "failed",
    refusal: describeShelterRefusal(build, "hazard", { hazard: reason }),
    error: `[SHELTER] The shelter is unfinished, ${reason}. Move to solid ground, then hide again or evade`,
  };
}

/**
 * The shaft the build dug, read again with the body grounded: the same shaft when the bot is at its bottom or in its column
 * no deeper than the original depth (the bottom follows it), the geometry failure when it stands anywhere else. A build with no
 * shaft yet has nothing to keep. A body that left the column never starts a second shaft in this attempt.
 */
function keptShaft(build: ShelterBuild): ShelterShaft | null | StepFailure {
  const { shaft } = build;
  if (!shaft) return null;
  const feet = shelterFeet(build.bot);
  if (feet.equals(shaft.bottom)) return shaft;
  const depth = shaft.origin.y - feet.y;
  const inColumn = feet.x === shaft.origin.x && feet.z === shaft.origin.z;
  if (!inColumn || depth < shaft.descended || depth > HIDE_DEPTH) return shaftGeometryFailure(build, shaft);
  build.shaft = { ...shaft, bottom: feet, descended: depth };
  return build.shaft;
}

/**
 * Dig down up to HIDE_DEPTH cells; the cells dug, or the step end. With blocks
 * enough for the whole box the ring goes up instead of the shaft: ten
 * placements close it in under three seconds and each blocks a direction as it
 * lands, while three digs leave the head exposed for longer than a walking
 * pack needs to cross twelve blocks.
 */
async function digShelterShaft(build: ShelterBuild): Promise<number | StepEnd> {
  const { options } = build;
  const wallFirst = shelterBlocks(build) >= WALL_IN_BLOCKS || build.walled > 0 || build.capped;
  // A build that walls first or may not dig keeps its old reading (no cell dug by this pass), unless its shaft stands:
  // the blocks the dig itself yielded or a later ban must not turn a finished shaft into a ring (the cap is tried again).
  if (!build.shaft?.complete && (wallFirst || !options.threatContext.policy.terrain.dig)) return 0;
  const kept = keptShaft(build);
  if (kept && "kind" in kept) return kept;
  // The descent counts from the original floor: a pass that starts again digs only what the shaft still lacks.
  while ((build.shaft?.descended ?? 0) < HIDE_DEPTH && !kept?.complete) {
    options.signal.throwIfAborted();
    const dug = await digShelterShaftCell(build);
    if (dug === "retry") continue;
    if (dug === "blocked") break;
    if (dug !== "dug") return dug;
  }
  if (build.shaft) build.shaft = { ...build.shaft, complete: true };
  return build.shaft?.descended ?? 0;
}

/** Centre the body on the cell the ring is built around, once the shaft could not be dug. */
async function centerForShelterRing(build: ShelterBuild, feet: Vec3): Promise<StepEnd | null> {
  const { bot, options } = build;
  // A body straddling a cell edge occupies the wall's destination. The
  // server refuses that block even though the target itself is air.
  if (shelterBlocks(build) > 0 && !floorHoldsCentre(bot, feet)) {
    return { kind: "failed", error: "The shelter cell has no solid floor to centre on", refusal: describeShelterRefusal(build, "no_floor") };
  }
  if (!constructionChanged(build, feet)) return null;
  const centered = shelterBlocks(build) === 0 || (await centerShelterCell(build, feet));
  if (typeof centered !== "boolean") return centered === "recovered" ? "again" : centered;
  if (!bot.entity.onGround || !shelterFeet(bot).equals(feet) || (!centered && shelterIntruder(bot, options.threatContext)))
    return "again";
  if (!centered) return { kind: "failed", error: "The bot could not centre inside the shelter walls", refusal: describeShelterRefusal(build, "not_centred") };
  return constructionChanged(build, feet) ? "again" : null;
}

/** One side of the ring: feet height before head height, since the head block has nothing to hold it until the one beneath exists. */
async function raiseShelterRingSide(build: ShelterBuild, feet: Vec3, side: Vec3): Promise<StepEnd | null> {
  const { bot, options } = build;
  const lower = feet.plus(side);
  options.signal.throwIfAborted();
  if (constructionChanged(build, feet)) return "again";
  // Over a drop the wall cell has no neighbour to hold it, but the
  // block the bot stands on has a free side face there. Extend the
  // floor by one block first and build the side up from it. On
  // 2026-09-07 a fortress-bridge hide refused its first wall for this
  // reason, stood down, and the bot was knocked off the walkway.
  if (!solid(bot.blockAt(lower)) && !findPlacementSupport(bot, lower)) {
    if (await sealShelterCell(build, lower.offset(0, -1, 0))) build.walled += 1;
  }
  for (const level of [0, 1]) {
    options.signal.throwIfAborted();
    if (constructionChanged(build, feet)) return "again";
    if (await sealShelterCell(build, lower.offset(0, level, 0))) build.walled += 1;
  }
  // Close upward knockback as soon as the first wall can support a cap.
  // Waiting for all four walls left the last eave inside an approaching
  // dragon before the roof existed. This is still the same ten-block box.
  if (!build.capped && solid(bot.blockAt(lower.offset(0, 1, 0)))) {
    if (constructionChanged(build, feet)) return "again";
    if (await sealShelterCell(build, lower.offset(0, 2, 0))) build.walled += 1;
    if (constructionChanged(build, feet)) return "again";
    build.capped = await sealShelterCell(build, feet.offset(0, 2, 0));
  }
  return null;
}

/** The ring where the bot stands, the side facing the nearest threat first. */
async function raiseShelterRing(build: ShelterBuild, feet: Vec3, sides: readonly Vec3[]): Promise<StepEnd | null> {
  const centering = await centerForShelterRing(build, feet);
  if (centering) return centering;
  for (const side of sides) {
    const raised = await raiseShelterRingSide(build, feet, side);
    if (raised) return raised;
  }
  return null;
}

/** Over a drop the floor cannot support the first wall block; the finished roof can: extend its eave, then build each side downward. */
async function hangShelterWallsFromRoof(
  build: ShelterBuild,
  feet: Vec3,
  sides: readonly Vec3[],
): Promise<StepEnd | null> {
  const { bot, options } = build;
  const cap = feet.offset(0, 2, 0);
  for (const side of sides) {
    if (constructionChanged(build, feet)) return "again";
    const lower = feet.plus(side);
    const upper = lower.offset(0, 1, 0);
    if (solid(bot.blockAt(lower)) && solid(bot.blockAt(upper))) continue;
    options.signal.throwIfAborted();
    if (!solid(bot.blockAt(upper)) && !findPlacementSupport(bot, upper)) {
      if (await sealShelterCell(build, cap.plus(side))) build.walled += 1;
    }
    if (constructionChanged(build, feet)) return "again";
    if (!solid(bot.blockAt(upper)) && (await sealShelterCell(build, upper))) build.walled += 1;
    if (constructionChanged(build, feet)) return "again";
    if (!solid(bot.blockAt(lower)) && (await sealShelterCell(build, lower))) build.walled += 1;
  }
  return null;
}

/**
 * The cap over the head. In a shaft it rests against the shaft's walls; above
 * ground the cell over the head touches nothing solid, so one eave goes on top
 * of a head-height wall first and the cap is placed against its side.
 */
async function capShelter(
  build: ShelterBuild,
  feet: Vec3,
  sides: readonly Vec3[],
  descended: number,
): Promise<StepEnd | null> {
  const { bot, options } = build;
  const cap = feet.offset(0, 2, 0);
  if (descended < 2) {
    for (const side of sides) {
      options.signal.throwIfAborted();
      if (constructionChanged(build, feet)) return "again";
      const eave = cap.plus(side);
      if (solid(bot.blockAt(eave))) break;
      if (await sealShelterCell(build, eave)) {
        build.walled += 1;
        break;
      }
    }
  }
  if (constructionChanged(build, feet)) return "again";
  build.capped = (await sealShelterCell(build, cap)) || build.capped;
  if (descended === 0 && solid(bot.blockAt(cap))) return hangShelterWallsFromRoof(build, feet, sides);
  return null;
}

/** What the margin pass did after the shell stood: the blocks it placed, the world age it took, and each cell it left open with why. */
export type MarginPass = {
  readonly placed: number;
  readonly ticks: number;
  /**
   * `occupied`, `no_support`, `reserve`, `refused: <the placement's reason>` or `stopped: <why>`. The cell is a plain point,
   * not a `Vec3`: the hide result goes into the survival receipt, and its `Facts` schema refuses a class instance
   * (`hostile.test.ts` failed with one).
   */
  readonly skipped: { readonly cell: { readonly x: number; readonly y: number; readonly z: number }; readonly reason: string }[];
};

/** Why the margin pass cannot place another block (a death, fire or lava on the body, a changed stance, the reserve, a ban, a hazard), or null. */
function marginPassStop(build: ShelterBuild, feet: Vec3): string | null {
  const { bot, options } = build;
  if (bot.health <= 0) return "stopped: dead";
  if (isInFire(bot)) return "stopped: fire";
  if (isInLava(bot)) return "stopped: lava";
  if (constructionChanged(build, feet)) return "stopped: construction changed";
  if (shelterBlocks(build) <= WALL_IN_BLOCKS) return "reserve";
  if (!options.threatContext.policy.terrain.place) return "stopped: placement prohibited by policy";
  const hazard = shelterHazard(build);
  return hazard ? `stopped: ${hazard}` : null;
}

/**
 * After the 10-cell shell stands, fill the open cells the body box expanded by `PROJECTILE_HIT_MARGIN` overlaps
 * (`marginCells`), so a projectile's path to the body is closed as the recovery reads it. Best effort: a spare shell's worth of
 * blocks stays carried (`WALL_IN_BLOCKS`), nothing is dug, the shell's own record (`walled`, `capped`, `refusal`,
 * `blockedCells`) is never touched, an occupied cell or one with no support is skipped, and the pass ends on the first
 * placement the server answered without the block, on a stop (`marginPassStop`) or on an abort (which throws).
 */
export async function sealMarginCells(build: ShelterBuild): Promise<MarginPass> {
  const { bot, options, itemUse } = build;
  const feet = shelterFeet(bot);
  const cells = marginCells(bot, feet, nearestThreatDirection(bot, options.threatContext));
  const startAge = bot.time?.age ?? 0;
  const skipped: { cell: { x: number; y: number; z: number }; reason: string }[] = [];
  let placed = 0;
  let ended: string | null = null;
  for (const cell of cells) {
    const skip = (reason: string) => skipped.push({ cell: { x: cell.x, y: cell.y, z: cell.z }, reason });
    options.signal.throwIfAborted();
    ended ??= marginPassStop(build, feet);
    if (ended) {
      skip(ended);
      continue;
    }
    if (occupiedCell(bot, cell)) {
      skip("occupied");
      continue;
    }
    if (!findPlacementSupport(bot, cell)) {
      skip("no_support");
      continue;
    }
    itemUse.lowerShield();
    try {
      const built = await buildProtection(bot, [cell], {
        signal: options.signal,
        mayContinue: () => shelterHazard(build),
        terrain: options.threatContext.policy.terrain,
        blockNames: options.blockNames,
      });
      placed += built.placed.length;
      if (built.kind === "blocked") {
        ended = "stopped: refused";
        skip(`refused: ${built.reason}`);
      }
    } catch (cause) {
      options.signal.throwIfAborted();
      ended = "stopped: refused";
      skip(`refused: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  return { placed, ticks: (bot.time?.age ?? 0) - startAge, skipped };
}

/** A cover hide (no recovery source) needs the protective permission; every other hide, the healing one; read each pass. */
function hidePermitted({ bot, options }: ShelterBuild): boolean {
  const { policy, food } = options.threatContext;
  return options.reason === "cover" ? permitsProtectiveHide(policy) : permitsHide(policy, recoveryAvailable(bot, food));
}

/** Why the hide must stop before another construction pass (a hazard, a ban, a liquid, the deadline), or null. */
function constructionStopped(build: ShelterBuild): StepEnd | null {
  const { bot } = build;
  const hazard = shelterHazard(build);
  if (hazard) return { kind: "failed", error: hazard, refusal: describeShelterRefusal(build, "hazard", { hazard }) };
  if (!hidePermitted(build))
    return { kind: "failed", error: "[COMBAT_CONSTRAINED] Hiding is no longer permitted.", refusal: describeShelterRefusal(build, "constrained") };
  const liquid = shelterLiquidFailure(bot);
  if (liquid) return { ...liquid, refusal: describeShelterRefusal(build, "liquid") };
  return monotonicNow() >= build.constructionDeadline ? shelterDeadlineFailure(build) : null;
}

/** Finish the other walls, but hand an open shelter back after three consecutive intruder-blocked passes. */
async function blockedShelterEnd(build: ShelterBuild): Promise<StepEnd | null> {
  const blocked = [...build.blockedCells].filter(([, cell]) => cell.pass === build.pass && cell.count > 0);
  const skipped = blocked.filter(([, cell]) => cell.count >= 3);
  if (skipped.length) return {
    kind: "failed",
    refusal: describeShelterRefusal(build, "occupied"),
    error: `The shelter is still open: skipped ${skipped.map(([key, cell]) => `${key} (${cell.reason})`).join("; ")} ` +
      "after 3 consecutive construction passes. Evade or withdraw to another shelter cell.",
  };
  if (!blocked.length) return null;
  await waitForShelterTicks(build, 1, "construction");
  return "again";
}

/** Whether a pass caps the shelter: the shaft is two cells deep or more, or a wall already stands to hold the cap. */
function capAttempted(build: ShelterBuild, descended: number): boolean {
  return descended >= 2 || build.walled > 0;
}

/**
 * The step end of a completed shaft whose cap is still open after the pass: "again" to try the cap once more from the
 * bot's cell, a failure when the hide must stop (the deadline, a hazard, a ban, a liquid, a body outside its shaft), or
 * null when it cannot go on (no live bot, no placement allowed, no carried cap block, no face to place against, the cell
 * closed) and the pass ends as it did before. The retry has no count of its own: the construction deadline bounds it,
 * and its wait counts server ticks.
 */
async function retryShaftCap(build: ShelterBuild): Promise<StepEnd | null> {
  const { bot, options } = build;
  if (!build.shaft?.complete || build.capped || bot.health <= 0) return null;
  // Where the pass would not have tried a cap (a shaft of one cell, no eave), there is nothing to try again.
  if (!capAttempted(build, build.shaft.descended)) return null;
  const stopped = constructionStopped(build);
  if (stopped) return stopped;
  if (!options.threatContext.policy.terrain.place || shelterBlocks(build) === 0 || enclosedInPlace(bot, options.blockNames)) return null;
  if (bot.entity.onGround) {
    const kept = keptShaft(build);
    if (kept && "kind" in kept) return kept;
    const cap = shelterFeet(bot).offset(0, 2, 0);
    if (solid(bot.blockAt(cap)) || !findPlacementSupport(bot, cap)) return null;
  }
  await holdShelterGuard(build, 1, undefined, build.constructionDeadline);
  return "again";
}

/**
 * One pass of construction: repel, land, dig the shaft or raise the ring, cap.
 * "built" when the pass ends with nothing more to place; "again" when the body
 * moved and the pass starts over from the cell it landed in.
 */
export async function constructShelterPass(build: ShelterBuild): Promise<StepEnd | "built"> {
  const { bot, options } = build;
  options.signal.throwIfAborted();
  const stopped = constructionStopped(build);
  if (stopped) return stopped;
  build.pass += 1;
  const intruder = shelterIntruder(bot, options.threatContext);
  if (intruder && (constructionChanged(build, shelterFeet(bot)) ||
    (shelterBlocks(build) < WALL_IN_BLOCKS && build.walled === 0 && !build.capped))) {
    await repelShelterIntruder(build, intruder);
  }
  // Knockback can change both the occupied cell and its floor. Pick the
  // construction origin only after the body has landed, then recheck it.
  if (!bot.entity.onGround) {
    await waitForShelterTicks(build, 1, "construction");
    return "again";
  }
  const sides = options.firstWallDirection
    ? [...SIDES].sort((a, b) => b.dot(options.firstWallDirection!) - a.dot(options.firstWallDirection!))
    : sidesByThreat(bot, options.threatContext);
  const descended = await digShelterShaft(build);
  if (typeof descended !== "number") return descended;
  const feet = shelterFeet(bot);
  const ringed = descended === 0 ? await raiseShelterRing(build, feet, sides) : null;
  if (ringed) return ringed;
  const capped = capAttempted(build, descended) ? await capShelter(build, feet, sides, descended) : null;
  if (capped) return capped;
  const blocked = await blockedShelterEnd(build);
  if (blocked) return blocked;
  if (descended === 0 && build.walled === 0 && !build.capped) {
    return {
      kind: "failed",
      error: build.refusal
        ? `Nothing below the bot could be dug, and the first placement was refused at ${build.refusal}`
        : "Nothing below the bot could be dug and no block could be placed around it",
    };
  }
  // A flying body can temporarily occupy the last wall cell. Keep the
  // observed partial shell and retry after a tick within the same attempt,
  // instead of opening it to escape or digging a new shaft underneath it.
  if (
    (options.holdWhile || [...build.blockedCells.values()].some((cell) => cell.pass === build.pass)) &&
    (build.walled > 0 || build.capped) &&
    !enclosedInPlace(bot, options.blockNames) &&
    shelterHazard(build) === null &&
    monotonicNow() < build.constructionDeadline
  ) {
    await waitForShelterTicks(build, 1, "construction");
    return "again";
  }
  return (await retryShaftCap(build)) ?? "built";
}
