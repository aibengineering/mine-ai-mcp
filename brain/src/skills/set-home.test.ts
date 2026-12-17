// Tests of the set_home skill: which own house becomes the home, and the two refusals (plan 2026-12-11-l5-home-record Task 3).
import assert from "node:assert/strict";
import test from "node:test";
import { AgentMemory } from "../agent/agent-memory.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { planTemplate } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, testPersona } from "../testing.ts";
import { houseBox } from "../building/house-site.ts";
import { holdsFeet, ownHousesOf, SET_HOME_RANGE } from "./set-home.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** An own small medieval house facing north: its box lies south of the door (x -4..4, z 0..8 at door 0 64 2). */
function houseAt(name: string, door: { x: number; y: number; z: number }, extra: Partial<NonNullable<KnownPlace["house"]>> = {}, own = true): KnownPlace {
  return { name, detail: `door ${door.x} ${door.y} ${door.z} facing north`, ...(own && { own: true }), house: { size: "small", style: "medieval", door, facing: "north", materials: {}, dimension: "overworld", ...extra } };
}

/** The bot at `position`, knowing `places`; `homes` collects what the skill sets. */
function setUp(position: { x: number; y: number; z: number }, places: readonly KnownPlace[]) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position };
  const homes: HomeRecord[] = [];
  const context = contextFor(runtime, { style: "medieval", ownHouses: () => places, setHome: (home) => homes.push(home), home: () => homes.at(-1) ?? null });
  return { context, homes };
}

const A = houseAt("house A", { x: 8, y: 64, z: 11 });
const B = houseAt("house B", { x: 12, y: 64, z: 2 });

test("standing inside a house's box makes that house the home, even when another door is nearer", async () => {
  // (8.5, 64, 6.5) is in B's box (x 8..16, z 0..8); A's door (8 64 11) is 4.5 blocks away, B's door 5.7.
  const { context, homes } = setUp({ x: 8.5, y: 64, z: 6.5 }, [A, B]);
  const result = await runStep({ skill: "set_home" }, context);
  assert.deepEqual(result, { status: "done", detail: "this is your home now: house B, door 12 64 2" });
  assert.equal(homes.length, 1);
  const box = houseBox(planTemplate(templateFor("medieval-small")!, { door: B.house!.door, facing: "north" }).batches.flat());
  assert.deepEqual(homes[0], { name: "house B", door: B.house!.door, facing: "north", dimension: "overworld", ...box, house: B.house });
});

test("outside every box the nearest door within 16 blocks is the home, and 17 blocks is too far", async () => {
  const near = houseAt("house A", { x: 16, y: 64, z: 0 });
  const at16 = setUp({ x: 0, y: 64, z: 0 }, [near]);
  assert.equal(SET_HOME_RANGE, 16);
  assert.deepEqual(await runStep({ skill: "set_home" }, at16.context), { status: "done", detail: "this is your home now: house A, door 16 64 0" });
  assert.equal(at16.homes[0]?.name, "house A");
  const far = houseAt("house A", { x: 17, y: 64, z: 0 });
  const at17 = setUp({ x: 0, y: 64, z: 0 }, [far]);
  assert.deepEqual(await runStep({ skill: "set_home" }, at17.context), { status: "failed", detail: "no house of yours within 16 blocks; the nearest is house A 17 blocks away (door 17 64 0)" });
  assert.deepEqual(at17.homes, []);
  const two = setUp({ x: 0, y: 64, z: 0 }, [houseAt("far one", { x: 14, y: 64, z: 0 }), houseAt("near one", { x: 10, y: 64, z: 0 })]);
  assert.equal((await runStep({ skill: "set_home" }, two.context)).status, "done");
  assert.equal(two.homes[0]?.name, "near one", "the nearer of two doors within range");
});

test("a house built for someone else is never the home, and no own house is said as it is", async () => {
  const ordered = houseAt("the small medieval house you built for Steve", { x: 2, y: 64, z: 2 }, {}, false);
  // The skill context lists only own houses; a house that is not own is refused even when handed in.
  const { context, homes } = setUp({ x: 2.5, y: 64, z: 4.5 }, [ordered]);
  assert.deepEqual(await runStep({ skill: "set_home" }, context), { status: "failed", detail: "you have built no house of your own" });
  assert.deepEqual(homes, []);
  const none = setUp({ x: 0, y: 64, z: 0 }, []);
  assert.deepEqual(await runStep({ skill: "set_home" }, none.context), { status: "failed", detail: "you have built no house of your own" });
});

