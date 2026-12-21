import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { setSneaking } from "../navigation/mineflayer/sneak.js";
import { blockClass } from "../navigation/mineflayer/world.js";
import { asVec3, cellIntersectsBody, raceSignal, type Position3 } from "../utils/index.js";
import { isReplaceableForPlacement } from "./block-classification.js";
import { carriedCount, settleInventoryCount } from "./inventory-count.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForServerAnswer } from "./world-age.js";
import { recordCombatResourceReceipt } from "../runtime/combat-resource-receipts.js";
import { recordLifeSavingPlacement } from "./life-saving-placements.js";
import { regionChangeRefusal } from "./protected-regions.js";
import type { BlockHalf } from "./block-states.js";

export type WorldBlock = NonNullable<ReturnType<Bot["blockAt"]>>;
export type InventoryItem = ReturnType<Bot["inventory"]["items"]>[number];

interface PlacementOptionsBot extends Bot {
  _placeBlockWithOptions?: (
    support: WorldBlock,
    face: Vec3,
    options: { forceLook: "ignore"; swingArm: "right"; half?: BlockHalf; delta?: Vec3 },
  ) => Promise<void>;
  /** The click alone (`generic_place.js`): no wait for the block. */
  _genericPlace: (support: WorldBlock, face: Vec3, options: { forceLook: "ignore"; swingArm: "right"; half?: BlockHalf }) => Promise<unknown>;
}

/**
 * Place against a face without Mineflayer re-aiming; the caller owns the look.
 *
 * Mineflayer's own `placeBlock` looks at the face centre first, unforced, so
 * the head turns toward it over several ticks. For a face directly beneath the
 * feet that yaw is arbitrary, which spun the bot on every pillar block.
 */
export function placeWithoutLooking(bot: Bot, support: WorldBlock, face: Vec3, half?: BlockHalf, click?: Position3): Promise<void> {
  const placementBot = bot as PlacementOptionsBot;
  // A side face clicked above or below its middle gives stairs and slabs their half (ADR-013); mineflayer turns
  // `half` into that click position and ignores it on a top or bottom face. `click` is its `delta`, the exact point
  // inside the clicked block (a door's hinge side), which overrides the half's.
  return placementBot._placeBlockWithOptions
    ? placementBot._placeBlockWithOptions(support, face, {
        forceLook: "ignore",
        swingArm: "right",
        ...(half !== undefined && { half }),
        ...(click !== undefined && { delta: asVec3(click) }),
      })
    : bot.placeBlock(support, face);
}

/**
 * Send the placement's click. A merge (a second slab into a single one) keeps the block's type, and Mineflayer's own wait
 * ends only on a type change, else on its 5 s timer or a false "still air" (`place_block.js`; contract check
 * `slab-merge`): the click goes alone, and `awaitPlacedBlocks` reads the server's answer.
 */
async function sendClick(bot: Bot, placement: BlockPlacement, face: Vec3): Promise<void> {
  if (!placement.merges) return placeWithoutLooking(bot, placement.support, face, placement.half, placement.click);
  const half = placement.half !== undefined && { half: placement.half };
  await (bot as PlacementOptionsBot)._genericPlace(placement.support, face, { forceLook: "ignore", swingArm: "right", ...half });
}

export interface BlockPlacement {
  readonly item: InventoryItem;
  readonly support: WorldBlock;
  readonly face: Position3;
  readonly expectedCells: readonly [Position3, ...Position3[]];
  readonly matches: (block: WorldBlock) => boolean;
  /** The horizontal direction the player must face while placing an oriented block. */
  readonly lookDirection?: Position3;
  /** For stairs and slabs: the half a side-face click must give (ADR-013). */
  readonly half?: BlockHalf;
  /** The exact point to click inside the support block, 0 to 1 on each axis, when the block's state follows it (a door's hinge). */
  readonly click?: Position3;
  /** The click puts the held item into the block already in the cell, whose type it keeps (a slab into its single slab). */
  readonly merges?: true;
  readonly signal?: AbortSignal;
  /**
   * Asked once at the instant of the send, after the equip and the turn have given the body time to move: false means the
   * reach the caller judged before them no longer holds, and nothing is sent (`cause: "moved"`). A bot hanging on a ladder
   * without sneaking slides while it turns (live 2026-11-16, saltbox roof: 2 blocks lower, the click 6.1 from the cell,
   * dropped in silence by the server); a caller that judges reach asks its own test again here.
   */
  readonly stillInReach?: () => boolean;
  /** Called right before the placement packet is sent: an abort after it may still leave the block placed. */
  readonly onSent?: () => void;
  /**
   * A reflex saving the body (a footing block under a fall) may place inside someone else's protected region; the
   * placement is then recorded in the life-saving ledger so the block can be taken out again (T5c).
   */
  readonly lifeSaving?: true;
}

