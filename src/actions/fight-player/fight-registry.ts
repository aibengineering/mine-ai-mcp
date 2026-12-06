// What the runtime remembers of its fights with players: who is being fought (to call it off) and who could not be hurt (to refuse a repeat).
import type { Bot, BotEvents } from "mineflayer";
import { damageSourceEntity, type VictimAndCause } from "../../runtime/damage-source.js";

/** What an end `no_damage` found: swings that were in reach and the game ticks the fight lasted. */
export interface NoDamageCounts {
  readonly swings: number;
  readonly ticks: number;
}

/** The reason a call-off aborts a fight's signal with. */
export const CALLED_OFF = "called_off";

/**
 * One per runtime. A fight is an entry by username while `fight_player` runs, so `call_off_fight` can end it. A
 * `no_damage` end is recorded per target entity id (spec D5: nothing else records it) with its way back: a hit by a
 * player seen on that entity (damage is possible after all) or the entity leaving or dying clears it; a new runtime
 * has a new registry. The two listeners exist only while a record does, so an idle registry listens to nothing.
 */
export class FightRegistry {
  readonly #fights = new Map<string, AbortController>();
  readonly #noDamage = new Map<number, NoDamageCounts>();
  #stopListening: (() => void) | null = null;

  constructor(private readonly bot: Bot) {}

  /** A fight with `username` begins: the signal that its call-off aborts. */
  start(username: string): AbortSignal {
    const controller = new AbortController();
    this.#fights.set(username, controller);
    return controller.signal;
  }

  end(username: string): void {
    this.#fights.delete(username);
  }

  /** End the fight with `username` as called off; false when none runs. */
  callOff(username: string): boolean {
    const fight = this.#fights.get(username);
    fight?.abort(CALLED_OFF);
    return fight !== undefined;
  }

  /** Fights that have started and not ended. */
  size(): number {
    return this.#fights.size;
  }

  recordNoDamage(entityId: number, counts: NoDamageCounts): void {
    this.#noDamage.set(entityId, counts);
    this.#stopListening ??= this.#listenForWayBack();
  }

  /** The earlier `no_damage` end on this entity, null when none stands. */
  noDamage(entityId: number): NoDamageCounts | null {
    return this.#noDamage.get(entityId) ?? null;
  }

  clearNoDamage(entityId: number): void {
    this.#noDamage.delete(entityId);
    if (this.#noDamage.size > 0) return;
    this.#stopListening?.();
    this.#stopListening = null;
  }

  /** The way back of a `no_damage` record: a player's hit on that entity, or that entity leaving. */
  #listenForWayBack(): () => void {
    const { bot } = this;
    const onDamage = (packet: VictimAndCause) => {
      if (packet.entityId === undefined || !this.#noDamage.has(packet.entityId)) return;
      const cause = damageSourceEntity(bot, packet.sourceCauseId ?? 0)?.entity;
      // The bot's own swing is the fight that found no damage; only another player's proves players can be hurt.
      if (cause?.type === "player" && cause.id !== bot.entity.id) this.clearNoDamage(packet.entityId);
    };
    const onGone: BotEvents["entityGone"] = (entity) => this.clearNoDamage(entity.id);
    bot._client.on("damage_event", onDamage);
    bot.on("entityGone", onGone);
    return () => {
      bot._client.removeListener("damage_event", onDamage);
      bot.off("entityGone", onGone);
    };
  }
}
