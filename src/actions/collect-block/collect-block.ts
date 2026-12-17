/** `collect_block` owns admission and observed gains; the mine process owns physical work. */
import { collectCheckpointSchema } from "../checkpoint-schemas.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { LOADED_SEARCH_RADIUS } from "../../navigation/processes/mining/block-exploration.js";
import {
  mine,
  type MinecraftBlock,
  type MineRequest,
  type MineResult,
  type MineTarget,
} from "../../navigation/processes/mining/mine-process.js";
import { CAST_BLOCK } from "../../navigation/processes/mining/cast-obsidian.js";
import { MineRouteGuard } from "../../navigation/processes/mining/mine-route-guard.js";
import { AnchorTravel } from "../../session/anchor-travel.js";
import { evaluateMineTarget, type MineTargetDecision } from "../../navigation/processes/mining/target-safety.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { isInWater } from "../../survival/perception/body.js";
import type { ObserveRequest } from "../../session/request.js";
import { asVec3 } from "../../utils/index.js";
import { blockDropsData, ordinaryDrops } from "../../world/block-drops.js";
import { findLoadedBlockPositions } from "../../world/index.js";
import { situationReader } from "../../world/target-situation.js";
import { createDiscardedItems, type DiscardedItems } from "../../world/discarded-items.js";
import { droppedItemName } from "../../world/item-pickup.js";
import { useItemAt } from "../../world/item-use.js";
import { observeToolTierLoss, type ToolTierLoss } from "../../world/tool-loss.js";
import { bucketItems } from "../../world/buckets.js";
import { readSignClaims } from "../../world/claim-provider.js";
import { carriedSolidBlocks, placeSolidBlockInto } from "../../world/placement.js";
import { defineAction, type ActionContext } from "../action.js";
import { watchForStall } from "../stall-watch.js";
import { blockMatchesSelector, expectedDropName, inventoryCounts, inventoryGains, selectorKnown, silkTouchDropStop, unknownSelectorStop } from "./collection-facts.js";
import { showTargets } from "./collection-highlights.js";
import { createCollectionMovements } from "./collection-movements.js";
import {
  caveCollectionLines, createCollectionCaves, endOnCaveRefusal, createCollectionSubstitutes, finishCollectionCaveRun, recordCollectionBreak,
  type CollectionCaves,
} from "./collection-caves.js";
import {
  cellLabel,
  COLLECT_STALL_TICKS,
  decimal,
  MAX_EXTRA_BREAKS,
  outcomes,
  parseCollectBlockRequest,
  COLLECT_BLOCK,
  COLLECT_BLOCK_DESCRIPTION,
  collectBlockInputSchema,
  collectBlockResultSchema,
  type BrokenCell,
  type CollectBlockRequest,
  type CollectBlockResult,
  type CollectCaves,
  type NearestBeyondRange,
} from "./contract.js";

const sumValues = (record: Record<string, number>): number => Object.values(record).reduce((total, n) => total + n, 0);

/** Accepted blocks and drops, read once because silk touch changes what a block yields. */
interface CollectionTarget {
  /** The registry's blocks the selector names (a block, its ore twin, or a tag's members); none when it names nothing. */
  readonly blockNames: ReadonlySet<string>;
  readonly itemNames: Set<string>;
  /** Only these gains advance the request; reported byproducts never complete an explicit drop request. */
  readonly wanted: ReadonlySet<string>;
  readonly refusal: string | null;
  readonly blockStateIds: ReadonlySet<number>;
  /** How often one break yields a collectable item (`collectionChance`). */
  readonly chance: number;
}

