/** Tool losses gathered across every leg of one navigation request. */
import type { Bot } from "mineflayer";
import type { observeToolTierLoss } from "../../world/tool-loss.js";
import { snapshotTools } from "../../world/tool-tiers.js";
import type { NavigateResult, NavigationEvidence } from "./contract.js";

/** Attach all observed losses once, using the carried tools at settlement without changing the route's outcome. */
export function settleToolsLost(
  bot: Bot,
  result: NavigateResult,
  observer: ReturnType<typeof observeToolTierLoss> | null,
): NavigateResult {
  const losses = observer?.losses() ?? [];
  if (losses.length === 0) return result;
  const carried = new Map(snapshotTools(bot).tools.map((entry) => [entry.class, entry.item]));
  const toolsLost = losses.map((loss) => ({ item: loss.before.item!, class: loss.class, remaining: carried.get(loss.class) ?? null }));
  return { ...result, navigation: { ...result.navigation, toolsLost } };
}

/** One factual text line per lost tool tier, with what of that class the bot still carries. */
export function describeToolsLost(lost: NavigationEvidence["toolsLost"]): string[] {
  return (lost ?? []).map(({ item, class: kind, remaining }) =>
    `- Tool lost on the way: ${item} (${kind}; ${remaining === null ? `no ${kind} remains` : `${remaining} remains`})`);
}
