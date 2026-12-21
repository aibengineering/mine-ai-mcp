// Using a block by hand until it shows the state asked of it: the hand emptied, one click, the server's answer.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { setSneaking } from "../navigation/mineflayer/sneak.js";
import { raceSignal } from "../utils/index.js";
import { clickBlockNow } from "./block-click.js";
import { STANDING_EYE_HEIGHT } from "./block-visibility.js";
import type { WorldBlock } from "./placement.js";
import { regionChangeRefusal } from "./protected-regions.js";
import { SERVER_CLOCK_STOPPED_MS, waitForServerAnswer, type WorldAgeWait } from "./world-age.js";

export type BlockUseResult =
  /** The server's answer showed the state asked. */
  | { readonly kind: "used" }
  /** The server moved past the click and the block does not show the state asked. */
  | { readonly kind: "unchanged" }
  /** The use opened a window (a barrel), which was closed again. */
  | { readonly kind: "window" }
  /** Nothing was sent: the cell no longer holds the block to use, or already shows the state. */
  | { readonly kind: "stale" }
  | { readonly kind: "failed"; readonly error: string; readonly cause?: "policy" | "moved" | "no_free_slot" };

export interface BlockUse {
  /** The block to click, as the caller last read it. */
  readonly block: WorldBlock;
  /** Whether the block shows what the use is for. */
  readonly matches: (block: WorldBlock) => boolean;
  /** Asked once at the instant of the send: false and nothing is sent (`cause: "moved"`). */
  readonly stillInReach?: () => boolean;
  /** Told the world age at the send, for a caller that may be cancelled before the answer. */
  readonly onSent?: (sentAtAge: number | undefined) => void;
  /**
   * A click an earlier, cancelled use sent on this block: its answer is waited for first, since a second click would
   * undo it.
   */
  readonly earlier?: { readonly sentAtAge: number | undefined };
  readonly signal?: AbortSignal;
}

type Window = NonNullable<Bot["currentWindow"]>;

const CLOCK_STOPPED: BlockUseResult = {
  kind: "failed",
  error: "the server's clock stopped, so the use was not confirmed; wait for the server to resume before building this again",
};

/** Wait for `until` until the server moved past what was sent at `sentAtAge`, or its clock stopped. */
function awaitServer(bot: Bot, sentAtAge: number | undefined, until: () => boolean, signal: AbortSignal | undefined): Promise<WorldAgeWait> {
  return waitForServerAnswer(bot, sentAtAge, {
    until,
    wallMs: Number.POSITIVE_INFINITY,
    stallMs: SERVER_CLOCK_STOPPED_MS,
    ...(signal && { signal }),
  });
}

/**
 * Move a held stack to a free slot, so a block that does not open by hand gets no block placed on it (contract check
 * `door-hinge-and-use` V7). Null once the hand is empty. With no empty slot nothing is done: `unequip` would toss the
 * stack (`simple_inventory.js` `equipEmpty`). No answer is waited for: Mineflayer applies its own slot change at once,
 * and the server reads it before the click that follows, packets keeping their order.
 */
async function emptyHand(bot: Bot, signal: AbortSignal | undefined): Promise<BlockUseResult | null> {
  if (bot.heldItem === null) return null;
  if (bot.inventory.firstEmptyInventorySlot() === null) {
    return { kind: "failed", cause: "no_free_slot", error: "no free slot to use it with an empty hand" };
  }
  await raceSignal(bot.unequip("hand"), signal);
  return null;
}

/** The face of the cell turned most toward the bot's eye: the one a player standing there would click. */
function faceTowardEye(bot: Bot, cell: Vec3): Vec3 {
  const toEye = bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0).minus(cell.offset(0.5, 0.5, 0.5));
  const [x, y, z] = [Math.abs(toEye.x), Math.abs(toEye.y), Math.abs(toEye.z)];
  if (y >= x && y >= z) return new Vec3(0, toEye.y < 0 ? -1 : 1, 0);
  if (x >= z) return new Vec3(toEye.x < 0 ? -1 : 1, 0, 0);
  return new Vec3(0, 0, toEye.z < 0 ? -1 : 1);
}

