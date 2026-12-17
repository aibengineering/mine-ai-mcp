import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { liveBlockReader } from "../navigation/index.js";
import { createFakeBot, type FakeBotOptions } from "../test-support/fake-bot/index.js";
import { CAVE_READS_PER_SCAN, caveReader } from "./cave.js";

type Cells = NonNullable<FakeBotOptions["cells"]>;
const point = (x: number, y: number, z: number) => ({ x, y, z });
const opening = (x = 0, z = 0): Cells => ({ [`${x},64,${z}`]: "air", [`${x},65,${z}`]: "air" });

function fixture(cells: Cells, groundY = 70) {
  const harness = createFakeBot({ cells, groundY });
  return { ...harness, reader: caveReader(harness.bot, { readsPerScan: 100_000 }) };
}

test("two dry air cells with a roof five above the head form a cave", () => {
  assert.equal(fixture(opening()).reader.inCave(point(0, 64, 0)), true);
});

test("one-high air and air with only three blocks above the head are not caves", () => {
  assert.equal(fixture({ "0,64,0": "air" }).reader.inCave(point(0, 64, 0)), false);
  assert.equal(fixture(opening(), 68).reader.inCave(point(0, 64, 0)), false);
});

test("a canopy is passed and a lake bed is the surface", () => {
  const canopy = fixture({ "0,70,0": "oak_log", "0,71,0": "oak_leaves" }, 63);
  assert.equal(canopy.reader.inCave(point(0, 64, 0)), false);
  const lake = fixture({ "0,64,0": "water", "0,65,0": "water", "0,59,0": "air", "0,60,0": "air" }, 63);
  assert.equal(lake.reader.inCave(point(0, 64, 0)), false);
  assert.equal(lake.reader.inCave(point(0, 59, 0)), false);
});

test("an overhang two above the head is open and one five above is a cave", () => {
  assert.equal(fixture({ "0,67,0": "stone" }, 63).reader.inCave(point(0, 64, 0)), false);
  assert.equal(fixture({ "0,70,0": "stone" }, 63).reader.inCave(point(0, 64, 0)), true);
});

test("cave targets include roofs, wall tops and reach edges, but exclude the target's own cell", () => {
  for (const { x, y, z, want, groundY = 75, target = point(0, 64, 0) } of [
    { x: 0, y: 64, z: 0, want: true, groundY: 70, target: point(0, 66, 0) },
    { x: 0, y: 64, z: 0, want: true, groundY: 70, target: point(1, 66, 0) },
    { x: 3, y: 67, z: 3, want: true },
    { x: -3, y: 61, z: -3, want: true },
    { x: 4, y: 64, z: 0, want: false },
    { x: 0, y: 60, z: 0, want: false },
    { x: 0, y: 68, z: 0, want: false },
    { x: 0, y: 64, z: 0, want: false },
    { x: 0, y: 63, z: 0, want: true },
    { x: 0, y: 65, z: 0, want: true },
  ]) {
    const { reader } = fixture({ [`${x},${y},${z}`]: "air", [`${x},${y + 1},${z}`]: "air" }, groundY);
    assert.equal(reader.caveTarget(target), want, `${x},${y},${z}`);
  }
});

test("a low surface hint rules out cave cells and targets without spending the scan budget", () => {
  const { bot } = createFakeBot({ groundY: 63 });
  const base = liveBlockReader(bot);
  let reads = 0;
  const reader = caveReader(bot, { heightHint: () => 64, read: (x, y, z) => { reads++; return base(x, y, z); } });
  assert.equal(reader.inCave(point(0, 64, 0)), false);
  assert.equal(reader.caveTarget(point(0, 64, 0)), false);
  assert.equal(reads, 0);
});

test("a cached target answer is refreshed after a cave closes or its chunk unloads", () => {
  const { bot, world } = createFakeBot({ groundY: 70, cells: opening() });
  const reader = caveReader(bot, { readsPerScan: 100_000 });
  assert.equal(reader.caveTarget(point(1, 66, 0)), true);
  assert.equal(reader.caveTarget(point(1, 66, 0)), true);
  world.setCell(new Vec3(0, 64, 0), "stone");
  reader.beginScan();
  assert.equal(reader.caveTarget(point(1, 66, 0)), false);
  bot._client.emit("unload_chunk", { chunkX: 0, chunkZ: 0 });
  world.setCell(new Vec3(0, 64, 0), "void");
  reader.beginScan();
  assert.equal(reader.caveTarget(point(1, 66, 0)), null);
});

test("open ground, an open cliff and a block two under grass are not cave targets", () => {
  const { reader } = fixture({ "1,64,0": "stone", "1,65,0": "stone", "1,66,0": "stone", "1,67,0": "stone", "1,68,0": "stone", "1,69,0": "stone", "1,70,0": "stone" }, 63);
  assert.equal(reader.caveTarget(point(0, 63, 0)), false);
  assert.equal(reader.caveTarget(point(1, 65, 0)), false);
  assert.equal(reader.caveTarget(point(0, 61, 0)), false);
});

