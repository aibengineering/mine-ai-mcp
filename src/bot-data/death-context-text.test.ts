import assert from "node:assert/strict";
import test from "node:test";
import { describeDeathContext } from "./death-context-text.js";
import type { PlayerDeathContext } from "./event-log.js";

const bare: PlayerDeathContext = {
  lastAlive: null,
  food: 20,
  held: null,
  armour: { head: null, chest: null, legs: null, feet: null },
  carriesWeapon: false,
  bestMelee: null,
  carried: [],
  enclosed: false,
  respawn: null,
};

const withPlace = (place: PlayerDeathContext["place"]): PlayerDeathContext => ({ ...bare, place });

test("a death in a cave reads its depth below the surface, floored death y", () => {
  const context = withPlace({ inCave: true, surfaceY: 59, hostiles: [] });
  assert.equal(
    describeDeathContext(context, 54.7),
    "held nothing; armour none; food 20; last health not seen; in the open; cave, 5 blocks below the surface; no hostile near; respawn unknown",
  );
});

test("depth is floored death y against the surface: open sky above it, 1 block (singular) at 0 and 1, plural from 2", () => {
  const place = { inCave: false, surfaceY: 59, hostiles: [] };
  const cases: Array<[number, string]> = [
    [60, "open sky"],
    [59.5, "open sky"],
    [59, "1 block below the surface"],
    [58.2, "1 block below the surface"],
    [57, "2 blocks below the surface"],
  ];
  for (const [deathY, depth] of cases) {
    assert.match(describeDeathContext(withPlace(place), deathY), new RegExp(`; ${depth};`), `death y ${deathY}`);
  }
});

test("no surface means depth unknown", () => {
  const context = withPlace({ inCave: false, surfaceY: null, hostiles: [] });
  assert.match(describeDeathContext(context, 64), /; depth unknown; no hostile near;/);
});

test("hostiles name their species, a count above one as x N, at most three species", () => {
  const context = withPlace({
    inCave: false,
    surfaceY: 63,
    hostiles: [
      { name: "zombie", count: 2, nearest: 3 },
      { name: "skeleton", count: 1, nearest: 7 },
      { name: "creeper", count: 1, nearest: 9 },
      { name: "spider", count: 4, nearest: 12 },
    ],
  });
  assert.match(describeDeathContext(context, 64), /; hostiles near: zombie x2, skeleton, creeper; respawn/);
});

test("no place recorded adds neither depth nor hostile text", () => {
  assert.equal(
    describeDeathContext(bare, 64),
    "held nothing; armour none; food 20; last health not seen; in the open; respawn unknown",
  );
});
