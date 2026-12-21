// Snapshot-only night, respawn and low-health events, independent of the agent loop.
import type { LastDeath } from "../last-death.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { pileToRecover } from "../../../src/bot-data/death-loss.ts";
import { homePlace, oneLine } from "../condition.ts";
import type { KnownPlace } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { Persona } from "../persona.ts";
import { personaSkills } from "../persona.ts";
import { hasBed } from "./bed-availability.ts";
import { cut } from "../prompt-budget.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { deathPlaces, DEATH_PLACE_RADIUS, RECENT_DEATH_TICKS, type DeathPlace } from "../death-places.ts";
import { segmentDistance } from "../death-danger.ts";
import { distanceBetween } from "../skills/positions.ts";

// Game knowledge, unverified here (backlog P4-18): sunset to first surface monster spawns in clear weather.
export const DUSK_FROM_TICK = 12_000;
export const DUSK_TO_TICK = 13_188;
export const DUSK_SPREAD_MS = 59_400;
export const SITUATION_POLL_MS = 10_000;
export const COVER_REFRESH_MS = 30_000;
export const LOW_HEALTH_STEP = 4;
export const HEART = 2;
/** Runtime default: src/survival/policy/combat/contract.ts:86. */
export const DEFAULT_CRITICAL_HEALTH = 8;
export const TICKS_PER_MINUTE = 1200;
// Copies of src/world/daylight.ts:11-12; the brain imports no runtime code.
export const BEDTIME_START_TICK = 12_542;
export const BEDTIME_END_TICK = 23_458;

export type SituationKind = "night" | "bedtime" | "respawn" | "low_health" | "hit";
/** One hit taken from a player (spec D7): who, how, the hostiles beside the bot, the attacker's relation line. */
export interface HitFact {
  readonly attacker: string;
  readonly direct: string | null;
  /** The damage type; null on an older runtime's row, shown as "unknown". */
  readonly kind: string | null;
  readonly near: readonly string[];
  /** The attacker's relation line as the relations write it; null without relations. */
  readonly relation: string | null;
}
export interface SituationInfo {
  readonly kind: SituationKind;
  readonly cause: string;
  readonly raisedAt: number;
  readonly death?: LastDeath;
  /** A respawn's arrival as it was at the raise: where and how the bot came back (kept when the cause is read again). */
  readonly arrival?: RespawnArrival;
  readonly health?: number;
  /** Set for a `hit` only. */
  readonly hit?: HitFact;
}
export interface RespawnArrival {
  readonly respawn: BotSnapshot["respawn"];
  readonly position: Position;
}
export interface SituationHost {
  readonly persona: Persona;
  readonly random: () => number;
  status(): Promise<BotSnapshot>;
  /** Known places for the respawn route description. */
  places?(): readonly KnownPlace[];
  underCover(at: Position): Promise<boolean>;
  busy(): readonly SituationKind[];
  answeringNight(): "night" | "for now" | null;
  /** Whether a `sleep` step is running; absent when the host runs no steps. */
  sleepRunning?(): boolean;
  /** The kinds whose question is queued or being asked, and the kind of the choice that waits to start; absent when the host queues nothing. */
  deciding?(): readonly SituationKind[];
  raise(info: SituationInfo, snapshot: BotSnapshot): void;
  end(kind: SituationKind, detail: string, snapshot: BotSnapshot): void;
  /** Each drained observation, fallback polls included, after its events are decided (the open-sky report follows the night). */
  observed?(snapshot: BotSnapshot): void;
}

/** One test of this bot's night, including its early dusk point. */
export function nightFor(timeOfDay: number, duskPoint: number): boolean {
  return duskPoint <= timeOfDay && timeOfDay <= BEDTIME_END_TICK;
}

/** Real minutes at 20 TPS, left unrounded until shown to the model. */
export function minutesToDay(timeOfDay: number): number {
  return (BEDTIME_END_TICK + 1 - timeOfDay) / TICKS_PER_MINUTE;
}

/** A missing clock or null phase gives no overworld night facts. */
export function inOverworld(snapshot: BotSnapshot): boolean {
  return snapshot.clock?.phase != null;
}

