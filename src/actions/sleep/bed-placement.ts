import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { hasItemFamily } from "../../world/item-families.js";
import { tagsOf } from "../../world/block-tags.js";
import {
  type FlatPlacementMiss,
  placeBlock,
  searchFlatPlacements,
  supportsFlatPlacement,
  type WorldBlock,
} from "../../world/index.js";

interface BedCandidate {
  readonly foot: Vec3;
  readonly head: Vec3;
  readonly direction: Vec3;
}

/** Why a footprint is no bed site: the flat search's refusals, then the caller's gate. */
export type BedPlacementMiss = FlatPlacementMiss | "outside_safe_zone";

/** What a search that left no footprint to try saw: the footprints searched, and how many each rule refused. */
export interface BedSearchRefusals {
  readonly misses: Record<BedPlacementMiss, number>;
  readonly origins: number;
}

/** A carried bed that did not go down. `no_safe_zone`: footprints exist and `allowed` took none; `no_footprint`: the ground gave none. */
export type RefusedBedPlacement =
  | { kind: "failed"; reason: "placement_failed"; error: string }
  | ({ kind: "failed"; reason: "no_footprint" | "no_safe_zone"; error: string } & BedSearchRefusals);

type BedPlacementResult =
  | { kind: "placed"; block: WorldBlock; foot: Vec3 }
  | { kind: "failed"; reason: "missing_bed"; error: string }
  | RefusedBedPlacement;

interface BedSearch extends BedSearchRefusals {
  readonly candidates: BedCandidate[];
}

type BedFootprintGate = (foot: Vec3, head: Vec3) => boolean;

const UP = new Vec3(0, 1, 0);
const ORIGIN = new Vec3(0, 0, 0);
const CARDINALS = [new Vec3(0, 0, -1), new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0)];
const BED_SEARCH_RADIUS = 4;
/** The words a refusal text gives each miss, in the order of `BedPlacementMiss`. */
const MISS_WORDS: Record<BedPlacementMiss, string> = {
  unloaded: "unloaded",
  body: "in my body",
  wet: "wet",
  blocked: "blocked",
  unsupported: "without a full block under",
  outside_safe_zone: "outside a safe zone",
};

/** The beds tag: the game's own grouping of every bed block, one per colour. */
const BEDS_TAG = "beds";
/** The bed item family (`item-families.json`): every bed item, whose members the bot's version lists. */
const BED_FAMILY = "bed";

/** A bed item, by the bed item family of the bot's version; false for no name. */
export function isBedItem(bot: Bot, name?: string | null): boolean {
  return typeof name === "string" && hasItemFamily(bot, name, BED_FAMILY);
}

/** A bed block, by the beds tag of the bot's version; false for no name. */
export function isBedBlock(bot: Bot, name?: string | null): boolean {
  return typeof name === "string" && tagsOf(name, bot.version).includes(BEDS_TAG);
}

/**
 * Describe bed meaning around the generic supported footprint search, summing its refusals over the four directions. The
 * candidates are those `allowed` takes, nearest first; the ones it refuses are counted `outside_safe_zone`.
 */
function findBedPlacementCandidates(bot: Bot, maxRadius: number, allowed: BedFootprintGate): BedSearch {
  const searches = CARDINALS.map((direction) => ({
    direction,
    search: searchFlatPlacements(bot, [ORIGIN, direction], maxRadius),
  }));
  const flat = searches.flatMap(({ direction, search }) =>
    search.candidates.map((foot) => ({ foot, head: foot.plus(direction), direction })),
  );
  const candidates = flat.filter(({ foot, head }) => allowed(foot, head));

  return {
    candidates: candidates.sort((left, right) => bot.entity.position.distanceTo(left.foot) - bot.entity.position.distanceTo(right.foot)),
    misses: { ...sumMisses(searches.map(({ search }) => search.misses)), outside_safe_zone: flat.length - candidates.length },
    origins: searches.reduce((total, { search }) => total + search.origins, 0),
  };
}