export function collectionTarget(bot: Bot, request: Pick<CollectBlockRequest, "selector" | "drop">): CollectionTarget {
  const matching = Object.keys(bot.registry?.blocksByName ?? {}).filter((name) => blockMatchesSelector(name, request.selector, bot));
  const eligible = request.drop === undefined ? matching : matching.filter((name) =>
    ordinaryDrops(name, bot.version).some((drop) => drop.item === request.drop));
  const itemNames = new Set(eligible.flatMap((name) => [name,
    ...(request.drop === undefined ? [expectedDropName(bot, name)] : ordinaryDrops(name, bot.version).map((drop) => drop.item)),
  ]));
  const wanted = request.drop === undefined ? itemNames : new Set([request.drop]);
  const drops = [...new Set(matching.flatMap((name) => ordinaryDrops(name, bot.version).map((drop) => drop.item)))].sort();
  const refusal = request.drop !== undefined && eligible.length === 0
    ? outcomes.unknownDrop(request.selector, request.drop, drops)
    : request.drop === undefined ? null : silkTouchDropStop(bot, request.selector, eligible, request.drop);
  const blockStateIds = new Set<number>();
  for (const name of eligible) {
    const block = bot.registry.blocksByName[name]!;
    for (let stateId = block.minStateId; stateId <= block.maxStateId; stateId += 1) blockStateIds.add(stateId);
  }
  return { blockNames: new Set(eligible), itemNames, wanted, refusal, blockStateIds, chance: collectionChance(bot, eligible, wanted) };
}

/** Best collection chance from shipped loot tables; an unknown table keeps the legacy sure-drop budget. */
export function collectionChance(bot: Bot, blockNames: readonly string[], collectable: ReadonlySet<string>): number {
  const version = bot.version;
  let best = 0;
  for (const name of blockNames) {
    if (blockDropsData(version)?.blocks[name] === undefined) return 1;
    for (const drop of ordinaryDrops(name, version)) if (collectable.has(drop.item)) best = Math.max(best, drop.chance);
  }
  return best > 0 ? best : 1;
}

/** Twice the expected breaks cover uncertain loot; the caller's cap can only reduce that allowance. */
export function breakBudget(requested: number, chance: number, cap: number | null = null): number {
  const wanted = (chance >= 1 ? requested : Math.ceil((2 * requested) / chance)) + MAX_EXTRA_BREAKS;
  return cap === null ? wanted : Math.min(wanted, cap);
}

function collectionMovements(bot: Bot, request: CollectBlockRequest, target: CollectionTarget, substitutes: ReturnType<typeof createCollectionSubstitutes>) {
  return createCollectionMovements(bot, {
    // Matching blocks are deliberately not protected from breaking: mining is pathing, so the route breaks the target to arrive
    // and extra breaks are priced by `breakPenalty` and counted by the mine process, not forbidden. (2026-11-27)
    protectedBlockNames: [],
    // What the run is collecting must not be spent building scaffold to reach
    // the rest of it.
    protectedScaffoldNames: substitutes.protectedItems,
    matchingStateIds: target.blockStateIds,
    isAdditionalRequestedBreak: (stateId, position) => {
      const block = bot.blockAt(asVec3(position));
      return block !== null && block.stateId === stateId && substitutes.matches(block);
    },
    exactTarget: request.exactTarget,
    scaffolding: request.scaffolding,
    ...(request.ignoreOwnRegions === true && { ignoreRegionsOwnedBy: bot.username }),
  });
}

export function inventoryStop(
  bot: Bot,
  request: CollectBlockRequest,
  itemNames: ReadonlySet<string>,
): string | null {
  if (request.allowFullInventory) return null;
  if (hasInventorySpaceFor(bot.inventory, itemNames)) return null;
  const totalSlots = bot.inventory.inventoryEnd - bot.inventory.inventoryStart;
  return outcomes.inventoryFull(totalSlots, [...itemNames]);
}

/** Ask about the pursued drop: a spare birch slot once kept collection waiting on an oak log (run 13). */
export function pursuedInventoryStop(
  bot: Bot,
  request: CollectBlockRequest,
  collectable: ReadonlySet<string>,
  pursued: readonly MineTarget[],
): string | null {
  const dropped = new Set<string>();
  for (const target of pursued) {
    if (target.kind !== "drop") continue;
    const entity = bot.entities[target.entityId];
    const name = entity === undefined ? null : droppedItemName(entity);
    if (name !== null && collectable.has(name)) dropped.add(name);
  }
  return inventoryStop(bot, request, dropped.size > 0 ? dropped : collectable);
}

