/** Records cave transitions for one runtime's lifetime. */
import type { Bot } from "mineflayer";
import { guardObservedWrite, recordEvent, type SqlBotData } from "../bot-data/index.js";
import { caveReader, type CaveReader } from "../world/cave.js";

const CAVE_SAMPLE_MS = 5_000; // owner 2026-11-08

interface CaveObservation {
  readonly inCave: boolean;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly dimension: string;
}

/** Own only the sampler and life/arrival subscriptions, leaving shared column revisions alive. */
class CaveWatch {
  readonly #guard = guardObservedWrite("cave-watch");
  readonly #removers: (() => void)[] = [];
  #reader: CaveReader;
  #last: CaveObservation | null = null;
  #dead = false;
  #awaitingArrival = false;
  #stopped = false;

  constructor(private readonly bot: Bot, private readonly data: SqlBotData) {
    this.#reader = caveReader(bot);
    this.#dead = bot.health <= 0;
    for (const [event, callback] of [
      ["death", () => this.onDeath()],
      ["spawn", () => { this.#dead = false; this.sample(); }],
      ["respawn", () => this.onRespawn()],
      ["forcedMove", () => { this.#awaitingArrival = false; this.sample(); }],
    ] as const) {
      const listener = () => { if (!this.#stopped) this.safely(callback); };
      bot.on(event, listener);
      this.#removers.push(() => { bot.off(event, listener); });
    }
    const timer = setInterval(() => this.safely(() => this.sample()), CAVE_SAMPLE_MS);
    this.#removers.push(() => clearInterval(timer));
    this.safely(() => this.sample());
  }

  /** Catch read/listener failures without resetting the write guard on a sample that writes nothing. */
  private safely(callback: () => void): void {
    try { callback(); } catch (error) { this.#guard(() => { throw error; }); }
  }

  /** Advance observed state even when its write is lost; unknown never changes a stay. */
  private sample(): void {
    if (this.#stopped || this.#dead || this.#awaitingArrival) return;
    const position = this.bot.entity.position.floored();
    this.#reader.beginScan();
    const inCave = this.#reader.inCave(position);
    if (inCave === null) return;
    const previous = this.#last;
    const observed = { inCave, position: { x: position.x, y: position.y, z: position.z }, dimension: this.bot.game.dimension };
    this.#last = observed;
    if (previous?.inCave !== inCave) this.write(observed);
  }

  /** Persist the snapshot, including the old dimension when a stay closes during transfer. */
  private write(observed: CaveObservation): void {
    this.#guard(() => recordEvent(this.data, this.bot.username, {
      type: observed.inCave ? "cave_entered" : "cave_left",
      observedAt: new Date().toISOString(),
      summary: `${this.bot.username} ${observed.inCave ? "entered" : "left"} a cave.`,
      payload: { position: observed.position, dimension: observed.dimension },
    }));
  }

  /** Finish a known stay at its last observed feet, before any new life or dimension is read. */
  private closeStay(): void {
    const previous = this.#last;
    this.#last = null;
    if (previous?.inCave) this.write({ ...previous, inCave: false });
  }

  /** A position packet cannot reopen a dead bot's stay before its spawn event. */
  private onDeath(): void {
    this.#dead = true;
    this.closeStay();
  }

  /** Respawn changes the dimension before forcedMove supplies the destination feet. */
  private onRespawn(): void {
    this.#awaitingArrival = true;
    this.closeStay();
    this.#reader = caveReader(this.bot);
  }

  /** Stop before closing or detaching; finish all removers even if one fails. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    const errors: unknown[] = [];
    try {
      this.closeStay();
    } finally {
      for (const remove of this.#removers.splice(0)) {
        try { remove(); } catch (error) { errors.push(error); }
      }
    }
    if (errors.length > 0) throw errors[0];
  }
}

/** Observe cave transitions until the runtime closes, closing any known stay before DB disposal. */
export function watchCaves(bot: Bot, data: SqlBotData): { stop(): void } {
  return new CaveWatch(bot, data);
}
