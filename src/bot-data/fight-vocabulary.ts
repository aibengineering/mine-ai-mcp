// The words a fight with a player is told in, shared by the `fight_player` result and the event rows that record it.

/** How a `fight_player` request ends (plan 2026-12-05-pvp-by-relationship-w1 T4). */
export const FIGHT_OUTCOMES = [
  "goal_met",
  "target_died",
  "target_lost",
  "called_off",
  "bot_died",
  "too_hurt",
  "no_damage",
  "no_hit",
  "unreachable",
  "interrupted",
  "failed",
] as const;
export type FightOutcome = (typeof FIGHT_OUTCOMES)[number];

/** The `stop_when` fields of `fight_player`: the one that held is named in the result (`met`). */
export const STOP_WHEN_FIELDS = [
  "target_farther_than",
  "my_health_at_most",
  "target_health_at_most",
  "hits_landed",
  "game_seconds",
] as const;
export type StopWhenField = (typeof STOP_WHEN_FIELDS)[number];

/** What changed a foe mark: the two actions and the death that drops every mark. */
export const FOE_MARK_REASONS = ["fight_player", "call_off_fight", "death"] as const;
export type FoeMarkReason = (typeof FOE_MARK_REASONS)[number];
