import type { Goal } from "./goal.js";
import { nearGoal } from "./index.js";
import { DIG_REACH, prepareExcavation, type Excavation } from "../movements/excavation.js";
import type { DigContext, MovementPolicy } from "../movements/policy.js";
import { stationaryExcavation } from "../movements/stationary-excavation.js";
import { blockLabel, type BlockPosition, type Position3, type WorldView } from "../world/world.js";
import { waterMiningStance } from "../world/water.js";
import { bodyDependsOnBlock } from "../world/body-support.js";

/** The body that would dig: its feet cell, where it stands, and the world it reads. */
export interface ExcavationStance {
  readonly feet: BlockPosition;
  readonly stand: Position3;
  /** Nothing under the body carries it: no block is its sole support. */
  readonly floating: boolean;
  readonly world: WorldView;
  /** The world the support is read from: the live one for the body's actual start. */
  readonly supportWorld: WorldView;
  readonly digContext: DigContext;
}

type PreparedExcavation = Extract<Excavation, { readonly kind: "prepared" }>;

/** The excavation of `target` from this stance, or null when the stance may not dig it. */
export function excavationFromStance(stance: ExcavationStance, target: BlockPosition, policy: MovementPolicy): PreparedExcavation | null {
  const { feet, stand, world, digContext } = stance;
  // A stationary completion keeps its support. Underfoot excavation is
  // already a priced downward movement in the catalogue.
  if (target.x === feet.x && target.z === feet.z && target.y < feet.y) return null;
  if (
    Math.abs(target.x - feet.x) > DIG_REACH ||
    Math.abs(target.z - feet.z) > DIG_REACH ||
    Math.abs(target.y - feet.y - 1) > DIG_REACH
  )
    return null;
  if (bodyDependsOnBlock(stand, stance.floating, target, (x, y, z) => stance.supportWorld.blockAt(x, y, z))) return null;
  const body = world.blockAt(feet.x, feet.y, feet.z);
  // A dry target can still be slow or impossible to dig from a current.
  // Choose a stable stance; the mining process owns flow isolation.
  if (body.kind === "loaded" && body.traits.liquid === "water" &&
    !waterMiningStance((x, y, z) => world.blockAt(x, y, z), feet, digContext.onGround)) return null;
  const excavation = prepareExcavation({ world, policy, position: target, standing: stand, digContext });
  return excavation.kind === "unavailable" ? null : excavation;
}

/** Reaching a block is not completion: search must also pay for its excavation. */
export function excavateGoal(target: BlockPosition): Goal {
  const approach = nearGoal(target, DIG_REACH);
  return {
    resolve: (observation) => {
      const spatial = approach.resolve(observation);
      if (spatial.kind === "invalid") return spatial;
      return {
        kind: "active",
        revision: `excavate:${blockLabel(target)}`,
        heuristic: spatial.heuristic,
        isSatisfied: () => false,
        finish(state, context, digContext, actualStart) {
          const feet = state.node.feet;
          const stand = actualStart?.position ?? { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 };
          const world = state.overlay.view(context.world);
          const excavation = excavationFromStance({
            feet, stand, world, digContext,
            floating: actualStart ? actualStart.stance === "swimming" : !digContext.onGround,
            supportWorld: actualStart ? context.world : world,
          }, target, context.policy);
          return excavation === null ? null : stationaryExcavation(state, excavation, stand);
        },
      };
    },
  };
}
