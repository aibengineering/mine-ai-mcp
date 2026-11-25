/** The sign watch: when it scans (world age, a move, a chunk), what it writes, forgets and claims. */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { Entity } from "prismarine-entity";
import { createFakeBot, listenersAddedSince, type FakeBotOptions, type FakeHarness } from "../test-support/fake-bot/index.js";
import { createFakeClock } from "../test-support/fake-bot/fake-clock.js";
import type { FakeCell } from "../test-support/fake-bot/fake-world.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { observeSign, recordOwnSign, signKey, type SqlBotData } from "../bot-data/index.js";
import { SignMemory } from "../bot-data/sign-claims.js";
import type { SignObservation } from "../bot-data/sign-observations.js";
import type { SignClaim } from "../world/sign-claim.js";
import { attachSignWatch, DEFAULT_SIGN_SETTINGS, type SignSettings } from "./sign-watch.js";

const BLANK = ["", "", "", ""];
const START = new Date("2026-11-25T10:00:00.000Z");
const minutes = (count: number) => new Date(START.getTime() + count * 60_000);

function door(x: number, y: number, z: number): Record<string, FakeCell> {
  const half = (value: string) => ({ name: "oak_door", properties: { facing: "north", half: value, open: false, hinge: "left", powered: false } });
  return { [`${x},${y},${z}`]: half("lower"), [`${x},${y + 1},${z}`]: half("upper") };
}

/** The plan's 5x4x5 plank house on stone: x -2..2, y 1..4, z 0..4, its door in the north wall at (0,1,0). */
function house(): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -2; x <= 2; x++) for (let y = 1; y <= 4; y++) for (let z = 0; z <= 4; z++) {
    if (x === -2 || x === 2 || y === 4 || z === 0 || z === 4) cells[`${x},${y},${z}`] = "oak_planks";
  }
  return { ...cells, ...door(0, 1, 0) };
}

const SIGN = new Vec3(1, 1, -1);
const HOUSE_BOX = { min: { x: -2, y: 0, z: 0 }, max: { x: 2, y: 4, z: 4 } };

interface Watched {
  readonly harness: FakeHarness;
  readonly data: SqlBotData;
  readonly memory: SignMemory;
  readonly watch: ReturnType<typeof attachSignWatch>;
  readonly logs: string[];
  readonly wall: { at: Date };
  readonly mono: { ms: number };
  /** Listeners on `event` beyond the ones the bot had before the watch was attached. */
  readonly added: (event: string) => number;
  putSign(cell: Vec3, front: readonly string[]): void;
  moveBy(dx: number): void;
  signs(): { key: string; front: string }[];
  claims(): { key: string; owner: string; kind: string; pending: number }[];
}

/** A bot at (10,1,-10) on stone with the plan's house; the watch on injected clocks, its lines collected. */
function watched(t: TestContext, options: Partial<FakeBotOptions> & { settings?: SignSettings; memory?: (data: SqlBotData, bot: string) => SignMemory } = {}): Watched {
  const harness = createFakeBot({ position: new Vec3(10, 1, -10), groundY: 0, ...options, cells: { ...house(), ...options.cells } });
  const data = temporaryBotData({ closeAfter: t });
  const memory = (options.memory ?? ((store, bot) => new SignMemory(store, bot)))(data, harness.bot.username);
  const logs: string[] = [];
  const wall = { at: START };
  const mono = { ms: 0 };
  const added = listenersAddedSince(harness.bot);
  const watch = attachSignWatch(harness.bot, memory, options.settings ?? DEFAULT_SIGN_SETTINGS, { now: () => mono.ms, wallNow: () => wall.at }, (line) => logs.push(line));
  t.after(() => watch[Symbol.dispose]());
  const putSign = (cell: Vec3, front: readonly string[]) => {
    harness.world.setCell(cell, "oak_sign");
    const block = harness.bot.blockAt(cell)!;
    block.setSignText(front.join("\n"), "\n\n\n");
    harness.world.setCell(cell, { name: "oak_sign", properties: {}, entity: block.entity! });
  };
  return {
    harness, data, memory, watch, logs, wall, mono, added, putSign,
    moveBy: (dx) => { harness.bot.entity.position = harness.bot.entity.position.offset(dx, 0, 0); },
    signs: () => data.read("SELECT sign_key AS key, front_json AS front FROM observed_signs ORDER BY sign_key") as { key: string; front: string }[],
    claims: () => data.read("SELECT sign_key AS key, owner, kind, pending FROM observed_claims ORDER BY sign_key") as { key: string; owner: string; kind: string; pending: number }[],
  };
}

