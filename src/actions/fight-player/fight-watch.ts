// What one `fight_player` request watches: the hits each side lands (the server's damage events) and the stop conditions it was given.
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { Vec3 } from "vec3";
import type { StopWhenField } from "../../bot-data/fight-vocabulary.js";
import { damageSourceEntity, type VictimAndCause } from "../../runtime/damage-source.js";
import { canMeleeTarget } from "../../survival/weapons/melee.js";
import { monotonicNow } from "../../utils/index.js";
import { entityHealth } from "../../world/end-fight.js";
import { serverPacedWallMs, serverTickDeadline, type ServerTickDeadline } from "../../world/world-age.js";
import type { StopWhen } from "./contract.js";

const TICKS_PER_SECOND = 20;

export interface FightWatch extends Disposable {
  /** Hits on the target caused by the bot, as the server announced them. */
  readonly hitsLanded: number;
  /** Hits on the bot caused by the target. */
  readonly hitsTaken: number;
  /** Blocks to the target at the last look; null when it was not loaded then. */
  readonly targetDistance: number | null;
  /** The target's health at the last look it had one. */
  readonly targetHealth: number | null;
  /** The first `stop_when` field that held; stays named once set. */
  readonly met: StopWhenField | null;
  /** The number `met` held with, as it was when it was asked; null while none held. */
  readonly metValue: number | null;
  /** Look at the target now. */
  observe(): void;
  /** Look, then say whether a stop condition holds: the engagement's `satisfied`. */
  satisfied(): boolean;
}

/** A deadline of `ticks` of world age, with the real-time backstop of a server-paced limit. */
function worldTickDeadline(bot: Bot, ticks: number): ServerTickDeadline {
  // The age read now may be up to a packet old: the "packet" origin counts from the next packet, so it ends no earlier than `ticks`.
  return serverTickDeadline(() => bot.time?.age, ticks, monotonicNow(), { origin: "packet", wallMs: serverPacedWallMs(ticks), stoppedMs: null });
}

/** A target this close to where it stood at the last push has not got away: three times the 1.99 blocks a stone-sword hit moved a player (contract check `player-hits-seen`). */
const PUSH_BLOCKS = 6;
/** World ticks the fight has to walk back up after a push: live bare-handed hits came up to 37 ticks apart; an axe's cooldown is 20 longer; times 1.75. */
const WALK_UP_TICKS = 100;

/**
 * Whether a gap to the target is the fight's own rather than the target getting away: it is in reach, or it is still by
 * where it stood at the last push (the fight's start, a hit either way) and the walk-up time runs
 * (live 2026-12-08: 4 of 4 fights ended on `target_farther_than` after 0 to 3 swings, the player standing).
 */
function watchPushes(bot: Bot, targetId: number): { begin(): void; ownGap(): boolean } {
  let push: { readonly from: Vec3; readonly walkUp: ServerTickDeadline } | null = null;
  return {
    begin() {
      const from = bot.entities[targetId]?.position.clone();
      push = from ? { from, walkUp: worldTickDeadline(bot, WALK_UP_TICKS) } : null;
    },
    ownGap() {
      const seen = bot.entities[targetId];
      if (seen === undefined) return false;
      if (canMeleeTarget(bot, seen)) return true;
      return push !== null && seen.position.distanceTo(push.from) <= PUSH_BLOCKS && !push.walkUp.passed(monotonicNow());
    },
  };
}

/** Count the hits each side lands on the other from the bot's own `damage_event`s, and hold the request's stop conditions. */
export function watchFight(bot: Bot, target: Entity, stopWhen: StopWhen): FightWatch {
  const deadline = stopWhen.game_seconds === undefined ? null : worldTickDeadline(bot, stopWhen.game_seconds * TICKS_PER_SECOND);
  const pushes = watchPushes(bot, target.id);
  pushes.begin();
  let hitsLanded = 0;
  let hitsTaken = 0;
  let targetDistance: number | null = null;
  let targetHealth: number | null = null;
  let met: { readonly field: StopWhenField; readonly value: number } | null = null;
  const onDamage = (packet: VictimAndCause) => {
    const cause = damageSourceEntity(bot, packet.sourceCauseId ?? 0)?.id;
    if (packet.entityId === target.id && cause === bot.entity.id) hitsLanded += 1;
    else if (packet.entityId === bot.entity.id && cause === target.id) hitsTaken += 1;
    else return;
    // A hit between the two pushes one of them. The target's damage_event comes before its push moves it (the full 1.99 blocks is
    // read from where it stood then, scenario `fight-hits-through-knockback`); for the bot's own push this is unverified.
    pushes.begin();
  };
  bot._client.on("damage_event", onDamage);
  const observe = () => {
    const seen = bot.entities[target.id];
    const loaded = seen?.isValid === true && seen.username === target.username;
    targetDistance = loaded ? seen.position.distanceTo(bot.entity.position) : null;
    if (loaded) targetHealth = entityHealth(bot, seen) ?? targetHealth;
  };
  /** Each `stop_when` field with the question it asks now and its number, in the order the first to hold is named. */
  const conditions = (): readonly { readonly field: StopWhenField; readonly value: number; readonly holds: boolean }[] => [
    { field: "target_farther_than", value: targetDistance ?? 0,
      holds: stopWhen.target_farther_than !== undefined && targetDistance !== null && targetDistance > stopWhen.target_farther_than && !pushes.ownGap() },
    { field: "my_health_at_most", value: bot.health, holds: stopWhen.my_health_at_most !== undefined && bot.health <= stopWhen.my_health_at_most },
    { field: "target_health_at_most", value: targetHealth ?? 0,
      holds: stopWhen.target_health_at_most !== undefined && targetHealth !== null && targetHealth <= stopWhen.target_health_at_most },
    { field: "hits_landed", value: hitsLanded, holds: stopWhen.hits_landed !== undefined && hitsLanded >= stopWhen.hits_landed },
    { field: "game_seconds", value: stopWhen.game_seconds ?? 0, holds: deadline !== null && deadline.passed(monotonicNow()) },
  ];
  return {
    get hitsLanded() { return hitsLanded; },
    get hitsTaken() { return hitsTaken; },
    get targetDistance() { return targetDistance; },
    get targetHealth() { return targetHealth; },
    get met() { return met?.field ?? null; },
    get metValue() { return met?.value ?? null; },
    observe,
    satisfied() {
      if (met !== null) return true;
      observe();
      met = conditions().find(({ holds }) => holds) ?? null;
      return met !== null;
    },
    [Symbol.dispose]: () => void bot._client.removeListener("damage_event", onDamage),
  };
}
