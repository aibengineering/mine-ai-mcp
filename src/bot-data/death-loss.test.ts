import assert from "node:assert/strict";
import test from "node:test";
import {
  type DeathRecord,
  type NothingLostReason,
  PILE_SCAN_RADIUS,
  itemsLostAtDeath,
  nothingLostReason,
  pileToRecover,
} from "./death-loss.js";

const HERE = { x: 0, y: 64, z: 0 };

/** A death in the overworld at the bot's feet, with one `a` stack carried and one `a` stack lost. */
function death(patch: Partial<DeathRecord> = {}): DeathRecord {
  return {
    dimension: "overworld",
    position: { ...HERE },
    observedAt: "t-last",
    worldTicksAgo: 100,
    carried: [{ item: "a", count: 2 }],
    ...patch,
  };
}

/** A death whose carried list was not recorded at all (an old payload). */
function unknownCarried(patch: Partial<DeathRecord> = {}): DeathRecord {
  const { carried: _carried, ...rest } = death(patch);
  return rest;
}

const EMPTY: { name: string; count: number }[] = [];
const HAS_ALL_A = [{ name: "a", count: 2 }];
const at = (x: number, y = 64, z = 0) => ({ x, y, z });

test("itemsLostAtDeath: what is missing per kind, largest first; an unrecorded carried list is unknown", () => {
  const cases: [string, DeathRecord["carried"], { name: string; count: number }[], [string, number][] | null][] = [
    ["an unrecorded carried list (null)", null, EMPTY, null],
    ["an unrecorded carried list (undefined)", undefined, EMPTY, null],
    ["nothing carried", [], EMPTY, []],
    ["a full return", [{ item: "a", count: 2 }], HAS_ALL_A, []],
    ["one missing item", [{ item: "a", count: 2 }], [{ name: "a", count: 1 }], [["a", 1]]],
    ["two kinds, largest first", [{ item: "a", count: 4 }, { item: "b", count: 1 }], [{ name: "a", count: 1 }], [["a", 3], ["b", 1]]],
    ["stacks of one kind added up", [{ item: "a", count: 2 }, { item: "a", count: 2 }], EMPTY, [["a", 4]]],
  ];
  for (const [label, carried, inventory, expected] of cases) {
    assert.deepEqual(itemsLostAtDeath(carried, inventory), expected, label);
  }
});

test("nothingLostReason: why a death left no pile, or null when it may still have one", () => {
  const cases: [string, DeathRecord, { name: string; count: number }[], NothingLostReason | null][] = [
    ["carried nothing", death({ carried: [] }), EMPTY, "carried_nothing"],
    ["everything back", death(), HAS_ALL_A, "came_back"],
    ["came back before checked", death({ pileChecked: true }), HAS_ALL_A, "came_back"],
    ["site already checked", death({ pileChecked: true }), EMPTY, "checked"],
    ["lost and not checked", death(), EMPTY, null],
    ["carried list unrecorded", unknownCarried(), EMPTY, null],
  ];
  for (const [label, last, inventory, expected] of cases) {
    assert.equal(nothingLostReason(last, inventory), expected, label);
  }
});

test("pileToRecover: a lost last death is the pile, however far away (no trip limit on the last)", () => {
  const last = death({ position: at(5000) });
  assert.deepEqual(pileToRecover(last, [last], EMPTY, HERE, "overworld"), { pile: last, beyond: null });
});

test("pileToRecover: an earlier pile exactly at the trip limit (800 blocks) is taken", () => {
  const last = death({ carried: [], observedAt: "t-last" });
  const earlier = death({ observedAt: "t-earlier", position: at(800) });
  assert.equal(pileToRecover(last, [last, earlier], EMPTY, HERE, "overworld").pile, earlier);
});

test("pileToRecover: an earlier pile one block past the trip limit (801 blocks) is refused and named as beyond", () => {
  const last = death({ carried: [], observedAt: "t-last" });
  const earlier = death({ observedAt: "t-earlier", position: at(801) });
  const result = pileToRecover(last, [last, earlier], EMPTY, HERE, "overworld");
  assert.equal(result.pile, null);
  assert.equal(result.beyond, earlier);
});

