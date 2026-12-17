// Tests of `AgentMemory.homeStoreRoom`: how far home is and whether a chest there can take items (plan 2026-12-11-l6-storage-stock Task 4).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { HomeRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { KnownContainer } from "../runtime-client.ts";
import { FakeRuntime, testPersona, vanillaItemFamilies } from "../testing.ts";
import { AgentMemory } from "./agent-memory.ts";

const DOOR = { x: 0, y: 64, z: 2 };
const HOME: HomeRecord = { name: "the small medieval house you built", door: DOOR, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 }, house: { size: "small", style: "medieval", facing: "north", door: DOOR, materials: {}, dimension: "overworld" } };
const chest = (x: number, slotCount: number | null, usedSlots: number): KnownContainer => ({ x, y: 64, z: 4, blockName: "chest", slotCount, usedSlots });
const memoryWith = (runtime: FakeRuntime) => new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));

/** A memory with `HOME` whose home read found `containers`, the bot standing at `x` in `dimension`. */
async function readHome(containers: KnownContainer[], x = 40, dimension = "overworld"): Promise<AgentMemory> {
  const runtime = new FakeRuntime();
  runtime.containers = containers;
  runtime.snapshot = { ...runtime.snapshot, dimension, position: { x, y: 64, z: 2 } };
  const memory = memoryWith(runtime);
  memory.setHome(HOME);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  return memory;
}

test("homeStoreRoom is null with no home, before the first read, and with the bot or the home in another dimension", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const empty = memoryWith(runtime);
  assert.equal(empty.homeStoreRoom(), null, "no home");
  empty.setHome(HOME);
  assert.equal(empty.homeStoreRoom(), null, "a home not read yet");
  assert.equal((await readHome([chest(0, 27, 3)], 40, "the_nether")).homeStoreRoom(), null, "the bot in the Nether");
  const nether: HomeRecord = { ...HOME, dimension: "the_nether", house: { ...HOME.house, dimension: "the_nether" } };
  const elsewhere = memoryWith(runtime);
  elsewhere.setHome(nether);
  await elsewhere.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(elsewhere.homeStoreRoom(), null, "the home in the Nether, the bot in the overworld");
});

test("homeStoreRoom: the distance is horizontal from the door to the bot, rounded; room is an inside chest with a free slot or never opened", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const cases: [string, KnownContainer[], { room: boolean; chests: number }][] = [
    ["one inside chest with a free slot", [chest(0, 27, 26)], { room: true, chests: 1 }],
    ["one inside chest never opened", [chest(0, null, 0)], { room: true, chests: 1 }],
    ["one inside chest, full, and one outside with room", [chest(0, 27, 27), chest(9, 27, 3)], { room: false, chests: 1 }],
    ["only an outside chest", [chest(9, 27, 3)], { room: false, chests: 0 }],
    ["no chest", [], { room: false, chests: 0 }],
  ];
  for (const [name, containers, expected] of cases) {
    const memory = await readHome(containers, 40.4);
    assert.deepEqual(memory.homeStoreRoom(), { distance: 40, held: new Set<string>(), ...expected }, name);
  }
});

test("homeStoreRoom carries the kinds the inside chests hold a full stack of (the held kinds of the home)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const memory = await readHome([{ ...chest(0, 27, 2), items: [{ item: "cobblestone", count: 64 }, { item: "bread", count: 3 }] }, { ...chest(9, 27, 0), items: [{ item: "dirt", count: 64 }] }]);
  assert.deepEqual(memory.homeStoreRoom()?.held, new Set(["cobblestone"]), "bread is short of a stack; the chest outside the box holds none");
});

test("homeStoreRoom measures from the position it is given, else from where the bot stood at the last read", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const memory = await readHome([chest(0, 27, 3)], 40);
  assert.equal(memory.homeStoreRoom()?.distance, 40);
  assert.equal(memory.homeStoreRoom({ position: { x: 3, y: 90, z: -2 }, dimension: "overworld" })?.distance, 5, "horizontal: the height counts for nothing");
  assert.equal(memory.homeStoreRoom({ position: { x: 3, y: 90, z: -2 }, dimension: "the_nether" }), null, "another dimension");
});

