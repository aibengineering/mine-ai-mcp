/** The connection's live combat danger line, shared with navigation. */
import type { Bot } from "mineflayer";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "../policy/combat/contract.js";

const providers = new WeakMap<Bot, () => Readonly<CombatPolicy>>();

/** Register the existing connection policy; navigation never owns a copy. */
export function setCombatPolicyProvider(bot: Bot, provider: () => Readonly<CombatPolicy>): void {
  providers.set(bot, provider);
}

/** Read the bot's current danger line, or the contract default before its policy is registered. */
export function readCriticalHealth(bot: Bot): CombatPolicy["critical_health"] {
  return providers.get(bot)?.().critical_health ?? DEFAULT_COMBAT_POLICY.critical_health;
}
