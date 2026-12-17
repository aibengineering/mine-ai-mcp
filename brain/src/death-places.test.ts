// Death histories are grouped by their newest positions and filtered by game time.
import assert from "node:assert/strict";
import test from "node:test";
import { deathPlaces } from "./death-places.ts";
import { snapshotWith } from "./prompt-fixtures.ts";

const death = (x: number, y: number, z: number, worldTicksAgo: number | null, minutesAgo = 3, cause = "fell") => ({ dimension: "overworld", position: { x, y, z }, observedAt: "2026-12-05T00:00:00Z", minutesAgo, worldTicksAgo, carried: null, cause });

test("groups by newest position, filters the window and dimension, and preserves causes", () => {
  const recentDeaths = [death(977, 87, -8, 200), death(970, 80, -15, 900, 3, "fire"), death(960, 70, -30, 2400), death(0, 64, 0, 30000)];
  const places = deathPlaces({ ...snapshotWith([]), position: { x: 977, y: 87, z: -8 }, recentDeaths });
  assert.equal(places.length, 2);
  assert.deepEqual(places.map((p) => p.count), [2, 1]);
  assert.deepEqual(places[0]?.causes, ['"fell"', '"fire"']);
  const boundary = deathPlaces({ ...snapshotWith([]), recentDeaths: [death(0, 64, 0, 23999), death(40, 64, 0, 24001), { ...death(80, 64, 0, 1), dimension: "the_nether" }] });
  assert.equal(boundary.length, 1);
  for (const [age, count] of [[23999, 1], [24000, 1], [24001, 0]] as const) {
    assert.equal(deathPlaces({ ...snapshotWith([]), recentDeaths: [death(0, 64, 0, age)] }).length, count);
  }
  const causes = ["a".repeat(60), "a".repeat(60), "b".repeat(61), "third"].map((cause, index) => death(0, 64, 0, index, 3, cause));
  assert.deepEqual(deathPlaces({ ...snapshotWith([]), recentDeaths: causes })[0]?.causes, [`"${"a".repeat(60)}"`, `"${"b".repeat(59)}…"`]);
});

test("only a recent newest unknown-age death joins", () => {
  const base = snapshotWith([]);
  assert.equal(deathPlaces({ ...base, recentDeaths: [death(0, 64, 0, null), death(40, 64, 0, null)] }).length, 1);
  assert.equal(deathPlaces({ ...base, recentDeaths: [death(0, 64, 0, null, 20)] }).length, 0);
});

test("radius includes 16 blocks in three dimensions, but excludes farther deaths", () => {
  const recentDeaths = [death(0, 64, 0, 1), death(0, 80, 0, 2), death(0, 80.1, 0, 3)];
  assert.deepEqual(deathPlaces({ ...snapshotWith([]), recentDeaths }).map((p) => p.count), [2, 1]);
});
