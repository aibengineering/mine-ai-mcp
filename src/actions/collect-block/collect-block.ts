import { collectCheckpointSchema } from "../checkpoint-schemas.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
/**
 * `collect_block`: ask the mine process for a quantity, and report what
 * the inventory actually gained.
 *
 * Everything physical belongs to the pathfinder. Choosing targets, pricing
 * routes, breaking blocks, and walking onto dropped items are one process there
 * — Baritone's `MineProcess` — so this file owns only the MCP contract: what
 * was requested, whether the bot may fill its inventory doing it, and what the
 * run is worth reporting afterwards.
 */
import { getAmbientHighlighterContext, type HighlightFrame } from "@aibengineering/minecraft-block-highlighter";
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
import { blockMatchesSelector, expectedDropName, inventoryCounts, inventoryGains, selectorKnown, unknownSelectorStop } from "./collection-facts.js";
import { createCollectionMovements } from "./collection-movements.js";
import {
  cellLabel,
  COLLECT_STALL_TICKS,
  decimal,
  HIGHLIGHT_COLOURS,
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
  type NearestBeyondRange,
} from "./contract.js";

const sumValues = (record: Record<string, number>): number => Object.values(record).reduce((total, n) => total + n, 0);

// ── Action preparation ────────────────────────────────────────────────────────────────────

/**
 * Every block name this request would accept, which is also every block whose
 * drop counts as a gain. Silk touch changes what a block yields, so this is
 * read once with the tool the bot is actually holding.
 */
interface CollectionTarget {
  /** The registry's blocks the selector names (a block, its ore twin, or a tag's members); none when it names nothing. */
  readonly blockNames: ReadonlySet<string>;
  readonly itemNames: ReadonlySet<string>;
  readonly blockStateIds: ReadonlySet<number>;
  /** How often one break yields a collectable item (`collectionChance`). */
  readonly chance: number;
}

function collectionTarget(bot: Bot, request: CollectBlockRequest): CollectionTarget {
  const matching = Object.keys(bot.registry?.blocksByName ?? {}).filter((name) =>
    blockMatchesSelector(name, request.selector, bot),
  );
  const names = matching;
  // The block's own name is kept alongside its drop because a silk-touch break
  // yields the block itself, and the gain filter must accept either.
  const itemNames = new Set(names.flatMap((name) => [name, expectedDropName(bot, name)]));
  const blockStateIds = new Set<number>();
  for (const name of matching) {
    const block = bot.registry.blocksByName[name]!;
    for (let stateId = block.minStateId; stateId <= block.maxStateId; stateId += 1) blockStateIds.add(stateId);
  }
  return { blockNames: new Set(matching), itemNames, blockStateIds, chance: collectionChance(bot, names, itemNames) };
}

/**
 * How often one break yields a collectable item, at best among the matching blocks: grass gives wheat seeds one time
 * in eight (its loot table, `src/world/block-drops.ts`). A block without shipped drops counts as a sure drop, which is
 * what the break budget assumed before.
 */
export function collectionChance(bot: Bot, blockNames: readonly string[], collectable: ReadonlySet<string>): number {
  const version = bot.version;
  let best = 0;
  for (const name of blockNames) {
    if (blockDropsData(version)?.blocks[name] === undefined) return 1;
    for (const drop of ordinaryDrops(name, version)) if (collectable.has(drop.item)) best = Math.max(best, drop.chance);
  }
  return best > 0 ? best : 1;
}

/**
 * Breaks a run may make: a sure drop gets the requested count plus the allowance for lost ones; an uncertain one twice
 * the breaks expected at its chance, so bad luck rarely cuts the run short (the expected count alone fell short about
 * one run in three for 4 seeds from grass). `cap` (the request's `max_breaks`) bounds it from above: a caller that
 * limits what a fetch may cost (a rare drop) is not given the budget of its chance.
 */
export function breakBudget(requested: number, chance: number, cap: number | null = null): number {
  const wanted = (chance >= 1 ? requested : Math.ceil((2 * requested) / chance)) + MAX_EXTRA_BREAKS;
  return cap === null ? wanted : Math.min(wanted, cap);
}

