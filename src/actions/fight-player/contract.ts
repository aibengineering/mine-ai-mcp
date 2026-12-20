// The MCP contract of `fight_player` and `call_off_fight`: names, descriptions, input and result schemas, and the refusal texts.
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { FIGHT_OUTCOMES, STOP_WHEN_FIELDS } from "../../bot-data/fight-vocabulary.js";
import { HOSTILE_CONTACT_RANGE } from "../../survival/perception/combat/threats.js";
import { DEFAULT_COMBAT_POLICY } from "../../survival/policy/combat/contract.js";
import { actionResultSchema } from "../action.js";
import { huntHandoffSchema } from "../hunt-mob/contract.js";

export const FIGHT_PLAYER = "fight_player" as const;
export const FIGHT_PLAYER_DESCRIPTION =
  "Fight one named player or bot through the same combat controller the reflexes use, and stop on an end condition you pass. " +
  `The player must be loaded within ${HOSTILE_CONTACT_RANGE} blocks of you: farther is refused, so go to them first (go_to_player); this tool never walks to them. ` +
  "Starting a fight marks the player as a foe: from then on, if they hit you, your own reflexes hit back, until call_off_fight drops the mark. " +
  "Reflexes only defend: a marked player who has not hit you is never attacked by a reflex, and any other player stays out of the fight. " +
  `The health floor comes first: below combat engage_min_health (default ${DEFAULT_COMBAT_POLICY.engage_min_health}; the current value is in survivalPolicy of any reply, and set_survival_policy changes it) ` +
  "the controller recovers before it swings, so my_health_at_most under the floor ends the fight only as too_hurt. " +
  "stop_when fields are all optional and the fight ends at the first that holds (goal_met, with met naming it): " +
  "target_farther_than (blocks; they got away from you: ran or were moved there, not the knockback of a hit or your walk up at the start; a player who logs out or leaves ends the fight as target_lost), my_health_at_most, target_health_at_most (their health as you see it), " +
  "hits_landed (server-confirmed hits you landed on them during this fight), game_seconds (world time, 20 ticks a second at any server speed). " +
  "With no stop_when the fight goes on until they die, are lost, you die, the health floor or policy blocks it, or no hit does damage: death stays possible. " +
  "The result names how it ended (outcome), hits landed and taken, swings, both healths and whether the mark stays; a fight that ends any way except called_off keeps the mark. " +
  "no_damage (swings in reach, none hurt them: the server may forbid fighting players, a shield blocked every hit, or they cannot be hurt) is remembered for that player, and a repeat is refused until a hit by a player is seen on them or they leave.";

/**
 * `target_farther_than` starts above one hit's knockback: a stone-sword hit pushed a player 1.99 blocks in 10 ticks (contract
 * check `player-hits-seen`, `facts/survival-pvp.md`). The gap a hit's own knockback opens is no longer read (`fight-watch.ts`).
 */
export const TARGET_FARTHER_THAN_MIN_BLOCKS = 3;
const TARGET_FARTHER_THAN_MAX_BLOCKS = 64;
const GAME_SECONDS_MAX = 600;

export const stopWhenSchema = z.strictObject({
  target_farther_than: z
    .number()
    .min(TARGET_FARTHER_THAN_MIN_BLOCKS)
    .max(TARGET_FARTHER_THAN_MAX_BLOCKS)
    .optional()
    .describe(`Blocks: the fight ends once the player got farther than this from you (${TARGET_FARTHER_THAN_MIN_BLOCKS} to ${TARGET_FARTHER_THAN_MAX_BLOCKS}). A hit's knockback does not count, nor a player you can still reach.`),
  my_health_at_most: z.number().min(0).max(20).optional().describe("Your health points: the fight ends once your health is at or under this. Under engage_min_health the fight ends as too_hurt first."),
  target_health_at_most: z.number().min(0).max(20).optional().describe("Their health points as you see them: the fight ends once it is at or under this."),
  hits_landed: z.number().int().min(1).optional().describe("Hits you landed on them during this fight, confirmed by the server."),
  game_seconds: z.number().min(1).max(GAME_SECONDS_MAX).optional().describe("World-time seconds (20 ticks each): the fight ends once at least this long has passed since it started (up to one more second, the world clock's step)."),
});

export const fightPlayerInputSchema = z.strictObject({
  player: z.string().min(1).max(64).describe("Exact username of a loaded player or bot, not yourself."),
  stop_when: stopWhenSchema.optional().describe("When to stop; every field optional, the first that holds ends the fight."),
});

export type StopWhen = z.output<typeof stopWhenSchema>;
export interface FightPlayerRequest {
  readonly player: string;
  readonly stopWhen: StopWhen;
}

export function parseFightPlayerRequest(input: unknown): FightPlayerRequest {
  const value = fightPlayerInputSchema.parse(input ?? {});
  return { player: value.player, stopWhen: value.stop_when ?? {} };
}

