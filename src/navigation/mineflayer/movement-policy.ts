import { bucketAvailable } from "../../navigation/mineflayer/water-landing.js";
import { readNavigationPolicy } from "../../survival/state/navigation-policy.js";
import { protectedRegionAt, readProtectedRegions, regionRefusalText, sameOwner, type ProtectedRegion } from "../../world/protected-regions.js";
import { sealedPitRefusal } from "./sealed-pit-refusal.js";
/**
 * The production movement policy: what the bot may dig, place, or step on,
 * and what each costs, answered with Mineflayer's own knowledge of blocks,
 * tools, and dig times.
 *
 * On top of the generic defaults in `movements/policy.ts` this adds the
 * protected crops, the blocks to avoid stepping on, Baritone's rule for
 * breaks that would let liquid into the route, harvest-tool selection, and
 * the terrain penalty that stops a walking bot from tunnelling through walls
 * to save a corner.
 */
import type { Bot } from "mineflayer";
import { lavaSpreadsIntoBody } from "../../world/lava-flow.js";
import { occupiedCell } from "../../world/placement.js";
import { enchantmentsOf } from "../../world/enchantments.js";
import { DEFAULT_SCAFFOLD_BLOCKS } from "../../survival/policy/contract.js";
import type { BreakEvaluation, MovementPolicy, OwnRegionEscape, PolicyDecision, ToolSelection } from "../movements/policy.js";
import { BREAK_OPENS_INTO_LIQUID, BREAK_UNDER_WATER, LAVA_SPREAD_REASON, createMovementPolicy } from "../movements/policy.js";
import { NO_RESERVE, scaffoldSelection } from "./scaffold-item.js";
import { MAXIMUM_BUCKET_DROP, TRAIT_DAMAGING, TRAIT_LAVA } from "../world/block-geometry.js";
export { MAXIMUM_BUCKET_DROP } from "../world/block-geometry.js";
import { feetAtSea, isDeepOpenWater, waterAtOf, type WaterAt } from "../world/deep-water.js";
import {
  packKey,
  type BlockObservation,
  type BlockPosition,
  type LoadedBlock,
  type WorldView,
} from "../world/world.js";
import { blockClass } from "./world.js";

/** The only carried blocks standard navigation may spend to create a route: the cheap, plentiful block of each terrain. */
export const STANDARD_SCAFFOLD_ITEMS = DEFAULT_SCAFFOLD_BLOCKS;

export { fallbackScaffoldItem, preferredScaffoldItem, scaffoldBlockNames } from "./scaffold-item.js";

const ROUTE_PROTECTED_CROPS = [
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "melon_stem",
  "pumpkin_stem",
  "attached_melon_stem",
  "attached_pumpkin_stem",
  "torchflower_crop",
  "pitcher_crop",
  "sweet_berry_bush",
  "nether_wart",
  "cocoa",
] as const;
const AVOID_BLOCKS = ["fire", "soul_fire", "lava", "bubble_column"] as const;

type WorldBlock = NonNullable<ReturnType<Bot["blockAt"]>>;
type InventoryItem = ReturnType<Bot["inventory"]["items"]>[number];

/** Packed cell keys read through `has` only; a `ReadonlySet<number>` is one. */
export interface CellKeys {
  has(key: number): boolean;
}