function collectionMovements(bot: Bot, request: CollectBlockRequest, target: CollectionTarget) {
  // Matching blocks are deliberately not protected from breaking. Mining is
  // pathing: the goal is the target's own cell, so the route has to break it to
  // arrive. Extra breaks on the way are priced by `breakPenalty` and counted by
  // the mine process, rather than being forbidden.
  return createCollectionMovements(bot, {
    protectedBlockNames: [],
    // What the run is collecting must not be spent building scaffold to reach
    // the rest of it.
    protectedScaffoldNames: [...target.itemNames],
    matchingStateIds: target.blockStateIds,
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

/**
 * The capacity check while the process runs. Admission can only ask about the
 * whole matching set, and for a selector like `logs` a spare birch slot answers
 * for every other wood. Once the process is walking to a live drop the question
 * is whether *that* item can enter. Asked of the set instead, a bot with room
 * for birch stood on an oak log until the server despawned it, mined another,
 * and stood on that one too.
 */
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

/**
 * Why a named cell cannot be the target, asked before mining rather than
 * discovered by walking there. A request without coordinates has nothing to
 * check: the mine process finds what is there and prunes what it cannot break.
 */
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
): Promise<CollectBlockResult> {
  const lifetime = new AbortController();
  try { return await beginCollectBlock(bot, navigation, request, discarded, () => {}, lifetime.signal, mineRun)(context); }
  finally { lifetime.abort("Collection request settled."); }
}

/** What one collection attempt reads and records; it outlives a reflex's interruption and the resume that follows. */
interface CollectionAttempt {
  readonly bot: Bot;
  readonly navigation: NavigationRuntime;
  readonly request: CollectBlockRequest;
  readonly discarded: DiscardedItems;
  readonly target: CollectionTarget;
  readonly inventoryBefore: Record<string, number>;
  readonly start: Vec3;
  readonly broken: MineResult["broken"][number][];
  /** Broken sources whose drop never appeared, counted over every run of the request (a resume adds to it). */
  lostDrops: number;
  /** The mine process; a test passes a fake that reports what a physical run would. */
  readonly mineRun: typeof mine;
  readonly toolLoss: ReturnType<typeof observeToolTierLoss>;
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
  mineRun: typeof mine = mine,
) {
  const inventoryBefore = inventoryCounts(bot);
  const target = collectionTarget(bot, request);
  const attempt: CollectionAttempt = {
    bot, navigation, request, discarded, target, inventoryBefore,
    start: bot.entity.position.clone(),
    broken: [],
    lostDrops: 0,
    mineRun,
    toolLoss: observeToolTierLoss(bot),
    gained: () => sumValues(inventoryGains(bot, inventoryBefore, target.itemNames)),
  };
  lifetime?.addEventListener("abort", () => attempt.toolLoss.close(), { once: true });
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

/**
 * The capacity check while the run is walking to drops: admission can leave only part of the requested quantity free.
 * Once pickups fill that space, release the route instead of waiting at a live drop until Minecraft despawns it. Checked
 * on physics ticks after inventory packets settle, against the drop the process is actually walking to.
 */
function watchCapacity(attempt: CollectionAttempt, pursued: () => readonly MineTarget[]) {
  const { bot, request, target } = attempt;
  const controller = new AbortController();
  let reason: string | null = null;
  const check = () => {
    if (attempt.gained() >= request.requested || controller.signal.aborted) return;
    reason = pursuedInventoryStop(bot, request, target.itemNames, pursued());
    if (reason !== null) controller.abort(new Error(reason));
  };
  bot.on("physicsTick", check);
  return { signal: controller.signal, reason: () => reason, close: () => bot.off("physicsTick", check) };
}

/** Target highlights are live state, retained until replaced or `signal` aborts. The viewer reads them lazily: no polling viewer means no display work. */
function showTargets(pursued: () => readonly MineTarget[], signal: AbortSignal): void {
  let shown: readonly MineTarget[] | undefined;
  let frame: HighlightFrame = { label: "", blocks: [], entities: [] };
  getAmbientHighlighterContext()?.highlighter?.followHighlights(() => {
    if (shown !== pursued()) {
      shown = pursued();
      frame = targetHighlights(shown);
    }
    return frame;
  }, signal);
}

async function runCollection(attempt: CollectionAttempt, context: ActionContext): Promise<CollectBlockResult> {
  const { bot, navigation, request, target, broken, gained } = attempt;
  const collectable = target.itemNames;
  const keepOff = claimKeepOff(bot, request);
  const finish = (result: MineResult) =>
    settle(bot, request, attempt.inventoryBefore, collectable, attempt.start, keepOff.explain(result), attempt.lostDrops);
  context.signal?.throwIfAborted();
  // A name that is no block and no tag has nothing to find: refuse before any walking, digging or exploring.
  if (!selectorKnown(bot, request.selector)) {
    return finish({ status: "stopped", broken, reason: unknownSelectorStop(bot, request.selector) });
  }
  if (gained() >= request.requested) return finish({ status: "satisfied", broken, reason: null });
  const movements = collectionMovements(bot, request, target);
  // Preparation and its lava-face budget use the same live material selection.
  // Items counted toward this request are reserved, just as they are for scaffold.
  const buildingBlocks = () => carriedSolidBlocks(bot).filter((item) => !collectable.has(item.name));
  const canMine = (block: MinecraftBlock) => keepOff.refusal(block) ??
    evaluateMineTarget(bot, movements, block, navigation.world, buildingBlocks().reduce((count, item) => count + item.count, 0));
  const stop = inventoryStop(bot, request, collectable) ?? exactTargetStop(bot, request, target.blockNames, canMine);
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
    }));
    const stopped = capacity.reason() ?? stall.reason();
    return finish(stopped === null ? { ...result, broken } : { status: "stopped", broken, reason: stopped });
  } catch (error) {
    context.signal?.throwIfAborted();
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
): MineRequest {
  const { navigation, request, discarded, target, toolLoss, start, broken, gained } = attempt;
  const exactCell = request.exactTarget ? asVec3(request.exactTarget).floored() : null;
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
    matches: (block: MinecraftBlock) =>
      target.blockNames.has(block.name) && (block.position == null || withinRange(request, start, block.position)),
    canMine: live.canMine,
    matchingStateIds: target.blockStateIds,
    ...(exactCell !== null && { exactTarget: exactCell }),
    collects: (itemName) => target.itemNames.has(itemName),
    isSatisfied: () => gained() >= request.requested,
    observedInventoryGain: gained,
    movements: live.movements,
    castSearchRadius: LOADED_SEARCH_RADIUS,
    // Exploring for a block is what walks a run across the map: never under max_distance.
    explore: exactCell === null && request.maxDistance === null,
    maximumBreaks: Math.max(0, breakBudget(request.requested, target.chance, request.maxBreaks) - broken.length),
    signal: live.signal,
    ...(request.onToolLoss === "stop" && { stopSignal: toolLoss.signal }),
    onTargets: live.onTargets,
    onBroken: (position) => broken.push(position),
    onLostDrop: () => { attempt.lostDrops += 1; },
  };
}

