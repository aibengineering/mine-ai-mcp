/**
 * A positional step cost supplied to the search by whoever knows something the
 * search cannot see for itself.
 *
 * Navigation prices terrain. It has no vocabulary for a mob, a claimed
 * building, or anything else that makes a cell worth avoiding for a reason
 * outside the block model, and it must not grow one: the observation the
 * search reads records an entity as an id, a position and a box, and the
 * classifiers all live in layers that import navigation rather than the other
 * way round. So the classification stays where it belongs and only its answer
 * arrives here, as a number per cell.
 *
 * A field is always a cost and never a prohibition. A zombie standing in the
 * only doorway must not make the room unreachable, and a prohibition that
 * appears and disappears as something moves makes the route oscillate. A price
 * composes with the costs already in the model and lets the search decide.
 */

import type { BlockPosition } from "./world/world.js";

/** A cost added to standing on a cell, frozen for the life of one search. */
export interface StepField {
  /** Ticks added to entering this cell. Called once per candidate cell, so it stays arithmetic. */
  readonly costAt: (x: number, y: number, z: number) => number;
  /**
   * Distinguishes two snapshots, and joins the identity of the search holding it.
   *
   * A run refuses to repeat a search whose identity it has already seen. Without
   * this the same question asked after the field moved would be read as the run
   * going in circles rather than as a new question.
   */
  readonly fingerprint: string;
}

/**
 * Supplies a fresh snapshot for each search. Registered once on the runtime.
 *
 * `null` means there is nothing to price right now, which is the common answer
 * and leaves the search identical to one with no field registered at all.
 */
export type StepFieldProvider = () => StepField | null;

/**
 * What a dark cell costs in one search (owner 2026-12-12: light 0 doubles a step, so a walk keeps to the open ground and the lit ways).
 *
 * A step field with two more answers. `heuristicScale` is the weight the search gives the goal estimate. Every dark cell costs a block's ticks
 * again, so the estimate (four ticks a block) promises half of what a search starting in the dark pays; unscaled, the search spreads over the
 * whole region before it commits (the repository's own count at 30 blocks: 87 nodes at the right scale, 1587 at a quarter of it). The careful
 * scale (1.5, plan 2026-12-11-l5-death-trips-a3) is taken only where a lit cell is near the start and the goal is within 40 blocks, so the
 * search finds the lit way it would miss at 2; everywhere else it is the merged 2.
 *
 * `progressScale` is the weight of the partial-route progress: always the merged scale (2 for a dark start), whatever `heuristicScale` is.
 * Lowering the progress as well broke the partial route (a3, finding 4): the open set orders at `heuristicScale`, the partial-route choice at
 * `progressScale`. Both are chosen once, at the search's start, and never change during it. The scales make the search greedier, never admissible.
 */
export interface DarkStepPrice extends StepField {
  readonly heuristicScale: number;
  readonly progressScale: number;
}

/**
 * Built once per search, from the cell the search starts in and the goal's estimate of the walk, in ticks (`goal.heuristic` of the start node,
 * unscaled); null when nothing is priced (not the overworld, or no light to read).
 */
export type DarkStepPriceProvider = (start: BlockPosition, estimateTicks: number) => DarkStepPrice | null;
