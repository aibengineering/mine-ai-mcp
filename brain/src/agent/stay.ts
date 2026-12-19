// Sampled time in one area and the steps tried there across objectives, scoped to one life.
import { monotonicNow } from "../monotonic-clock.ts";
import { errorCode, type Position } from "../runtime-client.ts";
import type { StepRecord } from "../mind.ts";

export const STAY_RADIUS = 16;
export const STAY_MINUTES = 10;

export interface StayTry {
  readonly step: string;
  readonly count: number;
  readonly done: number;
  readonly failed: number;
  readonly unchanged: number;
  readonly lastUnchangedDetail: string | null;
  readonly codes: Readonly<Record<string, number>>;
}

export interface StayView extends Position {
  readonly minutes: number;
  readonly objectives: number;
  readonly tried: readonly StayTry[];
}

interface StayRecord extends Omit<StepRecord, "skill"> {
  readonly objective: { readonly text: string; readonly startedAt: number };
  readonly skill: string;
  readonly inventoryUnchanged: boolean;
  readonly life: number;
}

/** Observations only: no step is stopped or refused by the stay history. */
export class StayWatch {
  private anchor: { readonly position: Position; readonly dimension: string; readonly at: number } | null = null;
  private deathId: string | undefined;
  private dead = false;
  private generation = 0;
  private readonly objectives = new Set<string>();
  private readonly tried = new Map<string, StayTry>();

  constructor(private readonly now: () => number = monotonicNow) {}

  /** Captured before a step starts; even a death without a runtime id invalidates its late result. */
  get life(): number { return this.generation; }

  /** Null positions are unknown, not evidence of movement; a sampled excursion restarts immediately. */
  observe(position: Position | null, dimension: string, atMs: number, deathId?: string, health?: number): void {
    if (position === null) return;
    const newLife = deathId !== this.deathId;
    this.deathId = deathId;
    if (newLife || (health === 0 && !this.dead)) this.generation += 1;
    this.dead = health === 0;
    const anchor = this.anchor;
    if (this.dead || newLife || anchor === null || dimension !== anchor.dimension
      || Math.hypot(position.x - anchor.position.x, position.z - anchor.position.z) > STAY_RADIUS) {
      this.anchor = this.dead ? null : { position: { ...position }, dimension, at: atMs };
      this.objectives.clear();
      this.tried.clear();
    }
  }

  /** Keeps one aggregate per step text, counting objective identities rather than their wording alone. */
  record(record: StayRecord): void {
    if (this.anchor === null || record.life !== this.life) return;
    this.objectives.add(JSON.stringify([record.objective.text, record.objective.startedAt]));
    const previous = this.tried.get(record.step);
    const done = record.outcome === "done";
    const failed = record.outcome === "failed";
    const unchanged = done && record.skill !== "drop_item" && record.skill !== "store_items" && record.inventoryUnchanged;
    const code = failed ? errorCode(record.detail) : null;
    const codes = { ...previous?.codes };
    if (code !== null) codes[code] = (codes[code] ?? 0) + 1;
    this.tried.set(record.step, {
      step: record.step, count: (previous?.count ?? 0) + 1,
      done: (previous?.done ?? 0) + Number(done), failed: (previous?.failed ?? 0) + Number(failed),
      unchanged: (previous?.unchanged ?? 0) + Number(unchanged),
      lastUnchangedDetail: unchanged ? record.detail : previous?.lastUnchangedDetail ?? null, codes,
    });
  }

  /** A detached prompt view, with the most-tried entries first and whole minutes since the anchor. */
  view(now = this.now()): StayView | null {
    if (this.anchor === null || now - this.anchor.at < STAY_MINUTES * 60_000) return null;
    return {
      ...this.anchor.position, minutes: Math.floor((now - this.anchor.at) / 60_000), objectives: this.objectives.size,
      tried: [...this.tried.values()].sort((a, b) => b.count - a.count).map((entry) => ({ ...entry, codes: { ...entry.codes } })),
    };
  }
}