/** Validate an exact cell before walking; an area request leaves target admission to the mine scan. */
function exactTargetStop(
  bot: Bot,
  request: CollectBlockRequest,
  blockNames: ReadonlySet<string>,
  canMine: (block: MinecraftBlock) => MineTargetDecision,
): string | null {
  if (!request.exactTarget) return null;
  const target = asVec3(request.exactTarget).floored();
  const block = bot.blockAt(target);
  if (!block || !blockNames.has(block.name)) {
    return outcomes.targetMismatch(request.exactTarget, block?.name ?? "unloaded", request.selector);
  }
  const decision = canMine(block);
  return decision.kind === "mineable" ? null : outcomes.unmineable(block.name, block.position, decision.reason);
}

/**
 * Keep-off of others' sign claims for one run (spec 2026-11-25-sign-claims D6): a searched block inside one is passed
 * over with its owner named, and a run that ends unreachable after passing any over says how to take them. An exact
 * target is the model's choice and `ignore_claims` its override: neither is ever refused for a claim.
 */
function claimKeepOff(bot: Bot, request: CollectBlockRequest) {
  const claims = request.exactTarget !== null || request.ignoreClaims ? null : readSignClaims(bot);
  let passedOver = false;
  return {
    refusal(block: MinecraftBlock): MineTargetDecision | null {
      const { position } = block;
      if (claims === null || position == null) return null;
      const claim = claims.at(bot.game.dimension, position.x, position.y, position.z);
      if (claim === null) return null;
      passedOver = true;
      return { kind: "prohibited", reason: outcomes.insideClaim(claim.owner) };
    },
    explain(result: MineResult): MineResult {
      if (!passedOver || result.status !== "unreachable") return result;
      return { ...result, reason: `${result.reason ?? "no route was found"}${outcomes.claimsPassedOver}` };
    },
  };
}

// ── Action execution ──────────────────────────────────────────────────────────────────────

export async function collectBlock(
  bot: Bot,
  navigation: NavigationRuntime,
  request: CollectBlockRequest,
  context: ActionContext,
  discarded: DiscardedItems = createDiscardedItems(),
  mineRun: typeof mine = mine,
  random?: () => number,
): Promise<CollectBlockResult> {
  const lifetime = new AbortController();
  try { return await beginCollectBlock(bot, navigation, request, discarded, () => {}, lifetime.signal, { mineRun, random })(context); }
  finally { lifetime.abort("Collection request settled."); }
}

/** What one collection attempt reads and records; it outlives a reflex's interruption and the resume that follows. */
interface CollectionAttempt {
  readonly bot: Bot;
  readonly navigation: NavigationRuntime;
  readonly request: CollectBlockRequest;
  readonly discarded: DiscardedItems;
  readonly target: CollectionTarget;
  readonly substitutes: ReturnType<typeof createCollectionSubstitutes>;
  readonly inventoryBefore: Record<string, number>;
  readonly start: Vec3;
  readonly broken: MineResult["broken"][number][];
  readonly brokenClasses: Map<string, boolean | null>;
  caves?: CollectCaves;
  /** Broken sources whose drop never appeared, counted over every run of the request (a resume adds to it). */
  lostDrops: number;
  /** The mine process; a test passes a fake that reports what a physical run would. */
  readonly mineRun: typeof mine;
  readonly random?: () => number;
  readonly toolLoss: ReturnType<typeof observeToolTierLoss>;
  /** Ends the request once its routes keep getting nowhere; its count outlives a reflex's interruption. */
  readonly routeGuard: MineRouteGuard;
  /** Net inventory gain of the collectable items since the request began. */
  readonly gained: () => number;
}