/**
 * What refused a cell a build gave up on, so a caller can tell a refusal that asking again can change from one that
 * it cannot: a movement policy prohibits the dig (policy), a body stands in the cell (entity), no route reaches it
 * (route), or the placement itself did not take (placement).
 */
export const REFUSAL_CAUSES = ["policy", "entity", "route", "placement"] as const;
export type RefusalCause = (typeof REFUSAL_CAUSES)[number];

export type BlockPlacementResult =
  | { kind: "placed"; block: WorldBlock }
  | {
      kind: "failed";
      error: string;
      /**
       * `entity`: a body stood in the cell; `moved`: the body left the caller's reach before the send (nothing was sent);
       * `policy`: another owner's protected region holds it; none: a placement failure.
       */
      cause?: "entity" | "moved" | "policy";
    };

/** The refusal for a cell inside someone else's region (ADR-012), unless a life-saving reflex places it. */
function regionRefusal(bot: Bot, placement: BlockPlacement): BlockPlacementResult | null {
  if (placement.lifeSaving) return null;
  for (const cell of placement.expectedCells) {
    const refusal = regionChangeRefusal(bot, cell, "placement");
    if (refusal !== null) return { kind: "failed", error: refusal, cause: "policy" };
  }
  return null;
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isBlockUpdateTimeout(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    cause.message.startsWith("Event blockUpdate:") &&
    cause.message.includes(" did not fire within timeout of ")
  );
}

function observedCells(bot: Bot, placement: BlockPlacement): string {
  return placement.expectedCells
    .map((position) => {
      const block = bot.blockAt(asVec3(position));
      return `(${position.x}, ${position.y}, ${position.z})=${block?.name ?? "unloaded"}`;
    })
    .join(", ");
}

/** Whether a state's collision shapes are the one whole cube of its cell. */
export function isFullCube(shapes: readonly (readonly number[])[]): boolean {
  return shapes.length === 1 && shapes[0]!.every((value, index) => value === (index < 3 ? 0 : 1));
}

/** Only an unambiguous full cube permits a cell-sized clearance test before placement. */
function fullCubeCell(bot: Bot, placement: BlockPlacement): Position3 | null {
  if (placement.expectedCells.length !== 1) return null;
  const candidate = bot.registry?.blocksByName[placement.item.name];
  if (!candidate || candidate.minStateId !== candidate.maxStateId) return null;
  return isFullCube(blockClass(bot).fromStateId(candidate.defaultState, 0).shapes) ? placement.expectedCells[0] : null;
}

/** Shared full-cell occupancy check for planning and the final placement attempt. */
export function occupiedCell(bot: Bot, cell: Position3 | null, ignoreEntityId?: number): string | null {
  if (!cell) return null;
  for (const entity of Object.values(bot.entities)) {
    if (entity.id === ignoreEntityId) continue;
    const mob = entity.name && bot.registry.entitiesByName[entity.name]?.metadataKeys?.includes("mob_flags");
    if (!entity.isValid || (entity.type !== "player" && !mob)) continue;
    if (
      entity.type === "player" &&
      (entity.id === bot.entity.id
        ? bot.game.gameMode === "spectator"
        : bot.players[entity.username ?? ""]?.gamemode === 3)
    )
      continue;
    if (cellIntersectsBody(cell, entity)) {
      const where = `at (${entity.position.x}, ${entity.position.y}, ${entity.position.z})`;
      if (entity.type === "player" && entity.username)
        return `Placement cell (${cell.x}, ${cell.y}, ${cell.z}) overlaps player ${entity.username} ${where}: ask ${entity.username} to step out.`;
      return `Placement cell (${cell.x}, ${cell.y}, ${cell.z}) overlaps ${entity.name ?? entity.type} #${entity.id} ${where}.`;
    }
  }
  return null;
}