/** The bedtime window uses the actual clock, independently of the dusk draw. */
export function bedtimeActive(snapshot: BotSnapshot): boolean {
  const time = snapshot.clock?.timeOfDay;
  return inOverworld(snapshot) && sameDimension(snapshot.dimension, "overworld") && time !== undefined && time >= BEDTIME_START_TICK && time <= BEDTIME_END_TICK;
}

/**
 * Missing eligibility does not consume this night's offer. A running `sleep` step is offered nothing: it is the night's
 * choice already, and its bed shelter waits for bedtime itself (spec 2026-12-07-l4b-shelter-bed D5).
 */
export function bedtimeEligible(snapshot: BotSnapshot, persona: Persona, sleepRunning: boolean): boolean {
  return !sleepRunning && bedtimeActive(snapshot) && snapshot.health > 0 && snapshot.clock?.sleeping !== true && hasBed(snapshot) && personaSkills(persona).includes("sleep");
}

/** The time-to-day fact belongs to the snapshot the model will actually read. */
export function bedtimeCause(snapshot: BotSnapshot): string {
  return `Beds work now (day comes in ${minutesToDay(snapshot.clock!.timeOfDay!).toFixed(1)} min)`;
}

/** Unknown footing cannot authorize stopping a step at a safe place. */
export function restsOnLand(snapshot: BotSnapshot): boolean {
  return snapshot.vehicle == null && snapshot.footing?.onGround === true && !snapshot.footing.inWater && snapshot.footing.inLava !== true;
}

/** The persona overrides the runtime's effective setting, then its default. */
export function lowHealthAt(snapshot: BotSnapshot, persona: Persona): number {
  return persona.settings.lowHealthAt ?? snapshot.policy?.criticalHealth ?? DEFAULT_CRITICAL_HEALTH;
}

interface Observation {
  readonly snapshot: BotSnapshot;
  readonly generation: number;
}
interface CoverKey {
  readonly position: Position;
  readonly dimension: string;
  readonly night: number;
}
interface CoveredCell {
  readonly key: CoverKey;
  readonly readAt: number;
}

/** Cover belongs to a block cell, dimension and night, never just the latest bot position. */
function coverKey(snapshot: BotSnapshot, night: number): CoverKey {
  const { x, y, z } = snapshot.position;
  return { position: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }, dimension: snapshot.dimension, night };
}

/** Dimension aliases refer to the same cell. */
function sameCoverKey(a: CoverKey, b: CoverKey): boolean {
  return a.night === b.night && sameDimension(a.dimension, b.dimension) &&
    a.position.x === b.position.x && a.position.y === b.position.y && a.position.z === b.position.z;
}

/** Cause coordinates follow the runtime's block convention, including negative positions. */
export function coordinates(at: Position): string {
  return `${Math.floor(at.x)} ${Math.floor(at.y)} ${Math.floor(at.z)}`;
}

/**
 * Server text cannot create a second prompt line; the same bounds as condition.ts apply (spec D5). The respawn's kind and
 * place are the arrival's (the raise-time ones, so a later read keeps them); the routes start from the snapshot's position.
 */