/** Calling the returned function again resumes the request: its attempt (breaks, lost drops, start) is kept. */
export function beginCollectBlock(
  bot: Bot,
  navigation: NavigationRuntime,
  request: CollectBlockRequest,
  discarded: DiscardedItems,
  observe: ObserveRequest = () => {},
  lifetime?: AbortSignal,
  dependencies: { mineRun?: typeof mine; random?: () => number } = {},
) {
  const inventoryBefore = inventoryCounts(bot);
  const target = collectionTarget(bot, request);
  const start = bot.entity.position.clone();
  const substitutes = createCollectionSubstitutes(bot, request, {
    blockNames: target.blockNames, collectable: target.itemNames, withinRange: (position) => withinRange(request, start, position),
  });
  const attempt: CollectionAttempt = {
    bot, navigation, request, discarded, target, substitutes, inventoryBefore, start,
    broken: [],
    brokenClasses: new Map(),
    lostDrops: 0,
    mineRun: dependencies.mineRun ?? mine,
    random: dependencies.random,
    toolLoss: observeToolTierLoss(bot),
    routeGuard: new MineRouteGuard(bot, new AnchorTravel()),
    gained: () => sumValues(inventoryGains(bot, inventoryBefore, target.wanted)),
  };
  lifetime?.addEventListener("abort", () => {
    attempt.toolLoss.close();
    attempt.routeGuard.dispose();
  }, { once: true });
  observe(() => ({
    baseline: { ...inventoryBefore },
    checkpoint: { broken: attempt.broken.length, gained: attempt.gained(), requested: request.requested },
    completion: {
      kind: "current",
      observed: attempt.gained() >= request.requested,
      owes: `Net inventory gain of ${request.requested} collectible items still carried at settlement.`,
    },
  }));
  return async (context: ActionContext): Promise<CollectBlockResult> =>
    reportToolLoss(await runCollection(attempt, context), attempt.toolLoss.loss());
}

/** Release the route when pickups fill the available room, checking after inventory packets settle. */
function watchCapacity(attempt: CollectionAttempt, pursued: () => readonly MineTarget[]) {
  const { bot, request, target } = attempt;
  const controller = new AbortController();
  let reason: string | null = null;
  const check = () => {
    if (attempt.gained() >= request.requested || controller.signal.aborted) return;
    reason = pursuedInventoryStop(bot, request, target.wanted, pursued());
    if (reason !== null) controller.abort(new Error(reason));
  };
  bot.on("physicsTick", check);
  return { signal: controller.signal, reason: () => reason, close: () => bot.off("physicsTick", check) };
}

/** Every invocation rebuilds its reader and exposure while the attempt retains breaks and finalized receipts. */
async function runCollection(attempt: CollectionAttempt, context: ActionContext): Promise<CollectBlockResult> {
  const caves = createCollectionCaves(attempt.bot, attempt.request, attempt.substitutes, attempt.random);
  const firstBreak = attempt.broken.length;
  let result: CollectBlockResult;
  try { result = await continueCollection(attempt, context, caves); }
  finally {
    finishCollectionCaveRun(attempt, caves, firstBreak, attempt.substitutes.evidence(inventoryGains(attempt.bot, attempt.inventoryBefore, attempt.target.itemNames)));
  }
  if (!attempt.caves) return result;
  const brokenAt = result.collected.brokenAt.map((cell) => {
    const cave = attempt.brokenClasses.get(cellLabel(cell));
    return typeof cave === "boolean" ? { ...cell, cave } : cell;
  });
  return { ...result, collected: { ...result.collected, brokenAt, caves: attempt.caves } };
}

/** Cancellation owns the same observed inventory and breaks, even when the requested count was already met. */
function cancelCollection(attempt: CollectionAttempt, reason: unknown): CollectBlockResult {
  const error = reason instanceof Error ? reason.message : String(reason);
  const { collected } = settle(attempt.bot, attempt.request, attempt.inventoryBefore, attempt.target.itemNames,
    attempt.start, { status: "stopped", broken: attempt.broken, reason: error }, attempt.lostDrops);
  return { status: "cancelled", error, collected };
}

