import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { CrystalObservation } from "../../perception/combat/crystal.js";
import type { DragonShotObservation } from "../../perception/combat/dragon-shot.js";
import type { PerchObservation } from "../../perception/combat/perch.js";
import type { CombatPolicy } from "../../policy/combat/contract.js";
import { type CombatPositionPlan } from "../../positioning/combat/geometry.js";
import { type EndCombatResult } from "../../responses/end/execute.js";
import type { Facts } from "../../state/answered.js";
import { SurvivalPolicyState } from "../../state/survival-policy.js";
import { type CombatExecutionSnapshot } from "./execution.js";
import { type CombatHandoff } from "./handoff.js";
import type { CombatProgressChange } from "./progress.js";
export type CombatStyle = "bow" | "shielded_melee" | "melee";

export type CombatDecision =
  | { readonly kind: "response"; readonly evidence: Facts }
  | { readonly kind: "phase"; readonly targetId: number; readonly phase: string; readonly completedEffects: number }
  | { readonly kind: "position_rejected"; readonly targetId: number; readonly position: Vec3; readonly reason: string }
  | {
      readonly kind: "recovery";
      readonly targetId: number;
      readonly state: "started" | "recovered" | "blocked";
      readonly reason: string;
    }
  | {
      readonly kind: "engagement";
      readonly state: "started" | "ended" | CombatProgressChange;
      readonly targetId: number;
      readonly targetDistance: number | null;
      readonly execution: CombatExecutionSnapshot;
      readonly outcome: string | null;
      readonly observation: string | null;
      readonly quarryStopPending?: boolean;
    }
  | { readonly kind: "roof_prepared"; readonly targetId: number; readonly cell: Vec3; readonly stopped: string | null }
  | { readonly kind: "roof_provoked"; readonly targetId: number; readonly cell: Vec3; readonly plannedBlocks: number }
  | {
      readonly kind: "roof_engagement";
      readonly targetId: number;
      readonly cell: Vec3;
      readonly state: "waiting" | "hit" | "stopped";
      readonly confirmedHits: number;
      readonly noProgressTicks: number;
      readonly reason: string | null;
    }
  | {
      readonly kind: "cover_return";
      readonly targetId: number;
      readonly threatIds: readonly number[];
      readonly projectileIds: readonly number[];
      readonly targetWindingUp: boolean;
      readonly hurt: boolean;
      readonly canAttack: boolean;
      readonly failedPeeks: number;
    }
  | { readonly kind: "retarget"; readonly from: number; readonly to: number };

export type CombatOutcome =
  | CombatResult<"died">
  | CombatResult<"target_lost">
  /** The caller's own goal (`engage` option `satisfied`) held: the engagement stopped at its next decision with the target alive. */
  | CombatResult<"goal_met">
  | CombatResult<"cancelled">
  /** The caller's call-off signal (`engage` option `callOff`) ended the engagement; the caller's own `signal` alone stays `cancelled`. */
  | CombatResult<"called_off">
  | CombatResult<"bot_died">
  | (CombatResult<"capability_blocked"> & {
      readonly reason: "building_materials" | "ranged_weapon" | "recovery" | "policy";
      readonly observation: string;
    })
  /** A different immediate danger must be handled before this target can be pursued. */
  | (CombatResult<"defence_required"> & { readonly observation: string })
  /** Health fell under critical_health and the reflex's hide or evade takes over (plan 2026-12-13-l6fix-fight-health). */
  | (CombatResult<"handed_over"> & { readonly observation: string })
  /** No route reached the target; the caller must decide, because retrying is being shot for nothing. */
  | (CombatResult<"unreachable"> & { readonly observation: string; readonly premise?: "no_confirmed_damage" | "no_melee_stance" })
  | (CombatResult<"failed"> & { readonly observation: string });

export interface CombatResult<Kind extends string> {
  readonly kind: Kind;
  readonly targetId: number;
  readonly attacks: number;
  readonly stylesUsed: readonly CombatStyle[];
  readonly weaponsUsed: readonly string[];
  /** Exact-target swing animations seen while this controller had requested shield use. */
  readonly shieldRaisedSwings: number;
  /** Ranged windups by the target - bow draws, blaze charges - that this controller met with a raised shield. */
  readonly projectileGuards: number;
  /**
   * Explosions the server announced while this controller held the body. A
   * creeper that explodes is discarded rather than killed, so without this a
   * fuse that went off looks like a target that wandered away, and a blast
   * that killed the other creeper looks like a kill.
   */
  readonly explosions: number;
}

/** What a caller may add to `CombatController.engage`: its own goal, its own call-off and its pursuit's lifetime. */
export interface EngageOptions {
  readonly satisfied?: () => boolean;
  readonly callOff?: AbortSignal;
  readonly pursuit?: CombatPursuitControl;
}

export type CombatEngagement = { readonly kind: "mob" | "end"; readonly targetId: number };

/** A caller's pursuit lifetime can stop quarry work without cancelling its physical owner. */
export interface CombatPursuitControl {
  readonly signal: AbortSignal;
  reason(): string;
  observeActivity(read: () => boolean): () => void;
  confirmedDamage(): void;
}

export interface CombatController {
  /** Release the default controller's policy observer when its runtime closes or fails to open. */
  releasePolicyObservation?(): void;
  readonly policy: SurvivalPolicyState;
  resourceRefusal(target: Parameters<Bot["attack"]>[0], policy: Readonly<CombatPolicy>): string | null;
  runEnd(
    request:
      | { kind: "crystal"; targetId: number; observation: CrystalObservation }
      | { kind: "dragon_bow"; targetId: number; observation: DragonShotObservation }
      | { kind: "perch" | "prepare_perch"; targetId: number; observation: PerchObservation }
      | { kind: "evade" },
    signal: AbortSignal,
  ): Promise<EndCombatResult>;
  endDanger(): boolean;
  /**
   * `options.satisfied` is the caller's own goal (the hunt's carried quantity): once it holds, the engagement ends
   * `goal_met` at its next decision, between fights and inside one. The combat layer knows no item, mob or count.
   * `options.callOff` is a second way for the caller to stop it, separate from `signal` (the request's own cancel):
   * it ends the engagement `called_off` wherever the fight is (swing, chase, recovery, guard) and hands the body back
   * through the same teardown as a cancel; the caller's `finish` stays its own.
   */
  engage(
    targetId: number,
    signal: AbortSignal,
    movement: "pursue" | "hold",
    options?: EngageOptions,
  ): Promise<CombatOutcome>;
  stop(reason: string): Promise<void>;
  /** The caller retains ownership until protection/separation succeeds or its physical limits are observed. */
  finish(signal: AbortSignal): Promise<CombatHandoff>;
  /**
   * Who owns combat, or null. Ordinary mob combat already handles nearby
   * hostiles; End mechanics must yield to the hostile reflex for that defense.
   */
  activeEngagement(): CombatEngagement | null;
  /** The current engagement can return to observed protection without giving up the body. */
  canRecover(): boolean;
  /** Current geometry for runtime diagnostics; presence alone does not assert current protection. */
  activePosition(): CombatPositionPlan | null;
  execution(): CombatExecutionSnapshot | null;
  onDecision(listener: (event: CombatDecision) => void): () => void;
}