const fightEvidenceSchema = z.strictObject({
  target: z.string(),
  outcome: z.enum(FIGHT_OUTCOMES),
  /** The `stop_when` field that held, for `goal_met`. */
  met: z.enum(STOP_WHEN_FIELDS).nullable(),
  hitsLanded: z.number().int().nonnegative(),
  hitsTaken: z.number().int().nonnegative(),
  swings: z.number().int().nonnegative(),
  /** Blocks from you to them when the fight ended; null when they were no longer loaded. */
  targetDistance: z.number().nullable(),
  /** Their last health seen; null when it was never seen. */
  targetHealth: z.number().nullable(),
  health: z.number(),
  /** Whether the player is still marked as a foe. */
  marked: z.boolean(),
  /** Why it ended, in words. */
  reason: z.string(),
});
export type FightEvidence = z.output<typeof fightEvidenceSchema>;

/** `fight` and `handoff` are null when the request was refused before any fight began. */
export const fightPlayerResultSchema = actionResultSchema({
  fight: fightEvidenceSchema.nullable(),
  handoff: huntHandoffSchema.nullable(),
});
export type FightPlayerResult = z.output<typeof fightPlayerResultSchema>;

export const fightPlayerAnnotations = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} satisfies ToolAnnotations;

const NO_DAMAGE_CAUSES = (player: string) =>
  `the server may forbid fighting players (pvp off), ${player} blocked every hit (a shield), or ${player} cannot be hurt (creative or spectator mode)`;

export const fightPlayerOutcomes = {
  notLoaded: (player: string) =>
    `[FIGHT_TARGET_NOT_LOADED] ${player} is not loaded near you. Check the name, or walk toward them (go_to_player) and ask again.`,
  self: (player: string) => `[FIGHT_SELF] ${player} is you: name another player.`,
  tooFar: (player: string, distance: number) =>
    `[FIGHT_TARGET_FAR] ${player} is ${distance.toFixed(1)} blocks away: go to them first (go_to_player).`,
  /** The end of a fight with swings (at anyone who was in reach) in which none hurt the target. */
  noDamage: (player: string, swings: number, ticks: number) =>
    `[FIGHT_NO_DAMAGE] ${swings} swings in the fight, none hurt ${player} in ${ticks} game ticks: ${NO_DAMAGE_CAUSES(player)}.`,
  /** The refusal of a repeat, while the earlier end stands. */
  noDamageStands: (player: string, swings: number, ticks: number) =>
    `[FIGHT_NO_DAMAGE] Earlier, ${swings} swings in the fight, none hurt ${player} in ${ticks} game ticks: ${NO_DAMAGE_CAUSES(player)}. ` +
    "No new fight was started: it clears when a player is seen hurting them, they leave or die, or the bot reconnects.",
  noHit: (player: string, ticks: number) => `[FIGHT_NO_HIT] No swing reached ${player} in ${ticks} game ticks.`,
  /** A recovery the controller could not finish; the floor is named only when the health is under it (a recovery aims higher). */
  tooHurt: (health: string, minimum: number, underFloor: boolean, observation: string) =>
    underFloor
      ? `[FIGHT_TOO_HURT] Health ${health} is below engage_min_health ${minimum}, so the controller recovers before it swings: eat or rest first, or lower the floor with set_survival_policy. ${observation}`
      : `[FIGHT_TOO_HURT] The controller could not recover before it swings. ${observation}`,
  unreachable: (player: string, observation: string) =>
    `[FIGHT_UNREACHABLE] No route reached ${player}: ${observation}`,
  /** Hits landed, then the controller's no-damage limit ran out. */
  ranDry: (player: string, hits: string, waitTicks: number) =>
    `[FIGHT_UNREACHABLE] You landed ${hits} on ${player}, then none for ${waitTicks} game ticks: they keep out of reach or block every hit (a shield).`,
  failed: (player: string, observation: string) => `[FIGHT_FAILED] The fight with ${player} failed: ${observation}`,
} as const;

export const CALL_OFF_FIGHT = "call_off_fight" as const;
export const CALL_OFF_FIGHT_DESCRIPTION =
  "Drop the foe mark on a player and, if a fight_player against them is running, end it at once as called_off. " +
  "After this a hit from that player wakes only your brain: your reflexes do not answer it until fight_player marks them again. " +
  "Returns wasMarked (a mark was there) and fightEnded (a fight was running and was called off); both false changes nothing. " +
  "Works while fight_player holds the body.";

export const callOffFightInputSchema = z.strictObject({
  player: z.string().min(1).max(64).describe("Exact username of the player to stop fighting."),
});

export const callOffFightResultSchema = actionResultSchema({
  player: z.string(),
  wasMarked: z.boolean(),
  fightEnded: z.boolean(),
});
export type CallOffFightResult = z.output<typeof callOffFightResultSchema>;

export const callOffFightAnnotations = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} satisfies ToolAnnotations;