test("pileToRecover: the newest of two earlier piles is taken, not the nearest", () => {
  const last = death({ carried: [], observedAt: "t-last" });
  const newer = death({ observedAt: "t-newer", position: at(300) });
  const older = death({ observedAt: "t-older", position: at(10) });
  assert.equal(pileToRecover(last, [last, newer, older], EMPTY, HERE, "overworld").pile, newer);
});

test("pileToRecover: an earlier death is skipped when checked, when it carried nothing, in another dimension, or as the last death's own entry", () => {
  const last = death({ carried: [], observedAt: "t-last" });
  const skipped: [string, DeathRecord][] = [
    ["already checked", death({ observedAt: "t-earlier", position: at(10), pileChecked: true })],
    ["carried nothing", death({ observedAt: "t-earlier", position: at(10), carried: [] })],
    ["another dimension", death({ observedAt: "t-earlier", position: at(10), dimension: "the_nether" })],
    ["the last death's own entry", death({ observedAt: "t-last", position: at(10) })],
  ];
  for (const [label, earlier] of skipped) {
    assert.equal(pileToRecover(last, [last, earlier], EMPTY, HERE, "overworld").pile, null, label);
  }
});

test("pileToRecover: an earlier pile is taken whatever its carried record, its namespace prefix or its age", () => {
  const cases: [string, DeathRecord, string][] = [
    ["an unrecorded carried list", unknownCarried({ observedAt: "t-earlier", position: at(10) }), "overworld"],
    ["a minecraft:-prefixed death dimension", death({ observedAt: "t-earlier", position: at(10), dimension: "minecraft:overworld" }), "overworld"],
    ["a minecraft:-prefixed bot dimension", death({ observedAt: "t-earlier", position: at(10) }), "minecraft:overworld"],
    ["100 ticks old", death({ observedAt: "t-earlier", position: at(10), worldTicksAgo: 100 }), "overworld"],
    ["50000 ticks old", death({ observedAt: "t-earlier", position: at(10), worldTicksAgo: 50_000 }), "overworld"],
  ];
  for (const [label, earlier, botDimension] of cases) {
    const last = death({ carried: [], worldTicksAgo: earlier.worldTicksAgo });
    assert.equal(pileToRecover(last, [last, earlier], EMPTY, HERE, botDimension).pile, earlier, label);
  }
});

test("pileToRecover: what is back in the inventory is no pile, for the last death and for an earlier one", () => {
  const back = [{ name: "a", count: 2 }];
  const earlier = death({ observedAt: "e", position: at(10), carried: [{ item: "b", count: 1 }] });
  const olderBack = death({ observedAt: "o", position: at(20) });
  assert.equal(pileToRecover(death(), [earlier], back, HERE, "overworld").pile, earlier);
  assert.equal(pileToRecover(death({ carried: [] }), [olderBack], back, HERE, "overworld").pile, null);
});

test("pileToRecover: the trip limit is measured from the bot, not from the last death", () => {
  const last = death({ carried: [], position: at(2000) });
  const earlier = death({ observedAt: "e", position: at(10) });
  assert.equal(pileToRecover(last, [last, earlier], EMPTY, HERE, "overworld").pile, earlier);
});

test("pileToRecover: the trip limit is a 3-D distance", () => {
  const earlier = death({ observedAt: "e", position: at(800, 65) });
  assert.equal(pileToRecover(death({ carried: [] }), [earlier], EMPTY, HERE, "overworld").pile, null);
});

test("pileToRecover: beyond is the newest far pile, and none once a nearer older pile is found", () => {
  const far1 = death({ observedAt: "f1", position: at(900) });
  const far2 = death({ observedAt: "f2", position: at(1000) });
  const near = death({ observedAt: "n", position: at(10) });
  const none = death({ carried: [] });
  assert.deepEqual(pileToRecover(none, [far1, far2], EMPTY, HERE, "overworld"), { pile: null, beyond: far1 });
  assert.deepEqual(pileToRecover(none, [far1, near], EMPTY, HERE, "overworld"), { pile: near, beyond: null });
});

test("the pickup scan radius around one pile is 16 blocks", () => {
  assert.equal(PILE_SCAN_RADIUS, 16);
});
