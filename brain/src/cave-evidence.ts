// Collect receipt classification for one brain step.
import { collectBlockResultSchema, type CollectCaves } from "#src/actions/collect-block/contract.js";
import type { Boldness } from "./persona.ts";

/** Cave evidence written alongside a completed or interrupted step. */
export interface StepCaves {
  readonly mode: "inherited" | "numeric";
  readonly boldness?: Boldness;
  readonly caution?: number;
  readonly exposure: number;
  readonly effectiveCaution: number;
  readonly accepted: boolean;
  readonly brokeCave: number;
  readonly brokeOpen: number;
  readonly brokeUnknown: number;
  readonly passedOverCave: number;
  readonly byChoice: number;
  readonly avoided: number;
  readonly forced: number;
  /** Runs ended by the play-safe cave radius with no cave block broken (plan 2026-12-11-l5-cave-draw D7). */
  readonly refused: number;
  /** Historical distance reference, not the probability of an actual choice. */
  readonly expectedSum: number;
  readonly expectedCount: number;
  readonly runs?: readonly Receipt[];
}

type Receipt = CollectCaves["runs"][number];

/** Add one run's observed outcome and its own policy weight. */
function addReceipt(previous: StepCaves | undefined, run: Receipt, accepted: boolean): StepCaves {
  const choice = run.brokeCave > 0 && (run.openInReach || accepted);
  const forced = run.brokeCave > 0 && !choice;
  const refused = run.refusedEnd === true && run.brokeCave === 0;
  const avoided = run.weighed && run.passedOverCave > 0 && run.brokeOpen > 0 && run.brokeCave === 0 && run.brokeUnknown === 0 && !refused;
  return {
    mode: run.mode, ...(run.boldness === undefined ? {} : { boldness: run.boldness }),
    ...(run.caution === undefined ? {} : { caution: run.caution }), exposure: run.exposure,
    effectiveCaution: run.effectiveCaution, accepted,
    brokeCave: (previous?.brokeCave ?? 0) + run.brokeCave,
    brokeOpen: (previous?.brokeOpen ?? 0) + run.brokeOpen,
    brokeUnknown: (previous?.brokeUnknown ?? 0) + run.brokeUnknown,
    passedOverCave: (previous?.passedOverCave ?? 0) + run.passedOverCave,
    byChoice: (previous?.byChoice ?? 0) + Number(choice), avoided: (previous?.avoided ?? 0) + Number(avoided),
    forced: (previous?.forced ?? 0) + Number(forced), refused: (previous?.refused ?? 0) + Number(refused),
    expectedSum: (previous?.expectedSum ?? 0) + (choice || avoided ? 1 - run.effectiveCaution : 0),
    expectedCount: (previous?.expectedCount ?? 0) + Number(choice || avoided),
    runs: [...(previous?.runs ?? []), structuredClone(run)],
  };
}

/** Accumulate distinct Body results; absent and legacy evidence remains unobserved. */
export function createCaveEvidence(accepted: boolean) {
  const seen = new WeakSet<object>();
  let caves: StepCaves | undefined;
  return {
    record(result: unknown): void {
      if (result === null || typeof result !== "object" || seen.has(result)) return;
      seen.add(result);
      const runs = collectBlockResultSchema.safeParse(result).data?.collected.caves?.runs;
      for (const run of runs ?? []) caves = addReceipt(caves, run, accepted);
    },
    snapshot(): StepCaves | undefined { return caves === undefined ? undefined : structuredClone(caves); },
  };
}
