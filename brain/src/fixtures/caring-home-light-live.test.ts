// The 8 goal calls of Tom's light need, recorded in the first live run of Tasks 1-8: light-1 run1 (calls 1-4) and storage-1 run1
// (calls 5-8), `brain.jsonl` records of kind "objective" at weight 1, the weighted value taken as urgency. Needs are listed in the
// order the finders gave them (ties keep it). Text and `basic` are not recorded: they do not decide `shown`.
// Source and table: .agent/plans/2026-12-11-l6-light-at-home-a1.md "What the plan reads".
import type { CaringKind, CaringNeed } from "../caring-finders.ts";

const need = (kind: CaringKind, urgency: number): CaringNeed => ({ kind, urgency, text: "", basic: false });

/** The needs of each recorded call, in the recorded order. */
export const RECORDED_CALLS: readonly (readonly CaringNeed[])[] = [
  [need("bed", 0.75), need("chest", 0.7), need("tool_wear", 0.6), need("tool_upgrade", 0.55), need("home_light", 0.55), need("food", 0.35)],
  [need("bed", 0.75), need("chest", 0.7), need("tool_wear", 0.6), need("tool_upgrade", 0.55), need("home_light", 0.55)],
  [need("chest", 0.7), need("tool_wear", 0.6), need("tool_upgrade", 0.55), need("home_light", 0.55)],
  [need("chest", 0.7), need("tool_upgrade", 0.55), need("home_light", 0.55)],
  [need("chest", 0.7), need("tool_wear", 0.6), need("tool_upgrade", 0.55), need("home_light", 0.55)],
  [need("chest", 0.7), need("tool_wear", 0.6), need("tool_wear", 0.6), need("tool_upgrade", 0.55), need("home_light", 0.55)],
  [need("tool_wear", 0.6), need("tool_wear", 0.6), need("tool_upgrade", 0.55), need("home_light", 0.55)],
  [need("tool_wear", 0.6), need("tool_wear", 0.6), need("tool_wear", 0.6), need("tool_upgrade", 0.55), need("home_light", 0.55)],
];
