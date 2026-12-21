// What two player clients of one pvp scenario tell and see of each other: a private line, and a player's health.
import type { Bot } from "mineflayer";
import { entityHealth } from "../../../src/world/end-fight.ts";

/**
 * Server ticks between two hurts of one player. Inside the window after a hurt (about ten ticks) a weaker or equal one is ignored
 * (a thorns hit right after an attack, 2026-12-06, 3/3 red) and a stronger one does only the difference, with no damage_event
 * (a 5 after a 4 did 1, 2026-12-20). 21 clears it, as contract check `player-hits-seen` waits.
 */
export const HURT_WINDOW_TICKS = 21;

/** Sends a line only `username`'s client reads (a tellraw to its name, so lanes do not hear each other). */
export function tellPlayer(bot: Bot, username: string, text: string): void {
  bot.chat(`/tellraw ${username} ${JSON.stringify({ text })}`);
}

/** A player's health as this client holds it (the health metadata), null while it cannot see it. */
export function seenHealthOf(bot: Bot, username: string): number | null {
  const entity = bot.players[username]?.entity;
  return entity === undefined ? null : entityHealth(bot, entity);
}