/** Equip, orient, sneak, place against one support face, and verify the resulting block. */
export async function placeBlock(bot: Bot, placement: BlockPlacement): Promise<BlockPlacementResult> {
  const face = asVec3(placement.face);
  const placementBot = bot as PlacementOptionsBot;
  let blockUpdateTimeout: string | null = null;
  let sentAtAge: number | undefined;
  const consumesItem = bot.game.gameMode !== "creative";
  const inventoryBefore = consumesItem ? carriedCount(bot, placement.item.name) : 0;
  const cubeCell = fullCubeCell(bot, placement);

  try {
    placement.signal?.throwIfAborted();
    const refusal = regionRefusal(bot, placement);
    if (refusal) return refusal;
    const initialBlocker = occupiedCell(bot, cubeCell);
    if (initialBlocker) return { kind: "failed", error: initialBlocker, cause: "entity" };
    // Each Mineflayer call waits on the server (or on physics ticks): a death must end the placement, not the call.
    await raceSignal(bot.equip(placement.item, "hand"), placement.signal);

    if (placement.lookDirection) {
      const direction = placement.lookDirection;
      const yaw = Math.atan2(-direction.x, -direction.z);
      await raceSignal(bot.look(yaw, 0), placement.signal);
    } else if (placementBot._placeBlockWithOptions) {
      // Aim once, then check the bodies observed at the instant we will send the placement.
      const aimAt = placement.support.position.offset(0.5 + face.x / 2, 0.5 + face.y / 2, 0.5 + face.z / 2);
      await raceSignal(bot.lookAt(aimAt, true), placement.signal);
    }

    placement.signal?.throwIfAborted();
    const currentBlocker = occupiedCell(bot, cubeCell);
    if (currentBlocker) return { kind: "failed", error: currentBlocker, cause: "entity" };
    if (placement.stillInReach && !placement.stillInReach()) {
      return { kind: "failed", error: `The bot moved out of reach of the cell while it equipped and turned; nothing was sent.`, cause: "moved" };
    }
    setSneaking(bot, true);
    sentAtAge = bot.time?.age;
    // Written down before the packet leaves: a death or a cut after it can leave the block standing unseen.
    if (placement.lifeSaving) {
      for (const cell of placement.expectedCells) recordLifeSavingPlacement(bot, asVec3(cell), "block", placement.item.name);
    }
    placement.onSent?.();
    await raceSignal(sendClick(bot, placement, face), placement.signal);
  } catch (cause) {
    if (placement.signal?.aborted) throw cause;
    if (!isBlockUpdateTimeout(cause)) return { kind: "failed", error: message(cause) };
    blockUpdateTimeout = message(cause);
  } finally {
    setSneaking(bot, false);
  }

  const seen = await awaitPlacedBlocks(bot, placement, sentAtAge);
  if (seen.kind === "missing") {
    return {
      kind: "failed",
      error: blockUpdateTimeout
        ? `${blockUpdateTimeout}; ${seen.because}`
        : `The expected block did not appear after placement: ${seen.because}`,
    };
  }
  if (consumesItem) {
    // The block update precedes the slot update. Returning between them
    // let a builder select the just-emptied stack for its next placement.
    const inventory = await settleInventoryCount(bot, placement.item.name, inventoryBefore - 1, {
      ...(placement.signal && { signal: placement.signal }),
      ...(sentAtAge !== undefined && { sentAtAge }),
    });
    placement.signal?.throwIfAborted();
    if (!inventory.confirmed) {
      return {
        kind: "failed",
        error: `The block appeared, but consumption of ${placement.item.name} was not observed (inventory ${inventoryBefore} → ${inventory.count}).`,
      };
    }
  }
  recordCombatResourceReceipt(bot, { kind: "scaffold_placed" });
  return { kind: "placed", block: seen.blocks[0] };
}

type PlacedBlocksSeen =
  | { kind: "seen"; blocks: [WorldBlock, ...WorldBlock[]] }
  | { kind: "missing"; because: string };

/**
 * Wait for every expected cell to show the placed block: the world shows it, or the server answered (its world age
 * moved `SERVER_ANSWER_TICKS` past the send) without it, or its clock stood still for `SERVER_CLOCK_STOPPED_MS`.
 */
