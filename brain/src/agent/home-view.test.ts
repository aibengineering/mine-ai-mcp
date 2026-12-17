// Tests of the home's detail in the places list (plan 2026-12-11-l5-home-record Task 4): its temporary parts, its bed and its chests inside its box.
import assert from "node:assert/strict";
import test from "node:test";
import type { HomeRecord } from "../mind.ts";
import type { BotSnapshot, KnownContainer } from "../runtime-client.ts";
import { homeChestRoom, homeDetail } from "./home-view.ts";

type Respawn = BotSnapshot["respawn"];

const DOOR = { x: 0, y: 64, z: 2 };
const BOX = { min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 } };
const finishedHome: HomeRecord = {
  name: "the small medieval house you built",
  door: DOOR,
  facing: "north",
  dimension: "overworld",
  ...BOX,
  house: { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {}, dimension: "overworld" },
};
const temporaryHome: HomeRecord = { ...finishedHome, house: { ...finishedHome.house, materials: { wall: "cobblestone", window: "air", roof: "oak_planks" } } };
const DOOR_TEXT = "door 0 64 2 facing north";
const chest = (x: number, slotCount: number | null, usedSlots: number): KnownContainer => ({ x, y: 64, z: 4, blockName: "chest", slotCount, usedSlots });

test("the bed clause: a bed respawn point inside the house's box is the home's bed; any other respawn is no bed", () => {
  const bed = (position: { x: number; y: number; z: number }): Respawn => ({ kind: "bed", position, distance: 3 });
  const cases: [string, Respawn | undefined, string][] = [
    ["a bed inside the box", bed({ x: 0, y: 64, z: 3 }), "; your bed there is your respawn point"],
    ["a bed on the far corner of the box", bed(BOX.max), "; your bed there is your respawn point"],
    ["a bed one block past the box", bed({ x: BOX.max.x + 1, y: 64, z: 3 }), "; no bed there is known as your respawn point"],
    ["world spawn inside the box", { kind: "world_spawn", position: { x: 0, y: 64, z: 3 }, distance: 912 }, "; no bed there is known as your respawn point"],
    ["last wake inside the box", { kind: "last_wake", position: { x: 0, y: 64, z: 3 }, distance: 4 }, "; no bed there is known as your respawn point"],
    ["no respawn point", null, "; no bed there is known as your respawn point"],
    ["respawn not read yet", undefined, ""],
  ];
  for (const [name, respawn, clause] of cases) {
    assert.equal(homeDetail(finishedHome, respawn, null), `${DOOR_TEXT}${clause}`, name);
  }
});

test("the chest clause counts the chests inside the box: slots used of the slots known, never-opened ones named", () => {
  const cases: [string, KnownContainer[] | null, string][] = [
    ["two inside and one outside", [chest(0, 27, 5), chest(1, 27, 4), chest(9, 27, 27)], "; chests there: 2 (9 of 54 slots used)"],
    ["one never opened and one opened", [chest(0, null, 0), chest(1, 27, 5)], "; chests there: 2 (5 slots used, 1 never opened)"],
    ["only one outside the box", [chest(9, 27, 5)], "; no chest there"],
    ["no chest at all", [], "; no chest there"],
    ["chests not read yet", null, ""],
  ];
  for (const [name, chests, clause] of cases) {
    assert.equal(homeDetail(finishedHome, undefined, chests), `${DOOR_TEXT}${clause}`, name);
  }
});

