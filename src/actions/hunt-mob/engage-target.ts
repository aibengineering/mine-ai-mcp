// One hunt engagement: combat fights the target, and the death position is recorded for the pickup that follows.
import type { Bot } from "mineflayer";
import type { CombatController, CombatOutcome, CombatPursuitControl } from "../../survival/index.js";
import type { Position3 } from "../../utils/index.js";
import type { ActionContext } from "../action.js";

type Entity = Parameters<Bot["attack"]>[0];

export interface TargetEngagement {
  readonly outcome: CombatOutcome;
  /** Where the target was when the server announced its death; null unless the outcome is `died`. */
  readonly deathPosition: Position3 | null;
}

export function positionOf(entity: Entity): Position3 {
  return { x: entity.position.x, y: entity.position.y, z: entity.position.z };
}

/** Combat owns the fight and safe release; collection also records the death position for pickup. */
export async function engageTarget(
  bot: Bot,
  combat: CombatController,
  target: Entity,
  context: ActionContext,
  satisfied?: () => boolean,
  pursuit?: CombatPursuitControl,
): Promise<TargetEngagement> {
  let deathPosition: Position3 | null = null;
  const onDeath = (entity: Entity) => {
    if (entity.id === target.id) deathPosition = positionOf(entity);
  };
  bot.on("entityDead", onDeath);
  try {
    const signal = context.signal ?? new AbortController().signal;
    const targetId = target.id;
    const outcome = await combat.engage(targetId, signal, "pursue", satisfied || pursuit ? { satisfied, pursuit } : undefined);
    return { outcome, deathPosition: outcome.kind === "died" ? (deathPosition ?? positionOf(target)) : null };
  } finally {
    bot.removeListener("entityDead", onDeath);
  }
}
