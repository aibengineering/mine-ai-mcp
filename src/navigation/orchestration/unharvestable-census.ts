/**
 * The unharvestable refusals one search's policy makes, counted by registry block identity: the census a
 * settled search reports, belonging to that search alone.
 */
import type { BreakEvaluation, MovementPolicy } from "../movements/policy.js";
import { type BlockPosition, blockKey } from "../world/world.js";

/**
 * The cells one search's policy refused as unharvestable, grouped by registry block identity. Each cell counts once
 * however often the search prices it, and the census belongs to that search alone.
 */
export class UnharvestableCensus {
  readonly #cells = new Map<number, Set<number>>();
  note(cell: BlockPosition, blockType: number): void {
    let cells = this.#cells.get(blockType);
    if (cells === undefined) this.#cells.set(blockType, (cells = new Set()));
    cells.add(blockKey(cell));
  }
  counts(): ReadonlyMap<number, number> {
    return new Map([...this.#cells].map(([blockType, cells]) => [blockType, cells.size]));
  }
}

/** The one place a refusal is counted, whichever half of the price made it. */
function noteRefusal(census: UnharvestableCensus, cell: BlockPosition, evaluation: BreakEvaluation): BreakEvaluation {
  const { decision } = evaluation;
  if (decision.kind === "prohibited" && decision.cause === "unharvestable" && decision.blockType !== undefined)
    census.note(cell, decision.blockType);
  return evaluation;
}

/**
 * The policy a search prices with: the run's own, with each unharvestable refusal of a dig noted in the search's census.
 * Both halves are wrapped: a dig under a falling column is priced through `evaluateBreak`, not `priceBreak`.
 */
export function censusingPolicy(policy: MovementPolicy, census: UnharvestableCensus): MovementPolicy {
  return {
    ...policy,
    priceBreak: (block, x, y, z, world) => noteRefusal(census, { x, y, z }, policy.priceBreak(block, x, y, z, world)),
    evaluateBreak: (block, position, world) => noteRefusal(census, position, policy.evaluateBreak(block, position, world)),
  };
}