function sumMisses(parts: readonly Record<FlatPlacementMiss, number>[]): Record<FlatPlacementMiss, number> {
  const total: Record<FlatPlacementMiss, number> = { unloaded: 0, body: 0, wet: 0, blocked: 0, unsupported: 0 };
  for (const part of parts) for (const miss of Object.keys(total) as FlatPlacementMiss[]) total[miss] += part[miss];
  return total;
}

/** "12 blocked, 3 without a full block under, 1 unloaded": the refusals that happened, largest first. */
export function describeBedMisses(misses: Record<BedPlacementMiss, number>): string {
  return (Object.keys(misses) as BedPlacementMiss[])
    .filter((miss) => misses[miss] > 0)
    .sort((left, right) => misses[right] - misses[left])
    .map((miss) => `${misses[miss]} ${MISS_WORDS[miss]}`)
    .join(", ");
}

/** The refusal of a search that found no footprint: what failed around the bot, and the next action. */
function noFootprintError(search: BedSearch, radius: number): string {
  return (
    `No nearby supported 2-block flat ground found to place a bed (of ${search.origins} footprints within ${radius} blocks ` +
    `along each axis and 1 up or down: ${describeBedMisses(search.misses)}): go_to two dry clear cells side by side on ` +
    "full blocks inside a protected region you may build in, and call sleep again."
  );
}

/** The failure of a search with nothing left to try: the gate's refusal when the ground gave footprints, else the ground's. */
function noCandidateFailure(search: BedSearch, radius: number): RefusedBedPlacement {
  const { origins, misses } = search;
  const refused = misses.outside_safe_zone > 0;
  const error = refused
    ? `No bed footprint within ${radius} blocks is allowed (of ${origins}: ${describeBedMisses(misses)}).`
    : noFootprintError(search, radius);
  return { kind: "failed", reason: refused ? "no_safe_zone" : "no_footprint", error, origins, misses };
}

/**
 * Select a carried bed and try the nearest valid bed footprints. `onPlacementSent` hears each footprint (foot and head)
 * and the bed item's name right before the placement packet goes out, so a caller cut off after it knows where its bed
 * may stand and which bed it was; a footprint abandoned before the send is never announced. `allowed` refuses footprints
 * before the nearest 8 are chosen.
 */
export async function placeCarriedBed(
  bot: Bot,
  signal?: AbortSignal,
  onPlacementSent?: (cells: readonly Vec3[], itemName: string) => void,
  allowed: BedFootprintGate = () => true,
): Promise<BedPlacementResult> {
  const bedItem = bot.inventory.items().find((item) => isBedItem(bot, item.name));
  if (!bedItem) return { kind: "failed", reason: "missing_bed", error: "No bed found in inventory to place." };

  const search = findBedPlacementCandidates(bot, BED_SEARCH_RADIUS, allowed);
  const { candidates } = search;
  if (candidates.length === 0) return noCandidateFailure(search, BED_SEARCH_RADIUS);

  let lastError = "The expected bed did not appear after placement.";
  for (const candidate of candidates.slice(0, 8)) {
    signal?.throwIfAborted();
    const support = bot.blockAt(candidate.foot.offset(0, -1, 0));
    if (!support || !supportsFlatPlacement(support)) continue;

    const result = await placeBlock(bot, {
      item: bedItem,
      support,
      face: UP,
      // Mineflayer can use either half, but the head avoids re-deriving the
      // other half from version-specific bed-state metadata.
      expectedCells: [candidate.head, candidate.foot],
      matches: (block) => isBedBlock(bot, block.name),
      lookDirection: candidate.direction,
      signal,
      onSent: () => onPlacementSent?.([candidate.foot, candidate.head], bedItem.name),
    });
    if (result.kind === "placed") return { kind: "placed", block: result.block, foot: candidate.foot };
    lastError = result.error;
  }

  return {
    kind: "failed",
    reason: "placement_failed",
    error: `Failed to place bed in nearby candidate locations: ${lastError}; move to another spot a bed may go (a protected region you may build in, or a closed pocket) and call sleep again.`,
  };
}
