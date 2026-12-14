import test from "node:test";
import assert from "node:assert/strict";
import { animalsNearby } from "./animals-nearby.ts";
import type { NearbyMob } from "./status-snapshot.ts";

const loaded: NearbyMob[] = [
  { name: "cow", kind: "animal", hostile: false, count: 3, distance: 14.4 },
  { name: "villager", kind: "passive", hostile: false, count: 1, distance: 5 },
  { name: "iron_golem", kind: "mob", hostile: false, count: 1, distance: 7 },
  { name: "bat", kind: "ambient", hostile: false, count: 1, distance: 9 },
  { name: "cod", kind: "water_creature", hostile: false, count: 1, distance: 11 },
  { name: "zombie", kind: "hostile", hostile: true, count: 1, distance: 3 },
  { name: "pig", kind: "animal", hostile: false, count: 1, distance: 21.6 },
  { name: "sheep", kind: "animal", hostile: false, count: 2, distance: 0 },
];

test("only the animal category, in snapshot order; no loaded mobs give no animals", () => {
  assert.deepEqual(animalsNearby(loaded), ["3 cow 14 blocks away", "1 pig 22 blocks away", "2 sheep 0 blocks away"]);
  assert.deepEqual(animalsNearby([]), []);
});

test("a hostile mob of the animal type (hoglin, zombie horse) is not an animal", () => {
  const hostileAnimals: NearbyMob[] = [
    { name: "hoglin", kind: "animal", hostile: true, count: 1, distance: 4 },
    { name: "zombie_horse", kind: "animal", hostile: true, count: 1, distance: 4 },
  ];
  assert.deepEqual(animalsNearby(hostileAnimals), []);
});

test("without a kind (an older runtime), every entry not hostile is an animal", () => {
  const withoutKind = loaded.map(({ kind: _kind, ...mob }) => mob);
  assert.deepEqual(animalsNearby(withoutKind), [
    "3 cow 14 blocks away",
    "1 villager 5 blocks away",
    "1 iron_golem 7 blocks away",
    "1 bat 9 blocks away",
    "1 cod 11 blocks away",
    "1 pig 22 blocks away",
    "2 sheep 0 blocks away",
  ]);
});
