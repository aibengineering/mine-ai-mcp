/**
 * The walk back to an own pocket bed digs the roof over the shaft: `sleep` closes it before the night
 * (spec 2026-12-07-l4b-shelter-bed D9, the owner's night-shelter exception to Rule #0). One block, over the bot's own head
 * only: it builds no wall and touches no bed that is not this bot's, nor one in a protected region. The `sleep` answer
 * names the block it spent.
 */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { fallbackScaffoldItem, preferredScaffoldItem } from "../../navigation/mineflayer/movement-policy.js";
import type { WorldBlock } from "../../world/index.js";
import { carriedCount } from "../../world/inventory-count.js";
import { placeSolidBlockInto } from "../../world/placement.js";
import { openPocketCells } from "./bed-site.js";
import { unshelteredTakeBackOf } from "./bed-take-back.js";
import { sleepOutcomes, type SleepResult } from "./contract.js";

/**
 * The roof block a request sent: `landed` once it stood in `cell` and one fewer of `item` was carried. One per request:
 * the answer names the first that landed, not a later close of a roof opened again.
 */
export interface RoofClose {
  readonly cell: Vec3;
  readonly item: string;
  readonly carriedAtSend: number;
  landed: boolean;
}

/** Latch what the world and the inventory show now: seen once, it stays true whatever happens to that block later. */
function noteRoofLanded(bot: Bot, roof: RoofClose | undefined): void {
  if (!roof || roof.landed) return;
  roof.landed = bot.blockAt(roof.cell)?.name === roof.item && carriedCount(bot, roof.item) < roof.carriedAtSend;
}

/**
 * Put a carried building block over the bot's head when that is the one opening of its own pocket bed. Nothing is sent
 * otherwise. A block it could not place is no error, the night is slept all the same; a cancel throws. The request's
 * `memory` records the block before it is sent, so an attempt resumed after the send still knows what it spent.
 */
export async function closePocketRoof(bot: Bot, bed: WorldBlock, memory: { roof?: RoofClose }, signal?: AbortSignal): Promise<void> {
  noteRoofLanded(bot, memory.roof);
  const state = unshelteredTakeBackOf(bot, bed);
  if (!state) return;
  const { foot, head } = state.bed;
  const open = openPocketCells(bot, foot, head);
  const roof = bot.entity.position.floored().offset(0, 2, 0);
  if (open?.length !== 1 || !open[0]!.equals(roof)) return;
  const item = preferredScaffoldItem(bot) ?? fallbackScaffoldItem(bot);
  // A landed record is never replaced: a later close that places nothing must not lose what was already spent.
  if (item && !memory.roof?.landed) memory.roof = { cell: roof, item: item.name, carriedAtSend: carriedCount(bot, item.name), landed: false };
  await placeSolidBlockInto(bot, roof, item, { signal });
  noteRoofLanded(bot, memory.roof);
}

/** The answer with the roof block it spent named in `sleep.roofClosed`, the observation and the error; unchanged without one. */
export function withRoofClosed(bot: Bot, roof: RoofClose | undefined, result: SleepResult): SleepResult {
  noteRoofLanded(bot, roof);
  if (!roof?.landed) return result;
  const { x, y, z } = roof.cell;
  const said = sleepOutcomes.roofClosed(roof.item, roof.cell);
  const sleep = result.sleep && { ...result.sleep, roofClosed: { x, y, z, item: roof.item }, observation: `${result.sleep.observation} ${said}` };
  return { ...result, ...(sleep && { sleep }), ...("error" in result && { error: `${result.error} ${said}` }) } as SleepResult;
}
