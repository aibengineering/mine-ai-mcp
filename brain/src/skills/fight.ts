// The fight steps over the runtime's `fight_player` and `call_off_fight` (plan 2026-12-05-pvp-by-relationship-w2 T1).
import { z } from "zod";
import { FIGHT_FARTHER_MAX, type Step } from "../actions.ts";
import { BodyDown, type BotSnapshot } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { openedWords } from "../walks.ts";
import { distanceBetween, findPlayer, navigateInput } from "./positions.ts";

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

type FightEvidence = z.infer<typeof fightEvidenceSchema>;

/** The evidence of a fight that began; null when the runtime sent none (a refusal). */
function evidenceOf(result: Readonly<Record<string, unknown>> | undefined): FightEvidence | null {
  return fightEvidenceSchema.safeParse((result as { fight?: unknown } | undefined)?.fight).data ?? null;
}

/** A health as the prompts give it: at most one decimal (the server's is a float). */
const healthWords = (health: number | null) => (health === null ? "unknown" : String(Number(health.toFixed(1))));

/** What a fight that began left, however it ended: the hits, the healths and whether the mark stays. */
function fightLeft(fight: FightEvidence): string {
  const mark = fight.marked ? `${fight.target} stays marked: if they hit you, you hit back, until call_off_fight` : `${fight.target} is no longer marked`;
  return `fought ${fight.target}: hits landed ${fight.hitsLanded}, taken ${fight.hitsTaken}; your health ${healthWords(fight.health)}, ${fight.target}'s health ${healthWords(fight.targetHealth)}; ${mark}`;
}

/** How close the walk up to a target ends, as `go_to_player` stops (`follow.ts` `COME_RANGE`). */
const WALK_UP_RANGE = 2;

/** The walk up to a fight's target: taken (how far they were, what it opened to get out), or the step's end. */
type WalkUp = { readonly distance: number; readonly opened: string } | { readonly end: SkillResult };

/**
 * Walks up to a target the runtime refused as too far, when the bot's own read places them within the fight's farthest
 * `target_farther_than`: past it no fight could go on. `refusal` stays the reason whenever the walk does not happen.
 */
async function walkUpToTarget(context: SkillContext, player: string, refusal: string, why: string): Promise<WalkUp> {
  const stopped: WalkUp = { end: { status: "stopped" } };
  const failed = (detail: string): WalkUp => ({ end: { status: "failed", detail } });
  let snapshot: BotSnapshot;
  try {
    snapshot = await context.runtime.status();
  } catch (error) {
    if (context.signal.aborted) return stopped;
    // A body kept down is no failed step: the work loop waits for it (`agent/step-runner.ts`).
    if (error instanceof BodyDown) throw error;
    return failed(`${refusal}; could not read where ${player} is: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (context.signal.aborted) return stopped;
  const position = findPlayer(snapshot, player)?.position ?? null;
  if (position === null) return failed(refusal);
  const distance = distanceBetween(snapshot.position, position);
  if (distance > FIGHT_FARTHER_MAX) return failed(refusal);
  const walk = await context.body.act("navigate", navigateInput(position, WALK_UP_RANGE), why, { signal: context.signal });
  if (context.signal.aborted) return stopped;
  const opened = openedWords(walk);
  if (walk.status !== "succeeded") return failed(`${refusal}; walking up to ${player} failed: ${walk.error ?? `navigation ${walk.status}`}${opened}`);
  return { distance, opened };
}

/**
 * Fights one player through the runtime's fight tool, which ends it on the stops given or its own ends. A target refused
 * as too far is walked up to and the fight sent once more: the runtime never walks, and the bot or its target moves on
 * while a hit is decided (5 of 6 live fight steps refused, 2026-12-08, plan 2026-12-05-pvp-by-relationship-w2-a3 T1). A
 * step stopped by the agent (a situation's answer, a new order) is `stopped` and sends no call-off: the mark stays
 * (spec D2); only the stop word calls a fight off (`chat-routing.ts`).
 */
export async function fightPlayer(context: SkillContext, step: Extract<Step, { skill: "fight_player" }>, why: string): Promise<SkillResult> {
  const input = { player: step.player, ...(step.stop_when !== undefined && { stop_when: step.stop_when }) };
  const fight = () => context.body.act("fight_player", input, why, { signal: context.signal });
  let outcome = await fight();
  let walked = "";
  let opened = "";
  if (!context.signal.aborted && outcome.status !== "succeeded" && outcome.code === "FIGHT_TARGET_FAR") {
    const walk = await walkUpToTarget(context, step.player, outcome.error ?? `fight_player ${outcome.status}`, why);
    if ("end" in walk) return walk.end;
    walked = `walked up to ${step.player} (${walk.distance.toFixed(1)} blocks), then `;
    opened = walk.opened;
    outcome = await fight();
  }
  if (context.signal.aborted) return { status: "stopped" };
  const fought = evidenceOf(outcome.result);
  if (outcome.status === "succeeded") {
    const ended = fought === null ? `fought ${step.player}` : `${fightLeft(fought)}. How it ended: ${fought.reason}`;
    return { status: "done", detail: `${walked}${ended}${opened}` };
  }
  const left = fought === null ? "" : `; ${walked}${fightLeft(fought)}`;
  return { status: "failed", detail: `${outcome.error ?? `fight_player ${outcome.status}`}${left}${opened}` };
}

/** Drops the mark on a player and ends the fight with them, if one runs. */
export async function callOffFight(context: SkillContext, step: Extract<Step, { skill: "call_off_fight" }>): Promise<SkillResult> {
  const yesNo = (value: boolean) => (value ? "yes" : "no");
  try {
    const { wasMarked, fightEnded } = await context.runtime.callOffFight(step.player);
    return { status: "done", detail: `called off ${step.player}: was marked ${yesNo(wasMarked)}, a fight ended ${yesNo(fightEnded)}` };
  } catch (error) {
    if (context.signal.aborted) return { status: "stopped" };
    if (error instanceof BodyDown) throw error;
    return { status: "failed", detail: `could not call off the fight with ${step.player}: ${error instanceof Error ? error.message : String(error)}` };
  }
}