/** Run the physical collection with the existing capacity, stall and tool-loss cleanup. */
async function continueCollection(attempt: CollectionAttempt, context: ActionContext, caves: CollectionCaves): Promise<CollectBlockResult> {
  const { bot, navigation, request, target, broken, gained } = attempt;
  const collectable = target.itemNames;
  const keepOff = claimKeepOff(bot, request);
  const finish = (result: MineResult) =>
    settle(bot, request, attempt.inventoryBefore, collectable, attempt.start, keepOff.explain(result), attempt.lostDrops);
  if (context.signal?.aborted) return cancelCollection(attempt, context.signal.reason);
  // A name that is no block and no tag has nothing to find: refuse before any walking, digging or exploring.
  if (!selectorKnown(bot, request.selector)) {
    return finish({ status: "stopped", broken, reason: unknownSelectorStop(bot, request.selector) });
  }
  if (target.refusal !== null) return finish({ status: "stopped", broken, reason: target.refusal });
  if (gained() >= request.requested) return finish({ status: "satisfied", broken, reason: null });
  const reserved = attempt.substitutes.protectedItems;
  const movements = collectionMovements(bot, request, target, attempt.substitutes);
  // Preparation and its lava-face budget use the same live material selection.
  // Items counted toward this request are reserved, just as they are for scaffold.
  const buildingBlocks = () => carriedSolidBlocks(bot).filter((item) => !reserved.has(item.name));
  const canMine = (block: MinecraftBlock) => {
    const refused = keepOff.refusal(block);
    if (refused !== null) return refused;
    const decision = evaluateMineTarget(bot, movements, block, navigation.world, buildingBlocks().reduce((count, item) => count + item.count, 0));
    if (decision.kind === "mineable" && attempt.substitutes.matches(block)) attempt.substitutes.admit(block);
    return decision;
  };
  const stop = inventoryStop(bot, request, target.wanted) ?? exactTargetStop(bot, request, target.blockNames, canMine);
  if (stop) return finish({ status: "stopped", broken, reason: stop });

  let pursued: readonly MineTarget[] = [];
  const capacity = watchCapacity(attempt, () => pursued);
  // Whatever inner loop keeps the run alive, no break and no gain for this
  // long means it is going nowhere: settle with what it got.
  const stall = watchForStall({
    work: () => `${broken.length}:${gained()}`,
    position: () => bot.entity.position,
    inWater: () => isInWater(bot),
    stallTicks: COLLECT_STALL_TICKS,
    worldAge: () => bot.time.age ?? null,
    describe: ({ seconds, ticks, walked }) =>
      outcomes.stalled(seconds, ticks, walked, Math.round(bot.entity.position.distanceTo(attempt.start))),
  });
  const highlights = new AbortController();
  showTargets(() => pursued, highlights.signal);
  try {
    const result = await attempt.mineRun(bot, mineRequest(attempt, {
      movements, canMine, buildingBlocks,
      signal: AbortSignal.any([...(context.signal ? [context.signal] : []), capacity.signal, stall.signal]),
      onTargets: (targets) => { pursued = targets; },
    }, caves));
    if (context.signal?.aborted) return cancelCollection(attempt, context.signal.reason);
    const stopped = capacity.reason() ?? stall.reason();
    const refusal = stopped === null && caves
      ? endOnCaveRefusal(caves, request.selector, result, refusedForWantOfTool(result), () => stopReason(bot, request, attempt.start, result, gained()))
      : null;
    if (refusal !== null) return finish({ status: "stopped", broken, reason: refusal });
    return finish(stopped === null ? { ...result, broken } : { status: "stopped", broken, reason: stopped });
  } catch (error) {
    if (context.signal?.aborted) return cancelCollection(attempt, context.signal.reason);
    const stopped =
      capacity.reason() !== null && error === capacity.signal.reason ? capacity.reason()
      : error === stall.signal.reason ? stall.reason()
      : null;
    if (stopped === null) throw error;
    return finish({ status: "stopped", broken, reason: stopped });
  } finally {
    stall.close();
    highlights.abort();
    capacity.close();
  }
}