async function awaitPlacedBlocks(bot: Bot, placement: BlockPlacement, sentAtAge: number | undefined): Promise<PlacedBlocksSeen> {
  const look = () => placement.expectedCells.map((position) => bot.blockAt(asVec3(position)));
  const allPlaced = () => look().every((block) => Boolean(block && placement.matches(block)));
  const outcome = await waitForServerAnswer(bot, sentAtAge, {
    until: allPlaced,
    wallMs: Number.POSITIVE_INFINITY,
    stallMs: SERVER_CLOCK_STOPPED_MS,
    ...(placement.signal && { signal: placement.signal }),
  });
  if (outcome === "until" || allPlaced()) return { kind: "seen", blocks: look() as [WorldBlock, ...WorldBlock[]] };
  const observed = observedCells(bot, placement);
  return {
    kind: "missing",
    because:
      outcome === "moved"
        ? `the server moved ${SERVER_ANSWER_TICKS} ticks past it and ${observed}.`
        : `the server's clock stood still for ${SERVER_CLOCK_STOPPED_MS} ms and ${observed}; wait for the server to resume before placing again.`,
  };
}

/** The six cells a block can be placed against, floor first so a seal lands the way a player would build it. */
const SEAL_SUPPORTS: readonly Vec3[] = [
  new Vec3(0, -1, 0),
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
  new Vec3(0, 1, 0),
];

/** Put one carried full block into a named cell, whatever replaceable thing that cell holds. */
export type PlaceIntoCell = (
  bot: Bot,
  cell: Position3,
  options?: { readonly signal?: AbortSignal },
) => Promise<BlockPlacementResult>;

export function isSolid(block: WorldBlock | null): block is WorldBlock {
  return block?.boundingBox === "block";
}

/** A support and the face pointing from it into the requested cell. */
export interface PlacementSupport {
  readonly support: WorldBlock;
  readonly face: Vec3;
}

/**
 * Find a supporting neighbour, preferring the floor. Material selection belongs to the caller; `fits` lets it refuse
 * faces that would give the block the wrong state (a horizontal log against the floor stands up).
 */
export function findPlacementSupport(
  bot: Bot,
  cell: Position3,
  accepts: (block: WorldBlock) => boolean = isSolid,
  fits: (face: Vec3) => boolean = () => true,
): PlacementSupport | null {
  const position = asVec3(cell);
  for (const offset of SEAL_SUPPORTS) {
    const face = offset.scaled(-1);
    if (!fits(face)) continue;
    const support = bot.blockAt(position.plus(offset));
    if (support && accepts(support)) return { support, face };
  }
  return null;
}

/** Carried items that are full solid blocks: what a seal or a pour cell can be made of. */
export function carriedSolidBlocks(bot: Bot): InventoryItem[] {
  return bot.inventory
    .items()
    .filter((item) => bot.registry.blocksByName[item.name]?.boundingBox === "block")
    .sort((left, right) => right.count - left.count);
}

/**
 * Fill a cell with the caller's selected solid block and verify the placement.
 * Material selection stays with the caller so preparing a mining target cannot
 * silently spend the very items that collection is trying to gain.
 */
export async function placeSolidBlockInto(
  bot: Bot,
  cell: Position3,
  item: InventoryItem | null,
  options: { readonly signal?: AbortSignal; readonly lifeSaving?: true } = {},
): Promise<BlockPlacementResult> {
  const position = asVec3(cell);
  const current = bot.blockAt(position);
  if (!current) return { kind: "failed", error: "The cell is not loaded." };
  if (current.boundingBox === "block") return { kind: "placed", block: current };
  if (!isReplaceableForPlacement(current, bot.version)) {
    return { kind: "failed", error: `The cell holds ${current.name}, which a placement does not replace.` };
  }
  if (!item) return { kind: "failed", error: "No permitted full block is available for placement." };
  const support = findPlacementSupport(bot, position);
  if (!support) return { kind: "failed", error: "Nothing solid beside the cell to place against." };
  return placeBlock(bot, {
    item,
    ...support,
    expectedCells: [{ x: position.x, y: position.y, z: position.z }],
    matches: isSolid,
    ...(options.signal && { signal: options.signal }),
    ...(options.lifeSaving && { lifeSaving: options.lifeSaving }),
  });
}
