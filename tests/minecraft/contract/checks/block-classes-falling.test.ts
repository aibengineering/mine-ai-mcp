import assert from "node:assert/strict";
import test, { mock } from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { arenaFrame } from "../../arena/frame.ts";
import { setupCommands, ARENA } from "../setup-commands.ts";
import { listenersAddedSince } from "../../../../src/test-support/fake-bot/index.ts";
import { serverTickPace } from "../../../../src/world/server-tick-pace.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { ANSWER_WALL_MS } from "../server-answer.ts";
import { createMeasureReader, type MeasureReader } from "./combat-data-measure.ts";
import { ARENA_COLUMNS, BLOCK_CLASS_FALLING_CHECKS, FALL_WAIT_TICKS, columnOutcome, sliceOf, sweptBlocks, spawnedInColumn, measureFallingSlice } from "./block-classes-falling.ts";

const SWEEP_BATCHES = Math.ceil(sliceOf(sweptBlocks(minecraftData("1.21.4")), 0, BLOCK_CLASS_FALLING_CHECKS.length).length / ARENA_COLUMNS.length);
/** Fake-clock bounds follow the injected game schedule, including a stalled-query settlement. */
function sweepBound(ticksPerSecond: number, extraTicks = 0): number {
  return (60 + SWEEP_BATCHES * FALL_WAIT_TICKS + extraTicks) / ticksPerSecond * 1000 + 3 * ANSWER_WALL_MS;
}

test("the swept registry excludes every air and liquid and keeps registry id order", () => {
  const blocks = sweptBlocks(minecraftData("1.21.4"));
  assert.ok(blocks.length > 0);
  for (const name of ["air", "cave_air", "void_air", "water", "lava", "bubble_column"]) assert.equal(blocks.some((block) => block.name === name), false, name);
  assert.deepEqual(blocks.map(({ id }) => id), blocks.map(({ id }) => id).sort((a, b) => a - b));
});

test("contiguous slices cover each registry block once including uneven and empty tails", () => {
  const blocks = sweptBlocks(minecraftData("1.21.4"));
  const count = BLOCK_CLASS_FALLING_CHECKS.length;
  assert.equal(count, 12);
  assert.deepEqual(Array.from({ length: count }, (_, i) => sliceOf(blocks, i, count)).flat(), blocks);
  assert.deepEqual([0, 1, 2].map((i) => sliceOf([1, 2], i, 3)).flat(), [1, 2]);
});

test("a recorded spawn counts as falling even when it breaks; block disappearance alone does not", () => {
  assert.deepEqual(columnOutcome("sand", true, "air", "air"), { falling: true, landed: false, broke: true, stayed: false });
  assert.deepEqual(columnOutcome("sand", false, "air", "air"), { falling: false, landed: false, broke: true, stayed: false });
  assert.deepEqual(columnOutcome("sand", true, "sand", "air"), { falling: true, landed: true, broke: false, stayed: false });
  assert.deepEqual(columnOutcome("stone", false, "air", "stone"), { falling: false, landed: false, broke: false, stayed: true });
  assert.equal(columnOutcome("sand", true, "air", "air", true).broke, false, "a moving entity has not broken yet");
});

test("spawn capture accepts only its two floored cells and entity type, including a negative lane", () => {
  const column = { name: "sample", top: new Vec3(-1006, -59, 994) };
  const cases = [
    { position: [-1005.5, -58.5, 994.5], yes: true },
    { position: [-1005.5, -59.5, 994.5], yes: true },
    { position: [-1006, -59, 994], yes: true },
    { position: [-1006, -60, 994], yes: true },
    { position: [-1005.5, -58, 994.5], yes: false },
    { position: [-1005.5, -60.01, 994.5], yes: false },
    { position: [-1006.01, -59, 994.5], yes: false },
    { position: [-1005, -59, 994.5], yes: false },
    { position: [-1005.5, -59, 993.99], yes: false },
    { position: [-1005.5, -59, 995], yes: false },
    { position: [-5.5, -59, 994.5], yes: false },
    { position: [-1005.5, -59, 994.5], name: "item", yes: false },
  ];
  // These protocol records exercise attribution only; no fake falling physics is introduced.
  for (const row of cases) assert.equal(spawnedInColumn({ name: row.name ?? "falling_block", position: new Vec3(...row.position as [number, number, number]) }, column), row.yes, JSON.stringify(row));
});

