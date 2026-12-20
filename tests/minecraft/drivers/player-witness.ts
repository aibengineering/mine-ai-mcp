// What two player clients of one pvp scenario tell and see of each other: a private line, and a player's health.
import type { Bot } from "mineflayer";
import { entityHealth } from "../../../src/world/end-fight.ts";

/** Sends a line only `username`'s client reads (a tellraw to its name, so lanes do not hear each other). */
export function tellPlayer(bot: Bot, username: string, text: string): void {
  bot.chat(`/tellraw ${username} ${JSON.stringify({ text })}`);
}

/** A player's health as this client holds it (the health metadata), null while it cannot see it. */
export function seenHealthOf(bot: Bot, username: string): number | null {
  const entity = bot.players[username]?.entity;
  return entity === undefined ? null : entityHealth(bot, entity);
}