const key = (cell: Vec3, dimension = "overworld") => signKey(dimension, cell);

/** Advance the clock in 50 ms slices until the client's world age reaches `age` (the server sends it every 20 ticks). */
async function untilAge(harness: FakeHarness, age: number): Promise<void> {
  for (let slice = 0; harness.bot.time.age < age; slice++) {
    assert.ok(slice < 2_000, `the world age stayed at ${harness.bot.time.age}, short of ${age}`);
    await harness.clock.advance(50);
  }
}

for (const ticksPerSecond of [20, 10]) {
  test(`no scan before 40 world ticks (${ticksPerSecond} tps)`, async (t) => {
    const w = watched(t, { server: { ticksPerSecond } });
    const firstAge = w.harness.bot.time.age;
    await w.harness.clock.advance(50);
    assert.equal(w.signs().length, 0, "the first scan ran on an empty street");
    w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
    w.moveBy(4);
    await w.harness.clock.advance(50);
    assert.equal(w.signs().length, 0, "a second tick at the same age does not scan");
    await untilAge(w.harness, firstAge + 20);
    assert.equal(w.signs().length, 0, "20 ticks later: still no scan");
    await untilAge(w.harness, firstAge + 40);
    await w.harness.clock.advance(50);
    assert.deepEqual(w.signs().map((row) => row.key), [key(new Vec3(12, 1, -12))]);
  });
}

test("no scan while the server is stopped, the bot moving", async (t) => {
  const w = watched(t);
  await w.harness.clock.advance(50);
  w.harness.server.stop();
  w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
  w.moveBy(6);
  await w.harness.clock.advance(10_000);
  assert.equal(w.signs().length, 0, "the world age stood still: no scan");
  w.harness.server.resume();
  await w.harness.clock.advance(2_100);
  assert.equal(w.signs().length, 1, "the server running again: the scan comes");
});

test("no scan while standing still", async (t) => {
  const w = watched(t);
  const firstAge = w.harness.bot.time.age;
  await w.harness.clock.advance(50);
  w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
  await untilAge(w.harness, firstAge + 60);
  assert.equal(w.signs().length, 0, "40 ticks on, no move, no chunk: no scan");
  w.moveBy(3);
  await w.harness.clock.advance(50);
  assert.equal(w.signs().length, 0, "3 blocks is short of scanMove 4");
  w.moveBy(1);
  await w.harness.clock.advance(50);
  assert.equal(w.signs().length, 1, "4 blocks moved: one scan");
});

test("a chunk loaded within the distance triggers a scan", async (t) => {
  const w = watched(t, { loadedColumns: [[0, 0], [0, -1], [-1, 0], [-1, -1]] });
  const firstAge = w.harness.bot.time.age;
  await w.harness.clock.advance(50);
  await untilAge(w.harness, firstAge + 40);
  // A sign in a chunk past the distance loads its chunk: no scan for it.
  w.putSign(new Vec3(100, 1, -10), ["Far", "", "", ""]);
  await w.harness.clock.advance(50);
  assert.equal(w.signs().length, 0, "a chunk 90 blocks off does not trigger a scan");
  w.putSign(new Vec3(20, 1, -10), ["Tom", "", "", ""]);
  await w.harness.clock.advance(50);
  assert.deepEqual(w.signs().map((row) => row.key), [key(new Vec3(20, 1, -10))]);
});