test("a setup command failure emits no measurement and cleans its lane exactly once", async () => {
  const check = BLOCK_CLASS_FALLING_CHECKS[0]!;
  const frame = arenaFrame({ x: 1000, z: 2000 });
  const harness = fakeHarnessFor(check.fixture, frame);
  using _clock = harness.clock.install();
  const subject = fakeContractSubject(harness, frame);
  const added = listenersAddedSince(harness.bot);
  const sent: string[] = [];
  const failSetup = mock.method(harness.bot, "chat", (command: string) => {
    sent.push(command);
    throw new Error("setup command failed");
  });
  try {
    await assert.rejects(harness.clock.settle(check.run(subject), 10_000), /setup command failed/u);
    for (const type of ["falling_block", "item"]) assert.equal(sent.filter((command) => command.startsWith(`/kill @e[type=${type},`)).length, 1);
    assert.equal(sent.filter((command) => command.endsWith(" air")).length, ARENA_COLUMNS.length, "every chamber is cleared even when cleanup throws");
    for (const event of SWEEP_EVENTS) assert.equal(added(event), 0, event);
    const before = sent.length;
    await harness.clock.advance(20_000);
    assert.equal(sent.length, before, "no late cleanup or measurement after the former deadlines");
  } finally {
    failSetup.mock.restore();
  }
});

/** Synthetic command receipts isolate sweep control/cleanup. They never mutate blocks or simulate game gravity. */
function sweepTransport(fault: string, ticksPerSecond: number, frame = arenaFrame({ x: 1000, z: 2000 })) {
  const harness = fakeHarnessFor(BLOCK_CLASS_FALLING_CHECKS[0]!.fixture, frame, { ticksPerSecond });
  const subject = { ...fakeContractSubject(harness, frame), wait: (ms: number) => harness.clock.sleep(ms) };
  const commands: string[] = [];
  let batches = 0;
  let rigs = 0;
  if (fault === "warmup stalls") harness.server.stop();
  if (fault === "stall during warmup") harness.clock.after(100, () => harness.server.stop());
  if (fault === "warmup query fails") subject.serverGameTime = async () => { throw new Error("warmup query failed"); };
  if (fault === "death in warmup") harness.clock.after(100, () => harness.bot.emit("death"));
  if (fault === "end in warmup") harness.clock.after(100, () => harness.bot.emit("end", "warmup disconnect"));
  const reader: MeasureReader = {
    async read(asked) {
      if (asked[0]?.startsWith("run fill ")) {
        rigs += 1;
        if (fault === "rig fails" && rigs === 1) throw new Error("rig setup failed");
        if (["rig stalls", "rig stopped"].includes(fault) && rigs === 1) {
          if (fault === "rig stopped") harness.server.stop();
          return createMeasureReader(subject).read(asked);
        }
        if (fault === "death in rig" && rigs === 1) harness.bot.emit("death");
        return asked.map(() => ({ present: true, raw: 1 }));
      }
      batches += 1;
      if (fault === "read fails") throw new Error("read failed");
      if (fault === "reply missing") return createMeasureReader(subject).read(asked);
      if (fault === "death in setup") harness.bot.emit("death");
      if (fault === "end in setup, then cleanup query stalls") {
        harness.bot.emit("end", "setup disconnect");
        subject.serverGameTime = () => new Promise<number>(() => {});
      }
      if (fault === "end in second batch" && batches === 2) harness.bot.emit("end", "test disconnect");
      if (fault === "death in observation") harness.clock.after(100, () => harness.bot.emit("death"));
      if (fault === "stopped before query") harness.server.stop();
      if (fault === "stopped during observation") harness.clock.after(100, () => harness.server.stop());
      if (fault === "unloaded observation") harness.world.setCell(subject.world([ARENA_COLUMNS[0]![0], -59, ARENA_COLUMNS[0]![1]]), "void");
      if (fault === "unresolved entity" && batches === 1) harness.entities.spawn({ name: "falling_block", position: subject.world([ARENA_COLUMNS[0]![0], -59, ARENA_COLUMNS[0]![1]]) });
      if (["same block", "cross block", "excursion"].includes(fault) && batches === 1) {
        const feet = harness.bot.entity.position.clone();
        harness.bot.entity.position.x += fault === "same block" ? 0.1 : 1;
        harness.bot.emit("move", feet);
        if (fault === "excursion") {
          harness.bot.entity.position.x = feet.x;
          harness.bot.emit("move", feet.offset(1, 0, 0));
        }
      }
      return asked.map((_, i) => ({ present: !(fault === "setblock refused" && i === 2), raw: 1 }));
    },
    send(command) {
      commands.push(command);
      if (fault === "cleanup query stalls") subject.serverGameTime = () => new Promise<number>(() => {});
      if (fault === "cleanup throws" && command.startsWith("fill ")) throw new Error("cleanup failed");
    },
  };
  return { harness, subject, reader, commands, batches: () => batches, rigs: () => rigs };
}

