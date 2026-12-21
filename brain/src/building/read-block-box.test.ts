import assert from "node:assert/strict";
import test from "node:test";
import { areaKey } from "../runtime-client.ts";
import { readBlockBox } from "./read-block-box.ts";

interface Box { readonly x: number; readonly y: number; readonly z: number; readonly half_width: number; readonly half_height: number }

/**
 * A `view_blocks` answer for each box asked, as the runtime gives it: the layers and rows of the box's cells and the kinds
 * of the names in them. A cell the runtime has not loaded is named `unloaded` by `name` (as `view-blocks.ts` names it).
 */
function worldView(name: (x: number, y: number, z: number) => string) {
  const reads: Box[] = [];
  const view = async (input: Record<string, unknown>) => {
    const box = input.box as Box;
    reads.push(box);
    const layers: { y: number; rows: { z: number; blocks: string[] }[] }[] = [];
    for (let y = box.y - box.half_height; y <= box.y + box.half_height; y += 1) {
      const rows: { z: number; blocks: string[] }[] = [];
      for (let z = box.z - box.half_width; z <= box.z + box.half_width; z += 1) {
        const blocks: string[] = [];
        for (let x = box.x - box.half_width; x <= box.x + box.half_width; x += 1) blocks.push(name(x, y, z));
        rows.push({ z, blocks });
      }
      layers.push({ y, rows });
    }
    const kinds = { dirt: { tool: "shovel", solid: true, full_cube: true, harvest: null }, air: { tool: null, solid: false, full_cube: false, harvest: null } };
    return { result: { blocks: { box: { layers, kinds }, find: null } } };
  };
  return { view, reads };
}

test("readBlockBox reads every cell of the box in boxes the runtime allows, and keeps only the cells inside it", async () => {
  const { view, reads } = worldView((x, y, z) => (y === 60 ? "dirt" : `stone${x}`));
  const area = await readBlockBox(view, { x: 0, y: 60, z: 0 }, { x: 19, y: 62, z: 9 });
  // 20 x 10 cells in boxes of 9 x 7 (x at 0, 9, 18; z at 0, 9; one y layer band): six reads, 600 cells kept.
  assert.equal(reads.length, 6);
  assert.equal(area.blocks.size, 20 * 3 * 10);
  assert.equal(area.blocks.get(areaKey(19, 60, 9)), "dirt");
  assert.equal(area.blocks.get(areaKey(7, 61, 3)), "stone7");
  assert.equal(area.blocks.has(areaKey(20, 60, 0)), false);
  assert.equal(area.blocks.has(areaKey(0, 63, 0)), false);
  assert.deepEqual(Object.keys(area.kinds).sort(), ["air", "dirt"]);
});

test("readBlockBox keeps a cell the runtime has not loaded under the name it gives, unloaded", async () => {
  const { view } = worldView((x) => (x === 4 ? "unloaded" : "dirt"));
  const area = await readBlockBox(view, { x: 0, y: 60, z: 0 }, { x: 9, y: 60, z: 0 });
  assert.equal(area.blocks.get(areaKey(4, 60, 0)), "unloaded");
  assert.equal(area.blocks.get(areaKey(9, 60, 0)), "dirt");
});
