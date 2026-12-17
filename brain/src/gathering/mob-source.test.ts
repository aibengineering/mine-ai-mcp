// How the brain reads a mob source's kept places from view_block_drops.
import assert from "node:assert/strict";
import test from "node:test";
import { mobSourceSchema } from "./mob-source.ts";

test("a mob source's kept place is read with the runtime's fields: an extra key is dropped, a count is a whole number of 0 or more", () => {
  const place = { x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 };
  const read = (sent: object) => mobSourceSchema.safeParse({ mob: "sheep", chance: 1, hostile: false, sightings: [sent] });
  assert.deepEqual(read({ ...place, aNewerRuntimesKey: 1 }).data?.sightings, [place]);
  assert.deepEqual(read({ ...place, count: 0 }).data?.sightings, [{ ...place, count: 0 }]);
  assert.equal(read({ ...place, count: -1 }).success, false);
  assert.equal(read({ ...place, count: 1.5 }).success, false);
});