const SWEEP_EVENTS = ["death", "end", "entitySpawn", "messagestr", "time", "blockUpdate", "entityGone", "move"] as const;

test("the whole sweep settles and releases each batch on success, bot loss, read failure, stall and throwing cleanup", async () => {
  const rows = [
    { fault: "none", failure: null },
    { fault: "same block", failure: null },
    { fault: "cross block", failure: /gravity sweep: bot left its measurement block/u },
    { fault: "excursion", failure: /gravity sweep: bot left its measurement block/u },
    { fault: "unresolved entity", failure: /stone.*unresolved falling entity/u },
    { fault: "warmup stalls", failure: /server.*(?:stalled|answer)/u },
    { fault: "stall during warmup", failure: /server.*(?:stalled|answer)/u },
    { fault: "warmup query fails", failure: /warmup query failed/u },
    { fault: "death in warmup", failure: /bot died/u },
    { fault: "end in warmup", failure: /bot ended/u },
    { fault: "rig fails", failure: /rig setup failed/u },
    { fault: "rig stalls", failure: /reply missing/u },
    { fault: "rig stopped", failure: /server.*(?:stalled|answer)/u },
    { fault: "death in rig", failure: /bot died/u },
    { fault: "death in setup", failure: /bot died/u },
    { fault: "end in setup, then cleanup query stalls", failure: /bot ended/u },
    { fault: "death in observation", failure: /bot died/u },
    { fault: "end in second batch", failure: /bot ended/u },
    { fault: "read fails", failure: /read failed/u },
    { fault: "unloaded observation", failure: /measurement column is unloaded/u },
    { fault: "reply missing", failure: /reply missing/u },
    { fault: "setblock refused", failure: /setblock failed/u },
    { fault: "stopped before query", failure: /server.*(?:stalled|answer)/u },
    { fault: "stopped during observation", failure: /server.*(?:stalled|answer)/u },
    { fault: "cleanup throws", failure: /cleanup failed/u },
    { fault: "cleanup query stalls", failure: /server game time did not answer within its stall bound/u },
  ];
  for (const ticksPerSecond of [20, 10]) for (const row of rows) {
    const { harness, subject, reader, commands, batches, rigs } = sweepTransport(row.fault, ticksPerSecond);
    using _clock = harness.clock.install();
    const added = listenersAddedSince(harness.bot);
    const traces: string[] = [];
    const log = mock.method(console, "log", (line: string) => traces.push(line));
    using _log = { [Symbol.dispose]: () => log.mock.restore() };
    const maxBatchTicks = 60 + SWEEP_BATCHES * FALL_WAIT_TICKS;
    const result = harness.clock.settle((async () => {
      using pace = serverTickPace(harness.bot);
      return await measureFallingSlice(subject, 0, pace, reader);
    })(), maxBatchTicks / ticksPerSecond * 1000 + 3 * ANSWER_WALL_MS);
    if (row.failure) await assert.rejects(result, (error: Error) => {
      assert.match(error.message, row.failure!, `${row.fault} at ${ticksPerSecond} tps`);
      if (row.fault === "end in setup, then cleanup query stalls") {
        assert.ok(error.cause instanceof AggregateError, "the batch failure retains the cleanup failures as its cause");
        assert.equal(error.cause.errors.length, 1);
        assert.match(error.cause.errors[0].message, /server game time did not answer within its stall bound/u);
      }
      if (row.fault === "cleanup throws" || row.fault === "cleanup query stalls") assert.ok(error instanceof AggregateError);
      assert.equal(error.message.includes("MEASURED "), false, "invalid slices emit no partial measurement");
      return true;
    });
    else {
      const part = await result;
      assert.deepEqual(part.falling, [], "synthetic receipts make no claim that a block fell");
      assert.deepEqual(part.timing?.fallTicks, []);
      assert.ok(harness.server.gameTime >= batches() * FALL_WAIT_TICKS);
    }
    const cleanups = row.fault.includes("rig") ? 1 : batches();
    assert.equal(commands.filter((command) => command.startsWith("fill ") && command.endsWith(" stone")).length, cleanups, row.fault);
    assert.equal(commands.filter((command) => command.endsWith(" air")).length, cleanups * ARENA_COLUMNS.length, "all sources are removed while partitions stay intact");
    for (const type of ["falling_block", "item"]) assert.equal(commands.filter((command) => command.startsWith(`kill @e[type=${type},`)).length, cleanups);
    assert.equal(rigs(), cleanups * 2, "each batch builds and restores its partitions with a receipt");
    for (const event of SWEEP_EVENTS) assert.equal(added(event), 0, `${row.fault}: ${event}`);
    const before = commands.length;
    const beforeTraces = traces.length;
    await harness.clock.advance(3 * ANSWER_WALL_MS);
    assert.equal(commands.length, before, "no late batch, cleanup, or measurement");
    assert.equal(traces.length, beforeTraces, "no late timing diagnostic after disposal");
    for (const event of SWEEP_EVENTS) assert.equal(added(event), 0, `${row.fault}: late ${event}`);
  }
});