export interface MineflayerMovementPolicyOptions {
  readonly protectedBlockNames?: readonly string[];
  readonly protectedScaffoldNames?: readonly string[];
  /** Item to the count the route keeps back of it: placed only while more are carried (a name in `protectedScaffoldNames` wins). */
  readonly reservedScaffoldCounts?: ReadonlyMap<string, number>;
  readonly scaffolding?: boolean;
  /** Also bridge with a common block the bot carries when it has none of the policy's scaffold blocks (`fallbackScaffoldItem`). */
  readonly scaffoldFallback?: boolean;
  /** Additional route cost per placed block. Standard navigation uses 20. */
  readonly placementPenalty?: number;
  readonly allowDigging?: boolean;
  readonly maximumDrop?: number;
  readonly allowParkour?: boolean;
  readonly allowDiagonalAscend?: boolean;
  readonly allowDoors?: boolean;
  /** Whether this block and cell are explicitly targeted for removal by the calling task. */
  readonly isRequestedBreak?: (
    block: Extract<BlockObservation, { kind: "loaded" }>,
    position: BlockPosition,
  ) => boolean;
  readonly allowSprinting?: boolean;
  readonly requireHarvestTool?: boolean;
  /** What one break costs beyond its dig time. Defaults to `TERRAIN_BREAK_PENALTY`. */
  readonly breakPenalty?: number;
  /** Cells a route may never dig, as packed keys: the blocks of a structure being built. */
  readonly protectedCells?: CellKeys;
  /** Cells a route may never place scaffold in, as packed keys: where a structure being built will hold its own blocks. */
  readonly scaffoldRefusedCells?: ReadonlySet<number>;
  /**
   * The owner whose protected regions this caller may dig and scaffold in: a build working on its own house (ADR-012).
   * Every other region refuses both.
   */
  readonly ignoreRegionsOwnedBy?: string;
  /** Regions (`openRegionKey`) this policy may dig and scaffold in: those shutting the bot in, for its leg out (`no-path-retries.ts`). */
  readonly openRegions?: ReadonlySet<string>;
  /** Lets routes swim deep open water (`deep-water.ts`); off by default: it is crossed by boat (`navigate`). */
  readonly allowDeepWater?: boolean;
}

/** A region's key in `openRegions`: its holder and its id, since ids belong to one bot's file. */
export function openRegionKey(region: Pick<ProtectedRegion, "heldBy" | "regionId">): string {
  return `${region.heldBy}:${region.regionId}`;
}

/**
 * The regions a policy with `open` still refuses: one frozen array per provider array (the provider replaces its array
 * when the regions change), so priced breaks neither filter again nor rebuild the chunk index built on the array.
 */
export function regionsLeftShut(open: ReadonlySet<string>): (regions: readonly ProtectedRegion[]) => readonly ProtectedRegion[] {
  let source: readonly ProtectedRegion[] | null = null;
  let shut: readonly ProtectedRegion[] = Object.freeze([]);
  return (regions) => {
    if (regions !== source) {
      source = regions;
      shut = Object.freeze(regions.filter((region) => !open.has(openRegionKey(region))));
    }
    return shut;
  };
}

/** The refusal of a dig or a placement inside a protected region, read at each check: every region but those `options`
 *  opens (`ignoreRegionsOwnedBy`, `openRegions`) and the bot's own while its own-region escape is open. */
type RegionRefusal = (x: number, y: number, z: number) => PolicyDecision | null;
function regionRefusalOf(bot: Bot, options: MineflayerMovementPolicyOptions, ownRegionsOpen: () => boolean): RegionRefusal {
  const leftShut = options.openRegions === undefined ? null : regionsLeftShut(options.openRegions);
  return (x, y, z) => {
    const regions = leftShut === null ? readProtectedRegions(bot) : leftShut(readProtectedRegions(bot));
    if (regions.length === 0) return null;
    const region = protectedRegionAt(regions, bot.game.dimension, x, y, z, options.ignoreRegionsOwnedBy ?? (ownRegionsOpen() ? bot.username : undefined));
    return region === null ? null : { kind: "prohibited", reason: regionRefusalText(region) };
  };
}

/** Why a placement is refused in a cell of `scaffoldRefusedCells`. */
export const SCAFFOLD_REFUSED_REASON = "a cell kept for the structure's own block";

/** The refusal of a placement in one of the cells the caller keeps for its own blocks, else null. */
function keptCellRefusal(kept: ReadonlySet<number> | undefined, x: number, y: number, z: number): PolicyDecision | null {
  return kept?.has(packKey(x, y, z)) ? { kind: "prohibited", reason: SCAFFOLD_REFUSED_REASON } : null;
}

/**
 * A route never sets off across deep open water (owner, 2026-10-02 and 2026-10-04: never cross deep ocean without a
 * boat; `navigate` crosses it by boat). The bot already out on it may swim anywhere, so the way back is never closed.
 */
export const DEEP_WATER_REASON = "deep open water: crossed by boat, never swum";