export function deathCause(death: LastDeath, snapshot: BotSnapshot, night: boolean, homes: readonly KnownPlace[], arrival: RespawnArrival = { respawn: snapshot.respawn, position: snapshot.position }): string {
  const cause = death.cause === null || oneLine(death.cause) === "" ? "" : JSON.stringify(cut(oneLine(death.cause), 120));
  const prefix = night ? `It is night (day comes in ${minutesToDay(snapshot.clock!.timeOfDay!).toFixed(1)} min). ` : "";
  const age = death.worldTicksAgo === null ? `${Number(death.minutesAgo.toFixed(1))} min` : `${(death.worldTicksAgo / TICKS_PER_MINUTE).toFixed(1)} game min`;
  const kind = arrival.respawn?.kind === "bed" ? "your bed " : arrival.respawn?.kind === "last_wake" ? "where you last woke " : arrival.respawn?.kind === "world_spawn" ? "the world spawn " : "";
  const places = deathPlaces(snapshot);
  const place = places.find((entry) => sameDimension(death.dimension, snapshot.dimension) && distanceBetween(entry.at, death.position) <= DEATH_PLACE_RADIUS);
  const ages = (snapshot.recentDeaths ?? []).filter((entry) => place !== undefined && sameDimension(entry.dimension, death.dimension) && distanceBetween(entry.position, place.at) <= DEATH_PLACE_RADIUS && entry.worldTicksAgo !== null && entry.worldTicksAgo <= RECENT_DEATH_TICKS).map((entry) => entry.worldTicksAgo!);
  const repeat = death.worldTicksAgo !== null && place !== undefined && place.count > 1 && ages.length > 0 ? `. You died at that place ${place.count} times in the last ${(Math.max(...ages) / TICKS_PER_MINUTE).toFixed(1)} game minutes` : "";
  const home = sameDimension(snapshot.dimension, "overworld") ? homePlace(homes, snapshot) : null;
  const homeRoute = home === null ? "" : routeSentence(snapshot.position, home.door, places, place, "home");
  const pile = pileToRecover<LastDeath>(death, snapshot.recentDeaths ?? [], snapshot.inventory, snapshot.position, snapshot.dimension).pile;
  const pileRoute = pileRouteSentence(snapshot, death, pile, places, place);
  return cut(`${prefix}You died ${age} ago at ${coordinates(death.position)}${cause === "" ? "" : ` (${cause})`} and respawned at ${kind}${coordinates(arrival.position)}${repeat}${homeRoute}${pileRoute}`, 480);
}

/** Describe one straight way without implying that navigation will follow it. */
function routeSentence(start: Position, end: Position, places: readonly DeathPlace[], deathPlace: DeathPlace | undefined, target: "home" | "things"): string {
  const candidates = places.map((place) => ({ place, distance: segmentDistance(start, end, place.at) })).filter(({ distance }) => distance <= DEATH_PLACE_RADIUS);
  const other = target === "things" ? candidates.filter(({ place }) => place !== deathPlace) : candidates;
  const nearest = other.sort((a, b) => a.distance - b.distance)[0];
  if (nearest !== undefined) return `. The straight way to your ${target} passes ${Math.round(nearest.distance)} blocks from ${nearest.place === deathPlace ? "it" : "a place you died lately"}`;
  return "";
}

/**
 * The sentence on the pile a trip reaches (spec D3): none without a pile; the last death's pile as before (its place
 * named when the death's place is known); an earlier pile named by its position.
 */
function pileRouteSentence(snapshot: BotSnapshot, death: LastDeath, pile: LastDeath | null, places: readonly DeathPlace[], deathPlace: DeathPlace | undefined): string {
  if (pile === null) return "";
  if (pile === death) {
    if (!sameDimension(death.dimension, snapshot.dimension)) return "";
    return routeSentence(snapshot.position, death.position, places, deathPlace, "things") || (deathPlace !== undefined ? ". Your things lie at that place" : "");
  }
  const near = places.find((entry) => distanceBetween(entry.at, pile.position) <= DEATH_PLACE_RADIUS);
  return routeSentence(snapshot.position, pile.position, places, near, "things") || `. Your things from an earlier death lie at ${coordinates(pile.position)}`;
}

/** Serial snapshot processing keeps only the newest waiting sample and never acts on stale cover or poll answers. */
export class SituationWatch {
  #snapshot: BotSnapshot | null = null;
  #latest: Observation | null = null;
  #observing: Promise<void> | null = null;
  #polling = false;
  #lastObservedAt = -Infinity;
  #observations = 0;
  #generation = 0;
  #duskPoint: number | null = null;
  #newNight = true;
  #nightKey = 0;
  #handled = false;
  #bedtimeHandled = false;
  /** Night questions due while the other one is decided: not consumed, asked once it is chosen (plan 2026-12-13-l6fix-nightfall T1). */
  readonly #held = new Set<"night" | "bedtime">();
  #readyAt = 0;
  #cover: CoveredCell | null = null;
  #exitNights = new Map<string, number | null>();
  #deathBaseline: string | null | undefined;
  #deathInitialized = false;
  #pendingDeath: { readonly id: string; readonly atNight: boolean } | null = null;
  #deaths = { total: 0, atNight: 0 };
  #lastAsk: number | null = null;
  #rearmed = false;
  #previousHealth: number | null = null;