// Red on the old code: readHomeChests read the family container, so a carried hopper changed the read and forced a re-read (D3.6: a hopper is no storage container).
test("a carried hopper does not re-read the home's chests; a carried chest does", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  let reads = 0;
  runtime.knownContainers = async () => { reads += 1; return [chest(0, 27, 3)]; };
  const memory = memoryWith(runtime);
  memory.setHome(HOME);
  const now = monotonicNow();
  await memory.refreshHome(runtime, runtime.snapshot, now);
  assert.equal(reads, 1, "the first read");
  const carrying = (name: string) => ({ ...runtime.snapshot, inventory: [{ name, count: 1, families: vanillaItemFamilies(name) }] });
  await memory.refreshHome(runtime, carrying("hopper"), now);
  assert.equal(reads, 1, "a carried hopper is no change to the read");
  await memory.refreshHome(runtime, carrying("chest"), now);
  assert.equal(reads, 2, "a carried chest is a change to the read");
});

// Review 2026-12-12 storage F1: a store_items that found no free cell is kept for this home, so the next full inventory is not sent home again.
const MINUTE = 60_000;
const FAILED_STEP_MS = 30 * MINUTE;

/** A memory with `HOME` read with one full inside chest, the failed store kept; `runtime.containers` is what the next read finds. */
async function keptNoFreeCell(): Promise<{ memory: AgentMemory; runtime: FakeRuntime }> {
  const runtime = new FakeRuntime();
  runtime.containers = [chest(0, 27, 27)];
  const memory = memoryWith(runtime);
  memory.setHome(HOME);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(memory.noFreeCellKept(), false, "nothing kept before a store_items failed");
  memory.keepNoFreeCell();
  assert.equal(memory.noFreeCellKept(), true);
  return { memory, runtime };
}

test("a kept no-free-cell lasts while the home's chests, box and house are the same, and ends after 30 minutes (T10: each side of the bound)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { memory } = await keptNoFreeCell();
  await clock.advance(FAILED_STEP_MS - 1);
  assert.equal(memory.noFreeCellKept(), true, "29 min 59.999 s");
  await clock.advance(1);
  assert.equal(memory.noFreeCellKept(), false, "30 min");
});

test("a kept no-free-cell ends when a chest of the home is added, removed or gets room, or its box or house record changes (improve_house, a new home); the same record again keeps it", async () => {
  const another: HomeRecord = { ...HOME, door: { x: 30, y: 64, z: 2 }, min: { x: 27, y: 63, z: -1 }, max: { x: 33, y: 70, z: 5 }, house: { ...HOME.house, door: { x: 30, y: 64, z: 2 } } };
  const rows: [string, { containers?: KnownContainer[]; home?: HomeRecord }, boolean][] = [
    ["one more chest", { containers: [chest(0, 27, 27), { ...chest(1, 27, 27), z: 3 }] }, false],
    ["one less", { containers: [] }, false],
    ["one with room", { containers: [chest(0, 27, 26)] }, false],
    ["the same record again", { home: HOME }, true],
    ["improve_house: new materials", { home: { ...HOME, house: { ...HOME.house, materials: { roof: "oak_planks" } } } }, false],
    ["a bigger box", { home: { ...HOME, max: { ...HOME.max, x: 5 } } }, false],
    ["another home", { home: another }, false],
  ];
  for (const [name, change, kept] of rows) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { memory, runtime } = await keptNoFreeCell();
    if (change.containers !== undefined) {
      runtime.containers = change.containers;
      await clock.advance(31_000);
    }
    if (change.home !== undefined) memory.setHome(change.home);
    await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
    assert.equal(memory.noFreeCellKept(), kept, name);
  }
});

test("a no-free-cell kept for one set of chests is not back when they return to it after a change; a restart keeps nothing", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { memory, runtime } = await keptNoFreeCell();
  runtime.containers = [chest(0, 27, 26)];
  await clock.advance(31_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(memory.noFreeCellKept(), false);
  runtime.containers = [chest(0, 27, 27)];
  await clock.advance(31_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(memory.noFreeCellKept(), false, "the change cleared it for good");
  const restarted = memoryWith(runtime);
  restarted.setHome(HOME);
  await restarted.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(restarted.noFreeCellKept(), false, "not kept over a restart");
});

test("keeping a no-free-cell with no home read keeps nothing", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const memory = memoryWith(new FakeRuntime());
  memory.keepNoFreeCell();
  memory.setHome(HOME);
  memory.keepNoFreeCell();
  assert.equal(memory.noFreeCellKept(), false);
});
