// Count one collect attempt's route searches that got nowhere, with a deadline, and say when to give the attempt up.
import type { NavigationSearchSettled } from "../../index.js";

/** Partial or failed searches without progress that make the refusal pending: above 3 x the controls' worst of 1 (2026-12-05). */
export const MINE_ROUTE_SEARCH_LIMIT = 4;

/**
 * Monotonic milliseconds from the first armed search since the last progress: 3 x the worst measured unproductive
 * interval (26 638 ms, sealed room at 10 tps), rounded up. Wall time, because search computation is wall-paced and a
 * stopped server must still end the attempt. Numbers: `reports/2026-12-05-gathering-d2-proof.md` (2026-12-06).
 */
export const MINE_ROUTE_BACKSTOP_MS = 80_000;

/** Something that shows the attempt is getting somewhere; a complete search is reported through `searchSettled`. */
export type MineProgressSign =
  /** `confirmed_break`: any block the server confirmed broken, target or not (a tunnel is work). */
  | { readonly kind: "confirmed_break" | "inventory_gain" | "arrival" }
  /** From the floored feet to the nearest admitted target: progress only when strictly under the attempt's best. */
  | { readonly kind: "target_distance"; readonly blocks: number };

/** Why the attempt should stop routing: what it spent without progress, and what its searches could not harvest. */
export interface MineRoutingRefusal {
  readonly unproductiveSearches: number;
  readonly limit: number;
  /** Refused cells summed over the interval's searches, by registry block identity. */
  readonly unharvestable: ReadonlyMap<number, number>;
}

/** The bounds of one attempt (`MINE_ROUTE_SEARCH_LIMIT`, `MINE_ROUTE_BACKSTOP_MS`) and its owner's wake-up. */
export interface MineRouteProgressOptions {
  readonly limit: number;
  readonly backstopMs: number;
  /**
   * An armed interval outlived the backstop: the refusal is pending. The only wake-up a stopped server gives. It does
   * not commit: the owner lets issued work end first, then calls `commitRefusal`. Called from a timer: it must not throw.
   */
  readonly onBackstop: () => void;
}

/** What the owner of a collect attempt reports to its progress state and asks of it. */
export interface MineRouteProgress {
  /** One terminal search, charged once per id; a complete one is progress. */
  searchSettled(search: NavigationSearchSettled): void;
  progress(sign: MineProgressSign): void;
  /** A reflex took the body: no deadline runs, no search is charged and nothing is pending until `resume`. Progress still resets. */
  suspend(): void;
  /** The count and evidence are as before; an armed interval gets a fresh deadline. */
  resume(): void;
  /** The refusal as it stands; progress still withdraws it. */
  pending(): MineRoutingRefusal | null;
  /** Re-check `pending`; when it holds, close the attempt and return it. Only the first such call returns it. */
  commitRefusal(): MineRoutingRefusal | null;
  /** The attempt is over: drop the deadline and ignore every later call. */
  dispose(): void;
}

/** The searches since the last progress; `evidence` non-empty means the interval is armed. */
interface UnproductiveInterval {
  count: number;
  readonly evidence: Map<number, number>;
  expired: boolean;
}

function freshInterval(): UnproductiveInterval {
  return { count: 0, evidence: new Map(), expired: false };
}

/** Count one search that got nowhere, up to the limit, and keep what it could not harvest. */
function chargeSearch(interval: UnproductiveInterval, search: NavigationSearchSettled, limit: number): void {
  interval.count = Math.min(limit, interval.count + 1);
  for (const [block, cells] of search.unharvestable) {
    if (cells > 0) interval.evidence.set(block, (interval.evidence.get(block) ?? 0) + cells);
  }
}

/** A copy of the interval as a refusal, when it is armed and has spent its searches or its deadline. */
function refusalOf(interval: UnproductiveInterval, limit: number): MineRoutingRefusal | null {
  if (interval.evidence.size === 0 || (interval.count < limit && !interval.expired)) return null;
  return { unproductiveSearches: interval.count, limit, unharvestable: new Map(interval.evidence) };
}

/** One real timer on the monotonic clock: `start` leaves a running one alone, `stop` retires it. */
function createDeadline(ms: number, expire: () => void): { start(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    start() {
      timer ??= setTimeout(() => {
        timer = null;
        expire();
      }, ms);
    },
    stop() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

/** Whether a distance is strictly under the best of those measured before; the first one only sets the best. */
function createBestDistance(): (blocks: number) => boolean {
  let best: number | null = null;
  return (blocks) => {
    if (!Number.isFinite(blocks) || (best !== null && blocks >= best)) return false;
    const improved = best !== null;
    best = blocks;
    return improved;
  };
}

/**
 * The progress state of one collect attempt, kept across its successive mine runs and routes: search ids and the best
 * target distance last the whole attempt, the count, evidence and deadline one unproductive interval.
 */
export function createMineRouteProgress(options: MineRouteProgressOptions): MineRouteProgress {
  const charged = new Set<string>();
  const isNearer = createBestDistance();
  let interval = freshInterval();
  let phase: "routing" | "suspended" | "closed" = "routing";
  const deadline = createDeadline(options.backstopMs, () => {
    interval.expired = true;
    options.onBackstop();
  });
  const pending = () => (phase === "routing" ? refusalOf(interval, options.limit) : null);
  const startAgain = () => {
    deadline.stop();
    interval = freshInterval();
  };
  const close = () => {
    phase = "closed";
    deadline.stop();
  };
  return {
    searchSettled(search) {
      if (phase === "closed" || charged.has(search.searchId)) return;
      charged.add(search.searchId);
      if (search.kind === "complete") return startAgain();
      if (phase === "suspended" || pending() !== null) return;
      chargeSearch(interval, search, options.limit);
      if (interval.evidence.size > 0) deadline.start();
    },
    progress(sign) {
      if (phase === "closed" || (sign.kind === "target_distance" && !isNearer(sign.blocks))) return;
      startAgain();
    },
    suspend() {
      if (phase !== "routing") return;
      phase = "suspended";
      deadline.stop();
      interval.expired = false;
    },
    resume() {
      if (phase !== "suspended") return;
      phase = "routing";
      if (interval.evidence.size > 0) deadline.start();
    },
    pending,
    commitRefusal() {
      const refusal = pending();
      if (refusal !== null) close();
      return refusal;
    },
    dispose: close,
  };
}