test("runtime partitions enclose every sample and the observer, with open interiors and lane-local commands", async () => {
  const cells: Record<string, string> = {};
  assert.equal(ARENA_COLUMNS.length, 24);
  for (const [x, z] of ARENA_COLUMNS) {
    assert.ok(x % 2 === 0);
    assert.ok(z % 2 === 0);
    assert.ok(Math.abs(x) < ARENA.radius && Math.abs(z) < ARENA.radius);
    assert.ok(Math.abs(x) + Math.abs(z) > 1);
    for (const y of [-61, -60, -59]) cells[`${x},${y},${z}`] = "stone";
    const zero = arenaFrame({ x: 0, z: 0 }).world([x, -59, z]);
    const lane = arenaFrame({ x: 1000, z: 1000 }).world([x, -59, z]);
    assert.deepEqual(lane, [zero[0] + 1000, zero[1], zero[2] + 1000]);
  }
  assert.doesNotThrow(() => setupCommands({ cells, carried: {}, position: [0.5, -60, 0.5] }));
  for (const origin of [1000, -1000]) {
    const transport = sweepTransport("none", 20, arenaFrame({ x: origin, z: origin }));
    const { harness, subject, reader } = transport;
    using _clock = harness.clock.install();
    const commands: string[] = [];
    const read = reader.read;
    reader.read = async (asked) => { commands.push(...asked); return read(asked); };
    using pace = serverTickPace(harness.bot);
    await harness.clock.settle(measureFallingSlice(subject, 0, pace, reader), sweepBound(20));
    const solids = new Set<string>();
    const fills = [...new Set(commands.filter((command) => command.startsWith("run fill ")))];
    assert.equal(fills.length, 12, "twelve odd-coordinate partition planes must be built at runtime");
    for (const command of fills) {
      const [x1, y1, z1, x2, y2, z2] = command.split(" ").slice(2, 8).map(Number) as [number, number, number, number, number, number];
      assert.ok([x1, x2, z1, z2].every((value) => Math.abs(value - origin) <= ARENA.radius));
      assert.deepEqual([y1, y2], [-60, -58]);
      for (let x = x1; x <= x2; x += 1) for (let y = y1; y <= y2; y += 1) for (let z = z1; z <= z2; z += 1) solids.add(`${x},${y},${z}`);
    }
    for (const [x, z] of [...ARENA_COLUMNS, [0, 0]]) for (const y of [-60, -59, -58]) {
      assert.equal(solids.has(`${x! + origin},${y},${z! + origin}`), false, "measured interiors and observer stay unobstructed");
      for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        assert.ok(solids.has(`${x! + origin + dx!},${y},${z! + origin + dz!}`), "each two-cell space has a solid partition on every side");
      }
    }
    assert.deepEqual(BLOCK_CLASS_FALLING_CHECKS[0]!.fixture.cells, {});
  }
});

