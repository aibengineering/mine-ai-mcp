// The connection's live food policy, read by view_status; defaults until a provider is set.
import type { Bot } from "mineflayer";
import { DEFAULT_FOOD_POLICY, type FoodPolicy } from "../policy/contract.js";

const providers = new WeakMap<Bot, () => Readonly<FoodPolicy>>();

/** Let read-only views (view_status) see the connection's live food policy, as the navigation policy is shared. */
export function setFoodPolicyProvider(bot: Bot, provider: () => Readonly<FoodPolicy>): void {
  providers.set(bot, provider);
}

export function readFoodPolicy(bot: Bot): Readonly<FoodPolicy> {
  return providers.get(bot)?.() ?? DEFAULT_FOOD_POLICY;
}
