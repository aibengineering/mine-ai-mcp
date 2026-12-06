// `call_off_fight`: drop a player's foe mark and end the fight against them at once (spec D1, D2).
import type { FightEvents } from "../../bot-data/fight-events.js";
import type { FoeMarks } from "../../survival/state/foe-marks.js";
import { defineAction } from "../action.js";
import {
  CALL_OFF_FIGHT,
  CALL_OFF_FIGHT_DESCRIPTION,
  callOffFightAnnotations,
  callOffFightInputSchema,
  callOffFightResultSchema,
  type CallOffFightResult,
} from "./contract.js";
import type { FightRegistry } from "./fight-registry.js";

export interface CallOffFightDependencies {
  readonly foes: FoeMarks;
  readonly registry: FightRegistry;
  readonly events: FightEvents;
}

/** What the call-off did, in words: the mark, the fight, and what a hit from them means now. */
function formatCallOffFight(result: CallOffFightResult): string {
  if (result.status !== "succeeded") return result.error;
  const { player, wasMarked, fightEnded } = result;
  if (!wasMarked && !fightEnded) return `${player} was not marked and no fight with them was running: nothing changed.`;
  const mark = wasMarked
    ? `Dropped the mark on ${player}: if they hit you now, only your brain hears of it, your reflexes do not answer until fight_player marks them again.`
    : `${player} was not marked.`;
  return `${mark} ${fightEnded ? `The fight with ${player} was ended.` : `No fight with ${player} was running.`}`;
}

/** Control action: it runs beside a fight that holds the body, which is how it can end one. */
export function createCallOffFightAction({ foes, registry, events }: CallOffFightDependencies) {
  return defineAction({
    name: CALL_OFF_FIGHT,
    description: CALL_OFF_FIGHT_DESCRIPTION,
    inputSchema: callOffFightInputSchema,
    resultSchema: callOffFightResultSchema,
    formatResult: formatCallOffFight,
    execution: { kind: "control" },
    annotations: callOffFightAnnotations,
    parse: (input: unknown) => callOffFightInputSchema.parse(input),
    execute: async ({ player }) => {
      const fightEnded = registry.callOff(player);
      const wasMarked = foes.unmark(player);
      if (wasMarked) events.foeMark(player, false, "call_off_fight");
      return { status: "succeeded" as const, player, wasMarked, fightEnded };
    },
  });
}
