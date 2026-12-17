/** The logical request's active water-pursuit allowance, separate from physical body ownership. */
import type { Bot } from "mineflayer";
import { monotonicNow } from "../../../utils/monotonic-clock.js";
import { AGE_PACKET_TICKS, DEFAULT_POLL_MS, serverPacedWallMs } from "../../../world/world-age.js";
import { liveBlockReader } from "../../mineflayer/world.js";
import { cellHoldsWater } from "../../world/deep-water.js";

export interface WaterPursuitOptions {
  readonly limit: () => number;
  readonly requestedGain: () => number;
  readonly signal: AbortSignal;
}

export interface WaterPursuitLeg extends Disposable {
  readonly signal: AbortSignal;
  /** True once `observe` aborted this leg because the allowance expired; read before the leg is disposed. */
  readonly expired: boolean;
  reason(): string;
  observeActivity(read: () => boolean): () => void;
  confirmedDamage(): void;
}

interface ActiveLeg {
  readonly targetId: number;
  readonly kind: "route" | "fight";
  readonly controller: AbortController;
  activity: (() => boolean) | null;
  expired: boolean;
}

/** Observed complete packet intervals and active wall time, retained across real pauses. */
class ActiveWaterTime {
  ticks = 0;
  ms = 0;
  private active = false;
  private age: number | null = null;
  private at = monotonicNow();
  private pausedAt = this.at;
  private pausedAge: number | null = null;

  /** Exclude packet intervals crossing a pause, but preserve instantaneous water-to-water leg changes. */
  observe(active: boolean, age: number | null): void {
    const now = monotonicNow();
    if (this.active) this.ms += now - this.at;
    if (active && this.active && age !== null && this.age !== null && age > this.age) {
      this.ticks += age - this.age;
      this.age = age;
    }
    if (active && !this.active && (now !== this.pausedAt || age !== this.pausedAge || this.age === null)) {
      this.age = age === null ? null : age + AGE_PACKET_TICKS;
    }
    if (!active && this.active) [this.pausedAt, this.pausedAge] = [now, age];
    this.active = active;
    this.at = now;
  }

  /** Real productive progress starts a fresh packet-origin interval even while water charging is paused. */
  refresh(age: number | null): void {
    this.ticks = 0;
    this.ms = 0;
    this.at = monotonicNow();
    this.age = age === null ? null : age + AGE_PACKET_TICKS;
    this.pausedAt = this.at;
    this.pausedAge = age;
  }
}

/** A request retains this object across target changes and resumable runs. */
export class WaterPursuitAllowance implements Disposable {
  private readonly time = new ActiveWaterTime();
  private readonly readBlock;
  private readonly timer: ReturnType<typeof setInterval> | undefined;
  private leg: ActiveLeg | null = null;
  private highGain = 0;
  private expiry: string | null = null;
  private lastWater = "";
  private lastStop = "";
  private disposed = false;

  constructor(private readonly bot: Bot, private readonly options: WaterPursuitOptions) {
    this.readBlock = liveBlockReader(bot);
    if (options.signal.aborted) { this.disposed = true; return; }
    bot.on("time", this.observe);
    bot.on("entityMoved", this.observe);
    bot.on("blockUpdate", this.observe);
    options.signal.addEventListener("abort", this.dispose, { once: true });
    this.timer = setInterval(this.observe, DEFAULT_POLL_MS);
    this.observe();
  }

  /** Select a fresh route/soft-combat stop; replacing a leg never resets the request's accumulated work. */
  start(targetId: number, kind: "route" | "fight"): WaterPursuitLeg {
    this.observe();
    const leg: ActiveLeg = { targetId, kind, controller: new AbortController(), activity: null, expired: false };
    if (!this.disposed) this.leg = leg;
    this.observe();
    return {
      signal: leg.controller.signal,
      get expired() { return leg.expired; },
      reason: () => this.reason(),
      observeActivity: (read) => this.registerActivity(leg, read),
      confirmedDamage: () => this.confirmDamage(leg),
      [Symbol.dispose]: () => { if (this.leg === leg) this.pause(); },
    };
  }