/** Injected records test packet attribution only; neither their timing nor their order is game evidence. */
function injectFalls(transport: ReturnType<typeof sweepTransport>, order: string, ticksPerSecond: number, walls: number[]) {
  const { harness, subject } = transport;
  const names = sliceOf(sweptBlocks(harness.bot.registry), 0, BLOCK_CLASS_FALLING_CHECKS.length).slice(0, 2).map(({ name }) => name);
  for (const [i, ticks] of [6, 11].entries()) {
    const top = subject.world([ARENA_COLUMNS[i]![0], -59, ARENA_COLUMNS[i]![1]]);
    const entity = harness.entities.spawn({ name: "falling_block", position: top.offset(0.5, 0, 0.5) });
    const spawnedMs = harness.clock.now();
    const update = () => harness.world.setCell(top.offset(0, -1, 0), names[i]!);
    const gone = () => harness.entities.remove(entity.id);
    harness.clock.after(ticks / ticksPerSecond * 1000, () => {
      if (i === 1) walls.push(harness.clock.now() - spawnedMs);
      if (order === "update first") { update(); gone(); }
      else { gone(); update(); }
    });
    harness.clock.after(15 / ticksPerSecond * 1000, () => {
      harness.bot.emit("entityGone", entity);
      harness.world.resend(top.offset(0, -1, 0));
    });
  }
  harness.entities.spawn({ name: "falling_block", position: subject.world([100, -59, 100]) });
  harness.entities.spawn({ name: "zombie", position: subject.world([-6, -59, -6]) });
  return names;
}

test("fall timing retains the first terminal packet pair at 6 and 11 ticks in either order at both rates", async () => {
  const walls: number[] = [];
  for (const ticksPerSecond of [20, 10]) for (const order of ["update first", "removal first"]) {
    const transport = sweepTransport("none", ticksPerSecond);
    const { harness, subject, reader } = transport;
    using _clock = harness.clock.install();
    const added = listenersAddedSince(harness.bot);
    const traces: string[] = [];
    const log = mock.method(console, "log", (line: string) => traces.push(line));
    let names: string[] = [];
    const read = reader.read;
    reader.read = async (asked) => {
      if (transport.batches() === 0 && asked[0]?.startsWith("run setblock")) names = injectFalls(transport, order, ticksPerSecond, walls);
      return read(asked);
    };
    try {
      using pace = serverTickPace(harness.bot);
      const part = await harness.clock.settle(measureFallingSlice(subject, 0, pace, reader), sweepBound(ticksPerSecond));
      assert.ok(part.timing, "missing timing field");
      assert.deepEqual(part.timing.fallTicks.map(({ name }) => name), names);
      for (const [i, ticks] of [6, 11].entries()) assert.ok(Math.abs(part.timing.fallTicks[i]!.ticks - ticks) <= 1, `${order}: expected ${ticks} ticks, got ${part.timing.fallTicks[i]!.ticks}`);
      const events = traces.map((line) => JSON.parse(line.slice("FALL_TRACE ".length)));
      assert.equal(events.filter((event) => event.event === "spawn").length, 2);
      assert.ok(events.every((event) => event.slice === 0 && event.column && Number.isInteger(event.entityId) && Number.isFinite(event.ticks)));
      assert.deepEqual(events.filter((event) => event.event === "terminal-confirmed").map((event) => event.witness), ["landing", "landing"]);
    } finally {
      log.mock.restore();
    }
    for (const event of SWEEP_EVENTS) assert.equal(added(event), 0, event);
  }
  assert.deepEqual(walls, [550, 550, 1100, 1100], "the same game schedule takes twice the fake wall time at 10 tps");
});