test("a chunk triggers a scan when its nearest edge is within the distance, not one block past", async (t) => {
  // The bot's feet at x 10; chunk (3, -1) spans x 48..63, z -16..-1: its nearest edge is 38 blocks off.
  for (const [scanDistance, scans] of [[38, true], [37, false]] as const) {
    const w = watched(t, { loadedColumns: [[0, 0], [0, -1], [-1, 0], [-1, -1]], settings: { ...DEFAULT_SIGN_SETTINGS, scanDistance } });
    const firstAge = w.harness.bot.time.age;
    await w.harness.clock.advance(50);
    w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
    await untilAge(w.harness, firstAge + 40);
    w.harness.world.setCell(new Vec3(48, 1, -10), "stone"); // the server sends chunk (3, -1)
    await w.harness.clock.advance(50);
    assert.equal(w.signs().length, scans ? 1 : 0, `scanDistance ${scanDistance}`);
  }
});

test("a seated bot scans on body ticks", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const w = watched(t, { clock, entities: { 7: { name: "oak_boat", position: { x: 10.5, y: 1, z: -9.5 } } } });
  const firstAge = w.harness.bot.time.age;
  await clock.advance(50);
  const boat = w.harness.bot.entities[7] as Entity;
  Object.assign(w.harness.bot, { vehicle: boat });
  w.harness.bot.emit("mount");
  w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
  let physicsTicks = 0;
  const counted = () => void physicsTicks++;
  w.harness.bot.on("physicsTick", counted);
  t.after(() => w.harness.bot.off("physicsTick", counted));
  w.moveBy(4);
  await untilAge(w.harness, firstAge + 40);
  await clock.advance(100);
  assert.equal(physicsTicks, 0, "seated: Mineflayer's physics is off");
  assert.equal(w.signs().length, 1, "the seated pace ran the scan");
});

test("a new sign is written with its claim", (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "keep out", "", ""]);
  const report = w.watch.scanNow();
  assert.deepEqual({ read: report.read, written: report.written, forgotten: report.forgotten, claims: report.claims }, { read: 1, written: 1, forgotten: 0, claims: 1 });
  assert.deepEqual(w.signs(), [{ key: key(SIGN), front: JSON.stringify(["Tom", "keep out", "", ""]) }]);
  assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 }]);
  assert.deepEqual(w.memory.others("overworld").map(({ min, max }) => ({ min, max })), [HOUSE_BOX]);
  assert.equal(w.memory.sign(key(SIGN))?.observedAt, START.toISOString(), "observed_at is the watch's wall clock");
});

test("an unchanged sign is not rewritten before refreshMinutes", (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  w.watch.scanNow();
  w.wall.at = minutes(5);
  assert.equal(w.watch.scanNow().written, 0, "5 minutes: unchanged, kept");
  assert.equal(w.memory.claims()[0]?.checkedAt, START.toISOString());
  w.wall.at = minutes(10);
  assert.equal(w.watch.scanNow().written, 0, "exactly 10 minutes is not older than refreshMinutes (spec D4)");
  w.wall.at = new Date(minutes(10).getTime() + 1);
  assert.equal(w.watch.scanNow().written, 1, "1 ms past 10 minutes: written again");
  assert.equal(w.memory.claims()[0]?.checkedAt, new Date(minutes(10).getTime() + 1).toISOString(), "the claim recomputed");
  assert.equal(w.memory.claims()[0]?.claimedAt, START.toISOString());
});

/** `read_signs` on the runtime's store (`read-signs.ts` `observeSign`): the sign row moves, its claim does not. */
function readSignsWrites(w: Watched, front: readonly string[], at: Date): void {
  observeSign(w.data, { dimension: "overworld", position: SIGN, block: "oak_sign", front, back: BLANK }, at);
}

test("a changed line is written at the next sighting: a new owner moves the claim, an erased one drops it, read_signs first or not", (t) => {
  // Each row: Tom's sign rewritten to `front`; whether read_signs wrote the row before the watch's scan; the owners after.
  const rows: readonly [front: readonly string[], readSignsFirst: boolean, owners: readonly string[]][] = [
    [["Tom", "welcome", "", ""], false, ["Tom"]],
    [["Ann", "", "", ""], false, ["Ann"]],
    [["", "", "", ""], false, []],
    [["Ann", "", "", ""], true, ["Ann"]],
    [["", "", "", ""], true, []],
  ];
  for (const [front, readSignsFirst, owners] of rows) {
    const why = `${JSON.stringify(front)}${readSignsFirst ? " after read_signs" : ""}`;
    const w = watched(t);
    w.putSign(SIGN, ["Tom", "", "", ""]);
    w.watch.scanNow();
    w.putSign(SIGN, front);
    if (readSignsFirst) readSignsWrites(w, front, minutes(1));
    w.wall.at = minutes(2);
    const report = w.watch.scanNow();
    assert.equal(report.written, 1, why);
    assert.deepEqual(w.signs().map((row) => row.front), [JSON.stringify(front)], why);
    assert.deepEqual(w.claims().map((claim) => claim.owner), owners, why);
    if (owners[0] === "Ann") assert.equal(w.memory.claims()[0]?.claimedAt, minutes(2).toISOString(), `${why}: a new owner is a new claim`);
  }
});

