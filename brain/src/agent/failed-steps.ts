// The steps that failed lately for any objective, kept for the work tier, which refuses a second repeat.
import { sameDimension } from "../bot-data-sql.ts";
import { pileDeathsClause } from "../death-danger.ts";
import type { LastDeath } from "../last-death.ts";
import { FAILED_STEP_MINUTES, MOVED_BLOCKS, type EarlierFailure, type Objective } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { itemsLostAtDeath, PILE_SCAN_RADIUS } from "../../../src/bot-data/death-loss.ts";
import { distanceBetween } from "../skills/positions.ts";
import { respawnPile } from "./situation-options.ts";
import { bedtimeActive, coordinates } from "./situations.ts";
import { carriedOf } from "./work.ts";

/** How many failed steps are kept (live 2026-10-10). */
const FAILED_STEP_MEMORY = 8;

/** One failure: when it happened, and in which bed window (null: the clock was unknown). */
interface Failure { readonly at: number; readonly bedtime: boolean | null }

/** The error code of a pile trip whose walk found no route (`src/actions/pick-up-items/pick-up-items.ts`, `approach`). */
const SITE_UNREACHABLE = "RECOVERY_SITE_UNREACHABLE";
/**
 * How a pile trip ended, as the refusal text names it: no route, a death on the way, or `cut short` while the step is
 * still unwinding. A trip is on record from its start as `cut short`, and a running one counts as tried only once a death
 * shows that it caused (`FailedSteps.onItsWay`); its end then lifts it (`endPileTrip`) or keeps it (no route, a death).
 */
type PileTripEnd = typeof SITE_UNREACHABLE | "died" | "cut short";

/** One trip to a pile: which pile (the death's time and dimension), what it held, and the state the bot started it from. */
interface PileTrip {
  readonly pile: Pick<LastDeath, "observedAt" | "dimension" | "position">;
  /** The items the pile held (null: the death did not record what the bot carried). */
  readonly items: number | null;
  readonly carried: string;
  readonly from: Position;
  /** The death times (`observedAt`) the trip's start showed: a death shown later, and not here, is one the trip caused. */
  readonly known: ReadonlySet<string>;
  end: PileTripEnd;
  at: number;
}

/** The death times a snapshot shows: its last death and the recent ones. */
function deathTimesOf(snapshot: BotSnapshot): string[] {
  return [...(snapshot.lastDeath === null || snapshot.lastDeath === undefined ? [] : [snapshot.lastDeath]), ...(snapshot.recentDeaths ?? [])].map((death) => death.observedAt);
}

/** The pile a recovery trip from `snapshot` goes to (the one the respawn menu offers), or null when there is none. */
function pileOf(snapshot: BotSnapshot): LastDeath | null {
  return respawnPile(snapshot)?.pile ?? null;
}

export class FailedSteps {
  /** Steps that failed lately, whatever the objective, newest last: shown to the work tier, which refuses a second repeat. */
  private readonly failedSteps: { readonly objective: Objective; readonly step: string; readonly key: string; readonly detail: string; readonly at: number; readonly failures: readonly Failure[]; readonly carried: string | null; readonly position: Position | null }[] = [];

  /** The pile trips of the last {@link FAILED_STEP_MINUTES} minutes that ended without the things back, one per trip, newest last, at most 8. */
  private pileTrips: PileTrip[] = [];
  /** The trip whose step is running: its end is recorded when the step ends. */
  private openTrip: PileTrip | null = null;

  /**
   * A trip to the pile `snapshot` shows begins: on record at once as `cut short`, appended to the earlier records (none is
   * replaced: an earlier trip to the same pile may be the one whose death a later trip must still find). Nothing is
   * recorded when no pile is known.
   */
  beginPileTrip(snapshot: BotSnapshot): void {
    this.openTrip = null;
    const pile = pileOf(snapshot);
    if (pile === null) return;
    const lost = itemsLostAtDeath(pile.carried, snapshot.inventory);
    const trip: PileTrip = { pile, items: lost === null ? null : lost.reduce((sum, [, count]) => sum + count, 0), carried: carriedOf(snapshot), from: snapshot.position, known: new Set(deathTimesOf(snapshot)), end: "cut short", at: monotonicNow() };
    this.pileTrips = [...this.pileTrips, trip].slice(-FAILED_STEP_MEMORY);
    this.openTrip = trip;
  }

  /**
   * The running trip's step ended with `result`, after a death `died` or not. No route and a death keep the trip on
   * record; any other end (done, items not seen, a hostile close, a stop) lifts it. Without a begun trip (a refused
   * try began none) nothing changes.
   */
  endPileTrip(result: SkillResult, died: boolean): void {
    const trip = this.openTrip;
    if (trip === null) return;
    this.openTrip = null;
    const unreachable = result.status === "failed" && result.detail.startsWith(`[${SITE_UNREACHABLE}]`);
    if (!died && !unreachable) {
      this.pileTrips = this.pileTrips.filter((earlier) => earlier !== trip);
      return;
    }
    trip.end = died ? "died" : SITE_UNREACHABLE;
    trip.at = monotonicNow();
  }

  /** Why a trip from `snapshot` is refused (the text the step fails with), or null: the pile was not tried from here with these things. */
  pileTripRefusal(snapshot: BotSnapshot): string | null {
    const pile = pileOf(snapshot);
    if (pile === null) return null;
    const trip = this.triedFrom(pile, snapshot);
    if (trip === null) return null;
    const minutes = Math.max(1, Math.round((monotonicNow() - trip.at) / 60_000));
    const what = trip.items === null ? "your things" : `${trip.items} items`;
    const deaths = pileDeathsClause(pile, snapshot);
    return `[RECOVERY_TRY_REPEATED] You tried this pile, ${what} at ${coordinates(trip.pile.position)}, from here with the same things carried; it ended "${trip.end}" ${minutes} min ago. It is tried again when what you carry or where you stand changes${deaths === null ? "" : `; ${deaths}`}.`;
  }

