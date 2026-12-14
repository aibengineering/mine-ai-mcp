// What `collect_block` could take from where the body stands, without a step: its own target admission and stance rules.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { liveBlockReader } from "../../navigation/mineflayer/world.js";
import { DIG_REACH } from "../../navigation/movements/excavation.js";
import type { MineBlockTarget } from "../../navigation/processes/mining/mine-process.js";
import { targetsWorkableFromStance } from "../../navigation/processes/mining/mine-target-scan.js";
import { evaluateMineTarget } from "../../navigation/processes/mining/target-safety.js";
import type { WorldView } from "../../navigation/world/world.js";
import { asVec3 } from "../../utils/index.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import { findLoadedBlockPositions } from "../../world/loaded-block-scan.js";
import { carriedSolidBlocks } from "../../world/placement.js";
import { collectionTarget } from "./collect-block.js";
import { createCollectionMovements } from "./collection-movements.js";
import { expectedDropName } from "./collection-facts.js";

/** Columns this far out, and this many nearest matches, hold every cell a dig ray from the body can end on. */
const SCAN_RADIUS = Math.ceil(DIG_REACH) + 2;
const SCAN_LIMIT = (2 * SCAN_RADIUS + 1) ** 3;

/** One block name `collect_block` would take from here: how many cells of it, and the nearest. */
export interface BlocksInReach {
  readonly name: string;
  readonly count: number;
  readonly nearest: Vec3;
}

/** State ids of the blocks whose drop the caller wants and the inventory has room for. */
function statesDropping(bot: Bot, wantsDrop: (item: string) => boolean): ReadonlySet<number> {
  const stateIds = new Set<number>();
  for (const block of bot.registry.blocksArray) {
    const drop = expectedDropName(bot, block.name);
    if (!wantsDrop(drop) || !hasInventorySpaceFor(bot.inventory, new Set([drop]))) continue;
    for (let stateId = block.minStateId; stateId <= block.maxStateId; stateId += 1) stateIds.add(stateId);
  }
  return stateIds;
}

/** Loaded matching cells around the body, grouped by block name. */
function matchingCellsByName(bot: Bot, stateIds: ReadonlySet<number>): ReadonlyMap<string, readonly Vec3[]> {
  const cells = new Map<string, Vec3[]>();
  for (const position of findLoadedBlockPositions(bot, { center: bot.entity.position, radius: SCAN_RADIUS, stateIds, limit: SCAN_LIMIT })) {
    const name = bot.blockAt(position, false)?.name;
    if (name === undefined) continue;
    const named = cells.get(name);
    if (named) named.push(position);
    else cells.set(name, [position]);
  }
  return cells;
}

/** The cells of one name that `collect_block <name>` would admit and could break from here. */
function targetsOfName(bot: Bot, world: WorldView, name: string, cells: readonly Vec3[]): readonly MineBlockTarget[] {
  const collection = collectionTarget(bot, { selector: name });
  // The request reserves what it collects: none of it seals a face or is spent on scaffold.
  const reserved = collection.itemNames;
  const movements = createCollectionMovements(bot, {
    protectedBlockNames: [], protectedScaffoldNames: reserved, scaffolding: true, exactTarget: null, matchingStateIds: collection.blockStateIds,
  });
  const available = carriedSolidBlocks(bot).filter((item) => !reserved.has(item.name)).reduce((count, item) => count + item.count, 0);
  return targetsWorkableFromStance(bot, {
    matches: (block) => block.name === name,
    canMine: (block) => evaluateMineTarget(bot, movements, block, world, available),
    movements,
  }, cells);
}

/**
 * The blocks whose drop passes `wantsDrop` that `collect_block` could break from the current stance, the name with the
 * nearest cell first. Each name is asked as its own collection: same reservations, movements, target rule and seals.
 */
export function blocksInReachForCollect(bot: Bot, wantsDrop: (item: string) => boolean): readonly BlocksInReach[] {
  const world: WorldView = { blockAt: liveBlockReader(bot), revision: 0, subscribe: () => () => {} };
  const distance = (cell: Vec3) => cell.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position);
  const found: BlocksInReach[] = [];
  for (const [name, cells] of matchingCellsByName(bot, statesDropping(bot, wantsDrop))) {
    const targets = targetsOfName(bot, world, name, cells);
    const nearest = targets.map((target) => asVec3(target.position)).sort((a, b) => distance(a) - distance(b))[0];
    if (nearest) found.push({ name, count: targets.length, nearest });
  }
  return found.sort((a, b) => distance(a.nearest) - distance(b.nearest));
}