test("a read_signs sighting since the claim's check gets the claim recomputed, so it never puts off the refresh", (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  w.watch.scanNow();
  w.harness.world.setCell(new Vec3(2, 2, 2), "air");
  w.wall.at = minutes(1);
  w.watch.scanNow();
  assert.equal(w.claims()[0]?.kind, "structure", "unchanged, no other writer: the claim waits for its refresh");
  readSignsWrites(w, ["Tom", "", "", ""], minutes(9));
  w.wall.at = minutes(9.5);
  w.watch.scanNow();
  assert.equal(w.claims()[0]?.kind, "area", "the row was written after the claim's check: recomputed, the room now open");
});

test("the cap reads the nearest 16 of 40 signs", (t) => {
  // 40 signs in a row from 2 to 41 blocks east of the bot (x 12..51): a 64-block distance holds them all, so only the cap cuts.
  const w = watched(t, { settings: { ...DEFAULT_SIGN_SETTINGS, scanDistance: 64 } });
  for (let i = 0; i < 40; i++) w.putSign(new Vec3(12 + i, 1, -10), [`Owner${i}`, "", "", ""]);
  const started = performance.now();
  const report = w.watch.scanNow();
  const realMs = performance.now() - started;
  assert.equal(report.read, 16);
  assert.equal(report.written, 16);
  assert.deepEqual(w.signs().map((row) => row.key).sort(), Array.from({ length: 16 }, (_, i) => key(new Vec3(12 + i, 1, -10))).sort());
  // A measure for the report, not asserted (T7: speed is asserted on a fake clock only).
  t.diagnostic(`scan of 40 signs (16 read and written, fake world): ${realMs.toFixed(1)} ms real`);
});

test("a scan reloads the memory once, however many signs it writes", (t) => {
  const w = watched(t);
  for (let i = 0; i < 5; i++) w.putSign(new Vec3(12 + i, 1, -10), [`Owner${i}`, "", "", ""]);
  let loads = 0;
  const read = w.data.read.bind(w.data);
  t.mock.method(w.data, "read", (sql: string, ...parameters: never[]) => {
    if (/FROM observed_signs ORDER BY/u.test(sql)) loads += 1;
    return read(sql, ...parameters);
  });
  assert.equal(w.watch.scanNow().written, 5);
  assert.equal(loads, 1);
});

test("an unknown reading is never written", (t) => {
  const w = watched(t);
  w.harness.world.setCell(SIGN, "oak_sign"); // no block entity yet: the text is unknown
  const report = w.watch.scanNow();
  assert.equal(report.read, 0);
  assert.equal(w.signs().length, 0);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  assert.equal(w.watch.scanNow().written, 1, "the same cell, its text known: written");
});

test("a sign seen gone is forgotten, with its claim when it made one", (t) => {
  // Each row: the sign's cell and lines, and the claims it made before it went.
  const rows: readonly [cell: Vec3, front: readonly string[], claims: number][] = [
    [SIGN, ["Tom", "", "", ""], 1],
    [new Vec3(12, 1, -12), ["", "free wood", "", ""], 0],
  ];
  for (const [cell, front, claims] of rows) {
    const w = watched(t);
    w.putSign(cell, front);
    w.watch.scanNow();
    assert.deepEqual([w.signs().length, w.claims().length], [1, claims], JSON.stringify(front));
    w.harness.world.setCell(cell, "air");
    assert.equal(w.watch.scanNow().forgotten, 1);
    assert.deepEqual([w.signs(), w.claims()], [[], []]);
  }
});

