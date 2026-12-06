// What one `fight_player` request watches: the hits each side lands (the server's damage events) and the stop conditions it was given.
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { StopWhenField } from "../../bot-data/fight-vocabulary.js";
import { damageSourceEntity, type VictimAndCause } from "../../runtime/damage-source.js";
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
  /** Look at the target now. */
  observe(): void;
  /** Look, then say whether a stop condition holds: the engagement's `satisfied`. */
  satisfied(): boolean;
}

/** The deadline of `game_seconds`: world age, with the real-time backstop of a server-paced limit. */
function gameSecondsDeadline(bot: Bot, seconds: number): ServerTickDeadline {
  const ticks = seconds * TICKS_PER_SECOND;
  // The age read now may be up to a packet old: the "packet" origin counts from the next packet, so it ends no earlier than `ticks`.
  return serverTickDeadline(() => bot.time?.age, ticks, monotonicNow(), { origin: "packet", wallMs: serverPacedWallMs(ticks), stoppedMs: null });
}

/** Count the hits each side lands on the other from the bot's own `damage_event`s, and hold the request's stop conditions. */
export function watchFight(bot: Bot, target: Entity, stopWhen: StopWhen): FightWatch {
  const deadline = stopWhen.game_seconds === undefined ? null : gameSecondsDeadline(bot, stopWhen.game_seconds);
  let hitsLanded = 0;
  let hitsTaken = 0;
  let targetDistance: number | null = null;
  let targetHealth: number | null = null;
  let met: StopWhenField | null = null;
  const onDamage = (packet: VictimAndCause) => {
    const cause = damageSourceEntity(bot, packet.sourceCauseId ?? 0)?.id;
    if (packet.entityId === target.id && cause === bot.entity.id) hitsLanded += 1;
    else if (packet.entityId === bot.entity.id && cause === target.id) hitsTaken += 1;
  };
  bot._client.on("damage_event", onDamage);
  const observe = () => {
    const seen = bot.entities[target.id];
    const loaded = seen?.isValid === true && seen.username === target.username;
    targetDistance = loaded ? seen.position.distanceTo(bot.entity.position) : null;
    if (loaded) targetHealth = entityHealth(bot, seen) ?? targetHealth;
  };
  /** Each `stop_when` field with the question it asks now, in the order the first to hold is named. */
  const conditions = (): readonly (readonly [StopWhenField, boolean])[] => [
    ["target_farther_than", stopWhen.target_farther_than !== undefined && targetDistance !== null && targetDistance > stopWhen.target_farther_than],
    ["my_health_at_most", stopWhen.my_health_at_most !== undefined && bot.health <= stopWhen.my_health_at_most],
    ["target_health_at_most", stopWhen.target_health_at_most !== undefined && targetHealth !== null && targetHealth <= stopWhen.target_health_at_most],
    ["hits_landed", stopWhen.hits_landed !== undefined && hitsLanded >= stopWhen.hits_landed],
    ["game_seconds", deadline !== null && deadline.passed(monotonicNow())],
  ];
  return {
    get hitsLanded() { return hitsLanded; },
    get hitsTaken() { return hitsTaken; },
    get targetDistance() { return targetDistance; },
    get targetHealth() { return targetHealth; },
    get met() { return met; },
    observe,
    satisfied() {
      if (met !== null) return true;
      observe();
      met = conditions().find(([, holds]) => holds)?.[0] ?? null;
      return met !== null;
    },
    [Symbol.dispose]: () => void bot._client.removeListener("damage_event", onDamage),
  };
}