test("whole-slice still span includes 60 warmup, four 20-tick setups and observations, and final 20-tick cleanup", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const transport = sweepTransport("none", ticksPerSecond);
    const { harness, subject, reader } = transport;
    using _clock = harness.clock.install();
    using pace = serverTickPace(harness.bot);
    let currentReceipt = true;
    let pending = false;
    subject.serverGameTime = () => {
      if (currentReceipt) { currentReceipt = false; pending = false; return Promise.resolve(harness.server.gameTime); }
      pending = true;
      return new Promise<number>((resolve) => harness.server.answer(() => { pending = false; resolve(harness.server.gameTime); }));
    };
    subject.wait = async (ms) => { await Promise.resolve(); if (pending) await harness.clock.sleep(ms); };
    const read = reader.read;
    reader.read = async (asked) => {
      await harness.clock.sleep(20 / ticksPerSecond * 1000);
      currentReceipt = true;
      return read(asked);
    };
    const send = reader.send;
    reader.send = (command) => { currentReceipt = true; send(command); };
    const query = subject.serverGameTime;
    const batchCount = Math.ceil(sliceOf(sweptBlocks(harness.bot.registry), 0, BLOCK_CLASS_FALLING_CHECKS.length).length / ARENA_COLUMNS.length);
    let finalCleanup = false;
    subject.serverGameTime = async () => {
      if (currentReceipt && !finalCleanup && transport.commands.filter((command) => command.startsWith("kill @e[type=item,")).length === batchCount) {
        finalCleanup = true;
        pending = true;
        await harness.clock.sleep(20 / ticksPerSecond * 1000);
      }
      return query();
    };
    const expected = 60 + batchCount * (20 + FALL_WAIT_TICKS) + 20 + batchCount * 2 * 20;
    const part = await harness.clock.settle(measureFallingSlice(subject, 0, pace, reader), expected / ticksPerSecond * 1000 + ANSWER_WALL_MS);
    assert.ok(part.timing, "missing timing field");
    assert.ok(Math.abs(part.timing.longestStillTicks - expected) <= 1, `whole-slice span: expected ${expected} ticks, got ${part.timing.longestStillTicks}`);
  }
});

