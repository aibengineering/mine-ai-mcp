/**
 * Where a falling body lands against the cells a step accepts as its arrival.
 *
 * `observedArrival` serves the drop and the gap jump alike. A drop or jump lists one or two valid arrivals (`validArrivals`: the landing cell and the next one along the run). The
 * second exists so a landing carried one cell on by its momentum is not a movement failure; held `forward` in the air
 * adds 0.02 a tick against 0.91 inertia, which carries a long fall far past it (plan 2026-12-13-l6fix-long-drop).
 */
import { PLAYER_HALF_WIDTH, airborneTravel } from "../../world/player-physics.js";
import { type BlockPosition, type Position3, blockPosition, samePosition } from "../world/world.js";
import type { PlannedStep } from "../movements/movement.js";
import type { MovementSnapshot } from "./movement-controller.js";

export function observedArrival(
  position: Position3,
  arrivals: readonly BlockPosition[],
  onGround: boolean,
): BlockPosition | undefined {
  const cell = blockPosition(position);
  return arrivals.find(
    (arrival) =>
      samePosition(arrival, cell) ||
      (onGround &&
        cell.x === arrival.x &&
        cell.z === arrival.z &&
        position.y >= arrival.y - 0.5 &&
        position.y < arrival.y),
  );
}

/**
 * How far along the run a body's centre may be and still stand in the farthest arrival: that arrival's centre projected on
 * the run (from the run's start centre), plus half a cell, less the body's half width.
 */
function arrivalLimitAlongRun(
  arrivals: readonly BlockPosition[],
  start: Position3,
  direction: { readonly x: number; readonly z: number },
): number {
  const farthest = Math.max(
    ...arrivals.map((arrival) => (arrival.x + 0.5 - start.x) * direction.x + (arrival.z + 0.5 - start.z) * direction.z),
  );
  return farthest + 0.5 - PLAYER_HALF_WIDTH;
}

/**
 * Would the game's air physics, with the controls held, carry a falling body beyond the farthest arrival?
 *
 * Asked from the second air tick (the tick that leaves the ground ends on ground inertia, not an air move), never on a
 * climbable (its own handling), and never for a body still short of the edge or above the takeoff height. One arrival
 * means the drop releases at its edge instead, so it is never asked there.
 */
export class LongFallWatch {
  readonly #limit: number;
  #airborneTicks = 0;

  /**
   * `start` is the run's start centre and `direction` its unit vector; `distance` the run's length to the landing centre
   * (the body leaves the takeoff cell half a cell short of it).
   */
  constructor(
    readonly step: PlannedStep,
    readonly start: Position3,
    readonly direction: { readonly x: number; readonly z: number },
    readonly distance: number,
  ) {
    this.#limit = arrivalLimitAlongRun(step.validArrivals, start, direction);
  }

  /**
   * Take in one tick (it counts the air ticks, so call it once per controller tick, never twice or skipped on a tick that
   * keeps the controller) and answer: does holding forward land the body beyond every arrival? `forwardHeld` is the control
   * the game just applied. The body's last displacement is the snapshot's `velocity`, which `airborneTravel` takes.
   */
  observeTick(snapshot: MovementSnapshot, forwardHeld: boolean): boolean {
    const { position, velocity } = snapshot;
    const { start, direction, step } = this;
    this.#airborneTicks = snapshot.onGround ? 0 : this.#airborneTicks + 1;
    if (step.validArrivals.length < 2 || snapshot.onGround || snapshot.climbing || this.#airborneTicks < 2) return false;
    const projected = (position.x - start.x) * direction.x + (position.z - start.z) * direction.z;
    if (projected < this.distance - 0.5 + PLAYER_HALF_WIDTH || position.y >= step.from.y) return false;
    const forwardMove = velocity.x * direction.x + velocity.z * direction.z;
    const travel = airborneTravel(forwardMove, velocity.y, position.y - step.to.y, forwardHeld);
    return projected + travel > this.#limit;
  }
}
