// Which bot's runtime remembers which sign claims, for code that only has the bot (collect_block's keep-off).
import type { Bot } from "mineflayer";
import type { SignMemory } from "../bot-data/sign-claims.js";

/** What keep-off reads: others' claims only, never the bot's own. */
export type SignClaimsReader = Pick<SignMemory, "others" | "at">;

const providers = new WeakMap<Bot, () => SignClaimsReader | null>();

export function setSignClaimsProvider(bot: Bot, provider: () => SignClaimsReader | null): void {
  providers.set(bot, provider);
}

/** The bot's sign claims as they stand now; null for a bot whose runtime set no provider (tests, embedded tools). */
export function readSignClaims(bot: Bot): SignClaimsReader | null {
  return providers.get(bot)?.() ?? null;
}
