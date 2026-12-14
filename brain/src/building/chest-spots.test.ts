import assert from "node:assert/strict";
import test from "node:test";
import { chestSpots, type Position } from "./blueprint.ts";
import { house, HOUSE_SIZES } from "./house.ts";
import { STYLES } from "./styles.ts";
import { areaKey, type BlockArea } from "../runtime-client.ts";

const DOOR: Position = { x: 0, y: 64, z: 0 };

/** The small house of a style, as `planHouse` builds it. */
function smallHouse(styleId: string) {
  return house({ ...HOUSE_SIZES.small, ...STYLES.get(styleId)!.house });
}

/** A world read where every cell near the door is air, then `blocks` replaces some of them. */
function openArea(blocks: Record<string, string> = {}): BlockArea {
  const cells = new Map<string, string>();
  for (let x = DOOR.x - 4; x <= DOOR.x + 4; x += 1) {
    for (let y = DOOR.y - 1; y <= DOOR.y + 3; y += 1) {
      for (let z = DOOR.z - 4; z <= DOOR.z + 4; z += 1) cells.set(areaKey(x, y, z), "air");
    }
  }
  for (const [key, block] of Object.entries(blocks)) cells.set(key, block);
  return { blocks: cells, kinds: {} };
}

/** A spot at the door's height, in the world frame relative to the door. */
const at = (x: number, z: number): Position => ({ x, y: DOOR.y, z });
const key = (position: Position) => areaKey(position.x, position.y, position.z);

test("the spots are the interior air cells at the door's height, farthest from the door first, for each facing", () => {
  // The small house's interior is 3 by 3 behind the door; the cell straight inside the door is not a spot.
  const expected: Record<"north" | "east" | "south" | "west", Position[]> = {
    north: [at(-1, 3), at(1, 3), at(0, 3), at(-1, 2), at(1, 2), at(0, 2), at(-1, 1), at(1, 1)],
    east: [at(-3, -1), at(-3, 1), at(-3, 0), at(-2, -1), at(-2, 1), at(-2, 0), at(-1, -1), at(-1, 1)],
    south: [at(-1, -3), at(1, -3), at(0, -3), at(-1, -2), at(1, -2), at(0, -2), at(-1, -1), at(1, -1)],
    west: [at(3, -1), at(3, 1), at(3, 0), at(2, -1), at(2, 1), at(2, 0), at(1, -1), at(1, 1)],
  };
  for (const styleId of STYLES.keys()) {
    for (const facing of ["north", "east", "south", "west"] as const) {
      assert.deepEqual(chestSpots(smallHouse(styleId), DOOR, facing, [], openArea()), expected[facing], `${styleId} ${facing}`);
    }
  }
});

test("a cell with a block in it, or a block above it, is no spot", () => {
  // A bed's two cells at (-1, 2) and (-1, 3), a crafting table at (1, 2), and stone above (1, 1).
  const area = openArea({
    [key(at(-1, 2))]: "white_bed",
    [key(at(-1, 3))]: "white_bed",
    [key(at(1, 2))]: "crafting_table",
    [key({ ...at(1, 1), y: 65 })]: "stone",
  });
  assert.deepEqual(chestSpots(smallHouse("medieval"), DOOR, "north", [], area), [at(1, 3), at(0, 3), at(0, 2), at(-1, 1)]);
});

test("a taken spot and its side neighbours are no spots, and with every spot taken none is left", () => {
  const house3 = smallHouse("medieval");
  // (0, 3) and (-1, 2) touch the taken cell along a side (a chest beside a chest is a double chest); (0, 2) only at a corner, so it stays.
  assert.deepEqual(chestSpots(house3, DOOR, "north", [at(-1, 3)], openArea()), [at(1, 3), at(1, 2), at(0, 2), at(-1, 1), at(1, 1)]);
  const every = chestSpots(house3, DOOR, "north", [], openArea());
  assert.equal(every.length, 8);
  assert.deepEqual(chestSpots(house3, DOOR, "north", every, openArea()), []);
});

test("no spot is the doorstep outside the front wall, whatever the overhang", () => {
  for (const overhang of [0, 1, 2]) {
    const blueprint = house({ width: 5, depth: 5, wallHeight: 3, roof: "gable", overhang });
    const outside = chestSpots(blueprint, DOOR, "north", [], openArea()).filter((spot) => spot.z <= DOOR.z);
    assert.deepEqual(outside, [], `overhang ${overhang}`);
  }
});
