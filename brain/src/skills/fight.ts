// The fight steps over the runtime's `fight_player` and `call_off_fight` (plan 2026-12-05-pvp-by-relationship-w2 T1).
import { z } from "zod";
import type { Step } from "../actions.ts";
import type { SkillContext, SkillResult } from "../skills.ts";

/** The `fight` evidence of a settled `fight_player` (src/actions/fight-player/contract.ts), reduced to what the step tells the model. */
const fightEvidenceSchema = z.object({
  target: z.string(),
  reason: z.string(),
  hitsLanded: z.number(),
  hitsTaken: z.number(),
  health: z.number(),
  targetHealth: z.number().nullable(),
  marked: z.boolean(),
});

/** How the fight ended and what it left, in the words the runtime's result gives; empty when the runtime sent no evidence. */
function fightDetail(player: string, result: Readonly<Record<string, unknown>> | undefined): string {
  const parsed = fightEvidenceSchema.safeParse((result as { fight?: unknown } | undefined)?.fight);
  if (!parsed.success) return `fought ${player}`;
  const fight = parsed.data;
  const mark = fight.marked ? `${fight.target} stays marked: if they hit you, you hit back, until call_off_fight` : `${fight.target} is no longer marked`;
  return `fought ${fight.target}: hits landed ${fight.hitsLanded}, taken ${fight.hitsTaken}; your health ${fight.health}, ${fight.target}'s health ${fight.targetHealth ?? "unknown"}; ${mark}. How it ended: ${fight.reason}`;
}

/**
 * Fights one player through the runtime's fight tool, which ends it on the stops given or its own ends. A step stopped by
 * the agent (a situation's answer, a new order) is `stopped` and sends no call-off: the mark stays (spec D2); only the
 * stop word calls a fight off (`chat-routing.ts`).
 */
export async function fightPlayer(context: SkillContext, step: Extract<Step, { skill: "fight_player" }>, why: string): Promise<SkillResult> {
  const input = { player: step.player, ...(step.stop_when !== undefined && { stop_when: step.stop_when }) };
  const outcome = await context.body.act("fight_player", input, why, { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  if (outcome.status === "succeeded") return { status: "done", detail: fightDetail(step.player, outcome.result) };
  return { status: "failed", detail: outcome.error ?? `fight_player ${outcome.status}` };
}

/** Drops the mark on a player and ends the fight with them, if one runs. */
export async function callOffFight(context: SkillContext, step: Extract<Step, { skill: "call_off_fight" }>): Promise<SkillResult> {
  const yesNo = (value: boolean) => (value ? "yes" : "no");
  try {
    const { wasMarked, fightEnded } = await context.runtime.callOffFight(step.player);
    return { status: "done", detail: `called off ${step.player}: was marked ${yesNo(wasMarked)}, a fight ended ${yesNo(fightEnded)}` };
  } catch (error) {
    if (context.signal.aborted) return { status: "stopped" };
    return { status: "failed", detail: `could not call off the fight with ${step.player}: ${error instanceof Error ? error.message : String(error)}` };
  }
}