/** Whether the cell holds water or lava, and whether as a source; null when it holds neither or is not loaded. */
function liquidAt(world: WorldView, x: number, y: number, z: number): "source" | "flowing" | null {
  const block = world.blockAt(x, y, z);
  if (block.kind !== "loaded" || block.traits.liquid === null) return null;
  return block.traits.liquidSource ? "source" : "flowing";
}

/**
 * Whether removing this block would let an adjacent liquid enter the route.
 *
 * Start with Baritone's default `avoidBreaking` liquid rule: any liquid directly
 * above is unsafe; a horizontal source is unsafe; and horizontal flowing
 * liquid is unsafe unless it already continues downward in its own column.
 * An empty cell above also connects the excavation to liquid beside that cell:
 * the new drop can redirect a flow that previously drained elsewhere. This
 * includes plants such as nether sprouts, which vanish with their support.
 * Liquid below cannot flow upward. Mining preparation and excavation footing
 * checks separately prevent dropping a dry miner through an aquifer roof.
 */
function opensIntoLiquid(world: WorldView, x: number, y: number, z: number): boolean {
  return liquidsOpenedInto(world, x, y, z).length > 0;
}

/** What a liquid cell a break would open into is: lava, a water source, or flowing water. */
type OpenedLiquid = "lava" | "source" | "flowing";

/** Every liquid cell that breaking the block would open into, by the rule of `opensIntoLiquid`. */
function liquidsOpenedInto(world: WorldView, x: number, y: number, z: number): OpenedLiquid[] {
  const opened: OpenedLiquid[] = [];
  const note = (cx: number, cy: number, cz: number) => {
    const block = world.blockAt(cx, cy, cz);
    if (block.kind === "loaded" && block.traits.liquid !== null)
      opened.push(block.traits.liquid === "lava" ? "lava" : block.traits.liquidSource ? "source" : "flowing");
  };
  const above = world.blockAt(x, y + 1, z);
  if (above.kind === "loaded" && above.traits.liquid !== null) note(x, y + 1, z);
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    if (above.kind === "loaded" && above.traits.empty && liquidAt(world, x + dx, y + 1, z + dz)) note(x + dx, y + 1, z + dz);
    const adjacent = liquidAt(world, x + dx, y, z + dz);
    if (adjacent === null) continue;
    if (adjacent === "source" || liquidAt(world, x + dx, y - 1, z + dz) === null) note(x + dx, y, z + dz);
  }
  return opened;
}

/**
 * Whether breaking the block would let in flowing water only: every liquid it opens into is a non-source water cell, and
 * at least one is (a break that opens into nothing needs no exception). A source or any lava keeps the refusal. Asked
 * by an escape leg alone (owner, 2026-10-18, Sana: falling water beside her cell shut her in for 164 minutes).
 */
function opensOnlyIntoFlowingWater(world: WorldView, x: number, y: number, z: number): boolean {
  const opened = liquidsOpenedInto(world, x, y, z);
  return opened.length > 0 && opened.every((liquid) => liquid === "flowing");
}

function dryGroundedDigTime(bot: Bot, block: WorldBlock, item: InventoryItem | null): number {
  return block.digTime(
    item?.type ?? null,
    bot.game.gameMode === "creative",
    false,
    false,
    enchantmentsOf(bot, item),
    Object.values(bot.entity.effects ?? {}),
  );
}

/** Select the carried item that Mineflayer says breaks this block fastest. */
export function selectHarvestTool(bot: Bot, block: WorldBlock): InventoryItem | null {
  let best: InventoryItem | null = null;
  let fastest = dryGroundedDigTime(bot, block, null);
  for (const item of bot.inventory.items()) {
    const milliseconds = dryGroundedDigTime(bot, block, item);
    if (milliseconds >= fastest) continue;
    fastest = milliseconds;
    best = item;
  }
  return best;
}

function toolSelection(bot: Bot, block: WorldBlock, tool: InventoryItem | null): ToolSelection {
  return {
    itemType: tool?.type ?? null,
    expectedTicks: Math.max(1, dryGroundedDigTime(bot, block, tool) / 50),
  };
}

/** What breaking one block state costs with the current inventory, independent of where it sits. */
interface BreakPlan {
  readonly blockType: number;
  readonly harvestable: boolean;
  readonly requiresExplicitRemoval: boolean;
  readonly tool: ToolSelection;
}