test("a remembered sign past the cap is still judged when its cell is loaded", (t) => {
  const w = watched(t, { settings: { ...DEFAULT_SIGN_SETTINGS, scanCap: 1 } });
  const far = new Vec3(14, 1, -10);
  w.putSign(far, ["Tom", "", "", ""]);
  w.watch.scanNow();
  w.putSign(new Vec3(11, 1, -10), ["Ann", "", "", ""]);
  w.harness.world.setCell(far, "air");
  const report = w.watch.scanNow();
  assert.equal(report.read, 1, "the cap reads only the nearer sign");
  assert.equal(report.forgotten, 1, "the remembered one, gone, is forgotten");
  assert.deepEqual(w.signs().map((row) => row.key), [key(new Vec3(11, 1, -10))]);
});

test("an unloaded remembered sign is kept", (t) => {
  const w = watched(t, { loadedColumns: [[0, -1]] });
  // Remembered in chunk (-1, -1), which the server has not sent.
  const unloaded = new Vec3(-5, 1, -5);
  const sign: SignObservation = { dimension: "overworld", position: unloaded, block: "oak_sign", front: ["Tom", "", "", ""], back: BLANK };
  w.memory.record(sign, null, START);
  // And one remembered in a loaded chunk where no sign stands: judged in the same scan.
  const gone = new Vec3(12, 1, -12);
  w.memory.record({ ...sign, position: gone }, null, START);
  assert.equal(w.harness.bot.blockAt(unloaded), null);
  assert.equal(w.watch.scanNow().forgotten, 1, "only the loaded one is forgotten");
  assert.deepEqual(w.signs().map((row) => row.key), [key(unloaded)]);
});

test("a door removed drops the claim and keeps the sign", (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  w.watch.scanNow();
  w.harness.world.setCell(new Vec3(0, 1, 0), "air");
  w.harness.world.setCell(new Vec3(0, 2, 0), "air");
  w.watch.scanNow();
  assert.equal(w.signs().length, 1);
  assert.deepEqual(w.claims(), []);
});

test("a door added later gives the claim at the next sighting", (t) => {
  const w = watched(t, { cells: { "0,1,0": "oak_planks", "0,2,0": "oak_planks" } });
  w.putSign(SIGN, ["Tom", "", "", ""]);
  w.watch.scanNow();
  assert.deepEqual(w.claims(), [], "no door: no claim");
  for (const [cell, block] of Object.entries(door(0, 1, 0))) {
    const [x, y, z] = cell.split(",").map(Number) as [number, number, number];
    w.harness.world.setCell(new Vec3(x, y, z), block);
  }
  w.watch.scanNow();
  assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 }]);
});

test("walls removed turn the claim into an area at the refresh", (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  w.watch.scanNow();
  w.harness.world.setCell(new Vec3(2, 2, 2), "air");
  w.watch.scanNow();
  assert.equal(w.claims()[0]?.kind, "structure", "before the refresh the claim stands");
  w.wall.at = minutes(11);
  w.watch.scanNow();
  assert.equal(w.claims()[0]?.kind, "area");
});

test("a pending claim is recomputed at the next sighting", (t) => {
  // Chunk (-1, 0) holds the house's west part: unsent, the fill cannot close the room.
  const w = watched(t, { loadedColumns: [[0, 0], [0, -1]] });
  w.putSign(SIGN, ["Tom", "", "", ""]);
  w.watch.scanNow();
  assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "area", pending: 1 }]);
  w.harness.world.setCell(new Vec3(-2, 1, 1), "oak_planks"); // the server sends the chunk
  w.watch.scanNow();
  assert.deepEqual(w.claims(), [{ key: key(SIGN), owner: "Tom", kind: "structure", pending: 0 }]);
});