  /** Whether the respawn menu should hide the trip to `pile` from `snapshot` (the same answer as {@link pileTripRefusal}). */
  pileTried(pile: LastDeath, snapshot: BotSnapshot): boolean {
    return this.triedFrom(pile, snapshot) !== null;
  }

  /**
   * The trip to `pile` begun from the same place (within {@link MOVED_BLOCKS}) with the same things carried, still remembered.
   * A trip still running with no death since its start is not one: it is on its way, so it is not tried.
   */
  private triedFrom(pile: Pick<LastDeath, "observedAt" | "dimension" | "position">, snapshot: BotSnapshot): PileTrip | null {
    const now = monotonicNow();
    const carried = carriedOf(snapshot);
    return this.pileTrips.find((trip) => this.samePile(trip, pile, snapshot) && now - trip.at <= FAILED_STEP_MINUTES * 60_000
      && trip.carried === carried && distanceBetween(trip.from, snapshot.position) < MOVED_BLOCKS && !this.onItsWay(trip, snapshot)) ?? null;
  }

  /** The running trip that has caused no death yet (the respawn menu is raised before its step ends): it is on its way, not tried. */
  private onItsWay(trip: PileTrip, snapshot: BotSnapshot): boolean {
    return trip === this.openTrip && this.tripDeath(trip, snapshot) === null;
  }

  /**
   * Whether `pile` is the pile of `trip`: the same death, or a death that a trip of this bot caused (A3): a trip death
   * within {@link PILE_SCAN_RADIUS} of the trip's pile, in its dimension. A death at that place with no trip running is
   * a first trip to new items.
   */
  private samePile(trip: PileTrip, pile: Pick<LastDeath, "observedAt" | "dimension" | "position">, snapshot: BotSnapshot): boolean {
    if (!sameDimension(trip.pile.dimension, pile.dimension)) return false;
    if (trip.pile.observedAt === pile.observedAt) return true;
    return distanceBetween(trip.pile.position, pile.position) <= PILE_SCAN_RADIUS
      && this.pileTrips.some((other) => this.tripDeath(other, snapshot) === pile.observedAt);
  }

  /**
   * The death `trip` caused, as the `observedAt` a snapshot shows: the oldest death of `snapshot` the trip's start did
   * not know, when the trip ended "died" or is still running (the respawn menu is raised before the step's end is
   * recorded); null otherwise. A death the start knew is an older one; one after the trip's own death is a later one,
   * and is not this trip's.
   */
  private tripDeath(trip: PileTrip, snapshot: BotSnapshot): string | null {
    if (trip.end !== "died" && trip !== this.openTrip) return null;
    const unknown = deathTimesOf(snapshot).filter((observedAt) => !trip.known.has(observedAt));
    return unknown.length === 0 ? null : unknown.reduce((oldest, observedAt) => (observedAt < oldest ? observedAt : oldest));
  }

  /**
   * A failed step, kept {@link FAILED_STEP_MINUTES} minutes (the latest of each step, with when it failed; at most {@link FAILED_STEP_MEMORY}).
   * `bedtime`: the bed window it failed in (null: unknown). A failure in the other window starts a fresh count.
   */
  remember(objective: Objective, step: string, key: string, detail: string, carried: string | null, position: Position | null, bedtime: boolean | null): void {
    const now = monotonicNow();
    const before = this.failedSteps.find((failure) => failure.key === key)?.failures ?? [];
    const kept = this.failedSteps.filter((failure) => failure.key !== key);
    const sameWindow = before.filter((failure) => failure.bedtime === null || bedtime === null || failure.bedtime === bedtime);
    kept.push({ objective, step, key, detail, at: now, failures: [...sameWindow.filter((failure) => now - failure.at <= FAILED_STEP_MINUTES * 60_000), { at: now, bedtime }], carried, position });
    this.failedSteps.splice(0, this.failedSteps.length, ...kept.slice(-FAILED_STEP_MEMORY));
  }

  /**
   * The steps that failed lately for any objective, this one included, most recent first. `count` counts the failures in
   * the bed window `snapshot` is in (a failure of the other window is not counted). `changed`: the inventory or the place
   * in `snapshot` differs from the state after the step's last failure, or the bed window differs from the window of that
   * failure (unknown state: not changed).
   */
  earlier(snapshot: BotSnapshot): EarlierFailure[] {
    const carried = carriedOf(snapshot);
    const now = monotonicNow();
    const bedtime = bedtimeActive(snapshot);
    return this.failedSteps
      .filter((failure) => now - failure.at <= FAILED_STEP_MINUTES * 60_000)
      .reverse()
      .map(({ step, key, detail, objective, at, failures, carried: after, position }) => {
        const lastWindow = failures.at(-1)?.bedtime ?? null;
        return {
          step, key, detail, objective: objective.text, minutesAgo: Math.max(1, Math.round((now - at) / 60_000)),
          count: failures.filter((failed) => now - failed.at <= FAILED_STEP_MINUTES * 60_000 && (failed.bedtime === null || failed.bedtime === bedtime)).length,
          changed: (after !== null && after !== carried) || (position !== null && snapshot.position !== null && Math.hypot(position.x - snapshot.position.x, position.y - snapshot.position.y, position.z - snapshot.position.z) >= MOVED_BLOCKS)
            || (lastWindow !== null && lastWindow !== bedtime),
        };
      });
  }
}
