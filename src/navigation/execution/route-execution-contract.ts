/** Contracts shared by a committed route and the run that executes it. */
import type { NavigationBot } from "../bot.js";
import type { PlannedOperation, PlannedStep, RoutePlan } from "../movements/movement.js";
import type { HurtingDropSnapshot } from "../movements/policy.js";
import type { MovementFailure, MovementPhase } from "../orchestration/outcome.js";
import type { BlockPosition, WorldView } from "../world/world.js";
import type { SupportedWalkGuard } from "./movement-controller.js";
import type { ExpectedMutationLedger } from "./mutations.js";
import type { OpenedPassages } from "./opened-passages.js";

export type StepDecision = "continue" | "goal_satisfied" | "goal_revised";

export type WalkRefusal = { readonly kind: "refused"; readonly observation: string };
export type RouteExecutionResult =
  | {
      readonly kind: "exhausted";
      readonly arrival: BlockPosition;
      readonly reason: "segment_continuation" | "alternate_arrival";
    }
  | { readonly kind: "goal_satisfied"; readonly arrival: BlockPosition }
  | { readonly kind: "goal_revised" }
  | { readonly kind: "invalidated" }
  | { readonly kind: "failed"; readonly step: PlannedStep; readonly failure: MovementFailure }
  | { readonly kind: "cancelled" }
  | WalkRefusal;

/**
 * What is true for the whole of one committed route: the run it belongs to
 * and the ports it acts through. Facts only; the callbacks stay arguments.
 */
export interface RouteContext {
  readonly runId: string;
  readonly world: WorldView;
  readonly bot: NavigationBot;
  /** Shared across runs, so an acknowledgement arriving after a run settles still finds its receipt. */
  readonly ledger: ExpectedMutationLedger;
  /** Aborting it stops the run; the reason becomes the stopped outcome's reason. */
  readonly signal: AbortSignal;
}

export interface RouteExecutionRequest {
  readonly context: RouteContext;
  readonly passages: OpenedPassages;
  /** The route's policy lets it open doors and gates, including one the body stands in when a step starts. */
  readonly allowDoors: boolean;
  readonly supportedWalkGuard?: SupportedWalkGuard;
  readonly plan: RoutePlan;
  readonly stepStarted: (step: PlannedStep) => void;
  readonly phase: (step: PlannedStep, phase: MovementPhase) => void;
  readonly effectConfirmed: (operation: Exclude<PlannedOperation, { kind: "move" }>) => void;
  /** A placement whose click went out when the route was cut, before the world confirmed it: its block may stand. */
  readonly placementCutAfterClick?: (operation: Extract<PlannedOperation, { kind: "place" }>) => void;
  readonly stepCompleted: (step: PlannedStep, arrival: BlockPosition) => StepDecision;
  readonly hurtingDropNow?: () => HurtingDropSnapshot;
  readonly hurtingDropLanded?: (receipt: { readonly blocks: number; readonly damage: number }) => void;
}

export type MovementResult =
  | { readonly kind: "completed"; readonly arrival: BlockPosition }
  | { readonly kind: "failed"; readonly observation: string; readonly preconditionChanged?: true }
  | { readonly kind: "invalidated" }
  | { readonly kind: "cancelled" }
  | WalkRefusal;

export type StepResult =
  | { readonly kind: "completed"; readonly arrival: BlockPosition }
  | { readonly kind: "failed"; readonly failure: MovementFailure }
  | { readonly kind: "invalidated" }
  | { readonly kind: "cancelled" }
  | WalkRefusal;
