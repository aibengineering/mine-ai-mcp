/**
 * Spectators watch and are not there. The reader of a player's game mode for the status list, the sleep and bed checks,
 * the pour body check and the item hand-over. `placement.ts` still reads the mode inline (plan 2026-12-22-spectators-ignored Task 4).
 */
import type { Bot } from "mineflayer";

/** The protocol's game mode id of a spectator, as the server's player list gives it. */
const SPECTATOR_MODE = 3;

/** A player with no game mode filed yet is not a spectator. */
export function isSpectator(bot: Pick<Bot, "players">, username: string | undefined): boolean {
  return bot.players?.[username ?? ""]?.gamemode === SPECTATOR_MODE;
}
