/**
 * The search log of a navigation scene (plan 2026-12-11-l5-death-trips-a2 Task 2, cause hunt of two reds of `dark-cost-day` and
 * `dark-cost-hunt`): one record per search of a leg, from the navigation events the runtime emits. A record holds what the search
 * began from (the bot's feet cell and the client's light there and along the scene's dark line, read when the search starts),
 * how it ended (result, nodes, compute time, wall time, whether its time limit cut it) and the route committed after it (steps,
 * whole or partial, the sum of the steps' costs, its end). Pure: the driver feeds events and a probe of the bot's light.
 */
import type { NavigationEvent } from "../../../src/navigation/telemetry/index.ts";
import type { CellLight, Point } from "./nav-scene.ts";

/** What the driver reads from the bot at the moment a search starts. */
export interface SearchStart {
  readonly feet: Point;
  /** The light of the feet cell as the client holds it (null: no data for that layer). */
  readonly light: CellLight;
  /** Cells of the scene's dark line that read dark through the bot's own reader, and cells of it whose layer reads null. */
  readonly darkCells: number | null;
  readonly unknownCells: number | null;
}

export interface SearchRecord {
  readonly searchId: string;
  readonly reason: string;
  readonly start: SearchStart;
  readonly wallMs?: number;
  readonly result?: string;
  readonly exhausted?: string | null;
  readonly visited?: number;
  readonly generated?: number;
  readonly computeMs?: number;
  readonly route?: { readonly steps: number; readonly complete: boolean; readonly cost: number; readonly end: Point };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Reads navigation events into search records; `probe` is asked once per search, when it starts. */
export function createSearchLog(probe: () => SearchStart) {
  const searches: Mutable<SearchRecord>[] = [];
  const startedAt = new Map<string, number>();
  const open = (searchId: string) => searches.find((record) => record.searchId === searchId);
  return {
    observe(event: NavigationEvent): void {
      if (event.kind === "search_started") {
        searches.push({ searchId: event.searchId, reason: event.reason, start: probe() });
        startedAt.set(event.searchId, event.atMs);
      } else if (event.kind === "search_finished") {
        const record = open(event.searchId);
        if (!record) return;
        record.wallMs = event.atMs - (startedAt.get(event.searchId) ?? event.atMs);
        record.result = event.result;
        record.exhausted = event.exhausted;
        record.visited = event.counts.visited;
        record.generated = event.counts.generated;
        record.computeMs = event.counts.computeMs;
      } else if (event.kind === "route_committed") {
        const record = searches[searches.length - 1];
        if (!record || record.route) return;
        const { end } = event.plan;
        record.route = { steps: event.steps, complete: event.plan.complete, cost: event.plan.steps.reduce((sum, step) => sum + step.cost.total, 0), end: [end.x, end.y, end.z] };
      }
    },
    records: (): SearchRecord[] => searches.map((record) => ({ ...record })),
  };
}
