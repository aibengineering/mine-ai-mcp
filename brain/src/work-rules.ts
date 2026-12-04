// The rule texts of the work prompt, as named constants, so each text lives in one place and T21's bench can import
// them. `DONE_RULE` and `COMPASS_RULE` are printed by `llm-mind.ts` (work tier only); `WALL_FIRST_CLAUSE` is printed by
// `actions.ts` in the walls clause of the skill list (work and goal prompts). Plan
// 2026-11-29-build-engine-stages-order-registry-a3 T16.

/** A reached objective is answered done at once; a made thing is not a given one (a give step must have succeeded). */
export const DONE_RULE = "- When the objective is reached, answer done at once, before anything for your own goal or for an objective set aside (they go on after it). Answer done only when the steps so far did every part of it: making something for\n  someone is not giving it to them (a give step must have succeeded); never claim what no step did.";

/** The axes of the coordinates: x grows east, z south (the rule line beside the coordinates rule). */
export const COMPASS_RULE = "x grows toward east and z toward south (north is -z, west is -x).";

/** The walls clause's order to send `build` first: its result names what is missing (after the facings of the line). */
export const WALL_FIRST_CLAUSE = "; send it first, before fetching anything: its result names exactly what is missing";