test("an unloaded column stays unknown rather than becoming an open surface", () => {
  const { bot } = createFakeBot({ groundY: 63, loadedColumns: [] });
  const reader = caveReader(bot);
  assert.equal(reader.inCave(point(0, 64, 0)), null);
  assert.equal(reader.caveTarget(point(0, 64, 0)), null);
});

test("a changed or unloaded column invalidates a reader's cached answer", () => {
  const { bot, world } = createFakeBot({ groundY: 70, cells: opening() });
  const reader = caveReader(bot);
  assert.equal(reader.inCave(point(0, 64, 0)), true);
  world.setCell(new Vec3(0, 64, 0), "void");
  reader.beginScan();
  assert.equal(reader.inCave(point(0, 64, 0)), null);
  world.setCell(new Vec3(0, 64, 0), "stone");
  reader.beginScan();
  assert.equal(reader.inCave(point(0, 64, 0)), false);
});

test("a new roof invalidates an existing open-column memo", () => {
  const { bot, world } = createFakeBot({ groundY: 63 });
  const reader = caveReader(bot);
  assert.equal(reader.inCave(point(0, 64, 0)), false);
  world.setCell(new Vec3(0, 70, 0), "stone");
  reader.beginScan();
  assert.equal(reader.inCave(point(0, 64, 0)), true);
});

test("a column already read is reused and a dug stale hint still finds the surface", () => {
  const { bot } = createFakeBot({ cells: opening(), groundY: 70 });
  const base = liveBlockReader(bot);
  let reads = 0;
  const reader = caveReader(bot, { read: (x, y, z) => { reads++; return base(x, y, z); }, heightHint: () => 80 });
  assert.equal(reader.inCave(point(0, 64, 0)), true);
  const first = reads;
  assert.equal(reader.inCave(point(0, 64, 0)), true);
  assert.equal(reads, first);
});

test("a scan stays within its read budget and later scans resume", () => {
  const { bot } = createFakeBot({ groundY: 70 });
  const base = liveBlockReader(bot);
  let reads = 0;
  const reader = caveReader(bot, { read: (x, y, z) => { reads++; return base(x, y, z); }, readsPerScan: 10 });
  reader.beginScan();
  assert.equal(reader.inCave(point(0, 64, 0)), null);
  assert.ok(reads <= 10);
  let answer: boolean | null = null;
  for (let i = 0; i < 100 && answer === null; i++) { reader.beginScan(); answer = reader.inCave(point(0, 64, 0)); }
  assert.equal(answer, false);
  assert.ok(CAVE_READS_PER_SCAN > 0);
});

const column = (name: string, from: number, to: number): Cells =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [`0,${from + i},0`, name]));

test("surfaceAt reads the cave rule's surface", () => {
  assert.equal(fixture({ ...column("stone", 60, 70) }, 29).reader.surfaceAt(0, 0), 70);
  assert.equal(fixture({ ...column("stone", 60, 70), "0,75,0": "oak_leaves" }, 29).reader.surfaceAt(0, 0), 70);
  assert.equal(fixture({ "0,63,0": "sand", ...column("water", 64, 70) }, 62).reader.surfaceAt(0, 0), 63);
});

test("surfaceAt is null for an unloaded column and when the budget ends before a surface", () => {
  const unloaded = createFakeBot({ groundY: 63, loadedColumns: [] });
  assert.equal(caveReader(unloaded.bot).surfaceAt(0, 0), null);
  const { bot } = createFakeBot({ groundY: 10 });
  assert.equal(caveReader(bot, { readsPerScan: 4, heightHint: () => 31 }).surfaceAt(0, 0), null);
  assert.equal(caveReader(bot, { readsPerScan: 100_000, heightHint: () => 31 }).surfaceAt(0, 0), 10);
});

test("a cached cave still wins over unknown cells when the budget is exhausted", () => {
  const { bot } = createFakeBot({ groundY: 70, cells: opening() });
  const reader = caveReader(bot, { readsPerScan: 20, heightHint: () => 71 });
  assert.equal(reader.inCave(point(0, 64, 0)), true);
  for (let x = 10; x < 20; x++) reader.inCave(point(x, 64, 0));
  assert.equal(reader.caveTarget(point(1, 65, 0)), true);
  const partial = caveReader(bot, { readsPerScan: 7, heightHint: () => 71 });
  assert.equal(partial.caveTarget(point(3, 66, 3)), true, "a cave above the unread bottom of its range still wins");
});

/** A pocket of two dry air cells three columns from x 0, under five solid blocks: a cave one reach away. */
const pocketThreeColumnsAway = (): Cells => ({ "3,67,0": "air", "3,68,0": "air", "3,69,0": "stone", "3,70,0": "stone", "3,71,0": "stone", "3,72,0": "stone", "3,73,0": "stone" });

