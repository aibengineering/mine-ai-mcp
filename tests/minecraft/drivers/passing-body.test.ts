// The passing-body driver on the shared fake: when it moves the body, what it refuses, and that the body is always killed.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeHarness } from "../../../src/test-support/fake-bot/index.ts";
import { answerMeasureBatches } from "../../../src/test-support/fake-bot/fake-bot-measure.ts";
import { cellIntersectsBody } from "../../../src/utils/geometry.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioContext } from "../scenario.ts";
import { run } from "./passing-body.ts";

const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/build/passing-body.yaml");
const LANE = arenaFrame({ x: 64, z: 1536 });
/** The scene's cells moved into that lane: the body's cell A, the witness B and the far cell C. */
const A = new Vec3(66, -59, 1536), B = new Vec3(64, -59, 1539), C = new Vec3(78, -59, 1536);
const TP = "/execute at @s run tp @e[tag=passing_body,distance=..48] ~ ~40 ~";
const KILL = "/execute at @s run kill @e[tag=passing_body,distance=..64]";
const STORE = /^\/execute store success storage \S+ \S+ int 1 store result storage \S+ \S+ int 1 (.+)$/;
const BODY_READ = /^if entity @e\[tag=passing_body,x=(-?\d+),y=(-?\d+),z=(-?\d+),dx=0,dy=0,dz=0\]$/;
const BLOCK_READ = /^if block (-?\d+) (-?\d+) (-?\d+) (\w+)$/;
const SELF_READ = /^if entity @s\[x=(-?\d+),y=(-?\d+),z=(-?\d+),dx=0,dy=0,dz=0\]$/;

/** Ticks at which the server and the client each lose the body; a side not named keeps it. */
interface Loses {
  readonly server?: number;
  readonly client?: number;
}

/** What the scripted build and the scripted server do, in server ticks after the build was asked. */
interface Scene {
  readonly rate: number;
  /** B holds its block from this tick; null never. */
  readonly witnessAt?: number | null;
  /** The build ends at this tick; null runs until it is cancelled. */
  readonly endsAt?: number | null;
  /** Which side shows the body in A at the start; both when omitted. */
  readonly start?: { readonly server: boolean; readonly client: boolean };
  /** The body leaves by itself, ticks after the build was asked. */
  readonly leaves?: Loses;
  /** What the driver's teleport does, ticks after it; both sides at once when omitted. */
  readonly moves?: Loses;
  /** A dropped item lies in A from the start. */
  readonly dropInA?: boolean;
  /** A moved from this build: when false A stays empty even once the body left (the code without the look). */
  readonly looksAgain?: boolean;
  /** The status of a build that placed every cell. */
  readonly status?: "partial";
  /** The build call rejects at its end instead of returning. */
  readonly throws?: boolean;
  /** The next navigate fails, or answers success without the body having moved. */
  readonly walk?: "refused" | "unmoved";
  /** The trial is aborted this many ms after the teleport. */
  readonly abortAfterTpMs?: number;
}

/** Run `step` on the server `ticks` ticks from now; 0 is the server's next answer. */
function onServerAfter({ server }: FakeHarness, ticks: number | undefined, step: () => void): void {
  if (ticks === undefined) return;
  if (ticks === 0) return server.answer(step);
  let left = ticks;
  const off = server.onTick(() => { if (--left === 0) { off(); step(); } });
}

/** The held body of one scene as each side holds it: a pig in A, or none. */
function spawnBody({ bot, entities }: FakeHarness, scene: Scene) {
  const at = A.offset(0.5, 0, 0.5), shape = bot.registry.entitiesByName.pig!;
  const start = scene.start ?? { server: true, client: true };
  const pig = start.client ? entities.spawn({ name: "pig", position: at }) : undefined;
  if (scene.dropInA) entities.spawn({ name: "item", item: { name: "cobblestone", count: 1 }, position: at });
  const onClient = () => pig !== undefined && bot.entities[pig.id] !== undefined;
  let onServer = start.server;
  return {
    serverHolds: (cell: Vec3) => onServer && cellIntersectsBody(cell, { position: at, width: shape.width!, height: shape.height! }),
    leaveServer: () => { onServer = false; },
    leaveClient: () => { if (onClient()) pig!.position.translate(0, 40, 0); },
    kill: () => { onServer = false; if (onClient()) entities.remove(pig!.id); },
  };
}
type Body = ReturnType<typeof spawnBody>;

/**
 * The server's side of the driver's commands: each measure batch answers every condition as the game does, true `1 1`,
 * false `0 0` (contract check `held-shooter`); the teleport and the kill act on the body. Returns the other commands sent.
 */
