/** What a navigation run counts as it goes, and which counter each world-change classification lands in. */
import type { MutationClassification } from "../execution/mutations.js";
import type { MovementKind } from "../movements/movement.js";

/** The evidence fields the run counts as it goes: mutable here, copied into every outcome. */
export interface Counters {
  searches: number;
  searchSlices: number;
  plans: number;
  continuations: number;
  replans: number;
  movementAttempts: Partial<Record<MovementKind, number>>;
  breaks: number;
  placements: number;
  activations: number;
  expectedMutations: number;
  conflictingMutations: number;
  invalidatingChanges: number;
  irrelevantChanges: number;
}

/** Which counter each world-change classification lands in. */
export const CHANGE_COUNTER = {
  expected: "expectedMutations",
  conflicting: "conflictingMutations",
  invalidating: "invalidatingChanges",
  irrelevant: "irrelevantChanges",
} as const satisfies Record<MutationClassification, keyof Counters>;