/** Whether the block now at `at` shows `shows`; an unloaded one shows nothing. */
function reads(bot: Bot, at: Vec3, shows: (now: WorldBlock) => boolean): () => boolean {
  return () => {
    const now = bot.blockAt(at);
    return now !== null && shows(now);
  };
}

/**
 * A cancel or a stopped clock ended a use before the server answered: a window its click opens may still be on the way,
 * and an open one blocks the next equip. It is closed as it opens, the one packet sent after a cancel; the watch ends
 * with the server's answer or its stopped clock.
 */
function closeLateWindow(bot: Bot, sentAtAge: number | undefined, shown: () => boolean): void {
  const late: { window: Window | null } = { window: null };
  const onWindow = (window: Window) => void (late.window = window);
  bot.on("windowOpen", onWindow);
  void awaitServer(bot, sentAtAge, () => late.window !== null || shown(), undefined).finally(() => {
    bot.removeListener("windowOpen", onWindow);
    if (late.window !== null) bot.closeWindow(late.window);
  });
}

/** Send the click and read the answer; a window the click opens is closed again, on a cancel too. */
async function clickAndRead(bot: Bot, block: WorldBlock, use: BlockUse): Promise<BlockUseResult> {
  const seen: { window: Window | null } = { window: null };
  const onWindow = (window: Window) => void (seen.window = window);
  const shown = reads(bot, block.position, use.matches);
  const sentAtAge = bot.time?.age;
  let answered = false;
  bot.on("windowOpen", onWindow);
  try {
    use.onSent?.(sentAtAge);
    clickBlockNow(bot, block, faceTowardEye(bot, block.position));
    // The window opens before the block's own change (contract check `door-hinge-and-use`, a barrel).
    const outcome = await awaitServer(bot, sentAtAge, () => seen.window !== null || shown(), use.signal);
    answered = outcome !== "stalled";
    if (seen.window !== null) {
      const closedAtAge = bot.time?.age;
      bot.closeWindow(seen.window);
      seen.window = null;
      // The block goes back once the window is closed: the audit must not read it before.
      await awaitServer(bot, closedAtAge, reads(bot, block.position, (now) => now.stateId === block.stateId), use.signal);
      return { kind: "window" };
    }
    if (outcome === "until") return { kind: "used" };
    return outcome === "stalled" ? CLOCK_STOPPED : { kind: "unchanged" };
  } finally {
    bot.removeListener("windowOpen", onWindow);
    if (seen.window !== null) bot.closeWindow(seen.window);
    else if (!answered) closeLateWindow(bot, sentAtAge, shown);
  }
}

/**
 * Use a block by hand, as a player does to open or close it: never sneaking, with an empty hand, looking at it. A cancel
 * ends the wait at once and nothing is clicked after it. The server's answer says what the use did; nothing is
 * predicted from the block's name.
 */
export async function useBlockForState(bot: Bot, use: BlockUse): Promise<BlockUseResult> {
  const { block, signal } = use;
  signal?.throwIfAborted();
  const refusal = regionChangeRefusal(bot, block.position, "placement");
  if (refusal !== null) return { kind: "failed", cause: "policy", error: refusal };
  if (use.earlier) {
    const outcome = await awaitServer(bot, use.earlier.sentAtAge, reads(bot, block.position, use.matches), signal);
    if (outcome === "until") return { kind: "used" };
    if (outcome === "stalled") return CLOCK_STOPPED;
  }
  const handFull = await emptyHand(bot, signal);
  if (handFull !== null) return handFull;
  setSneaking(bot, false);
  // Not forced: a forced look goes out at the next tick, after the click, and a gate turns by the look the server
  // has (contract check `door-hinge-and-use` V6).
  await raceSignal(bot.lookAt(block.position.offset(0.5, 0.5, 0.5)), signal);
  signal?.throwIfAborted();
  if (use.stillInReach && !use.stillInReach()) {
    return { kind: "failed", cause: "moved", error: "The bot moved out of reach of the block while it turned; nothing was sent." };
  }
  // Another player may have turned or replaced it meanwhile: a click then would undo the state, or use something else.
  const now = bot.blockAt(block.position);
  if (now === null || now.name !== block.name || use.matches(now)) return { kind: "stale" };
  return clickAndRead(bot, now, use);
}
