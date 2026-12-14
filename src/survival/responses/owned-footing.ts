// The footing protocol evade and hide share: a pending impulse, the claim around an effect, the recovery and its cleanup.
import type { Bot } from "mineflayer";
import type { ResponseContext } from "../control/combat/context.js";
import { guardFooting } from "../weapons/footing-guard.js";

/** A pending impulse an owned phase must stop for; a caller without both runtime services owns nothing. */
export function footingPending({ footingClaim, footingRecovery }: ResponseContext): boolean {
  return !!footingClaim && !!footingRecovery?.needed && !footingRecovery.active;
}

/** Keep the claim continuously across an effect and everything the caller does inside it, until it settles or throws. */
export async function withFootingClaim<T>(context: ResponseContext, effect: () => Promise<T>): Promise<T> {
  const claim = context.footingRecovery ? context.footingClaim : undefined;
  claim?.enter();
  try {
    return await effect();
  } finally {
    claim?.leave();
  }
}

/**
 * Recover the pending impulse, then release the controls and the shield on every exit. The caller owns the order of its
 * knock count, abort, death and deadline checks and the shape of its failure.
 */
export async function recoverPendingFooting(
  context: ResponseContext,
  bot: Bot,
  signal: AbortSignal,
  lowerShield: () => void,
): Promise<"landed" | "failed"> {
  try {
    return await context.footingRecovery!.recover(signal, () => guardFooting(bot, context.policy));
  } finally {
    bot.clearControlStates();
    lowerShield();
  }
}