test("own claims are stored and left out of others()", (t) => {
  const w = watched(t);
  const own = new Vec3(-1, 1, -1);
  w.putSign(SIGN, [w.harness.bot.username.toLowerCase(), "", "", ""]);
  w.watch.scanNow();
  assert.equal(w.claims().length, 1, "stored");
  assert.deepEqual(w.memory.others("overworld"), [], "named for this bot: its own");
  // A sign the bot placed, naming Tom (spec Open choice 2: own).
  w.putSign(own, ["Tom", "", "", ""]);
  recordOwnSign(w.data, w.harness.bot.username, { dimension: "overworld", position: own, block: "oak_sign", front: ["Tom", "", "", ""], back: BLANK });
  w.memory.refresh();
  w.watch.scanNow();
  assert.equal(w.claims().length, 2);
  assert.deepEqual(w.memory.others("overworld"), [], "placed by this bot: its own");
});

test("a scan that throws is logged and the next one runs", async (t) => {
  let throws = 1;
  class FailingOnce extends SignMemory {
    override record(sign: SignObservation, claim: SignClaim | null, at: Date): void {
      if (throws-- > 0) throw new Error("disk gone");
      super.record(sign, claim, at);
    }
  }
  const w = watched(t, { memory: (data, bot) => new FailingOnce(data, bot) });
  w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
  const firstAge = w.harness.bot.time.age;
  await w.harness.clock.advance(50);
  assert.equal(w.signs().length, 0);
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0]!, /\[sign-watch\] scan failed: disk gone/);
  w.moveBy(4);
  await untilAge(w.harness, firstAge + 40);
  await w.harness.clock.advance(50);
  assert.equal(w.signs().length, 1, "the next scan wrote the sign");
});

test("a scan over 50 ms is logged, at most once per minute", (t) => {
  const w = watched(t);
  w.putSign(SIGN, ["Tom", "", "", ""]);
  const SLOW_LINE = "[sign-watch] scan took 60 ms (1 signs, 1 claims)";
  // Each row: the monotonic clock at the scan's start and end, and the lines logged after it.
  const rows: readonly [start: number, end: number, logged: number, why: string][] = [
    [0, 50, 0, "50 ms is not over the line"],
    [1_000, 1_060, 1, "60 ms: logged"],
    [2_000, 2_060, 1, "again within the minute: not logged"],
    [60_000, 61_059, 1, "59 999 ms after the last line: not yet"],
    [61_000, 61_060, 2, "60 000 ms after the last line: logged again"],
  ];
  for (const [start, end, logged, why] of rows) {
    const readings = [start, end];
    Object.defineProperty(w.mono, "ms", { get: () => readings.shift(), configurable: true });
    w.watch.scanNow();
    assert.equal(w.logs.length, logged, why);
  }
  assert.deepEqual(w.logs, [SLOW_LINE, SLOW_LINE]);
});

test("dimension change: rows keep theirs, scans read the new one", (t) => {
  const w = watched(t);
  // Remembered in the overworld where the nether now has no sign: never judged from the nether.
  const remembered = new Vec3(12, 1, -12);
  w.memory.record({ dimension: "overworld", position: remembered, block: "oak_sign", front: ["Tom", "", "", ""], back: BLANK }, null, START);
  w.harness.bot.game.dimension = "the_nether";
  w.putSign(SIGN, ["Ann", "", "", ""]);
  w.watch.scanNow();
  assert.deepEqual(w.signs().map((row) => row.key).sort(), [key(SIGN, "the_nether"), key(remembered)].sort());
  assert.deepEqual(w.memory.others("the_nether").map((claim) => claim.owner), ["Ann"]);
});

/** The events the watch listens to: its own chunk loads, and the body tick pacer's (`body-ticks.ts`). */
const WATCH_EVENTS = ["chunkColumnLoad", "physicsTick", "mount", "dismount", "death", "end"] as const;

test("disposed, the watch scans no more and leaves no listener", async (t) => {
  const w = watched(t);
  assert.ok(w.added("chunkColumnLoad") > 0 && w.added("physicsTick") > 0, "attached, the watch listens");
  w.watch[Symbol.dispose]();
  assert.deepEqual(WATCH_EVENTS.map((event) => [event, w.added(event)]), WATCH_EVENTS.map((event) => [event, 0]));
  w.putSign(new Vec3(12, 1, -12), ["Tom", "", "", ""]);
  await w.harness.clock.advance(3_000);
  assert.equal(w.signs().length, 0);
});
