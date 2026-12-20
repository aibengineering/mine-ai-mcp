// What a `fight_player` request tells the model: how the combat controller's end maps to the request's outcomes, and the words for it.
import type { FightOutcome, StopWhenField } from "../../bot-data/fight-vocabulary.js";
import type { CombatOutcome } from "../../survival/control/combat/contract.js";
import { fightPlayerOutcomes, type FightPlayerResult, type StopWhen } from "./contract.js";
import type { FightWatch } from "./fight-watch.js";

/** What the words of an end are built from. */
export interface FightEndFacts {
  readonly player: string;
  readonly stopWhen: StopWhen;
  readonly watch: FightWatch;
  readonly health: number;
  /** `engage_min_health` as the policy holds it now. */
  readonly minimumHealth: number;
  /** World ticks the fight lasted. */
  readonly ticks: number;
}

export interface FightEnd {
  readonly outcome: FightOutcome;
  /** The end in words; a refusal-like end carries its `[FIGHT_...]` code. */
  readonly reason: string;
}

const hits = (count: number) => `${count} hit${count === 1 ? "" : "s"}`;

/** Why a met `stop_when` field stopped the fight, with the number that held. */
function stopReason(met: StopWhenField | null, facts: FightEndFacts): string {
  const { player, stopWhen, watch, health } = facts;
  switch (met) {
    case "target_farther_than":
      return `${player} was ${(watch.targetDistance ?? 0).toFixed(1)} blocks away (target_farther_than ${stopWhen.target_farther_than})`;
    case "my_health_at_most":
      return `your health was ${health} (my_health_at_most ${stopWhen.my_health_at_most})`;
    case "target_health_at_most":
      return `${player}'s health was ${watch.targetHealth} (target_health_at_most ${stopWhen.target_health_at_most})`;
    case "hits_landed":
      return `you landed ${hits(watch.hitsLanded)} (hits_landed ${stopWhen.hits_landed})`;
    case "game_seconds":
      return `${stopWhen.game_seconds} game seconds passed (game_seconds ${stopWhen.game_seconds})`;
    case null:
      return "the stop condition held";
  }
}

/** The combat controller's end for a target, as the outcome and reason the request reports. */
export function describeFightEnd(outcome: CombatOutcome, facts: FightEndFacts): FightEnd {
  const { player } = facts;
  switch (outcome.kind) {
    case "goal_met":
      return { outcome: "goal_met", reason: `you stopped: ${stopReason(facts.watch.met, facts)}` };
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
        ? { outcome: "too_hurt", reason: fightPlayerOutcomes.tooHurt(facts.health, facts.minimumHealth) }
        : { outcome: "failed", reason: fightPlayerOutcomes.failed(player, `${outcome.reason}: ${outcome.observation}`) };
    case "unreachable":
      if (outcome.premise !== "no_confirmed_damage") return { outcome: "unreachable", reason: fightPlayerOutcomes.unreachable(player, outcome.observation) };
      return outcome.attacks > 0
        ? { outcome: "no_damage", reason: fightPlayerOutcomes.noDamage(player, outcome.attacks, facts.ticks) }
        : { outcome: "no_hit", reason: fightPlayerOutcomes.noHit(player, facts.ticks) };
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
    `Hits landed ${fight.hitsLanded}, taken ${fight.hitsTaken}, swings ${fight.swings}; your health ${fight.health}; ${fight.target}'s health ${fight.targetHealth ?? "unknown"}.`,
  ];
  if (fight.marked)
    lines.push(`${fight.target} stays marked: if they hit you, your reflexes hit back; call_off_fight drops the mark.`);
  if (handoff?.kind === "unsafe") lines.push(`Handoff unsafe: ${handoff.reason}`);
  return lines.join("\n");
}