  constructor(readonly host: SituationHost) {}

  /** Every supplied snapshot postpones the fallback poll, including samples waiting behind cover I/O. */
  observe(snapshot: BotSnapshot): Promise<void> {
    this.#lastObservedAt = monotonicNow();
    this.#observations++;
    this.observeBedtime(snapshot);
    this.#latest = { snapshot, generation: this.#generation };
    if (this.#observing !== null) return this.#observing;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const observing = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    this.#observing = observing;
    void this.drain().then(resolve, reject);
    return observing;
  }

  /** A held status call neither blocks new observations nor allows another poll. */
  async poll(): Promise<void> {
    if (this.#polling || monotonicNow() - this.#lastObservedAt < SITUATION_POLL_MS) return;
    this.#polling = true;
    const generation = this.#generation;
    const observations = this.#observations;
    try {
      const snapshot = await this.host.status();
      if (generation === this.#generation && observations === this.#observations) await this.observe(snapshot);
    } finally {
      this.#polling = false;
    }
  }

  /** Stops invalidate I/O, while retaining the handled night until an observed day. */
  invalidate(): void { this.#generation++; this.#latest = null; this.consumeHeld(); }

  /** A stop or a death ends the decision that held a question: it is consumed, as a raised one would have been. */
  private consumeHeld(): void {
    if (this.#held.has("bedtime")) this.#bedtimeHandled = true;
    if (this.#held.has("night")) this.#handled = true;
    this.#held.clear();
  }
  nightActive(): boolean {
    const snapshot = this.#snapshot;
    return snapshot !== null && inOverworld(snapshot) && this.#duskPoint !== null && snapshot.clock?.timeOfDay !== undefined && nightFor(snapshot.clock.timeOfDay, this.#duskPoint);
  }
  nightHandled(): boolean { return this.#handled; }
  nightKey(): number { return this.#nightKey; }
  minutesToDay(): number | null {
    const time = this.timeOfDay();
    return this.nightActive() && time !== null ? minutesToDay(time) : null;
  }
  timeOfDay(): number | null { return this.#snapshot?.clock?.timeOfDay ?? null; }
  deaths(): { readonly total: number; readonly atNight: number } { return { ...this.#deaths }; }

  /** Bedtime must be observed even while an earlier dusk cover read is held. */
  private observeBedtime(snapshot: BotSnapshot): void {
    const time = snapshot.clock?.timeOfDay;
    if (inOverworld(snapshot) && time !== undefined && time < DUSK_FROM_TICK) { this.#bedtimeHandled = false; this.#held.clear(); }
    if ((!inOverworld(snapshot) || !sameDimension(snapshot.dimension, "overworld") || (time !== undefined && (time < DUSK_FROM_TICK || time > BEDTIME_END_TICK))) && this.host.busy().includes("bedtime")) this.host.end("bedtime", inOverworld(snapshot) ? "day came" : "left the overworld", snapshot);
    if (this.#bedtimeHandled) return;
    // A death that raises the respawn consumes the held offer; this runs before `observeDeath`, and the host has dropped the old life's decisions already.
    if (this.#held.has("bedtime") && this.newDeath(snapshot) !== null && snapshot.health > 0) { this.consumeHeld(); return; }
    // A hold ends with its holder: once no night is being decided, a later stop or death has nothing to consume.
    // Not on a dead snapshot: the host dropped the decisions at health 0, and the respawn snapshot's death check still has to find the hold.
    const nightDecided = this.host.deciding?.().includes("night") === true;
    if (!nightDecided && snapshot.health > 0) this.#held.delete("bedtime");
    if (!bedtimeEligible(snapshot, this.host.persona, this.host.sleepRunning?.() === true)) return;
    if (nightDecided) { this.#held.add("bedtime"); return; }
    this.#held.delete("bedtime");
    this.#bedtimeHandled = true;
    this.host.raise({ kind: "bedtime", cause: bedtimeCause(snapshot), raisedAt: monotonicNow() }, snapshot);
  }

  /** Each pass handles synchronous life events before awaiting the one external cover read. */
  private async drain(): Promise<void> {
    try {
      while (this.#latest !== null) {
        const observation = this.#latest;
        this.#latest = null;
        if (observation.generation !== this.#generation) continue;
        const wasNight = this.nightActive();
        this.#snapshot = observation.snapshot;
        this.updateNight(observation.snapshot);
        const respawned = this.observeDeath(observation.snapshot, wasNight);
        this.observeHealth(observation.snapshot, respawned);
        await this.observeExposure(observation);
        this.host.observed?.(observation.snapshot);
      }
    } finally {
      // Clear ownership in the same turn as the empty-queue check, before another observe can join it (T2 review).
      this.#observing = null;
    }
  }

  /** Only an observed pre-dusk day rearms the cycle; backwards time within a night never does. */
  private updateNight(snapshot: BotSnapshot): void {
    const time = snapshot.clock?.timeOfDay;
    if (inOverworld(snapshot) && time !== undefined && time < DUSK_FROM_TICK) {
      this.#newNight = true;
      this.#duskPoint = null;
      this.#handled = false;
      this.#held.clear();
      this.#cover = null;
    } else if (inOverworld(snapshot) && time !== undefined && time <= BEDTIME_END_TICK && this.#newNight) {
      this.#newNight = false;
      this.#nightKey++;
      this.#duskPoint = DUSK_FROM_TICK + Math.floor(this.host.random() * (DUSK_TO_TICK - DUSK_FROM_TICK + 1));
      this.#readyAt = monotonicNow() + (time > this.#duskPoint ? this.host.random() * DUSK_SPREAD_MS : 0);
    }
    const exit = snapshot.coverExit;
    if (exit != null && !this.#exitNights.has(exit.plannedAt)) this.#exitNights.set(exit.plannedAt, this.nightActive() ? this.#nightKey : null);
    if (!this.nightActive() && this.host.busy().includes("night")) this.host.end("night", inOverworld(snapshot) ? "day came" : "left the overworld", snapshot);
    if (this.nightActive() && (snapshot.clock?.sleeping === true || this.host.answeringNight() === "night" || this.host.busy().includes("night"))) this.#handled = true;
  }

  /** The recorded death this snapshot shows and the baseline does not, once the baseline is read; else null. */
  private newDeath(snapshot: BotSnapshot): LastDeath | null {
    const death = snapshot.lastDeath;
    if (!this.#deathInitialized || this.#deathBaseline === undefined || death == null || death.observedAt === this.#deathBaseline) return null;
    return death;
  }

  /** Null is a valid startup baseline; subsequent nulls never erase a recorded death. */
  private observeDeath(snapshot: BotSnapshot, wasNight: boolean): boolean {
    if (!this.#deathInitialized) {
      this.#deathInitialized = true;
      this.#deathBaseline = snapshot.lastDeath == null ? snapshot.lastDeath : snapshot.lastDeath.observedAt;
      return false;
    }
    const death = this.newDeath(snapshot);
    if (death === null) return false;
    if (this.#pendingDeath?.id !== death.observedAt) this.#pendingDeath = { id: death.observedAt, atNight: wasNight };
    if (snapshot.health <= 0) return false;
    this.#deaths.total++;
    if (this.#pendingDeath.atNight) this.#deaths.atNight++;
    this.consumeHeld();
    this.#deathBaseline = death.observedAt;
    this.#pendingDeath = null;
    this.#lastAsk = null;
    this.#rearmed = false;
    const busy = this.host.busy();
    if (busy.includes("respawn")) this.host.end("respawn", "died again", snapshot);
    if (busy.includes("low_health")) this.host.end("low_health", "died", snapshot);
    const arrival: RespawnArrival = { respawn: snapshot.respawn, position: snapshot.position };
    this.host.raise({ kind: "respawn", cause: deathCause(death, snapshot, this.nightActive(), this.host.places?.() ?? [], arrival), raisedAt: monotonicNow(), death, arrival }, snapshot);
    return true;
  }

  /** Recovery only rearms a future fall; crossing the full recovery boundary forgets the prior ask. */
  private observeHealth(snapshot: BotSnapshot, respawned: boolean): void {
    const health = snapshot.health;
    const previous = this.#previousHealth;
    this.#previousHealth = health;
    const threshold = lowHealthAt(snapshot, this.host.persona);
    if (health >= threshold + LOW_HEALTH_STEP) {
      this.#lastAsk = null;
      this.#rearmed = false;
      if (!respawned && this.host.busy().includes("low_health")) this.host.end("low_health", `health back to ${Number(health.toFixed(1))}`, snapshot);
      return;
    }
    if (this.#lastAsk !== null && health >= this.#lastAsk + HEART) this.#rearmed = true;
    if (health <= 0 || health >= threshold || this.host.busy().includes("low_health")) return;
    if (this.#lastAsk !== null && health > this.#lastAsk - LOW_HEALTH_STEP && !(this.#rearmed && previous !== null && health < previous)) return;
    this.#lastAsk = health;
    this.#rearmed = false;
    this.host.raise({ kind: "low_health", cause: `Your health fell to ${Number(health.toFixed(1))}/20`, raisedAt: monotonicNow(), health }, snapshot);
  }

  /** Eligibility is rechecked after cover I/O: a sleep or shelter can start while the read is held. */
  private canRaiseNight(snapshot: BotSnapshot): boolean {
    if (snapshot.clock?.sleeping === true || this.host.answeringNight() === "night" || this.host.busy().includes("night")) this.#handled = this.nightActive() || this.#handled;
    return this.nightActive() && !this.#handled && this.host.answeringNight() === null && monotonicNow() >= this.#readyAt;
  }

  /** One question at a time: the night waits behind a bedtime question being decided, and only a night that would have been raised is held. */
  private raiseOrHoldNight(snapshot: BotSnapshot, cause: string): void {
    if (this.host.deciding?.().includes("bedtime") === true) { this.#held.add("night"); return; }
    this.raiseNight(snapshot, cause);
  }

  /** Only covered cells are cached; exposed ones cause the single event immediately. */
  private async observeExposure({ snapshot, generation }: Observation): Promise<void> {
    // A hold ends with its holder: with no bedtime decided, a later stop or death has no night to consume.
    if (this.host.deciding?.().includes("bedtime") !== true) this.#held.delete("night");
    if (!this.canRaiseNight(snapshot)) return;
    const exit = snapshot.coverExit;
    if (exit != null && !exit.reached && this.#exitNights.get(exit.plannedAt) === this.#nightKey) {
      this.raiseOrHoldNight(snapshot, `Your route goes out under the open sky at ${coordinates(exit.at)}; you are at ${coordinates(snapshot.position)} (day comes in ${this.minutesToDay()!.toFixed(1)} min)`);
      return;
    }
    const key = coverKey(snapshot, this.#nightKey);
    if (this.#cover !== null && sameCoverKey(key, this.#cover.key) && monotonicNow() - this.#cover.readAt < COVER_REFRESH_MS) return;
    const readAt = monotonicNow();
    const covered = await this.host.underCover(snapshot.position);
    if (generation !== this.#generation) return;
    const newest: Observation | null = this.#latest;
    if (newest !== null && !sameCoverKey(key, coverKey(newest.snapshot, this.#nightKey))) return;
    this.#cover = covered ? { key, readAt } : null;
    if (newest !== null || !this.canRaiseNight(snapshot) || covered) return;
    this.raiseOrHoldNight(snapshot, `Night has just fallen (day comes in ${this.minutesToDay()!.toFixed(1)} min)`);
  }

  /** Set handled before notifying the host, so reentrant observations cannot duplicate a night. */
  private raiseNight(snapshot: BotSnapshot, cause: string): void {
    this.#handled = true;
    this.#held.delete("night");
    this.host.raise({ kind: "night", cause, raisedAt: monotonicNow() }, snapshot);
  }
}
