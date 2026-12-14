// Scan loaded matching blocks and item drops while preserving rejection evidence.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { asVec3, cellKey } from "../../../utils/index.js";
import { STANDING_EYE_HEIGHT } from "../../../world/block-visibility.js";
import { droppedItemName } from "../../../world/item-pickup.js";
import { botEyesInWater } from "../../../world/eyes-in-water.js";
import { findLoadedBlockPositions } from "../../../world/loaded-block-scan.js";
import { excavationFromStance } from "../../goals/excavate.js";
import { navigationFeet } from "../../world/block-geometry.js";
import type { BlockPosition } from "../../index.js";
import { breaksFromHere, targetInSight, waterStanceNeedsPreparation, workingCells } from "./mine-target-goal.js";
import { standsOnBlock } from "./target-safety.js";
import { scanTargets, WEIGHED_SCAN_LIMIT } from "./target-weighing.js";
import type { MineBlockTarget, MineRequest, MineTarget } from "./mine-process.js";
import { liveBlockReader } from "../../mineflayer/world.js";
import type { WorldView } from "../../world/world.js";
import { sealedGroup, sealWallWords, type Seal } from "./sealed-group.js";

/**
 * How many locations the composite goal may hold, matching Baritone's
 * `maxOreLocationsToConsider`.
 */
export const MAX_MINE_TARGETS = 64;

export type MineRejection = { readonly reason: string } & (
  | { readonly kind: "seal"; readonly seal: Seal }
  | { readonly kind: "other" }
);

/** Loaded matches, admitted targets and rejection evidence from one optionally weighed scan. */
export interface MineScan {
  readonly targets: readonly MineTarget[];
  readonly candidates: readonly MineBlockTarget[];
  readonly passedOver: readonly MineBlockTarget[];
  /** Admitted blocks the caller's `admits` refused: listed, never targeted, and no reason to explore or cast. */
  readonly refused: readonly MineBlockTarget[];
  /** Count each rejected matching block by the reason it was rejected for. */
  readonly rejections: ReadonlyMap<string, number>;
  readonly rejectionEvidence: readonly MineRejection[];
  readonly underWaterRejections: number;
  readonly sealed: readonly Seal[];
}

interface MineBlacklist {
  readonly blockCells: ReadonlySet<string>;
  readonly blockStances: ReadonlyMap<string, ReadonlySet<string>>;
  /** Why the last stance of each target was refused. */
  readonly stanceRefusals: ReadonlyMap<string, string>;
  readonly dropEntities: ReadonlySet<number>;
}

interface AdmittedBlocks {
  readonly blocks: MineBlockTarget[];
  readonly rejections: Map<string, number>;
  readonly rejectionEvidence: MineRejection[];
  underWaterRejections: number;
  readonly world: WorldView;
  readonly sealCache: Map<string, Seal | null>;
  readonly sealed: Set<Seal>;
}

/** Count each refused cell and preserve its cause independently of the words shown to the model. */
function recordRejection(scan: AdmittedBlocks, rejection: MineRejection): void {
  scan.rejections.set(rejection.reason, (scan.rejections.get(rejection.reason) ?? 0) + 1);
  scan.rejectionEvidence.push(rejection);
}

/** Keep one seal per group while counting each rejected target in the scan's refusal evidence. */
function rejectSealedGroup(bot: Bot, request: MineAdmissionRequest, position: BlockPosition, scan: AdmittedBlocks): boolean {
  if (request.exactTarget) return false;
  const seal = sealedGroup(bot, request.movements, scan.world, position, request.matches, scan.sealCache);
  if (seal === null) return false;
  const reason = `walled in by ${sealWallWords(seal)}`;
  recordRejection(scan, { reason, kind: "seal", seal });
  scan.sealed.add(seal);
  return true;
}

/** What admitting one cell asks of a mining request. */
export type MineAdmissionRequest = Pick<MineRequest, "matches" | "canMine" | "movements" | "exactTarget">;

/** An empty admission record reading the live world. */
function emptyAdmission(bot: Bot): AdmittedBlocks {
  return { blocks: [], rejections: new Map(), rejectionEvidence: [], underWaterRejections: 0,
    world: { blockAt: liveBlockReader(bot), revision: 0, subscribe: () => () => {} }, sealCache: new Map(), sealed: new Set() };
}

/** Apply the same live permission and stance safety to asked and additional cells. */
function admitMineTarget(bot: Bot, request: MineAdmissionRequest, blacklist: MineBlacklist, position: BlockPosition, scan: AdmittedBlocks): void {
  const key = cellKey(position);
  if (blacklist.blockCells.has(key)) return;
  const block = bot.blockAt(asVec3(position));
  if (block === null || !request.matches(block)) return;
  const decision = request.canMine(block);
  if (decision.kind !== "mineable") {
    recordRejection(scan, { reason: decision.reason, kind: "other" });
    if (decision.underWater) scan.underWaterRejections += 1;
    return;
  }
  if (rejectSealedGroup(bot, request, position, scan)) return;
  // Dependency is temporary: a safe-bank refresh makes these stances available again (2026-11-15).
  const excludedStances = new Set(blacklist.blockStances.get(key));
  for (const stance of decision.drained?.wetStances ?? []) excludedStances.add(cellKey(stance));
  if (standsOnBlock(bot, block.position)) {
    excludedStances.add(cellKey({ x: block.position.x, y: block.position.y + 1, z: block.position.z }));
    excludedStances.add(cellKey(navigationFeet(bot.entity.position, bot.entity.onGround)));
  }
  const target: MineBlockTarget = { position: block.position, kind: "block", routeMayBreak: decision.routeMayBreak, excludedStances,
    ...(decision.drained && { drained: true as const }) };
  // Refuse only this scan: a later world change can open a stance (t00780, 2026-11-27).
  if (!target.routeMayBreak && workingCells(bot, target, request.movements).length === 0) {
    const refused = blacklist.stanceRefusals.get(key);
    const reason = refused === undefined ? "no working stance beside it is open" : `every working stance was refused: ${refused}`;
    recordRejection(scan, { reason, kind: "other" });
    return;
  }
  scan.blocks.push(target);
}