/**
 * Break plans per block state, forgotten whenever the inventory or the bot's
 * status effects change, since both move the fastest tool and its dig time.
 *
 * Search asks about every solid cell a movement could dig through, so this
 * lookup runs thousands of times per search; choosing a tool means a dig-time
 * calculation per carried item, which is far too much to repeat per cell.
 *
 * One cache per bot, not per policy. A policy is made for every route, and a
 * fight or a pickup makes several a minute; a cache with its own listeners
 * on each of them left the inventory with a listener per route ever run.
 */
const breakPlans = new WeakMap<Bot, BreakPlans>();

interface BreakPlans {
  readonly known: Map<number, BreakPlan>;
  /** Counts the times the plans were forgotten, so a table built on them knows when it has gone stale. */
  version: number;
}

interface BreakPlanner {
  plan(stateId: number): BreakPlan;
  readonly version: number;
}

function breakPlanner(bot: Bot): BreakPlanner {
  const Block = blockClass(bot);
  let plans = breakPlans.get(bot);
  if (!plans) {
    const cache: BreakPlans = { known: new Map<number, BreakPlan>(), version: 0 };
    const forget = () => {
      cache.known.clear();
      cache.version += 1;
    };
    const forgetOwnEffect = (entity: { id: number }) => {
      if (entity.id === bot.entity.id) forget();
    };
    bot.inventory.on("updateSlot", forget);
    bot.on("entityEffect", forgetOwnEffect);
    bot.on("entityEffectEnd", forgetOwnEffect);
    breakPlans.set(bot, cache);
    plans = cache;
  }
  const cache = plans;
  return {
    plan(stateId) {
      let plan = cache.known.get(stateId);
      if (!plan) {
        const block = Block.fromStateId(stateId, 0);
        const tool = selectHarvestTool(bot, block);
        plan = {
          blockType: block.type,
          // Unlike ordinary terrain, a spawner cannot be recovered by mining.
          // Travel through the fortress destroyed the source of later hunts.
          // Explicit excavation remains available through isRequestedBreak.
          requiresExplicitRemoval: block.name === "spawner",
          harvestable: block.canHarvest(tool?.type ?? null),
          tool: toolSelection(bot, block, tool),
        };
        cache.known.set(stateId, plan);
      }
      return plan;
    },
    get version() {
      return cache.version;
    },
  };
}

/**
 * One answer per block state, kept beside the observation it was made from.
 *
 * Search asks the policy about the same few dozen states tens of thousands
 * of times per route, and most of every answer depends on the state alone,
 * so it is settled once per state, the way Baritone's `PrecomputedData`
 * settles a block state's walkability. A state's observation is one shared
 * object in production, so recognising it is a pointer compare; a test that
 * hands in an observation of its own is answered afresh, not from the table.
 */
class StateTable<T> {
  readonly #blocks: (LoadedBlock | undefined)[];
  readonly #answers: (T | undefined)[];

  constructor(states: number) {
    this.#blocks = new Array<LoadedBlock | undefined>(states).fill(undefined);
    this.#answers = new Array<T | undefined>(states).fill(undefined);
  }

  lookup(block: LoadedBlock): T | undefined {
    return this.#blocks[block.stateId] === block ? this.#answers[block.stateId] : undefined;
  }

  remember(block: LoadedBlock, answer: T): T {
    this.#blocks[block.stateId] = block;
    this.#answers[block.stateId] = answer;
    return answer;
  }

  clear(): void {
    this.#blocks.fill(undefined);
    this.#answers.fill(undefined);
  }
}

/** How many block states the registry names: the size of a table indexed by state id. */
function stateCount(registry: Bot["registry"]): number {
  let highest = 0;
  for (const block of registry.blocksArray) if (block.maxStateId > highest) highest = block.maxStateId;
  return highest + 1;
}