  /** Stop charging at a run, pickup, observation or handoff boundary, retaining already-spent work. */
  pause(): void {
    this.observe();
    this.leg = null;
    this.observe();
  }

  /** Keep an ordinary route/fight failure as context for the request's water exclusion. */
  recordStop(reason: string): void { this.lastStop = reason; }

  /** Current loaded feet determine water eligibility; a historical wet id is never a blacklist. */
  isWater(targetId: number): boolean {
    const target = this.bot.entities[targetId];
    if (!target) return false;
    const feet = target.position.floored();
    const cell = this.readBlock(feet.x, feet.y, feet.z);
    return cell.kind === "loaded" && cellHoldsWater(cell);
  }

  /** Latches exhaustion for the request; progress after this point cannot reopen water targets. */
  exhausted(): boolean { this.observe(); return this.expiry !== null; }

  /** Explain the actual limit and last water sighting even for a resumed process with no local failure. */
  reason(): string {
    this.observe();
    return this.expiry === null ? "" : this.reasonWithoutObservation();
  }

  [Symbol.dispose](): void { this.dispose(); }

  /** A combat activity reader is scoped to its exact physical engagement, so stale removal cannot pause another. */
  private registerActivity(leg: ActiveLeg, read: () => boolean): () => void {
    this.observe();
    if (this.leg !== leg || this.disposed) return () => {};
    leg.activity = read;
    this.observe();
    return () => {
      if (this.leg !== leg || leg.activity !== read) return;
      this.observe();
      leg.activity = null;
      this.observe();
    };
  }

  /** The existing combat receipt observer calls only for attributed selected-quarry damage, never a swing. */
  private confirmDamage(leg: ActiveLeg): void {
    if (this.disposed || this.expiry !== null || this.leg !== leg || leg.kind !== "fight" || leg.activity === null) return;
    this.time.refresh(this.bot.time.age ?? null);
    this.observe();
  }

  /** Watch independently of physics and time packets; keep watching after exhaustion for wet fallback transitions. */
  private readonly observe = (): void => {
    if (this.disposed || this.options.signal.aborted) return;
    const age = this.bot.time.age ?? null;
    const gain = this.options.requestedGain();
    if (gain > this.highGain) {
      this.highGain = gain;
      if (this.expiry === null) this.time.refresh(age);
    }
    const leg = this.leg;
    const wet = leg !== null && this.isWater(leg.targetId);
    if (wet) this.rememberWater(leg.targetId);
    const active = leg !== null && wet && (leg.kind === "route" || leg.activity?.() === true);
    this.time.observe(active, age);
    const limit = this.options.limit();
    if (this.expiry === null && (this.time.ticks >= limit || this.time.ms >= serverPacedWallMs(limit))) {
      this.expiry = `Water pursuit made no confirmed quarry damage or requested net inventory gain within ${limit} active server ticks or ${serverPacedWallMs(limit) / 1_000} s of active wall time; targets in water are excluded for this request`;
    }
    if (this.expiry !== null && wet) {
      leg.expired = true;
      leg.controller.abort(this.reasonWithoutObservation());
    }
  };

  private rememberWater(targetId: number): void {
    const target = this.bot.entities[targetId]!;
    const { x, y, z } = target.position;
    const distance = this.bot.entity.position.distanceTo(target.position).toFixed(1);
    this.lastWater = `the target was last observed at ${x.toFixed(1)},${y.toFixed(1)},${z.toFixed(1)}, ${distance} blocks away`;
  }

  private reasonWithoutObservation(): string {
    return [this.expiry, this.lastStop, this.lastWater].filter(Boolean).join("; ");
  }

  private readonly dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    this.leg = null;
    clearInterval(this.timer);
    this.bot.off("time", this.observe);
    this.bot.off("entityMoved", this.observe);
    this.bot.off("blockUpdate", this.observe);
    this.options.signal.removeEventListener("abort", this.dispose);
  };
}
