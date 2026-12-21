// The column of a rustic house as bots build it (live 2026-12-12, plan 2026-12-11-l5-home-record-a1): from the ground up a
// cobblestone footing, the door's two cells (or the room's floor and air), a log, two planks and a ridge on top.
import type { FakeCell } from "./fake-bot/index.js";

/** The ridge of the live houses: a bottom slab nobody can stand on (0.5 high, `block-geometry.ts` `standableTop`). */
export const BOTTOM_SLAB: FakeCell = { name: "oak_slab", properties: { type: "bottom", waterlogged: false } };

/** The two halves of an oak door, open or closed (an unset state reads as the registry's first value: `powered` true, so it is set). */
export function oakDoor(open: boolean): readonly [FakeCell, FakeCell] {
  return [{ name: "oak_door", properties: { half: "lower", open, powered: false } }, { name: "oak_door", properties: { half: "upper", open, powered: false } }];
}

/** Rows of the column above the footing (door feet = footing + 1): the ridge is five above the door's feet, as in the live houses. */
const RIDGE_ABOVE_FEET = 5;

/**
 * The house column at (x, z) over a footing at `footingY`: the footing, `body` and `head` (the door, or air), a log, two
 * planks, then `ridge`. Spread it into the fake's `cells`; the ground below is the fake's own.
 */
export function houseDoorColumn(x: number, z: number, footingY: number, parts: { body: FakeCell; head: FakeCell; ridge: FakeCell }): Record<string, FakeCell> {
  const feet = footingY + 1;
  return {
    [`${x},${footingY},${z}`]: "cobblestone",
    [`${x},${feet},${z}`]: parts.body,
    [`${x},${feet + 1},${z}`]: parts.head,
    [`${x},${feet + 2},${z}`]: "oak_log",
    [`${x},${feet + 3},${z}`]: "oak_planks",
    [`${x},${feet + 4},${z}`]: "oak_planks",
    [`${x},${feet + RIDGE_ABOVE_FEET},${z}`]: parts.ridge,
  };
}

/** A column inside the house: a planks floor at `floorY`, air up to the ridge, which is five above the floor's feet. */
export function houseRoomColumn(x: number, z: number, floorY: number, ridge: FakeCell): Record<string, FakeCell> {
  const feet = floorY + 1;
  return { [`${x},${floorY},${z}`]: "oak_planks", [`${x},${feet + RIDGE_ABOVE_FEET},${z}`]: ridge };
}

/** The protected region of a house standing on a footing: feet level up to the ridge, around x 3, z 0 and a few blocks each way. */
export function houseRegionAround(footingY: number, owner = "Tom") {
  return [{ regionId: 1, dimension: "overworld", min: { x: -8, y: footingY + 1, z: -8 }, max: { x: 12, y: footingY + 1 + RIDGE_ABOVE_FEET, z: 8 }, owner, label: "house", heldBy: "TestBot", peer: false }];
}
