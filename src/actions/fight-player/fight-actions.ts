// The two fight actions built over one registry of fights, so the action that ends a fight finds the one that began it.
import type { Bot } from "mineflayer";
import type { FightEvents } from "../../bot-data/fight-events.js";
import type { CombatController } from "../../survival/index.js";
import type { CombatPerception } from "../../survival/perception/combat/observations.js";
import type { FoeMarks } from "../../survival/state/foe-marks.js";
import { createCallOffFightAction } from "./call-off-fight.js";
import { createFightPlayerAction } from "./fight-player.js";
import { FightRegistry } from "./fight-registry.js";

export interface FightActionDependencies {
  readonly bot: Bot;
  readonly combat: CombatController;
  readonly foes: FoeMarks;
  readonly perception: Pick<CombatPerception, "forgetAttacker">;
  readonly events: FightEvents;
}

/** `fight_player` and `call_off_fight`, sharing one registry of fights and no-damage ends per runtime. */
export function createFightActions({ bot, combat, foes, perception, events }: FightActionDependencies): readonly [ReturnType<typeof createFightPlayerAction>, ReturnType<typeof createCallOffFightAction>] {
  const registry = new FightRegistry(bot);
  return [
    createFightPlayerAction({ bot, combat, foes, perception, registry, events }),
    createCallOffFightAction({ foes, registry, events }),
  ];
}