/** The mine process's request for this attempt: what matches, what may be broken or placed, and when it is satisfied. */
function mineRequest(
  attempt: CollectionAttempt,
  live: {
    readonly movements: ReturnType<typeof collectionMovements>;
    readonly canMine: (block: MinecraftBlock) => MineTargetDecision;
    readonly buildingBlocks: () => ReturnType<typeof carriedSolidBlocks>;
    readonly signal: AbortSignal;
    readonly onTargets: (targets: readonly MineTarget[]) => void;
  },
  caves: CollectionCaves,
): MineRequest {
  const { navigation, request, discarded, target, toolLoss, start, broken, gained } = attempt;
  const exactCell = request.exactTarget ? asVec3(request.exactTarget).floored() : null;
  const originalMatches = (block: MinecraftBlock) => target.blockNames.has(block.name) &&
    (block.position == null || withinRange(request, start, block.position));
  return {
    ignoredDropIds: discarded.ignored(),
    route: (options) => navigation.navigate({ ...options, onToolSelected: toolLoss.select }),
    breakInPlace: (options) => navigation.breakBlockInPlace({ ...options, onToolSelected: toolLoss.select }),
    placeInto: (placementBot, cell, options) =>
      placeSolidBlockInto(placementBot, cell, live.buildingBlocks()[0] ?? null, options),
    // Obsidian is the one block the bot can make rather than find: water onto
    // a lava source. The process makes pools targets only when it has nothing
    // to mine and water in the bucket.
    cast: target.blockNames.has(CAST_BLOCK) ? useItemAt : null,
    // Under max_distance a block beyond the range is no target (one with no position is a palette entry).
    matches: (block) => originalMatches(block) || attempt.substitutes.matches(block),
    matchesTracked: (block, before) => originalMatches(block) || attempt.substitutes.matchesTracked(block, before),
    canMine: live.canMine,
    matchingStateIds: target.blockStateIds,
    ...(exactCell !== null && { exactTarget: exactCell }),
    collects: (itemName) => target.wanted.has(itemName),
    isSatisfied: () => gained() >= request.requested,
    observedInventoryGain: gained,
    routeGuard: attempt.routeGuard,
    movements: live.movements,
    castSearchRadius: LOADED_SEARCH_RADIUS,
    // Exploring for a block is what walks a run across the map: never under max_distance.
    explore: exactCell === null && request.maxDistance === null,
    maximumBreaks: Math.max(0, breakBudget(request.requested, target.chance, request.maxBreaks) - broken.length),
    signal: live.signal,
    ...(request.onToolLoss === "stop" && { stopSignal: toolLoss.signal }),
    onTargets: live.onTargets,
    ...(caves && { targetCost: caves.targetCost, onScan: caves.onScan, additionalTargets: caves.additionalTargets }),
    onBroken: (position) => recordCollectionBreak(attempt, caves, position),
    onLostDrop: () => { attempt.lostDrops += 1; },
  };
}

/** `result`, with the tool that broke during the run (if one did) as a field, so a caller need not read the stop reason. */
export function reportToolLoss(result: CollectBlockResult, loss: ToolTierLoss | null): CollectBlockResult {
  if (loss === null || loss.before.item === null) return result;
  return { ...result, collected: { ...result.collected, toolLost: { item: loss.before.item, class: loss.class, remaining: loss.remaining } } };
}

/** Whether a cell is within the request's `max_distance` of where the run started, horizontally; always when unbounded. */
function withinRange(request: CollectBlockRequest, start: Vec3, position: { readonly x: number; readonly z: number }): boolean {
  return request.maxDistance === null || Math.hypot(position.x + 0.5 - start.x, position.z + 0.5 - start.z) <= request.maxDistance;
}

/** The scan's limit: how many loaded matches `nearestBeyondRange` looks at. */
const NEAREST_BEYOND_SCAN_LIMIT = 256;

/**
 * The nearest loaded matching block beyond the range, its horizontal distance from the start, and how it lies
 * (`targetSituation`). A nearest one under water or roofed over comes with the nearest beyond the range that is in the
 * open, when the scan holds one: nothing is hidden, the model is told which one is worth the trip.
 */
function nearestBeyondRange(bot: Bot, request: CollectBlockRequest, start: Vec3): NearestBeyondRange | null {
  const stateIds = collectionTarget(bot, request).blockStateIds;
  const positions = findLoadedBlockPositions(bot, { center: start, stateIds, limit: NEAREST_BEYOND_SCAN_LIMIT });
  const beyond = positions.filter((position) => !withinRange(request, start, position));
  const first = beyond[0];
  if (first === undefined) return null;
  const told = (position: Vec3) => ({
    position: { x: position.x, y: position.y, z: position.z },
    distance: Math.round(Math.hypot(position.x + 0.5 - start.x, position.z + 0.5 - start.z)),
  });
  const situationAt = situationReader(bot, stateIds);
  const situation = situationAt(first);
  if (situation === "open") return { ...told(first), situation };
  const openOne = beyond.slice(1).find((position) => situationAt(position) === "open");
  return { ...told(first), situation, open: openOne === undefined ? null : told(openOne), capped: positions.length >= NEAREST_BEYOND_SCAN_LIMIT };
}