test("a house in another dimension is not chosen, and the refusal says why", async () => {
  const nether = houseAt("nether house", { x: 2, y: 64, z: 2 }, { dimension: "the_nether" });
  const { context, homes } = setUp({ x: 2.5, y: 64, z: 4.5 }, [nether]);
  assert.deepEqual(await runStep({ skill: "set_home" }, context), { status: "failed", detail: "you have no house of your own in this dimension (overworld)" });
  assert.deepEqual(homes, []);
  const both = setUp({ x: 2.5, y: 64, z: 4.5 }, [nether, houseAt("overworld house", { x: 6, y: 64, z: 2 })]);
  assert.equal((await runStep({ skill: "set_home" }, both.context)).status, "done");
  assert.equal(both.homes[0]?.name, "overworld house");
});

test("the own houses listed are one per door, the home under its house name, others as they were", () => {
  const record: HomeRecord = { name: "the small medieval house you built", door: B.house!.door, facing: "north", dimension: "overworld", min: { x: 8, y: 62, z: 0 }, max: { x: 16, y: 69, z: 8 }, house: { ...B.house!, materials: { wall: "dirt" } } };
  const older = houseAt("the small medieval house you built", A.house!.door, { materials: { wall: "dirt" } });
  const newer = houseAt("the small medieval house you built", A.house!.door);
  const sameNameAsHome = houseAt(record.name, B.house!.door);
  const ordered = houseAt("the small medieval house you built for Steve", { x: 40, y: 64, z: 2 }, {}, false);
  const nether = houseAt("nether hut", A.house!.door, { dimension: "the_nether" });
  const listed = ownHousesOf([older, sameNameAsHome, newer, ordered, nether, { name: "a well", detail: "x" }], record);
  assert.deepEqual(listed.map((place) => place.name), [newer.name, "nether hut", record.name], "one per door and dimension, the latest note, the ordered house and a plain place out");
  assert.equal(listed[0], newer);
  assert.deepEqual(listed.at(-1)?.house, { ...record.house, dimension: "overworld" }, "the home's house is the record's, not its learned copy");
  assert.deepEqual(ownHousesOf([older], null), [older]);
});

test("the house already home is said done without a new record", async () => {
  const { context, homes } = setUp({ x: 12.5, y: 64, z: 4.5 }, [B]);
  assert.equal((await runStep({ skill: "set_home" }, context)).status, "done");
  assert.equal(homes.length, 1);
  assert.deepEqual(await runStep({ skill: "set_home" }, context), { status: "done", detail: "this is your home now: house B, door 12 64 2" });
  assert.equal(homes.length, 1, "the same door and dimension: nothing saved twice");
});

test("a door just over 16 blocks away is refused with a distance over 16, never 16", async () => {
  const { context, homes } = setUp({ x: -0.4, y: 64, z: 0.5 }, [houseAt("house A", { x: 16, y: 64, z: 0 })]);
  assert.deepEqual(await runStep({ skill: "set_home" }, context), { status: "failed", detail: "no house of yours within 16 blocks; the nearest is house A 17 blocks away (door 16 64 0)" });
  assert.deepEqual(homes, []);
});

/** The north-facing small medieval house B's box and the feet positions on each side of each of its six bounds. */
const BOX_B = houseBox(planTemplate(templateFor("medieval-small")!, { door: B.house!.door, facing: "north" }).batches.flat());

test("the box holds the feet from its minimum cell to its maximum cell, on every axis", () => {
  const { min, max } = BOX_B;
  const feet = (x: number, y: number, z: number) => holdsFeet(B as never, { x, y, z });
  const inside = { x: min.x + 1.5, y: min.y + 1.5, z: min.z + 1.5 };
  assert.equal(feet(inside.x, inside.y, inside.z), true);
  for (const [axis, low, high] of [["x", min.x, max.x], ["y", min.y, max.y], ["z", min.z, max.z]] as const) {
    const at = (value: number) => feet(...(["x", "y", "z"] as const).map((name) => name === axis ? value : inside[name]) as [number, number, number]);
    assert.equal(at(low - 0.01), false, `${axis} just under its minimum`);
    assert.equal(at(low), true, `${axis} at its minimum`);
    assert.equal(at(high + 0.99), true, `${axis} at the end of its maximum cell`);
    assert.equal(at(high + 1), false, `${axis} past its maximum`);
  }
});

