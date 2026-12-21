import assert from "node:assert/strict";
import test from "node:test";
import { packKey, unpackKey } from "./world.js";

test("a packed cell unpacks to the same cell, at both bounds of every axis", () => {
  const cells = [
    { x: 0, y: 0, z: 0 },
    { x: -1, y: -512, z: -1 },
    { x: 2 ** 20 - 1, y: 1535, z: -(2 ** 20) },
    { x: -(2 ** 20), y: 0, z: 2 ** 20 - 1 },
    { x: 123, y: -60, z: -4567 },
  ];
  for (const cell of cells) assert.deepEqual(unpackKey(packKey(cell.x, cell.y, cell.z)), cell);
});