/** Whether an admitted target's dig can start from where the body stands, by the rule of the work that would take it. */
function isWorkableFromStance(bot: Bot, request: MineAdmissionRequest, target: MineBlockTarget, world: WorldView): boolean {
  const feet = navigationFeet(bot.entity.position, bot.entity.onGround);
  if (target.excludedStances.has(cellKey(feet))) return false;
  // A break the route refuses, or any from water the body cannot mine from, is made in place (`sealAndBreakInReach`).
  if (!target.routeMayBreak || waterStanceNeedsPreparation(bot)) return breaksFromHere(bot, target, request.movements);
  // Otherwise the route's goal is the excavation itself, from this stance (`excavateGoal`).
  const swimming = !bot.entity.onGround && Reflect.get(bot.entity, "isInWater") === true;
  return excavationFromStance({
    feet, stand: bot.entity.position, floating: swimming, world, supportWorld: world,
    digContext: { submergedAtEyes: botEyesInWater(bot), onGround: bot.entity.onGround, aquaAffinity: false, effects: {} },
  }, target.position, request.movements) !== null;
}

/** The cells among `positions` the scan admits and whose dig can start from where the body stands: nothing is walked. */
export function targetsWorkableFromStance(bot: Bot, request: MineAdmissionRequest, positions: readonly BlockPosition[]): readonly MineBlockTarget[] {
  const admitted = emptyAdmission(bot);
  const blacklist: MineBlacklist = { blockCells: new Set(), blockStances: new Map(), stanceRefusals: new Map(), dropEntities: new Set() };
  const eye = bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0);
  // Reach and sight first: a dig from here needs them, and the admission rules cost far more on buried cells
  // (shared fake, flat stone, 2026-12-05: about 0.5 s to admit every loaded match, against a ray each).
  for (const position of positions) {
    if (targetInSight(bot, eye, position)) admitMineTarget(bot, request, blacklist, position, admitted);
  }
  return admitted.blocks.filter((target) => isWorkableFromStance(bot, request, target, admitted.world));
}

/** Keep the caller's scan order, policy refusals, and optional cost weighting together. */
export function scanMineTargets(bot: Bot, request: MineRequest, blacklist: MineBlacklist): MineScan {
  request.targetCost?.beginScan();
  const targetCost = request.targetCost?.enabled?.() === false ? undefined : request.targetCost;
  const feet = bot.entity?.position ?? new Vec3(0, 64, 0);
  // A named cell must not disappear behind the general scan's nearest matches.
  // Otherwise consider every loaded match, as the public block view does:
  // a known target outside a local radius is still a target, not a reason to explore.
  const positions = request.exactTarget
    ? [request.exactTarget]
    : findLoadedBlockPositions(bot, {
        center: feet,
        stateIds: request.matchingStateIds,
        limit: targetCost ? WEIGHED_SCAN_LIMIT : 256,
      });
  const admitted = emptyAdmission(bot);
  for (const position of positions) {
    admitMineTarget(bot, request, blacklist, position, admitted);
    if (!targetCost && admitted.blocks.length === MAX_MINE_TARGETS) break;
  }
  if (targetCost && admitted.blocks.length > 0 && request.additionalTargets) {
    const seen = new Set(positions.map(cellKey));
    // Bound supplied work before rich reads, even if a hook repeats cells (A1, 2026-11-27).
    const extras = request.additionalTargets(admitted.blocks.slice()).slice(0, WEIGHED_SCAN_LIMIT);
    for (const position of extras) {
      const key = cellKey(position);
      if (seen.has(key)) continue;
      seen.add(key);
      admitMineTarget(bot, request, blacklist, position, admitted);
    }
  }

  const drops = Object.values(bot.entities ?? {})
    .filter((entity) => {
      const name = droppedItemName(entity);
      return name !== null && request.collects(name);
    })
    .filter((entity) => !blacklist.dropEntities.has(entity.id) && !request.ignoredDropIds?.has(entity.id))
    .map((entity) => ({ position: entity.position.floored(), kind: "drop" as const, entityId: entity.id }));

  return { ...scanTargets(admitted.blocks, drops, feet, targetCost, MAX_MINE_TARGETS),
    rejections: admitted.rejections, rejectionEvidence: admitted.rejectionEvidence,
    underWaterRejections: admitted.underWaterRejections, sealed: [...admitted.sealed] };
}