function serveCommands(harness: FakeHarness, scene: Scene, body: Body, teleported: () => void) {
  const { bot, server, world } = harness;
  const commands: string[] = [], reads: string[] = [];
  const cell = (match: RegExpExecArray) => new Vec3(Number(match[1]), Number(match[2]), Number(match[3]));
  function holds(command: string): boolean {
    const held = BODY_READ.exec(command), block = BLOCK_READ.exec(command), self = SELF_READ.exec(command);
    if (held) return body.serverHolds(cell(held));
    if (block) return world.blockAt(cell(block))?.name === block[4];
    if (self) return cellIntersectsBody(cell(self), bot.entity);
    throw new Error(`unmodelled read ${command}`);
  }
  bot.chat = (command) => {
    const store = STORE.exec(command);
    if (store) return void reads.push(store[1]!);
    commands.push(command);
    if (command === TP) {
      const moves = scene.moves ?? { server: 0, client: 0 };
      onServerAfter(harness, moves.server, body.leaveServer);
      onServerAfter(harness, moves.client, body.leaveClient);
      teleported();
    }
    if (command === KILL) body.kill();
  };
  answerMeasureBatches(bot, server, () => reads.splice(0).map((read) => (holds(read) ? 1 : null)));
  return commands;
}

/** The build as the scenario needs it: B placed early, then an end that holds A only for a build that looks again. */
function scriptedBuild(harness: FakeHarness, scene: Scene, body: Body, signal: AbortSignal | undefined, cancelled: () => void) {
  const { server, world } = harness;
  return new Promise<Awaited<ReturnType<ScenarioContext["call"]>>>((resolve, reject) => {
    let tick = 0;
    const retire = () => { off(); signal?.removeEventListener("abort", onAbort); };
    const finish = (status: "succeeded" | "partial" | "failed" | "cancelled", error?: string) => {
      retire();
      const result = status === "succeeded" ? { status } : { status, error: error ?? status };
      resolve({ action: "build_structure", durationMs: 0, result, summary: error ?? "built" });
    };
    const onAbort = () => { cancelled(); finish("cancelled"); };
    const off = server.onTick(() => {
      tick++;
      if (tick === (scene.witnessAt === undefined ? 10 : scene.witnessAt)) world.setCell(B, "cobblestone");
      if (tick === scene.leaves?.server) body.leaveServer();
      if (tick === scene.leaves?.client) body.leaveClient();
      if (tick !== (scene.endsAt === undefined ? 200 : scene.endsAt)) return;
      if (scene.throws) { retire(); return reject(new Error("host disconnected")); }
      world.setCell(C, "cobblestone");
      if (!body.serverHolds(A) && scene.looksAgain !== false) { world.setCell(A, "cobblestone"); return finish(scene.status ?? "succeeded"); }
      finish("failed", "[BUILD_INCOMPLETE] 1 cell still wrong: refused: overlaps pig");
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fixture(scene: Scene) {
  const { client: _launch, ...definition } = await loadScenario(SCENARIO);
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, position: new Vec3(64.5, -59, 1536.5), groundY: -60,
    server: { ticksPerSecond: scene.rate, startAge: 1_000 } });
  const { bot, server } = harness;
  const cancel = new AbortController();
  const body = spawnBody(harness, scene);
  const commands = serveCommands(harness, scene, body, () => {
    if (scene.abortAfterTpMs !== undefined) clock.after(scene.abortAfterTpMs, () => cancel.abort(new Error("trial cancelled")));
  });
  const calls: { action: string; input: Record<string, unknown>; tick: number }[] = [];
  const logs: string[] = [], cancelledAt: number[] = [];
  const context: ScenarioContext = { ...scenarioTestContext({ bot, arena: LANE, scenario: scenarioDefinitionSchema.parse(definition),
    call: async (action, input, options) => {
      calls.push({ action, input, tick: server.gameTime });
      if (action === "build_structure") return scriptedBuild(harness, scene, body, options?.signal, () => void cancelledAt.push(server.gameTime));
      if (scene.walk === undefined) bot.entity.position.set(Number(input.x) + 0.5, Number(input.y), Number(input.z) + 0.5);
      const refused = scene.walk === "refused";
      const result = refused ? { status: "failed" as const, error: "no path found" } : { status: "succeeded" as const };
      return { action, durationMs: 0, result, summary: refused ? "no path found" : "arrived" };
    } }), signal: cancel.signal, log: (message) => void logs.push(message) };
  const added = listenersAddedSince(bot);
  /** Nothing the driver started outlives it: no reply or abort listener and no later command. */
  async function released() {
    assert.equal(added("messagestr"), 0, "no reply listener is left");
    assert.equal(getEventListeners(cancel.signal, "abort").length, 0, "no abort listener is left");
    const sent = commands.length;
    await clock.advance(61_000, 1_000);
    assert.equal(commands.length, sent, "nothing is sent after the driver settled");
  }
  /** Released, and the body killed once, last. */
  async function clean() {
    await released();
    assert.equal(commands.filter((command) => command === KILL).length, 1, "the body is killed exactly once");
    assert.equal(commands.at(-1), KILL);
  }
  return { clock, bot, server, calls, commands, context, cancel, logs, released, clean, run: () => run(context),
    cancelled: () => cancelledAt.length > 0, cancelledAt: () => cancelledAt[0]! };
}

/** A scene the driver must fail, with what its detail names, what it sent and asked, and whether it cancelled the build. */
interface FailureCase {
  readonly name: string;
  readonly scene: Omit<Scene, "rate">;
  readonly detail: readonly string[];
  readonly commands?: readonly string[];
  readonly actions?: readonly string[];
  readonly cancelled?: boolean;
}

const BUILD_ONLY = ["build_structure"], BOTH = ["build_structure", "navigate"];
/** Both sides' answers as the setup, removal and free-cell failures quote them. */
const held = (server: boolean, client: boolean) => `(server ${server}, client ${client})`;

const FAILURES: readonly FailureCase[] = [
  ...[[false, false], [true, false], [false, true]].map(([server, client]): FailureCase => ({
    name: `a body held at the start ${held(server!, client!)} is a setup failure before any action`,
    scene: { start: { server: server!, client: client! } }, detail: [`setup: no body in the cell ${held(server!, client!)}`], commands: [KILL], actions: [],
  })),
  ...([[{ server: 5, client: 5 }, held(false, false)], [{ server: 5 }, held(false, true)], [{ client: 5 }, held(true, false)]] as const)
    .map(([leaves, sides]): FailureCase => ({
      name: `a body that left by itself before B shows ${sides} is not a trial`, scene: { leaves, endsAt: null },
      detail: [`the body left its cell before it was removed ${sides}`], commands: [KILL], cancelled: true,
    })),
  ...([[{}, held(true, true)], [{ server: 0 }, held(false, true)], [{ client: 0 }, held(true, false)]] as const)
    .map(([moves, sides]): FailureCase => ({
      name: `a teleport that leaves the cell held ${sides} fails on its own bound`, scene: { moves, endsAt: null },
      detail: [`the cell was not freed within 40 server ticks ${sides}`], cancelled: true,
    })),
  { name: "a build that returns before B shows fails without a teleport", scene: { witnessAt: null, endsAt: 5 },
    detail: ["returned before the body could be removed, so no teleport was sent"], commands: [KILL] },
  { name: "a build that returns after the teleport, before the cell is free, fails", scene: { moves: {}, endsAt: 20 },
    detail: ["returned before the cell was seen free, so the removal came after its result"] },
  { name: "a build that leaves A empty fails naming the cell and the build's refusal, and the next walk still runs", scene: { looksAgain: false },
    detail: ["the server does not hold cobblestone at 66 -59 1536", "refused: overlaps pig"], actions: BOTH },
  { name: "right blocks with the wrong status fail", scene: { status: "partial" }, detail: ["the action ended partial, not succeeded"], actions: BOTH },
  { name: "a failed next walk fails the trial", scene: { walk: "refused" }, detail: ["next navigate failed: no path found"], actions: BOTH },
  { name: "a next walk the server does not show fails the trial", scene: { walk: "unmoved" },
    detail: ["does not show the actor where the next navigate ended"], actions: BOTH },
];

const SUCCESSES: readonly { readonly name: string; readonly scene: Omit<Scene, "rate"> }[] = [
  { name: "a dropped item in the cell is no body", scene: { dropInA: true } },
  { name: "a witness late inside its bound still moves the body", scene: { witnessAt: 300, endsAt: 380 } },
  { name: "a client that shows the body gone a few ticks after the server is waited for", scene: { moves: { server: 0, client: 5 } } },
];

/** Trials that end by rejecting: the build is cancelled unless it rejected itself, and the body is killed. */
const REJECTIONS: readonly { readonly name: string; readonly scene: Omit<Scene, "rate">; readonly error: RegExp; readonly stopAfterMs?: number; readonly abortAfterMs?: number }[] = [
  { name: "a build call that throws", scene: { throws: true, endsAt: 5, witnessAt: null }, error: /host disconnected/ },
  { name: "a trial aborted before B shows", scene: { witnessAt: null, endsAt: null }, abortAfterMs: 1_000, error: /trial cancelled/ },
  { name: "a trial aborted while the cell is watched after the teleport", scene: { moves: {}, endsAt: null, abortAfterTpMs: 300 }, error: /trial cancelled/ },
  { name: "a server that stops mid-build ends on the stall bound", scene: { witnessAt: null, endsAt: null }, stopAfterMs: 1_000, error: /server (clock )?stalled|stood still/ },
];

for (const rate of [20, 10]) {
  /** Drive one scene to its end on the fake clock and hand back what the driver answered. */
  async function drive(scene: Omit<Scene, "rate">) {
    const f = await fixture({ ...scene, rate });
    using _timers = f.clock.install();
    const completion = await f.clock.settle(f.run(), 90_000);
    await f.clean();
    return { ...f, completion };
  }

  test(`the body is moved once after B shows, the build completes and the bot walks on (${rate} tps)`, async () => {
    const { completion, calls, commands, bot, logs } = await drive({});
    assert.equal(completion.status, "succeeded", completion.detail ?? "");
    assert.deepEqual(commands, [TP, KILL]);
    assert.deepEqual(calls.map(({ action }) => action), BOTH);
    assert.deepEqual(calls[0]!.input.blocks, [A, B, C].map((cell) => ({ x: cell.x, y: cell.y, z: cell.z, block_name: "cobblestone" })));
    assert.deepEqual(calls[1]!.input, { x: 70, y: -59, z: 1542, range: 0, dig: false, scaffold: false });
    assert.deepEqual(bot.entity.position.floored(), new Vec3(70, -59, 1542));
    assert.match(logs.join("\n"), /witness after \d+ server ticks[\s\S]*cell free \d+ server ticks after the teleport/);
  });

  for (const { name, scene } of SUCCESSES) {
    test(`${name} (${rate} tps)`, async () => {
      const { completion } = await drive(scene);
      assert.equal(completion.status, "succeeded", completion.detail ?? "");
    });
  }

  for (const { name, scene, detail, commands = [TP, KILL], actions = BUILD_ONLY, cancelled = false } of FAILURES) {
    test(`${name} (${rate} tps)`, async () => {
      const f = await drive(scene);
      assert.equal(f.completion.status, "failed");
      for (const text of detail) assert.ok(f.completion.detail!.includes(text), f.completion.detail!);
      assert.deepEqual(f.commands, commands);
      assert.deepEqual(f.calls.map(({ action }) => action), actions);
      assert.equal(f.cancelled(), cancelled);
    });
  }

  test(`B never shown within the bound cancels the build (${rate} tps)`, async () => {
    const { completion, commands, cancelled, cancelledAt, calls } = await drive({ witnessAt: null, endsAt: null });
    assert.equal(completion.status, "failed");
    assert.match(completion.detail!, /did not show cobblestone at 64 -59 1539 within 400 server ticks/);
    assert.equal(cancelled(), true);
    // The client's age moves 20 ticks at a time and a look waits two or three of those steps.
    const waited = cancelledAt() - calls[0]!.tick;
    assert.ok(waited >= 380 && waited <= 480, `${waited} ticks`);
    assert.deepEqual(commands, [KILL]);
  });

  test(`a kill that cannot be sent keeps the trial's answer and still cancels the build (${rate} tps)`, async () => {
    const f = await fixture({ rate, witnessAt: null, endsAt: null });
    using _timers = f.clock.install();
    const chat = f.bot.chat;
    f.bot.chat = (command) => { if (command === KILL) throw new Error("socket closed"); chat(command); };
    const completion = await f.clock.settle(f.run(), 90_000);
    assert.match(completion.detail!, /did not show cobblestone/);
    assert.match(f.logs.join("\n"), /kill not sent: Error: socket closed/);
    assert.equal(f.cancelled(), true);
    await f.released();
  });

  for (const { name, scene, error, abortAfterMs, stopAfterMs } of REJECTIONS) {
    test(`${name} rejects, ends the build and kills the body (${rate} tps)`, async () => {
      const f = await fixture({ ...scene, rate });
      using _timers = f.clock.install();
      if (abortAfterMs !== undefined) f.clock.after(abortAfterMs, () => f.cancel.abort(new Error("trial cancelled")));
      if (stopAfterMs !== undefined) f.clock.after(stopAfterMs, () => f.server.stop());
      await assert.rejects(f.clock.settle(f.run(), 90_000), error);
      assert.equal(f.cancelled(), !scene.throws);
      if (scene.abortAfterTpMs !== undefined) assert.deepEqual(f.commands, [TP, KILL]);
      await f.clean();
    });
  }
}
