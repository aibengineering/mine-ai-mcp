// The shell estimate (D1): a pure read of what the hide's construction would do at this spot, so the hostile reflex
// never starts a hide whose shell cannot close. It mirrors `constructShelterPass` (`shelter-construction.ts`) on game
// data only: the carried cap blocks, the cells under the feet, the harvest tool, the loot table, the policy's terrain.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { selectHarvestTool, toolSelection } from "../../navigation/mineflayer/harvest-tool.js";
import { expectedDropOfBreak } from "../../navigation/processes/mining/expected-drop.js";
import { likeliestOrdinaryDrop } from "../../world/block-drops.js";
import { foreignRegionAt } from "../../world/protected-regions.js";
import { fullProtectionBlock } from "../positioning/combat/build-protection.js";
import { countCapBlocks, HIDE_CAP_BLOCKS } from "../positioning/combat/hide-blocks.js";
import { diggable, enclosedInPlace, shelterFeet, shelterShell, SIDES, solid } from "./shelter-cells.js";
import { HIDE_DEPTH, WALL_IN_BLOCKS } from "./shelter-construction.js";

export interface ShelterEstimate {
  readonly path: "enclosed" | "ring" | "shaft";
  readonly capBlocks: number;
  readonly shaftCells: number;
  readonly closes: boolean;
  readonly digTicks: number | null;
  readonly why: string | null;
}

type ShelterTerrain = { dig: boolean; place: boolean };
type MinecraftBlock = NonNullable<ReturnType<Bot["blockAt"]>>;

type ShaftCells = { cells: MinecraftBlock[]; foreign: boolean };

/**
 * The cells the shaft would dig from the feet down, at most `HIDE_DEPTH`: each needs a diggable cell under the body and a
 * solid one under that (`digShelterShaftCell`). A foreign protected region on such a cell fails the whole hide
 * (`foreignRegionShaftFailure`): `foreign` is set, and the cells above the region are kept for the reason.
 */
function shaftCellsOf(bot: Bot, feet: Vec3): ShaftCells {
  const cells: MinecraftBlock[] = [];
  for (let depth = 1; depth <= HIDE_DEPTH; depth += 1) {
    const below = bot.blockAt(feet.offset(0, -depth, 0));
    const under = bot.blockAt(feet.offset(0, -depth - 1, 0));
    if (!diggable(below) || !solid(under)) break;
    if (foreignRegionAt(bot, below.position)) return { cells, foreign: true };
    cells.push(below);
  }
  return { cells, foreign: false };
}

/** The ring: closes when the carried blocks fill every open cell of the shell, and the placement is allowed. */
function ringEstimate(bot: Bot, feet: Vec3, terrain: ShelterTerrain, capBlocks: number): ShelterEstimate {
  // `shelterShell` lists the cap twice (passage and home), so on open ground the count is 10 entries over 9 cells: the
  // ring's real cost there is 8 walls, the eave and the cap, which equals WALL_IN_BLOCKS.
  const open = shelterShell(feet).filter((cell) => !fullProtectionBlock(bot.blockAt(cell))).length;
  const closes = terrain.place && capBlocks >= open;
  let why: string | null = null;
  if (!closes) why = terrain.place ? `too few blocks to wall in here (${capBlocks} of ${open})` : "placing blocks is not permitted";
  return { path: "ring", capBlocks, shaftCells: 0, closes, digTicks: null, why };
}

/** Whether breaking `cell` with the tool the hide would pick leaves an item the cap is built from (O2). */
function dropCapsHide(bot: Bot, cell: MinecraftBlock, capNames: readonly string[]): boolean {
  const item = likeliestOrdinaryDrop(cell.name, bot.version);
  return item !== null && capNames.includes(item) && expectedDropOfBreak(bot, cell) === "drops";
}

/** A cap at `cap` rests on a solid side or a solid top (the shaft's own cells are air, and never beside a cap cell). */
function capRests(bot: Bot, cap: Vec3): boolean {
  return SIDES.some((side) => solid(bot.blockAt(cap.plus(side)))) || solid(bot.blockAt(cap.offset(0, 1, 0)));
}

/** The reason the shaft does not close, in the words the model reads; null when it closes. */
function shaftWhy(cells: readonly MinecraftBlock[], terrain: ShelterTerrain, capRest: boolean, capOpen: boolean): string | null {
  if (!terrain.place) return "placing blocks is not permitted";
  if (cells.length < 2 || !capRest) return "the ground under the bot cannot be dug deep enough";
  if (capOpen) return null;
  const first = cells[0]!;
  return first.canHarvest(null)
    ? "no block to cap a shelter"
    : `no block to cap a shelter, and ${first.name} drops nothing without a pickaxe`;
}

/**
 * The shaft: closes when the cap is tried (two cells or more, `capAttempted`), rests on a solid face, and a block is carried
 * or a dug cell drops one. `digTicks` is evidence only (O1): each cell's dig, one tool pick and ticks per cell.
 */
function shaftEstimate(bot: Bot, feet: Vec3, terrain: ShelterTerrain, capBlocks: number, capNames: readonly string[], shaft: ShaftCells): ShelterEstimate {
  const { cells, foreign } = shaft;
  const digTicks = cells.reduce(
    (total, cell) => total + Math.ceil(toolSelection(bot, cell, selectHarvestTool(bot, cell)).expectedTicks),
    0,
  );
  // A foreign region stops the shaft and fails the hide: no cap is tried, so nothing here closes.
  if (foreign) return { path: "shaft", capBlocks, shaftCells: cells.length, closes: false, digTicks, why: shaftWhy(cells, terrain, false, false) };
  const cap = feet.offset(0, 2 - cells.length, 0);
  const capRest = cells.length >= 2 && capRests(bot, cap);
  const capOpen = capBlocks > 0 || cells.some((cell) => dropCapsHide(bot, cell, capNames));
  const closes = terrain.place && capRest && capOpen;
  return { path: "shaft", capBlocks, shaftCells: cells.length, closes, digTicks, why: closes ? null : shaftWhy(cells, terrain, capRest, capOpen) };
}

/**
 * The shell the hide would close here, read with no change to the world or the inventory. The path mirrors the
 * construction's order: enclosed, then the shaft (`digShelterShaft` digs only with few blocks and terrain.dig), else the
 * ring. `blockNames` is the hide's own block list; the default is `HIDE_CAP_BLOCKS`.
 */
export function estimateShelter(bot: Bot, terrain: ShelterTerrain, blockNames?: readonly string[]): ShelterEstimate {
  const capNames = blockNames ?? HIDE_CAP_BLOCKS;
  const capBlocks = countCapBlocks(bot, capNames);
  const feet = shelterFeet(bot);
  if (enclosedInPlace(bot, blockNames)) return { path: "enclosed", capBlocks, shaftCells: 0, closes: true, digTicks: null, why: null };
  const shaft = terrain.dig && capBlocks < WALL_IN_BLOCKS ? shaftCellsOf(bot, feet) : { cells: [], foreign: false };
  if (shaft.cells.length === 0 && !shaft.foreign) return ringEstimate(bot, feet, terrain, capBlocks);
  return shaftEstimate(bot, feet, terrain, capBlocks, capNames, shaft);
}
