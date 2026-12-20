export const HOLD_GROUND_AGAINST = new Set(["phantom", "vex"]);
import type { Bot } from "mineflayer";
import { ExecutionScope } from "../../../execution/execution-scope.js";
import { type NavigationRuntime } from "../../../navigation/index.js";
import { entityMetadata } from "../../../world/end-fight.js";
import { selectPolicyFood } from "../../perception/food.js";
import { ProtectedAttackProgress } from "../../control/combat/attack-progress.js";
import { EndermanProgress } from "../../control/combat/enderman-progress.js";
import { QuarryProgress } from "../../control/combat/quarry-progress.js";
import { serverPacedWallMs } from "../../../world/world-age.js";
import type { ProgressBudget } from "../../state/budgets.js";
import type { CombatDecision, CombatOutcome, CombatPursuitControl, CombatResult, CombatStyle } from "../../control/combat/contract.js";
import type { FightOutcome } from "../../control/combat/engagement.js";
import { CombatExecution } from "../../control/combat/execution.js";
import { CombatTactics } from "../../control/combat/tactics.js";
import { observeCombatDecision } from "../../control/combat/observation.js";
import { type CombatProgressChange } from "../../control/combat/progress.js";
import { answeredResponses } from "../../control/combat/scopes/response.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { isThreat } from "../../perception/combat/threats.js";
import { combatDecisionEvidence, decideCombatResponse } from "../../policy/combat/decision.js";
import { decideFightBoundary, type FightBoundaryDecision } from "../../policy/combat/fight-boundary.js";
import { CombatPosition } from "../../positioning/combat/position.js";
import { SurvivalPolicyState } from "../../state/survival-policy.js";
import { type SurvivalResources } from "../../state/resources.js";
import { TargetMotion } from "../../weapons/target-motion.js";
import { FootingRecovery } from "../footing.js";
import { creeperEscape } from "../../policy/combat/tactics.js";