test("departure, unchanged resend and removal need a landing or a server-confirmed final pair", async () => {
  const rows = ["delayed landing", "landing first", "air pair", "transformation", "unchanged resend", "refused", "late", "stopped", "query fails"];
  for (const ticksPerSecond of [20, 10]) for (const row of rows) {
    const transport = sweepTransport("none", ticksPerSecond);
    const { harness, subject, reader } = transport;
    using _clock = harness.clock.install();
    const added = listenersAddedSince(harness.bot);
    const traces: { event: string; witness?: string; ticks: number; position?: number[]; before?: unknown; after?: unknown }[] = [];
    const log = mock.method(console, "log", (line: string) => traces.push(JSON.parse(line.slice("FALL_TRACE ".length))));
    using _log = { [Symbol.dispose]: () => log.mock.restore() };
    const top = subject.world([ARENA_COLUMNS[0]![0], -59, ARENA_COLUMNS[0]![1]]);
    const name = sweptBlocks(harness.bot.registry)[0]!.name;
    const read = reader.read;
    let injected = false;
    let unresolvedAtRemoval = false;
    let queries = 0;
    reader.read = async (asked) => {
      if (asked[0]?.startsWith("if block")) {
        queries += 1;
        assert.ok(asked.some((command) => command.startsWith("unless entity @e[type=falling_block,")), "the server checks column entity absence");
        if (row === "transformation") assert.ok(asked.some((command) => command.endsWith("water[level=3]")), "the captured state includes its properties");
        if (row === "stopped") { harness.server.stop(); return createMeasureReader(subject).read(asked); }
        if (row === "query fails") throw new Error("terminal query failed");
        if (row === "late") await harness.clock.sleep((FALL_WAIT_TICKS + 20) / ticksPerSecond * 1000);
        return asked.map(() => ({ present: !["delayed landing", "refused", "unchanged resend"].includes(row), raw: 1 }));
      }
      if (!injected && asked[0]?.startsWith("run setblock")) {
        injected = true;
        harness.world.setCell(top, name);
        const entity = harness.entities.spawn({ name: "falling_block", position: top.offset(0.5, 0, 0.5) });
        const at = (ticks: number, fn: () => void) => harness.clock.after(ticks / ticksPerSecond * 1000, fn);
        at(1, () => harness.world.setCell(top, "air"));
        if (row === "landing first") at(5, () => harness.world.setCell(top.offset(0, -1, 0), name));
        if (row === "transformation") at(5, () => harness.world.setCell(top.offset(0, -1, 0), { name: "water", properties: { level: 3 } }));
        at(6, () => {
          harness.entities.remove(entity.id);
          if (row === "unchanged resend") harness.world.resend(top.offset(0, -1, 0));
          unresolvedAtRemoval = !traces.some((trace) => trace.event === "terminal-confirmed");
        });
        if (row === "delayed landing") at(7, () => {
          assert.equal(unresolvedAtRemoval, true, "departure at 1 plus removal at 6 must remain unresolved before landing at 7");
          harness.world.setCell(top.offset(0, -1, 0), name);
        });
      }
      return read(asked);
    };
    const result = harness.clock.settle((async () => {
      using pace = serverTickPace(harness.bot);
      return await measureFallingSlice(subject, 0, pace, reader);
    })(), sweepBound(ticksPerSecond, 100));
    if (["refused", "unchanged resend", "late", "stopped", "query fails"].includes(row)) {
      await assert.rejects(result, row === "stopped" ? /server.*(?:stalled|answer)/u : row === "query fails" ? /terminal query failed/u : /unresolved falling entity/u);
      assert.equal(traces.some((trace) => trace.event === "terminal-confirmed"), false, row);
    } else {
      const part = await result;
      const terminals = traces.filter((trace) => trace.event === "terminal-confirmed");
      assert.equal(terminals.length, 1, row);
      assert.equal(terminals[0]!.witness, ["air pair", "transformation"].includes(row) ? "server-query" : "landing", row);
      const expected = row === "delayed landing" ? 7 : 6;
      assert.ok(Math.abs(part.timing!.fallTicks[0]!.ticks - expected) <= 1, row);
      assert.ok(traces.filter((trace) => trace.event === "blockUpdate").every((trace) => trace.position && trace.before && trace.after));
    }
    if (row !== "landing first") assert.ok(queries > 0, row);
    for (const event of SWEEP_EVENTS) assert.equal(added(event), 0, `${row}: ${event}`);
    const before = [transport.commands.length, traces.length, queries];
    await harness.clock.advance(3 * ANSWER_WALL_MS);
    assert.deepEqual([transport.commands.length, traces.length, queries], before, "late replies and former deadlines are inert");
  }
});