/** Build the movement policy used by production and scenarios; only its scaffold choice is live. */
/**
 * What breaking one block costs a route beyond the ticks spent digging it.
 *
 * Baritone's `blockBreakAdditionalPenalty` is two, which in its cost units is
 * about half a block of sprinting — enough to break a tie and nothing more.
 * That suits a client whose whole purpose is mining. A bot asked to walk
 * somewhere is not mining, and at two it will happily open a hole in a wall to
 * save a corner: it left a house through its back wall rather than the door
 * beside it, and tunnelled through a cliff rather than climbing it. Six blocks
 * of walking per block destroyed keeps the shortcut available where it saves
 * real distance and refuses it where it only saves a few steps.
 *
 * Actions whose purpose is to change terrain say so by passing their own.
 */
export const TERRAIN_BREAK_PENALTY = 25;

/**
 * The fall a route takes unassisted, in blocks: three costs no health.
 *
 * Anything longer is a bucket drop, and `MAXIMUM_BUCKET_DROP` is how far one
 * of those may go. Both are quoted to the model by `view_status`, so a bot
 * with no water bucket is told why its routes stop descending at three.
 */
export const DEFAULT_MAXIMUM_DROP = 3;

/** The step decisions, shared: search asks about every cell it could stand in, and the answer names no cell. */
const ALLOWED_STEP: PolicyDecision = { kind: "allowed" };
const DEEP_WATER_STEP: PolicyDecision = { kind: "prohibited", reason: DEEP_WATER_REASON };
const AVOIDED_STEP: PolicyDecision = { kind: "prohibited", reason: "movement policy avoids this block" };
/** Lava beside or above the cell flows into it on its next update; an escape leg prices this instead (`relaxedForEscape`). */
const LAVA_SPREAD_STEP: PolicyDecision = { kind: "prohibited", reason: LAVA_SPREAD_REASON };
const OPENS_INTO_LIQUID: PolicyDecision = {
  kind: "prohibited",
  cause: "opens_into_liquid",
  reason: BREAK_OPENS_INTO_LIQUID,
};
/**
 * Never mine under water, whatever the occasion (owner, 2026-10-02): a submerged block is reached by diving, and a dive
 * that closes its own surface ends in the breath reflex pulling the bot out, again and again (live: dirt for a house
 * site taken from a pond bottom). Gathering and routes take what is on land instead.
 */
export { BREAK_UNDER_WATER };
const UNDER_WATER: PolicyDecision = { kind: "prohibited", reason: BREAK_UNDER_WATER };
const AVOIDED_BITS = TRAIT_DAMAGING | TRAIT_LAVA;