test("the chest clause names what the inside chests hold: the 4 most plentiful kinds summed over the chests, then how many kinds more", () => {
  const holding = (x: number, usedSlots: number, items: { item: string; count: number }[]): KnownContainer => ({ ...chest(x, 27, usedSlots), items });
  const chests = [
    holding(0, 8, [{ item: "cobblestone", count: 300 }, { item: "oak_log", count: 64 }, { item: "sand", count: 3 }]),
    holding(1, 4, [{ item: "cobblestone", count: 20 }, { item: "bread", count: 12 }, { item: "dirt", count: 5 }, { item: "torch", count: 1 }]),
    holding(9, 27, [{ item: "diamond", count: 900 }]),
  ];
  assert.equal(homeDetail(finishedHome, undefined, chests), `${DOOR_TEXT}; chests there: 2 (12 of 54 slots used: 320 cobblestone, 64 oak_log, 12 bread, 5 dirt, 2 more kinds)`, "the chest outside the box is not counted");
  const four = [holding(0, 4, [{ item: "b", count: 5 }, { item: "a", count: 5 }, { item: "c", count: 7 }, { item: "d", count: 1 }])];
  assert.equal(homeDetail(finishedHome, undefined, four), `${DOOR_TEXT}; chests there: 1 (4 of 27 slots used: 7 c, 5 a, 5 b, 1 d)`, "four kinds: no 'more kinds'; equal counts by name");
  const five = [holding(0, 5, [{ item: "a", count: 5 }, { item: "b", count: 4 }, { item: "c", count: 3 }, { item: "d", count: 2 }, { item: "e", count: 1 }])];
  assert.equal(homeDetail(finishedHome, undefined, five), `${DOOR_TEXT}; chests there: 1 (5 of 27 slots used: 5 a, 4 b, 3 c, 2 d, 1 more kinds)`, "five kinds: one kind more");
  const mixed = [holding(0, 1, [{ item: "cobblestone", count: 64 }]), chest(1, null, 0)];
  assert.equal(homeDetail(finishedHome, undefined, mixed), `${DOOR_TEXT}; chests there: 2 (1 slots used, 1 never opened: 64 cobblestone)`, "a never opened chest adds no kind");
  const emptied = [{ ...chest(0, 27, 0), items: [] }];
  assert.equal(homeDetail(finishedHome, undefined, emptied), `${DOOR_TEXT}; chests there: 1 (0 of 27 slots used)`, "an opened chest holding nothing: today's text");
});

test("the temporary clause names each temporary part in build order with its block, air named open; a finished home has none", () => {
  assert.equal(homeDetail(temporaryHome, undefined, null), `${DOOR_TEXT}; temporary: wall cobblestone, roof oak_planks, window open`);
  assert.equal(homeDetail(finishedHome, undefined, null), DOOR_TEXT);
});

test("the home's detail puts the temporary clause, the bed and the chests in that order", () => {
  const bedInside: Respawn = { kind: "bed", position: { x: 0, y: 64, z: 3 }, distance: 2 };
  assert.equal(
    homeDetail(temporaryHome, bedInside, [chest(0, 27, 5), chest(1, 27, 4)]),
    `${DOOR_TEXT}; temporary: wall cobblestone, roof oak_planks, window open; your bed there is your respawn point; chests there: 2 (9 of 54 slots used)`,
  );
});

test("homeChestRoom holds the kinds the inside chests hold a full stack of, summed over them; an unopened, empty or outside chest adds none", () => {
  const holding = (x: number, usedSlots: number, items: { item: string; count: number }[]): KnownContainer => ({ ...chest(x, 27, usedSlots), items });
  const heldOf = (chests: KnownContainer[]) => [...homeChestRoom(finishedHome, chests).held].sort();
  assert.deepEqual(heldOf([holding(0, 8, [{ item: "cobblestone", count: 300 }, { item: "oak_log", count: 64 }])]), ["cobblestone", "oak_log"]);
  assert.deepEqual(heldOf([holding(0, 1, [{ item: "cobblestone", count: 40 }]), holding(1, 1, [{ item: "cobblestone", count: 24 }])]), ["cobblestone"], "summed over the chests");
  assert.deepEqual(heldOf([chest(0, null, 0)]), [], "never opened");
  assert.deepEqual(heldOf([chest(0, 27, 0)]), [], "opened and empty");
  assert.deepEqual(heldOf([holding(9, 1, [{ item: "dirt", count: 64 }])]), [], "outside the box");
  assert.deepEqual(heldOf([]), [], "no chest");
  assert.equal(homeChestRoom(finishedHome, []).chests, 0);
});
