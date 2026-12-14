import type { CombatPerception } from "../../perception/combat/observations.js";
import type { HostileKnowledge } from "../../perception/combat/threats.js";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "../../policy/combat/contract.js";
import { DEFAULT_FOOD_POLICY, type FoodPolicy, type SurvivalPolicy } from "../../policy/contract.js";
import type { SurvivalResources } from "../../state/resources.js";
import type { FootingRecovery } from "../../responses/footing.js";
import type { TurnYieldOptions } from "../../../utils/turn-yield.js";

/** Automatic responses retain footing through effect settlement and recovery cleanup. */
export interface FootingClaim {
  enter(): void;
  leave(): void;
  owned(): boolean;
}

/** Nested phases share a balanced claim; cancellation never resets another phase's ownership. */
export function createFootingClaim(): FootingClaim {
  let owners = 0;
  return {
    enter: () => { owners++; },
    leave: () => { owners--; },
    owned: () => owners > 0,
  };
}

/** Decision inputs combine observed relationships with the admitted operation's state. */
export interface HostileContext extends HostileKnowledge {
  readonly survival?: SurvivalResources;
  readonly policy?: Readonly<CombatPolicy>;
  readonly food?: Readonly<FoodPolicy>;
  readonly blockedResponses?: ReadonlySet<string>;
}

/** Physical responses borrow these from the runtime owner; they never create a second memory or sensor. */
export interface ResponseContext extends HostileContext {
  readonly footingRecovery?: FootingRecovery;
  readonly footingClaim?: FootingClaim;
  readonly survival: SurvivalResources;
  readonly policy: Readonly<CombatPolicy>;
  readonly food: Readonly<FoodPolicy>;
  readonly perception: Pick<CombatPerception, "read" | "observedHits" | "creeperClearance" | "tick" | "resolvedIds">;
  /** The clock and turn of the response loops that can go round with no wait; absent in production. */
  readonly turnYield?: TurnYieldOptions;
}

/** Combat scopes read combat and food; navigation reads its live policy at the runtime boundary. */
export function contextPolicy(
  context: Pick<HostileContext, "policy" | "food">,
): () => Readonly<Pick<SurvivalPolicy, "combat" | "food">> {
  return () => ({ combat: context.policy ?? DEFAULT_COMBAT_POLICY, food: context.food ?? DEFAULT_FOOD_POLICY });
}
