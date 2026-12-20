// What a `fight_player` request tells the model: how the combat controller's end maps to the request's outcomes, and the words for it.
import type { FightOutcome } from "../../bot-data/fight-vocabulary.js";
import type { CombatOutcome } from "../../survival/control/combat/contract.js";
import type { CombatPolicy } from "../../survival/policy/combat/contract.js";
import { fightPlayerOutcomes, type FightPlayerResult, type StopWhen } from "./contract.js";
import type { FightWatch } from "./fight-watch.js";

/** What the words of an end are built from. */
export interface FightEndFacts {
  readonly player: string;
  readonly stopWhen: StopWhen;
  readonly watch: FightWatch;
  /** The bot's health as the engagement ended, before the handoff can heal it. */
  readonly health: number;
  /** The policy's limits as they stand now. */
  readonly limits: Pick<CombatPolicy, "engage_min_health" | "quarry_wait_ticks">;
  /** World ticks the fight lasted. */
  readonly ticks: number;
}

export interface FightEnd {
  readonly outcome: FightOutcome;
  /** The end in words; a refusal-like end carries its `[FIGHT_...]` code. */
  readonly reason: string;
}

const hits = (count: number) => `${count} hit${count === 1 ? "" : "s"}`;
/** A health as the model reads it: at most one decimal (the server's is a float). */
const healthWords = (health: number) => String(Number(health.toFixed(1)));

/** Why a met `stop_when` field stopped the fight, with the number that held when it was asked. */
function stopReason({ player, stopWhen, watch }: FightEndFacts): string {
  const held = watch.metValue ?? 0;
  switch (watch.met) {
    case "target_farther_than":
      return `${player} was ${held.toFixed(1)} blocks away (target_farther_than ${stopWhen.target_farther_than})`;
    case "my_health_at_most":
      return `your health was ${healthWords(held)} (my_health_at_most ${stopWhen.my_health_at_most})`;
    case "target_health_at_most":
      return `${player}'s health was ${healthWords(held)} (target_health_at_most ${stopWhen.target_health_at_most})`;
    case "hits_landed":
      return `you landed ${hits(held)} (hits_landed ${stopWhen.hits_landed})`;
    case "game_seconds":
      return `${stopWhen.game_seconds} game seconds passed (game_seconds ${stopWhen.game_seconds})`;
    case null:
      return "the stop condition held";
  }
}

function tooHurtReason({ health, limits }: FightEndFacts, observation: string): string {
  return fightPlayerOutcomes.tooHurt(healthWords(health), limits.engage_min_health, health < limits.engage_min_health, observation);
}

/** The controller's no-damage limit ran out: after hits that landed, after swings that hurt no one, or with no swing at all. */
function noConfirmedDamageEnd(swings: number, { player, watch, limits, ticks }: FightEndFacts): FightEnd {
  if (watch.hitsLanded > 0) return { outcome: "unreachable", reason: fightPlayerOutcomes.ranDry(player, hits(watch.hitsLanded), limits.quarry_wait_ticks) };
  return swings > 0
    ? { outcome: "no_damage", reason: fightPlayerOutcomes.noDamage(player, swings, ticks) }
    : { outcome: "no_hit", reason: fightPlayerOutcomes.noHit(player, ticks) };
}

/** The combat controller's end for a target, as the outcome and reason the request reports. */
export function describeFightEnd(outcome: CombatOutcome, facts: FightEndFacts): FightEnd {
  const { player } = facts;
  switch (outcome.kind) {
    case "goal_met":
      return { outcome: "goal_met", reason: `you stopped: ${stopReason(facts)}` };
    case "died":
      return { outcome: "target_died", reason: `${player} died` };
    case "target_lost":
      return { outcome: "target_lost", reason: `${player} is no longer loaded near you (they left, logged out or went out of range)` };
    case "called_off":
      return { outcome: "called_off", reason: "you called it off" };
    case "bot_died":
      return { outcome: "bot_died", reason: "you died" };
    case "cancelled":
      return { outcome: "interrupted", reason: "the request was stopped from outside (another request, a reflex or the session); the mark stays" };
    case "capability_blocked":
      return outcome.reason === "recovery"
        ? { outcome: "too_hurt", reason: tooHurtReason(facts, outcome.observation) }
        : { outcome: "failed", reason: fightPlayerOutcomes.failed(player, `${outcome.reason}: ${outcome.observation}`) };
    case "unreachable":
      return outcome.premise === "no_confirmed_damage"
        ? noConfirmedDamageEnd(outcome.attacks, facts)
        : { outcome: "unreachable", reason: fightPlayerOutcomes.unreachable(player, outcome.observation) };
    case "defence_required":
    // Unreachable today: a requested fight engages "pursue" and only a "hold" contact defence hands over for health.
    case "handed_over":
    case "failed":
      return { outcome: "failed", reason: fightPlayerOutcomes.failed(player, outcome.observation) };
  }
}

/** The ends that did what the model asked or what the fight was for: the request succeeded. */
const SUCCESSFUL_ENDS: readonly FightOutcome[] = ["goal_met", "target_died", "target_lost", "called_off"];

/** The status a request with this end has: a stop from outside is cancelled; an end that swung is partial, one that did not failed. */
export function statusOfEnd(outcome: FightOutcome, swings: number): "succeeded" | "partial" | "failed" | "cancelled" {
  if (SUCCESSFUL_ENDS.includes(outcome)) return "succeeded";
  if (outcome === "interrupted") return "cancelled";
  return swings > 0 ? "partial" : "failed";
}

const withoutFinalStop = (text: string) => text.replace(/\.$/, "");

/** The result as the model reads it: the end, the counts, and what the mark means now. */
export function formatFightPlayerResult(result: FightPlayerResult): string {
  const { fight, handoff } = result;
  if (fight === null) return result.status === "succeeded" ? "" : result.error;
  const lines = [
    `Fight with ${fight.target}: ${withoutFinalStop(fight.reason)}.`,
    `Hits landed ${fight.hitsLanded}, taken ${fight.hitsTaken}, swings ${fight.swings}; your health ${healthWords(fight.health)}; ${fight.target}'s health ${fight.targetHealth === null ? "unknown" : healthWords(fight.targetHealth)}.`,
  ];
  if (fight.marked)
    lines.push(`${fight.target} stays marked: if they hit you, your reflexes hit back; call_off_fight drops the mark.`);
  if (handoff?.kind === "unsafe") lines.push(`Handoff unsafe: ${handoff.reason}`);
  return lines.join("\n");
}