export interface FightEnvironment {
  readonly bot: Bot;
  readonly navigation: NavigationRuntime;
  readonly policy: SurvivalPolicyState;
  readonly perception: CombatPerception;
  readonly footingRecovery: FootingRecovery;
  readonly survival: SurvivalResources;
  readonly reportDecision: (event: CombatDecision) => void;
}
export interface FightRequest {
  readonly target: Parameters<Bot["attack"]>[0];
  readonly movement: "pursue" | "hold";
  readonly signal: AbortSignal;
  readonly ownerSignal: AbortSignal;
  readonly minimumHealth: number;
  /** The caller's own goal: once true, the fight ends `goal_met` at its next tactic boundary. */
  readonly satisfied?: () => boolean;
  readonly pursuit?: CombatPursuitControl;
}
/** The observed scene and evidence of one physical fight, shared by its tactics. */
export class FightScene implements Disposable {
  readonly dragonDefense = new AbortController();
  readonly responseRequired = new AbortController();
  readonly noProgress = new AbortController();
  readonly quarryBudget: ProgressBudget;
  quarryStopPending = false;
  recoveryTarget: number | null = null;
  refusedStance: string | null = null;
  boundaryDecision: FightBoundaryDecision = { kind: "fight" };
  private boundaryKey: string | null = null;
  readonly dead = new Set<number>();
  readonly stylesUsed = new Set<CombatStyle>();
  readonly weaponsUsed = new Set<string>();
  /** The observed movement of every target this fight has focused on, for the bow's lead. */
  readonly targetMotion = new TargetMotion();
  readonly tactics: CombatTactics;
  get signal(): AbortSignal { return this.tactics.signal; }
  readonly position: CombatPosition;
  readonly responsiveness: ExecutionScope;
  readonly execution: CombatExecution;
  readonly defendingAtStart: boolean;
  #target: Parameters<Bot["attack"]>[0];
  get target() { return this.#target; }
  get holdsGround(): boolean { return HOLD_GROUND_AGAINST.has(this.target.name ?? ""); }
  get heightLimitedTarget(): boolean { return this.target.name === "enderman"; }
  observed: "died" | "target_lost" | "bot_died" | null = null;
  attacks = 0;
  shieldRaisedSwings = 0;
  projectileGuards = 0;
  explosions = 0;
  elapsedTicks = 0;
  constructor(
    readonly environment: FightEnvironment,
    readonly request: FightRequest,
    readonly protectedProgress: ProtectedAttackProgress,
    readonly endermanProgress: EndermanProgress,
    // Engagements supply their retained clock; standalone scenes use the same policy-derived construction path.
    readonly quarryProgress = new QuarryProgress(environment.survival.budgets, request.target.id,
      environment.policy.combat.quarry_wait_ticks, () => environment.bot.time?.age),
  ) {
    this.#target = request.target;
    this.quarryBudget = quarryProgress.open();
    this.tactics = new CombatTactics(AbortSignal.any([request.signal, this.dragonDefense.signal, this.responseRequired.signal, this.noProgress.signal]));
    this.responsiveness = new ExecutionScope({ bot: this.bot.username, operation: "combat", targetId: this.targetId });
    this.execution = new CombatExecution(this.responsiveness, (phase, completedEffects) =>
      this.reportDecision({ kind: "phase", targetId: this.targetId, phase, completedEffects }),
    );
    this.position = new CombatPosition(
      this.bot,
      this.navigation,
      this.target,
      this.dead,
      this.perception,
      () => this.policy.combat,
      this.survival.answered,
    );
    this.defendingAtStart = isThreat(this.bot, this.requestedTarget, this.perception);
  }
  get bot() {
    return this.environment.bot;
  }
  get navigation() {
    return this.environment.navigation;
  }
  get policy() {
    return this.environment.policy;
  }
  get perception() {
    return this.environment.perception;
  }
  get footingRecovery() {
    return this.environment.footingRecovery;
  }
  get survival() {
    return this.environment.survival;
  }
  get reportDecision() {
    return this.environment.reportDecision;
  }
  get requestedTarget() {
    return this.request.target;
  }
  /** A defensive focus changes physical mechanics, never the requested quarry. */
  focus(target: Parameters<Bot["attack"]>[0]): void {
    if (this.target === target) return;
    this.reportDecision({ kind: "retarget", from: this.target.id, to: target.id });
    this.#target = target;
    this.position.target = target;
  }
  get targetId() {
    return this.request.target.id;
  }
  get movement() {
    return this.request.movement;
  }
  get parentSignal() {
    return this.request.signal;
  }
  get ownerSignal() {
    return this.request.ownerSignal;
  }
  get pursuit() {
    return this.request.pursuit;
  }
  readonly result = <Kind extends FightOutcome["kind"]>(kind: Kind): CombatResult<Kind> => ({
    kind,
    targetId: this.targetId,
    attacks: this.attacks,
    stylesUsed: [...this.stylesUsed],
    weaponsUsed: [...this.weaponsUsed],
    shieldRaisedSwings: this.shieldRaisedSwings,
    projectileGuards: this.projectileGuards,
    explosions: this.explosions,
  });
  readonly failure = (observation: string): CombatOutcome => ({ ...this.result("failed"), observation });
  /** Reconsider only at observed boundaries; a selected recovery keeps this refuge alive. */
  readonly observeBoundary = (): void => {
    if (this.settled() || this.tactics.lifetime.aborted) return;
    // A health boundary cannot replace unresolved blast defence with an
    // ordinary hunt/recovery decision. Reconsider that response after clearance.
    const creepers = this.perception.creeperClearance.observe(this.perception.tick, this.perception.resolvedIds);
    const blast = creeperEscape({ creepers, clearancePending: this.perception.creeperClearance.pending, stationaryCommitment: false });
    if (blast) {
      this.perception.creeperClearance.require(creepers.filter(threat => blast.threatIds.includes(threat.id)));
      return;
    }
    const facts = observeCombatDecision(this.bot, {
      resolvedIds: this.perception.resolvedIds,
      attackerIds: this.perception.attackerIds,
      foes: this.perception.foes,
      perception: this.perception,
      policy: this.policy.combat,
      food: this.policy.food,
      survival: this.survival,
      blockedResponses: answeredResponses(this.bot, () => this.policy.effective, this.survival),
    });
    const purpose =
      this.movement === "hold"
        ? ({ kind: "contact_defence", targetId: this.targetId } as const)
        : ({
            kind: "pursuit",
            targetId: this.targetId,
            minimumHealth: this.recoveryTarget ?? this.request.minimumHealth,
          } as const);
    const protection = {
      returnable: this.position.canReturn(),
      atProtection: this.position.plan !== null && this.position.at(this.position.plan.protected),
      foodLow: this.bot.food < 18,
      foodAvailable: selectPolicyFood(this.bot, this.policy.food).food !== null,
    };
    const decision = decideFightBoundary(facts, purpose, protection);
    this.boundaryDecision = decision;
    const key = JSON.stringify(decision);
    if (key !== this.boundaryKey) {
      this.boundaryKey = key;
      this.reportDecision({
        kind: "response",
        evidence: {
          boundary: "fight",
          protection: { ...protection },
          selection: combatDecisionEvidence(facts, purpose, decideCombatResponse(facts, purpose)),
          decision: decision.kind === "respond" ? { kind: decision.kind } : { ...decision },
        },
      });
    }
    if (decision.kind === "recover") this.recoveryTarget = decision.health;
    if (decision.kind === "respond") this.responseRequired.abort("The shared decision selected a different response.");
  };
  /** One physics tick of the fight went by: count it and record where the focused target stands. */
  countTick(): void {
    this.elapsedTicks++;
    this.targetMotion.observe(this.target, this.elapsedTicks);
  }
  readonly settled = (): boolean => this.observed !== null || !this.requestedTarget.isValid;
  readonly reportProgress = (
    state: "started" | "ended" | CombatProgressChange,
    outcome: string | null = null,
    observation: string | null = null,
  ) => {
    const entity = this.bot.entities[this.targetId];
    this.reportDecision({
      kind: "engagement",
      state,
      targetId: this.targetId,
      targetDistance: entity?.isValid ? entity.position.distanceTo(this.bot.entity.position) : null,
      execution: this.execution.snapshot(this.attacks),
      outcome,
      observation,
      quarryStopPending: this.quarryStopPending,
    });
  };
  /** Exhaustion requests a stop; landing and blast clearance keep their physical owner until safe. */
  observeQuarryStop(recovering: boolean): void {
    this.quarryStopPending = this.request.pursuit?.signal.aborted === true || this.quarryBudget.exhausted;
    if (this.quarryStopPending && !this.parentSignal.aborted && !recovering &&
      !this.footingRecovery.needed && !this.perception.creeperClearance.pending &&
      this.execution.snapshot(this.attacks).phase !== "guard")
      this.noProgress.abort(this.request.pursuit?.signal.aborted
        ? this.request.pursuit.reason() : "No confirmed quarry damage within the engagement bound.");
  }
  /** Protected work belongs to the physical owner rather than the caller's pursuit clock. */
  pursuitActive(recovering: boolean): boolean {
    return this.movement === "pursue" && this.target === this.requestedTarget && !this.settled() &&
      !this.parentSignal.aborted && !this.noProgress.signal.aborted && !recovering &&
      !this.footingRecovery.needed && !this.footingRecovery.active && !this.perception.creeperClearance.pending &&
      this.boundaryDecision.kind === "fight" &&
      ["decide", "approach", "shoot", "swing", "hold"].includes(this.execution.snapshot(this.attacks).phase);
  }
  readonly noProgressLimit = (): CombatOutcome => this.request.pursuit?.signal.aborted ? ({
    ...this.result("unreachable"), observation: this.request.pursuit.reason(),
  }) : ({
    ...this.result("unreachable"), premise: "no_confirmed_damage",
    observation: `No confirmed damage to ${this.requestedTarget.name}#${this.targetId} during ${this.quarryProgress.limit} server ticks of fighting or ${serverPacedWallMs(this.quarryProgress.limit) / 1000} s.`,
  });
  readonly guardLimit = (): CombatOutcome => ({
    ...this.result("unreachable"),
    observation: `Ranged guard did not observe a finished volley within ${this.policy.combat.volley_wait_ticks} server ticks or ${serverPacedWallMs(this.policy.combat.volley_wait_ticks) / 1000} s.`,
  });
  readonly roofTargetHostile = () =>
    isThreat(this.bot, this.requestedTarget, this.perception) ||
    (this.movement === "pursue" &&
      this.heightLimitedTarget &&
      entityMetadata(this.bot, this.requestedTarget, "creepy") === true);
  [Symbol.dispose]() {
    this.protectedProgress.leave();
    this.endermanProgress.leave();
    this.quarryProgress.leave();
    this.responsiveness[Symbol.dispose]();
  }
}
