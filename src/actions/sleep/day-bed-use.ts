/** A bed used by day: what the server answers to the use (contract check `bed-day-respawn`) and what the action may conclude from it. */
import type { Bot, BotEvents } from "mineflayer";
import { Vec3 } from "vec3";
import { raceSignal } from "../../utils/index.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForWorldAge } from "../../world/world-age.js";
import type { WorldBlock } from "../../world/index.js";
import { personalRespawnObservation, serverRespawnCells } from "../portal-entry/respawn-knowledge.js";
import { isBedBlock } from "./bed-placement.js";
import { bedHead } from "./bed-head.js";

const DAY_BED_WAIT = { wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS } as const;
/** `bed.no_sleep` arrives as an action-bar line (contract check `bed-day-respawn`; the fake's `MESSAGE_NO_SLEEP`). */
const BED_NO_SLEEP_KEY = "block.minecraft.bed.no_sleep";
const DAY_BED_UNCONFIRMED = "Respawn point is not confirmed by the server; check that the bed is clear and in reach, then call sleep again.";
/** An abandoned native look/use can still send and answer after the action releases the body (review R1, 2026-12-05). */
const pendingDayBedUses = new WeakMap<Bot, { activationDone: boolean }>();

/**
 * Whether the respawn the bot recorded is this bed: the same bed, not the same half (the lookup returns the nearest
 * half). A bed standing where the respawn bed was taken back counts too: the server kept its spawn there.
 */
function recordedRespawnIsBed(bot: Bot, bed: WorldBlock): boolean {
  if (serverRespawnCells(bot).some((cell) => bedHead(bed).equals(new Vec3(cell.x, cell.y, cell.z)))) return true;
  const recorded = personalRespawnObservation(bot)?.position;
  if (!recorded) return false;
  const block = bot.blockAt(new Vec3(recorded.x, recorded.y, recorded.z));
  return block !== null && isBedBlock(bot, block.name) && bedHead(block).equals(bedHead(bed));
}

/**
 * The server's acknowledgement measured by `bed-day-respawn` decides: `set_spawn` (system) confirms a new personal spawn (`"set"`).
 * The server sends it only when the spawn changes, so a repeated use answers `bed.no_sleep` alone: with the bot knowing this bed
 * holds its spawn (`recordedRespawnIsBed`) that is `"already"`; otherwise, or when no answer comes, it stays unconfirmed (2026-12-05, 2026-12-06).
 */
export async function useDayBedWithConfirmation(bot: Bot, bed: { readonly block: WorldBlock }, signal?: AbortSignal): Promise<"set" | "already"> {
  await drainPreviousDayBedUse(bot, signal);
  let confirmed = false;
  let refused = false;
  const pending = { activationDone: false };
  const onMessage: BotEvents["message"] = (line, position) => {
    if (position === "system" && line.translate === "block.minecraft.set_spawn") confirmed = true;
    if (position === "game_info" && line.translate === BED_NO_SLEEP_KEY) refused = true;
  };
  bot.on("message", onMessage);
  pendingDayBedUses.set(bot, pending);
  try {
    const activation = Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return bot.activateBlock(bed.block);
    });
    void activation.then(() => { pending.activationDone = true; }, () => { pending.activationDone = true; });
    await raceSignal(activation, signal);
    await waitForWorldAge(bot, SERVER_ANSWER_TICKS, {
      ...DAY_BED_WAIT, signal, until: () => confirmed || refused,
    });
    signal?.throwIfAborted();
    if (confirmed) return "set";
    if (refused && recordedRespawnIsBed(bot, bed.block)) return "already";
    throw new Error(DAY_BED_UNCONFIRMED);
  } finally {
    bot.off("message", onMessage);
    // An answered use (`set_spawn`, or `no_sleep` alone) has nothing left to arrive; only an unanswered one keeps its record.
    if (confirmed || refused) pendingDayBedUses.delete(bot);
  }
}

/** Drain old native work before subscribing for another bed; cancellation retains only data, never body ownership or observers. */
async function drainPreviousDayBedUse(bot: Bot, signal?: AbortSignal): Promise<void> {
  const pending = pendingDayBedUses.get(bot);
  if (!pending) return;
  await waitForWorldAge(bot, SERVER_ANSWER_TICKS, { ...DAY_BED_WAIT, signal, until: () => pending.activationDone });
  if (!pending.activationDone) throw new Error(DAY_BED_UNCONFIRMED);
  // Start a fresh quiet window after the abandoned activation has finished: even an already-expired use may answer late (review R1).
  const drained = await waitForWorldAge(bot, SERVER_ANSWER_TICKS, { ...DAY_BED_WAIT, signal });
  if (drained !== "moved") throw new Error(DAY_BED_UNCONFIRMED);
  pendingDayBedUses.delete(bot);
}