/** `result`, with the tool that broke during the run (if one did) as a field, so a caller need not read the stop reason. */
export function reportToolLoss(result: CollectBlockResult, loss: ToolTierLoss | null): CollectBlockResult {
  if (loss === null || loss.before.item === null) return result;
  return { ...result, collected: { ...result.collected, toolLost: { item: loss.before.item, class: loss.class } } };
}

/** Blocks are work sites; live drops are entities whose bounds the viewer follows. */
function targetHighlights(targets: readonly MineTarget[]): HighlightFrame {
  const frame: HighlightFrame = { label: "", blocks: [], entities: [] };
  for (const target of targets) {
    if (target.kind === "drop") {
      frame.entities.push({ entityId: target.entityId, colour: HIGHLIGHT_COLOURS.accepted });
    } else if (target.kind !== "anticipated_drop" && target.kind !== "settling_drop") {
      frame.blocks.push({ ...target.position, colour: HIGHLIGHT_COLOURS.candidate });
    }
  }
  if (frame.entities.length > 0) frame.label = `Collecting: ${frame.entities.length} dropped item targets`;
  else if (frame.blocks.length > 0) frame.label = `Mining: ${frame.blocks.length} work targets`;
  return frame;
}

// ── Result settlement ─────────────────────────────────────────────────────────────────────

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
      return result.underWater ? outcomes.targetsUnderWater(request.selector, result.reason ?? "")
        : outcomes.targetsUnreachable(request.selector, result.reason ?? "no route was found");
    case "exhausted":
      return outcomes.dropAttemptsExhausted(result.broken.length, gained, request.requested);
    case "stopped":
      return result.reason ?? outcomes.incomplete;
  }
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
  const gained = sumValues(gainedByItem);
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
  const collected = { requested: request.requested, gained, gainedByItem, blocksBroken: brokenAt.length, brokenAt, lostDrops };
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
  };
}

// ── Action definition ─────────────────────────────────────────────────────────────────────

export function formatCollectBlockResult(result: CollectBlockResult): string {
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
) {
  return defineAction({
    checkpointSchema: collectCheckpointSchema,
    name: COLLECT_BLOCK,
    description: COLLECT_BLOCK_DESCRIPTION,
    inputSchema: collectBlockInputSchema,
    resultSchema: collectBlockResultSchema,
    formatResult: formatCollectBlockResult,
    movement: "work",
    execution: { kind: "resumable_task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: {
      title: COLLECT_BLOCK,
      destructiveHint: true,
      openWorldHint: true,
    },
    parse: parseCollectBlockRequest,
    begin: (request, lifetime, observe) => beginCollectBlock(bot, navigation, request, discarded, observe, lifetime),
  });
}