test("terminal reads wait for arrangement, serialize columns and retire before cleanup at both rates", async () => {
  for (const ticksPerSecond of [20, 10]) for (const retirement of ["none", "death", "end", "move", "read rejects"]) {
    const transport = sweepTransport("none", ticksPerSecond);
    const { harness, subject, reader } = transport;
    using _clock = harness.clock.install();
    const added = listenersAddedSince(harness.bot);
    const traces: { event: string; column: number[] }[] = [];
    const log = mock.method(console, "log", (line: string) => traces.push(JSON.parse(line.slice("FALL_TRACE ".length))));
    using _log = { [Symbol.dispose]: () => log.mock.restore() };
    let receipt!: () => void;
    const arrangement = new Promise<void>((resolve) => { receipt = resolve; });
    let reply!: () => void;
    let reject!: (reason: Error) => void;
    const terminal = new Promise<void>((resolve, fail) => { reply = resolve; reject = fail; });
    let reads = 0;
    let active = 0;
    let maximum = 0;
    const askedColumns: string[] = [];
    const read = reader.read;
    let first = true;
    reader.read = async (asked) => {
      if (asked[0]?.startsWith("run fill ")) return read(asked);
      if (!asked[0]?.startsWith("if block")) {
        if (!first) return read(asked);
        first = false;
        for (const [x, z] of ARENA_COLUMNS.slice(0, 2)) {
          const entity = harness.entities.spawn({ name: "falling_block", position: subject.world([x + 0.5, -59, z + 0.5]) });
          harness.entities.remove(entity.id);
        }
        await arrangement;
        return read(asked);
      }
      reads += 1; active += 1; maximum = Math.max(maximum, active);
      askedColumns.push(asked[0]!);
      if (reads === 1) await terminal;
      active -= 1;
      return asked.map(() => ({ present: true, raw: 1 }));
    };
    let settled = false;
    const result = (async () => {
      using pace = serverTickPace(harness.bot);
      try { return await measureFallingSlice(subject, 0, pace, reader); }
      finally { settled = true; }
    })();
    const checked = retirement === "none" ? result.then(() => {}) : assert.rejects(result, retirement === "read rejects" ? /terminal rejected/u : /bot (?:died|ended|left)/u);
    await harness.clock.advance(8000);
    assert.equal(reads, 0, "arrangement owns the reader until its receipt");
    receipt();
    await harness.clock.advance(1);
    assert.equal(reads, 1, "the second terminal query stays queued behind the active read");
    assert.equal(maximum, 1);
    if (retirement === "death" || retirement === "read rejects") harness.bot.emit("death");
    if (retirement === "end") harness.bot.emit("end", "test disconnect");
    if (retirement === "move") { const before = harness.bot.entity.position.clone(); harness.bot.entity.position.x += 1; harness.bot.emit("move", before); }
    await harness.clock.advance(1);
    assert.equal(settled, false, "invalidation must await the existing bounded active read");
    assert.equal(transport.commands.length, 0, "cleanup cannot overlap the active reader");
    if (retirement === "read rejects") reject(new Error("terminal rejected")); else reply();
    await harness.clock.settle(checked, sweepBound(ticksPerSecond));
    assert.equal(reads, retirement === "none" ? 2 : 1);
    assert.equal(maximum, 1);
    const confirmations = traces.filter((trace) => trace.event === "terminal-confirmed");
    assert.equal(confirmations.length, retirement === "none" ? 2 : 0);
    if (retirement === "none") assert.notEqual(askedColumns[0], askedColumns[1], "each reply belongs to its queued column");
    for (const event of SWEEP_EVENTS) assert.equal(added(event), 0, `${retirement}: ${event}`);
    const before = [reads, traces.length, transport.commands.length];
    await harness.clock.advance(3 * ANSWER_WALL_MS);
    assert.deepEqual([reads, traces.length, transport.commands.length], before);
  }
});

test("a measurement borrows an existing pace without disposing its owner's observer", async () => {
  const { harness, subject, reader } = sweepTransport("none", 10);
  using _clock = harness.clock.install();
  const before = listenersAddedSince(harness.bot);
  {
    using owner = serverTickPace(harness.bot);
    const baseline = listenersAddedSince(harness.bot);
    await harness.clock.settle(measureFallingSlice(subject, 0, owner, reader), sweepBound(10));
    for (const event of SWEEP_EVENTS) assert.equal(baseline(event), 0, event);
    const mark = owner.mark();
    await harness.clock.advance(2000);
    assert.equal(owner.creditedSince(mark), 20);
    assert.equal(serverTickPace(harness.bot), owner);
    assert.equal(before("time"), 1);
  }
  assert.equal(before("time"), 0);
});
