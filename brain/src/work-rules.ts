// A rule text of the model's prompts as a named constant, so the text lives in one place and the build-words bench can
// import it. `WALL_FIRST_CLAUSE` is printed by `actions.ts` in the walls clause of the skill list (work and goal
// prompts). Plan 2026-11-29-build-engine-stages-order-registry-a3 T16.

/** The walls clause's order to send `build` first: its result names what is missing (after the facings of the line). */
export const WALL_FIRST_CLAUSE = "; send it first, before fetching anything: its result names exactly what is missing";