/** Why the mine process stopped, in the words of the request that asked for it. */
function stopReason(bot: Bot, request: CollectBlockRequest, start: Vec3, result: MineResult, gained: number): string | null {
  switch (result.status) {
    case "satisfied":
      return null;
    case "no_targets":
      if (request.maxDistance !== null) return outcomes.noTargetInRange(request.selector, request.maxDistance, nearestBeyondRange(bot, request, start));
      return outcomes.noLoadedTargets(request.selector);
    case "unreachable":
      if (result.routingRefusal) return outcomes.routingRefused(request.selector, result.sealed![0]!.blocks, result.routingRefusal);
      return result.allSealed && result.sealed?.[0] ? outcomes.targetsSealed(request.selector, combineSeals(result.sealed), result.attempted ?? false, result.reason)
        : result.underWater ? outcomes.targetsUnderWater(request.selector, result.reason ?? "")
        : outcomes.targetsUnreachable(request.selector, result.reason ?? "no route was found");
    case "exhausted":
      return outcomes.dropAttemptsExhausted(result.broken.length, gained, request.requested);
    case "stopped":
      return result.reason ?? outcomes.incomplete;
  }
}

/** Whether the failure text names a boundary no carried tool can harvest: the same branches as `stopReason` choose its words. */
function refusedForWantOfTool(result: MineResult): boolean {
  if (result.status !== "unreachable") return false;
  if (result.routingRefusal) return true;
  if (result.allSealed && result.sealed?.[0]) return combineSeals(result.sealed).toolClass !== null;
  if (result.underWater || result.attempted === undefined || result.sealed === undefined) return false;
  return result.sealed.some((seal) => seal.toolClass !== null);
}

/** Preserve every boundary and choose tool advice from the most frequent unharvestable face. */
function combineSeals(seals: NonNullable<MineResult["sealed"]>) {
  const blocks = new Map<string, { name: string; cause: string; toolClass: string | null; tools: string[]; count: number }>();
  for (const seal of seals) for (const block of seal.blocks) {
    const key = `${block.name}\0${block.cause}`;
    const existing = blocks.get(key);
    if (existing) existing.count += block.faceCount;
    else blocks.set(key, { name: block.name, cause: block.cause, toolClass: block.toolClass, tools: [...block.tools], count: block.faceCount });
  }
  const boundaries = [...blocks.values()].sort((a, b) => a.name.localeCompare(b.name) || a.cause.localeCompare(b.cause));
  const tool = boundaries.filter((block) => block.cause === "unharvestable").sort((a, b) => b.count - a.count)[0];
  return { blocks: boundaries.map(({ count: _count, ...block }) => block), toolClass: tool?.toolClass ?? null, tools: tool?.tools ?? [] };
}

/** The receipt keeps the counts of a routing refusal; the walk is told in its words. */
function routingReceipt({ unproductiveSearches, limit }: NonNullable<MineResult["routingRefusal"]>) {
  return { unproductiveSearches, limit };
}