test("a block on open sky is no cave target, though a pocket lies three columns away", () => {
  assert.equal(fixture({ ...pocketThreeColumnsAway() }, 70).reader.caveTarget(point(3, 68, 0)), true, "the pocket itself stays a cave");
  assert.equal(fixture({ ...pocketThreeColumnsAway(), "0,70,0": "short_grass" }, 70).reader.caveTarget(point(0, 70, 0)), false, "short grass on the ground");
  assert.equal(fixture({ ...pocketThreeColumnsAway(), "0,70,0": "oak_log" }, 70).reader.caveTarget(point(0, 70, 0)), false, "a log on the ground");
});

test("a tunnel block under eight solid blocks is still a cave target", () => {
  assert.equal(fixture(opening(), 74).reader.caveTarget(point(0, 65, 0)), true);
});

test("a log at the foot of a cliff under a ledge is still a cave target", () => {
  // A stone ledge at y 71 sits on the target's column, so the column is not open sky and the pocket three columns away decides.
  assert.equal(fixture({ ...pocketThreeColumnsAway(), "0,71,0": "stone", "0,70,0": "oak_log" }, 70).reader.caveTarget(point(0, 70, 0)), true);
});

test("a target above the surface of a loaded column is no cave, and a column the reader cannot read or finish is unknown", () => {
  assert.equal(fixture(opening(), 70).reader.caveTarget(point(0, 70, 0)), false, "a target above the surface of a loaded column");
  const unloaded = createFakeBot({ groundY: 63, loadedColumns: [] });
  assert.equal(caveReader(unloaded.bot).caveTarget(point(0, 64, 0)), null);
  const { bot } = createFakeBot({ groundY: 70, cells: opening() });
  assert.equal(caveReader(bot, { readsPerScan: 4 }).caveTarget(point(0, 64, 0)), null);
});

test("1024 targets respect the scan budget and a later scan finishes an unread target", () => {
  const { bot } = createFakeBot({ groundY: 63 });
  const base = liveBlockReader(bot);
  let reads = 0;
  const reader = caveReader(bot, { read: (x, y, z) => { reads++; return base(x, y, z); }, heightHint: () => 320 });
  reader.beginScan();
  const answers = Array.from({ length: 1024 }, (_, i) => reader.caveTarget(point(i % 32, 64, Math.floor(i / 32))));
  assert.ok(reads <= CAVE_READS_PER_SCAN, `${reads} reads`);
  assert.ok(answers.includes(null));
  assert.equal(answers[0], null);
  let answer: boolean | null = null;
  for (let i = 0; i < 30 && answer === null; i++) { reader.beginScan(); answer = reader.caveTarget(point(0, 64, 0)); }
  assert.equal(answer, false);
});

test("twenty full scan budgets each read exactly the budget", () => {
  const { bot } = createFakeBot({ groundY: 63 });
  const base = liveBlockReader(bot);
  base(0, 319, 0); // Prebuild the fake's chunk outside the timed scan.
  const elapsed: number[] = [];
  for (let trial = 0; trial < 20; trial++) {
    let reads = 0;
    const reader = caveReader(bot, { read: (x, y, z) => { reads++; return base(x, y, z); }, heightHint: () => 320 });
    reader.beginScan();
    const started = performance.now();
    for (let x = 0; x < 16; x++) reader.inCave(point(x, 64, 0));
    elapsed.push(performance.now() - started);
    assert.equal(reads, CAVE_READS_PER_SCAN);
  }
  const slowest = Math.max(...elapsed);
  console.log(`MEASURED ${CAVE_READS_PER_SCAN} reads: max ${slowest.toFixed(2)} ms; minimum ${(CAVE_READS_PER_SCAN / slowest).toFixed(0)} reads/ms`);
});

test("a 1024-target scan reuses the columns it has read", () => {
  const { bot } = createFakeBot({ groundY: 63 });
  const base = liveBlockReader(bot);
  for (let x = -16; x <= 32; x += 16) for (let z = -16; z <= 32; z += 16) base(x, 319, z);
  let reads = 0;
  // A hint just above the ground keeps each column walk short; the memo is what this test checks.
  const reader = caveReader(bot, { read: (x, y, z) => { reads++; return base(x, y, z); }, readsPerScan: Infinity, heightHint: () => 70 });
  const targets = Array.from({ length: 1024 }, (_, i) => point(i % 32, 64, Math.floor(i / 32)));
  reader.beginScan();
  const started = performance.now();
  const answers = targets.map((target) => reader.caveTarget(target));
  const elapsed = performance.now() - started;
  const firstPass = reads;
  console.log(`MEASURED 1024 targets: ${elapsed.toFixed(2)} ms`);
  assert.ok(answers.every((answer) => answer !== null), "an unbudgeted scan answers every target");
  assert.ok(firstPass > 0);
  assert.deepEqual(targets.map((target) => reader.caveTarget(target)), answers);
  assert.equal(reads, firstPass);
});