export function createMineflayerMovementPolicy(
  bot: Bot,
  options: MineflayerMovementPolicyOptions = {},
): MovementPolicy {
  const allowDoors = options.allowDoors ?? true;
  const allowParkour = options.allowParkour ?? true;
  const protectedBlockIds = new Set(
    [...ROUTE_PROTECTED_CROPS, ...(options.protectedBlockNames ?? [])].flatMap((name) => {
      const block = bot.registry.blocksByName[name];
      return block ? [block.id] : [];
    }),
  );
  // Search asks about every cell a route could stand in, so the blocks to
  // avoid are known by state id, which is what an observation carries.
  const states = stateCount(bot.registry);
  const avoidedStates = new Uint8Array(states);
  for (const name of AVOID_BLOCKS) {
    const block = bot.registry.blocksByName[name];
    if (!block) continue;
    for (let stateId = block.minStateId; stateId <= block.maxStateId; stateId += 1) avoidedStates[stateId] = 1;
  }
  const scaffolding = options.scaffolding ?? true;
  const protectedScaffolds = new Set(options.protectedScaffoldNames ?? []);
  const planner = breakPlanner(bot);
  // The refusals name no cell, so each is one shared evaluation.
  const unavailable = (reason: string): BreakEvaluation => ({
    decision: { kind: "prohibited", reason },
    tool: { itemType: null, expectedTicks: 20 },
  });
  const unloaded = unavailable("movement policy cannot break an unloaded block");
  const prohibited = unavailable("movement policy prohibits breaking this block");
  const unharvestable = unavailable("no carried tool can harvest this block");
  const terrainBreak: PolicyDecision = {
    kind: "penalized",
    reason: "prefer a route that preserves terrain",
    cost: options.breakPenalty ?? TERRAIN_BREAK_PENALTY,
  };
  /** A break the calling task must have asked for by cell: a container, a door, a sign. */
  const needsRequest = (observation: LoadedBlock, plan: BreakPlan) =>
    plan.requiresExplicitRemoval || observation.traits.interactive || (allowDoors && observation.traits.openable);

  // What breaking a state costs before its cell is known: prohibited outright,
  // breakable with the plan's tool and the terrain penalty, or breakable but
  // not with anything carried. Forgotten with the tool plans it is built on.
  const breakByState = new StateTable<BreakEvaluation>(states);
  let breakTableVersion = planner.version;
  const stateBreak = (observation: LoadedBlock): BreakEvaluation => {
    if (planner.version !== breakTableVersion) {
      breakByState.clear();
      breakTableVersion = planner.version;
    }
    const known = breakByState.lookup(observation);
    if (known !== undefined) return known;
    const plan = planner.plan(observation.stateId);
    if (
      !observation.traits.safeToBreak ||
      (needsRequest(observation, plan) && !options.isRequestedBreak) ||
      protectedBlockIds.has(plan.blockType)
    ) {
      return breakByState.remember(observation, prohibited);
    }
    if (options.requireHarvestTool && !plan.harvestable) return breakByState.remember(observation, unharvestable);
    // A web is no terrain to preserve: breaking it is the only way through, priced by the best carried tool's time.
    if (observation.traits.entangling) return breakByState.remember(observation, { decision: ALLOWED_STEP, tool: plan.tool });
    return breakByState.remember(observation, { decision: terrainBreak, tool: plan.tool });
  };

  /** A break refused by the cell it is in: not requested where a request is needed, or a cell the caller protects. */
  const refusedAtCell = (observation: LoadedBlock, position: BlockPosition): boolean =>
    (options.isRequestedBreak !== undefined &&
      needsRequest(observation, planner.plan(observation.stateId)) &&
      !options.isRequestedBreak(observation, position)) ||
    (options.protectedCells?.has(packKey(position.x, position.y, position.z)) ?? false);

  // Read at each check rather than when the policy is made, like the navigation policy: a region protected while a
  // long action runs applies to its next search.
  let ownRegionsOpen = false;
  const ownRegionEscape: OwnRegionEscape | undefined = options.ignoreRegionsOwnedBy === undefined
    ? {
        inside: (x, y, z) => readProtectedRegions(bot).some((region) =>
          !region.peer && sameOwner(region.owner, bot.username) && protectedRegionAt([region], bot.game.dimension, x, y, z) !== null),
        open: () => { ownRegionsOpen = true; },
        close: () => { ownRegionsOpen = false; },
      }
    : undefined;
  const regionRefusal = regionRefusalOf(bot, options, () => ownRegionsOpen);

  // Whether a route may stand in or on a cell: damaging, lava, or a block to
  // avoid. Search asks this of every arrival, so it is the observation's
  // bits and one table read.
  const avoids = (observation: BlockObservation): boolean =>
    (observation.bits & AVOIDED_BITS) !== 0 ||
    (observation.kind === "loaded" && avoidedStates[observation.stateId] === 1);

  const allowDeepWater = options.allowDeepWater ?? false;
  const waterIn = (world: WorldView): WaterAt => waterAtOf((x, y, z) => world.blockAt(x, y, z));
  // Whether the bot itself is out on deep water, read once per cell it stands in (search asks of every step).
  let seaCell = "";
  let seaAnswer = false;
  const atSea = (world: WorldView): boolean => {
    const feet = bot.entity.position.floored();
    const key = `${feet.x},${feet.y},${feet.z}`;
    if (key !== seaCell) {
      seaCell = key;
      seaAnswer = feetAtSea((x, y, z) => world.blockAt(x, y, z), feet);
    }
    return seaAnswer;
  };

  const policy = createMovementPolicy({
    allowDigging: options.allowDigging ?? true,
    allowPlacing: scaffolding,
    allowDoors,
    allowParkour,
    allowDiagonalAscend: options.allowDiagonalAscend ?? true,
    allowSprinting: options.allowSprinting ?? true,
    maximumDrop: options.maximumDrop ?? DEFAULT_MAXIMUM_DROP,
    placementPenalty: options.placementPenalty ?? 20,
    priceBreak: (observation) => (observation.kind === "unloaded" ? unloaded : stateBreak(observation)),
    confirmBreak: (observation, position, world) => {
      if (observation.kind === "unloaded") return unloaded.decision;
      if (refusedAtCell(observation, position)) return prohibited.decision;
      const refused = regionRefusal(position.x, position.y, position.z) ?? sealedPitRefusal(bot, position.x, position.y, position.z);
      if (refused !== null) return refused;
      if (liquidAt(world, position.x, position.y + 1, position.z) !== null) return UNDER_WATER;
      return opensIntoLiquid(world, position.x, position.y, position.z) ? OPENS_INTO_LIQUID : ALLOWED_STEP;
    },
    evaluateBreak: (observation, position, world) => {
      if (observation.kind === "unloaded") return unloaded;
      const verdict = stateBreak(observation);
      if (verdict === prohibited) return verdict;
      // The rules that need the cell, in the order the reasons were always
      // given: a requested break is judged by cell, and a protected cell
      // refuses before the tool is questioned.
      if (refusedAtCell(observation, position)) return prohibited;
      const refused = regionRefusal(position.x, position.y, position.z) ?? sealedPitRefusal(bot, position.x, position.y, position.z);
      if (refused !== null) return { decision: refused, tool: verdict.tool };
      if (verdict === unharvestable) return verdict;
      if (liquidAt(world, position.x, position.y + 1, position.z) !== null) return { decision: UNDER_WATER, tool: verdict.tool };
      // Last, and with the tool it would have used: a caller that owns the
      // target break needs to know this refusal is the flood rule rather than
      // an unbreakable block, and it needs the pickaxe the break will take.
      if (opensIntoLiquid(world, position.x, position.y, position.z)) {
        return { decision: OPENS_INTO_LIQUID, tool: verdict.tool };
      }
      return verdict;
    },
    decidePlace: (x, y, z) => {
      const inRegion = regionRefusal(x, y, z) ?? keptCellRefusal(options.scaffoldRefusedCells, x, y, z);
      if (inRegion !== null) return inRegion;
      // The route moves our own body before placing; other bodies are live obstacles.
      const reason = occupiedCell(bot, { x, y, z }, bot.entity.id);
      return reason ? { kind: "prohibited", reason } : ALLOWED_STEP;
    },
    decideStep: (x, y, z, world) => {
      // The cell itself and the one it stands on.
      for (let dy = 0; dy >= -1; dy -= 1) {
        const observation = world.blockAt(x, y + dy, z);
        if (avoids(observation)) return AVOIDED_STEP;
      }
      if (lavaSpreadsIntoBody(world, x, y, z, bot.game.dimension)) return LAVA_SPREAD_STEP;
      if (!allowDeepWater && isDeepOpenWater(waterIn(world), x, y, z) && !atSea(world)) return DEEP_WATER_STEP;
      return ALLOWED_STEP;
    },
  });
  // Chosen when read, not when the policy is made. A run reads it once per
  // search, so one route places one block; a route that spends a whole stack
  // then replans onto the next carried stack. Chosen once, a bridge across a
  // lava sea ended on the last netherrack with sixteen cobblestone unused.
  //
  // The straight-down dig is the model's choice, like the bucket drop: a bot
  // that digs its own shaft can fall into a cave it cannot climb out of, so
  // the policy may leave it only the staircase. Read live for the same reason
  // as the others: every route of this bot, whoever built its policy, obeys
  // the setting as it stands when the planner asks.
  return Object.freeze({
    ...policy,
    ...(ownRegionEscape !== undefined && { ownRegionEscape }),
    opensOnlyIntoFlowingWater: (x: number, y: number, z: number, world: WorldView) => opensOnlyIntoFlowingWater(world, x, y, z),
    get allowDownward() {
      return readNavigationPolicy(bot).dig_straight_down;
    },
    get maximumBucketDrop() {
      return readNavigationPolicy(bot).bucket_drops && bucketAvailable(bot) ? MAXIMUM_BUCKET_DROP : 0;
    },
    get scaffold() {
      return scaffoldSelection(bot, protectedScaffolds, options.reservedScaffoldCounts ?? NO_RESERVE, scaffolding, options.scaffoldFallback ?? false);
    },
  });
}