export function settle(
  bot: Bot,
  request: CollectBlockRequest,
  inventoryBefore: Record<string, number>,
  collectable: ReadonlySet<string>,
  start: Vec3,
  result: MineResult,
  lostDrops = 0,
): CollectBlockResult {
  const gainedByItem = inventoryGains(bot, inventoryBefore, collectable);
  const gained = request.drop === undefined ? sumValues(gainedByItem) : gainedByItem[request.drop] ?? 0;
  // Quantity is observed here; the process also owns completing any cast's
  // pending water recovery. Inventory alone must not hide that failed work.
  const bucketNames = bucketItems();
  const bucketsBefore = bucketNames.reduce((count, name) => count + (inventoryBefore[name] ?? 0), 0);
  const after = inventoryCounts(bot);
  const bucketsAfter = bucketNames.reduce((count, name) => count + (after[name] ?? 0), 0);
  const missingBucket = bucketsAfter < bucketsBefore && blockMatchesSelector(CAST_BLOCK, request.selector, bot);
  const met = gained >= request.requested && result.status === "satisfied" && !missingBucket;
  const status = met ? "succeeded" : gained > 0 || result.broken.length > 0 ? "partial" : "failed";
  // Where the blocks came from is the one thing a count cannot say. The
  // nearest match may be a deposit sixty blocks down or the frame the bot just
  // built beside itself, and only the cells tell those apart.
  const brokenAt: BrokenCell[] = result.broken.map((cell) => ({
    x: cell.x,
    y: cell.y,
    z: cell.z,
    distanceFromStart: decimal(asVec3(cell).offset(0.5, 0.5, 0.5).distanceTo(start)),
  }));
  const collected = { requested: request.requested, gained, gainedByItem, blocksBroken: brokenAt.length, brokenAt, lostDrops,
    ...(result.routingRefusal && { routingRefusal: routingReceipt(result.routingRefusal) }) };
  if (status === "succeeded") return { status, collected };
  return {
    status,
    error: outcomes.progress(
      missingBucket
        ? `[CASTING_BUCKET_MISSING] Carried buckets decreased from ${bucketsBefore} to ${bucketsAfter}; the missing bucket was not recovered.`
        : (stopReason(bot, request, start, result, gained) ?? outcomes.incomplete),
      gained,
      request.requested,
      brokenAt.length,
    ),
    collected,
    ...(result.sealed?.length && { sealed: { ...combineSeals(result.sealed), toolRefused: !missingBucket && refusedForWantOfTool(result) } }),
  };
}

/** The tool that broke during the run, with what of its class is left (a spare, or none). */
function toolLostLine(lost: { readonly item: string; readonly class: string; readonly remaining: string | null }): string {
  const left = lost.remaining ? `${lost.remaining} remained at the loss` : `no ${lost.class} remained at the loss`;
  return `- Tool lost: ${lost.item} (${lost.class}; ${left})`;
}

export function formatCollectBlockResult(result: CollectBlockResult, registry?: Bot["registry"]): string {
  const { collected } = result;
  const gains = Object.entries(collected.gainedByItem)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([item, count]) => `  - \`${item}\`: ${count}`)
    .join("\n");
  const brokenAt = collected.brokenAt
    .map((cell) => `  - ${cellLabel(cell)} (${cell.distanceFromStart} blocks from the start)`)
    .join("\n");
  const evidence = [
    `- Requested: ${collected.requested}`,
    `- Inventory gained: ${collected.gained}`,
    `- Matching blocks broken: ${collected.blocksBroken}`,
    ...(brokenAt ? [brokenAt] : []),
    ...(collected.lostDrops ? [`- Expected drops never seen: ${collected.lostDrops}`] : []),
    ...(collected.toolLost ? [toolLostLine(collected.toolLost)] : []),
    ...(collected.caves ? caveCollectionLines(collected.caves, registry) : []),
    "- Gains by item:",
    gains || "  - None observed",
  ].join("\n");
  return result.status === "succeeded" ? evidence : `${evidence}\n\n**Observed stop:** ${result.error}`;
}

/** Bind the bot this action controls while keeping the shared action contract dependency-free. */
export function createCollectBlockAction(
  bot: Bot,
  navigation: NavigationRuntime,
  discarded: DiscardedItems = createDiscardedItems(),
  random: () => number = Math.random,
) {
  return defineAction({
    checkpointSchema: collectCheckpointSchema,
    name: COLLECT_BLOCK,
    description: COLLECT_BLOCK_DESCRIPTION,
    inputSchema: collectBlockInputSchema,
    resultSchema: collectBlockResultSchema,
    formatResult: (result) => formatCollectBlockResult(result, bot.registry),
    movement: "work",
    execution: { kind: "resumable_task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: {
      title: COLLECT_BLOCK,
      destructiveHint: true,
      openWorldHint: true,
    },
    parse: parseCollectBlockRequest,
    begin: (request, lifetime, observe) => beginCollectBlock(bot, navigation, request, discarded, observe, lifetime, { random }),
  });
}
