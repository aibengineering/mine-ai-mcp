/** The immutable dependencies of one navigation run. */
import type { RouteContext } from "../execution/route-execution-contract.js";
import type { MovementCatalogue } from "../movements/catalogue.js";
import type { RouteAdmission } from "../route-admission.js";
import type { StepFieldProvider } from "../step-field.js";
import type { TelemetrySink } from "../telemetry/index.js";
import type { FailedEdges } from "./failed-edges.js";
import type { NavigationRequest } from "./navigator.js";
import type { NavigationStatus } from "./outcome.js";

/**
 * What is true for the whole of one run: the facts every layer below shares.
 *
 * Built once by the navigator and never changed. Facts only; the callbacks
 * between layers stay explicit arguments, because who talks to whom is what a
 * reader needs to see.
 */
export interface RunContext extends RouteContext {
  readonly catalogue: MovementCatalogue;
  readonly telemetry: TelemetrySink;
  /**
   * Where each search gets its step field, or null when this run wants none.
   *
   * Asked once per search rather than once per run: a run keeps two searches
   * alive while it walks - the segment being executed and the plan-ahead
   * search for the next one - and each is priced against the world it was
   * started in. Resolved by the navigator, so the run never learns who
   * supplies the field or whether the caller opted out.
   */
  readonly stepField: StepFieldProvider | null;
  /** The caller's route veto, read afresh for each admission check; absent or null when no obligation holds. */
  readonly routeAdmission?: () => RouteAdmission | null;
  /** What this bot's earlier runs failed on, priced as refused by every search here. */
  readonly failedEdges?: FailedEdges;
  /** Whether the run was abandoned and its view of the bot withdrawn; its deferred cleanup then leaves shared state alone. */
  readonly isRevoked?: () => boolean;
  /** The monotonic clock (ms) the run's no-progress windows read; `performance.now` when absent, moved by tests. */
  readonly now?: () => number;
}

export interface NavigationRunDependencies {
  readonly context: RunContext;
  readonly request: NavigationRequest;
  /** Publish the run's live status, and null once it has settled. */
  readonly status: (status: NavigationStatus | null) => void;
  /** Called once, after the run has settled and cleaned up after itself. */
  readonly release: () => void;
}
