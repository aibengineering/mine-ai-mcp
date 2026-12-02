/**
 * The structures the `build` step knows how to build (its `structure` field). A second structure adds its id here and
 * its builder in `skills.ts` `BUILDERS`: the type checker refuses an id without one. No import of `skills/` here:
 * `actions.ts` imports this file.
 */
export const STRUCTURE_IDS = ["house", "wall"] as const;

export type StructureId = (typeof STRUCTURE_IDS)[number];

/** The words a structure's results use: its `entry` (the cell its step's x y z names) and its `noun` ("the house you built"). */
export const STRUCTURE_WORDS: Readonly<Record<StructureId, { readonly entry: string; readonly noun: string }>> = {
  house: { entry: "door", noun: "house" },
  wall: { entry: "start", noun: "wall" },
};