test("on the box's edge the house holding the feet wins over a nearer door, one step out it does not", async () => {
  const west = A; // door 8 64 11: nearer than B's door from B's west edge
  const east = houseAt("house C", { x: 22, y: 64, z: 6 }); // nearer than B's door from B's east edge
  const row = async (x: number) => {
    const { context, homes } = setUp({ x, y: 64, z: 6.5 }, [west, B, east]);
    assert.equal((await runStep({ skill: "set_home" }, context)).status, "done");
    return homes[0]?.name;
  };
  assert.equal(await row(BOX_B.min.x), "house B");
  assert.equal(await row(BOX_B.min.x - 0.01), "house A");
  assert.equal(await row(BOX_B.max.x + 0.99), "house B");
  assert.equal(await row(BOX_B.max.x + 1), "house C");
});

/** A bot at `position` knowing `places`, wired as the agent wires it: the real memory, the real own-house list. */
function wired(position: { x: number; y: number; z: number }, places: readonly KnownPlace[]) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_sign", count: 1 }] };
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  for (const place of places) memory.learnPlace(place);
  const saved: HomeRecord[] = [];
  const context = contextFor(runtime, {
    style: "medieval", ownHouse: () => memory.houseToImprove(), ownHouses: () => ownHousesOf(memory.places, memory.home),
    remember: (place) => memory.learnPlace(place), home: () => memory.home, setHome: (home) => { saved.push(home); memory.setHome(home); },
  });
  return { runtime, memory, context, saved };
}

const TEMPORARY = { materials: { wall: "dirt", roof: "dirt" } };
const FINISHED_AT_40 = houseAt("the other house", { x: 40, y: 64, z: 2 });

test("home set, improved, replaced: the old home stays a place in its improved state, and set_home twice saves once", async () => {
  const { runtime, memory, context, saved } = wired({ x: 0.5, y: 64, z: 4.5 }, [houseAt("the first house", { x: 0, y: 64, z: 2 }, TEMPORARY), FINISHED_AT_40]);
  assert.equal((await runStep({ skill: "set_home" }, context)).status, "done");
  assert.equal((await runStep({ skill: "set_home" }, context)).status, "done");
  assert.equal(saved.length, 1, "the same house twice saves one record");
  assert.deepEqual(memory.knownPlaces().filter((place) => place.home === true).map((place) => place.name), ["your home: the first house"]);
  assert.equal((await runStep({ skill: "improve_house" }, context)).status, "done");
  assert.deepEqual(memory.home?.house.materials, {});
  runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 64, z: 4.5 } };
  assert.equal((await runStep({ skill: "set_home" }, context)).status, "done");
  assert.equal(memory.home?.name, "the other house");
  assert.equal(memory.houseToImprove(), null, "the first house was improved while it was the home: its place says so");
  const first = memory.knownPlaces().filter((place) => place.name === "the first house");
  assert.deepEqual(first.at(-1)?.house?.materials, {}, "the latest note of the first house is its improved state");
  assert.equal(memory.knownPlaces().filter((place) => place.home === true).length, 1);
});

test("an old note with no dimension is the home's copy too: listed once, no temporary house left after improving", async () => {
  const old: KnownPlace = { name: "the old house", detail: "door 0 64 2 facing north", own: true, house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt" } } };
  const { memory, context } = wired({ x: 0.5, y: 64, z: 4.5 }, [old]);
  assert.equal((await runStep({ skill: "set_home" }, context)).status, "done");
  assert.deepEqual(memory.knownPlaces().map((place) => place.name), ["your home: the old house"]);
  assert.equal((await runStep({ skill: "improve_house" }, context)).status, "done");
  assert.equal(memory.houseToImprove(), null);
});
