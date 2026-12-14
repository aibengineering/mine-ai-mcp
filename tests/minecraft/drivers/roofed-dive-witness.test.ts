// The short dive must witness an owned return before it hands off to the next navigation.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { observeMineflayerBlock } from "../../../src/navigation/index.ts";
import type { NavigationEvent } from "../../../src/navigation/telemetry/index.ts";
import { createFakeBot, createFakeClock, flush, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { SERVER_CLOCK_STOPPED_MS } from "../../../src/world/world-age.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioContext } from "../scenario.ts";
import { run } from "./roofed-dive-witness.ts";

type Observer = Parameters<NonNullable<ScenarioContext["onNavigationEvent"]>>[0];
type Point = readonly [number, number, number];
type DiveTrace = Pick<ReturnType<typeof createFakeBot>, "bot" | "world" | "breath" | "server" | "clock" | "combat"> & {
  controller: AbortController;
  point: (local: Point) => Vec3;
  place: (local: Point) => void;
  emit: (event: NavigationEvent, owner?: string, requestId?: number) => void;
  returnX: number;
  returnY: number;
};
type Attempt = ReturnType<typeof arrangeDive>;
type DiveCase = {
  offset?: { x: number; z: number };
  rate?: number;
  returnX?: number;
  returnY?: number;
  drive?: (trial: DiveTrace) => void | Promise<void>;
  failFollow?: boolean;
  noMovement?: boolean;
  followY?: number;
  arrival?: "no-answer" | "wrong-cell" | "chat" | "after-receipt";
  legs?: number;
  observerError?: { when: "registration" | "cleanup"; reason: Error };
};

const LOWER = [2, -61, 0] as const;
const UPPER = [2, -60, 0] as const;
const POOL_LEG = { x: -3, y: -60, z: 0, range: 1, dig: false, scaffold: false };
const DIVE_LEG = { x: 2, y: -61, z: 0, range: 0, dig: false, scaffold: false };
const FOLLOW_LEG = { ...DIVE_LEG, x: -4, y: -60 };
const PRIMARY_ARRIVAL = "roofed_dive_primary_arrival";
const ALTERNATE_ARRIVAL = "roofed_dive_alternate_arrival";

/** Create a complete call-contract trace with the observed water-to-stone and own-air samples. */
function arrangeDive(options: DiveCase = {}) {
  const arena = arenaFrame(options.offset ?? { x: 0, z: 0 });
  const clock = createFakeClock({ mode: "mocked" });
  const rate = options.rate ?? 20;
  const { bot, world, breath, server, combat } = createFakeBot({ clock, simulatePhysics: false, server: { startAge: 1_000, ticksPerSecond: rate } });
  const point = (local: Point) => new Vec3(...arena.world(local));
  const place = (local: Point) => bot.entity.position.set(...arena.world(local));
  const observers = new Set<Observer>();
  const controller = new AbortController();
  const calls: Record<string, unknown>[] = [];
  const log: string[] = [];
  const addedBot = listenersAddedSince(bot);
  const addedPacket = listenersAddedSince(bot._client);
  const returnX = options.returnX ?? -0.45;
  const returnY = options.returnY ?? -59.7;
  layWater(world, point, returnX);
  place([-1.5, -59.7, 0.5]);
  const emit = (event: NavigationEvent, current = "navigate", requestId = 2) => {
    for (const observer of observers) observer(event, { current, requestId });
  };
  const trial = { bot, breath, world, clock, server, combat, controller, calls, place, point, emit, returnX, returnY };
  const context: ScenarioContext = {
    ...scenarioTestContext({ bot, arena, scenario: diveScenario(options.legs), call: async (action, input) => {
      assert.equal(action, "navigate");
      calls.push(input);
      const requestId = calls.length;
      if (requestId === 2) await (options.drive ?? driveDive)(trial);
      if (requestId === 3) answerFollowUp(trial, Number(input.x) - arena.offset.x, options);
      const failed = requestId === 2 || (requestId === 3 && options.failFollow);
      return { action, requestId, durationMs: 0, summary: failed ? "failed" : "succeeded",
        result: failed ? { status: "failed", error: "[NAVIGATION_STOPPED] no path" } : { status: "succeeded" } };
    } }),
    signal: controller.signal,
    log: (message) => log.push(message),
    onNavigationEvent: (observer) => {
      if (options.observerError?.when === "registration") throw options.observerError.reason;
      observers.add(observer);
      return () => {
        assert.equal(observers.delete(observer), true, "navigation observer is disposed once");
        if (options.observerError?.when === "cleanup") throw options.observerError.reason;
      };
    },
  };
  const clean = () => {
    for (const event of ["breath", "death", "respawn", "messagestr"]) assert.equal(addedBot(event), 0, event);
    for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(addedPacket(event), 0, event);
    assert.equal(observers.size, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  };
  return { ...trial, context, clean, log, rate };
}

/** Replay the selected cell's actor-private tellraw from the final call boundary. */
function answerFollowUp(trial: DiveTrace, localX: number, options: DiveCase) {
  if (options.noMovement) return;
  trial.place([localX + 0.5, options.followY ?? -59.7, 0.5]);
  if (options.arrival === "no-answer") return;
  const alternate = localX === -1;
  const message = alternate !== (options.arrival === "wrong-cell") ? ALTERNATE_ARRIVAL : PRIMARY_ARRIVAL;
  if (options.arrival === "after-receipt") {
    const stop = trial.server.onTick(() => { stop(); emitArrival(trial, message); });
  } else {
    emitArrival(trial, message, options.arrival === "chat" ? "chat" : "system");
  }
}

/** Send the Mineflayer message shape for the scenario's private system message. */
function emitArrival(trial: DiveTrace, text: string, kind: "system" | "chat" = "system") {
  const message = createRequire(import.meta.url)("prismarine-chat")(trial.bot.registry).fromNotch(JSON.stringify({ text }));
  trial.bot.emit("messagestr", text, kind, message);
}

/** Give sampled eyes and feet loaded cells at the tunnel, surface and both follow-up destinations. */
function layWater(world: ReturnType<typeof createFakeBot>["world"], point: (local: Point) => Vec3, returnX: number) {
  for (const x of new Set([-4, -2, -1, 0, 1, 2, Math.floor(returnX)])) {
    for (let y = -62; y <= -57; y++) world.setCell(point([x, y, 0]), y === -62 || (x >= 0 && y === -59) ? "stone" : y <= -60 ? "water" : "air");
  }
}

/** Give the sequence the plan's exact destinations, expectations and initial wait. */
function diveScenario(legs = 3) {
  return scenarioDefinitionSchema.parse({ params: {
    seal: [LOWER, UPPER], alternateFollowTarget: [-1, -60, 0], actions: [
      { action: "navigate", input: POOL_LEG, waitServerTicks: 8 },
      { action: "navigate", input: DIVE_LEG, expect: "failed" },
      { action: "navigate", input: FOLLOW_LEG },
    ].slice(0, legs),
  }, goal: { kind: "completion" } });
}

/** Commit one swim route using the same position and operation fields the host publishes. */
function commit(trial: DiveTrace, runId: string, from: Point, to: Point, current = "navigate", requestId = 2) {
  const start = trial.point(from);
  const end = trial.point(to);
  trial.emit({ kind: "route_committed", runId, atMs: 0, planId: runId, steps: 1, plan: { start, end, complete: true, steps: [{
    id: runId, kind: "swim", from: start, to: end, validArrivals: [end], preconditions: [],
    operations: [{ kind: "move", movement: "swim", target: end }], effects: [],
    cost: { expectedTicks: 16, breakPenalty: 0, placementPenalty: 0, hazardPenalty: 0, total: 16 },
  }] } }, current, requestId);
}

/** Send the authoritative update and corresponding invalidation in either observed callback order. */
function seal(trial: DiveTrace, cell: Point, options: { packetFirst?: boolean; foreign?: boolean; invalidates?: boolean } = {}) {
  const position = options.foreign ? new Vec3(cell[0], cell[1], cell[2] + 512) : trial.point(cell);
  if (options.foreign) trial.world.setCell(position, "water");
  const before = observeMineflayerBlock(trial.bot.blockAt(position)!);
  trial.world.setCell(position, "stone");
  const after = observeMineflayerBlock(trial.bot.blockAt(position)!);
  const packet = () => trial.bot._client.emit("block_change", { location: position });
  if (options.packetFirst) packet();
  if (options.invalidates !== false) trial.emit({ kind: "world_change", runId: "outbound", atMs: 0,
    classification: "invalidating", change: { position, before, after, worldRevision: 1 } });
  if (!options.packetFirst) packet();
}

/** Drive the outbound route to the seal, with optional missing or unrelated evidence. */
function outbound(trial: DiveTrace, options: {
  seals?: number; invalidates?: "packet-first" | "notice-first" | "none"; foreign?: boolean; reportAir?: boolean;
} = {}) {
  const { seals = 2, invalidates = "notice-first", foreign = false, reportAir = true } = options;
  commit(trial, "outbound", [-2, -60, 0], LOWER);
  trial.place([0.76, -61, 0.49]);
  if (reportAir) {
    trial.breath.setAirSupply(268);
    trial.breath.hold(268);
  }
  if (seals >= 1) seal(trial, LOWER, { packetFirst: true, invalidates: invalidates === "packet-first", foreign });
  if (seals === 2) seal(trial, UPPER, { invalidates: invalidates === "notice-first", foreign });
  trial.emit({ kind: "run_settled", runId: "outbound", atMs: 0, outcome: "failed" });
}

/** The distinct return goes from wet tunnel to wet pool, before the surface handoff. */
function returnToPool(trial: DiveTrace, owner = "navigate", requestId = 2) {
  commit(trial, "return", [0, -61, 0], [-1, -61, 0], owner, requestId);
  trial.place([-0.41, -61, 0.49]);
  trial.emit({ kind: "run_settled", runId: "return", atMs: 0, outcome: "completed" }, owner, requestId);
}

/** Surface in the pool and report a new air packet for this actor. */
function surface(trial: DiveTrace) {
  trial.place([trial.returnX, trial.returnY, 0.5]);
  trial.breath.setAirSupply(272);
}

function driveDive(trial: DiveTrace) {
  outbound(trial);
  returnToPool(trial);
  surface(trial);
}

/** Start the real driver, allowing the existing sequence's initial 40 observed server ticks. */
async function start(trial: Attempt) {
  const pending = run(trial.context);
  let terminals = 0;
  void pending.then(() => terminals++, () => terminals++);
  const msPerTick = 1_000 / trial.rate;
  await trial.clock.advance(39 * msPerTick);
  assert.equal(trial.calls.length, 0, "the inherited first wait keeps the first action unsent");
  await trial.clock.advance(msPerTick);
  await flush();
  return { pending, async assertCleanAfterExit() {
    trial.clean();
    emitArrival(trial, PRIMARY_ARRIVAL);
    await trial.clock.advance(SERVER_CLOCK_STOPPED_MS + 25, 1_000);
    assert.equal(terminals, 1);
    trial.clean();
  } };
}

for (const { name, options, invalidates, dive, follow, cells } of [
  { name: "zero offset, packet first", options: { offset: { x: 0, z: 0 } }, invalidates: "packet-first",
    dive: [2, -61, 0], follow: [-4, -60, 0], cells: [[2, -61, 0], [2, -60, 0]] },
  { name: "shifted, invalidation first", options: { offset: { x: 64, z: 1536 }, arrival: "after-receipt" }, invalidates: "notice-first",
    dive: [66, -61, 1536], follow: [60, -60, 1536], cells: [[66, -61, 1536], [66, -60, 1536]] },
  { name: "already in the primary cell", options: { offset: { x: 64, z: 1536 }, returnX: -3.5 }, invalidates: "notice-first",
    dive: [66, -61, 1536], follow: [63, -60, 1536], cells: [[66, -61, 1536], [66, -60, 1536]] },
  { name: "one cell below the primary", options: { offset: { x: 64, z: 1536 }, returnX: -3.5, returnY: -60.595624 }, invalidates: "notice-first",
    dive: [66, -61, 1536], follow: [60, -60, 1536], cells: [[66, -61, 1536], [66, -60, 1536]] },
] satisfies readonly { name: string; options: DiveCase; invalidates: "packet-first" | "notice-first"; dive: Point; follow: Point; cells: readonly Point[] }[]) {
  test(`the seal and owned return permit the exact moving follow-up with ${name}`, async () => {
    const { offset } = options;
    const trial = arrangeDive({ ...options, drive: (t) => { outbound(t, { invalidates }); returnToPool(t); surface(t); } });
    using _timers = trial.clock.install();
    const { pending } = await start(trial);
    assert.equal((await trial.clock.settle(pending, 500)).status, "succeeded");
    assert.deepEqual(trial.calls, [
      { ...POOL_LEG, x: offset.x - 3, z: offset.z },
      { ...DIVE_LEG, x: dive[0], y: dive[1], z: dive[2] },
      { ...FOLLOW_LEG, x: follow[0], y: follow[1], z: follow[2] },
    ]);
    const watched = trial.log.find((line) => line.startsWith("roofed dive watched cells "));
    assert.ok(watched);
    const evidence = JSON.parse(watched.slice("roofed dive watched cells ".length));
    assert.deepEqual(evidence.cells, cells.map(([x, y, z]) => ({ x, y, z })));
    trial.clean();
  });
}

for (const legs of [1, 2]) {
  test(`a sequence with only ${legs} legs fails despite successful expectations`, async () => {
    const trial = arrangeDive({ legs });
    using _timers = trial.clock.install();
    const { pending } = await start(trial);
    assert.deepEqual(await trial.clock.settle(pending, 500), { status: "failed", detail: "missing three witnessed navigation legs" });
    assert.equal(trial.calls.length, legs);
    trial.clean();
  });
}

for (const { name, drive, detail } of [
  { name: "no seal", drive: (t: DiveTrace) => outbound(t, { seals: 0 }), detail: "missing authoritative tunnel seal (0/2 cells)" },
  { name: "one seal", drive: (t: DiveTrace) => outbound(t, { seals: 1 }), detail: "missing authoritative tunnel seal (1/2 cells)" },
  { name: "seals in a foreign lane", drive: (t: DiveTrace) => outbound(t, { foreign: true }), detail: "missing authoritative tunnel seal (0/2 cells)" },
  { name: "unrelated route failure", drive: (t: DiveTrace) => outbound(t, { invalidates: "none" }), detail: "missing seal invalidation" },
  { name: "missing return despite a live dry actor", drive: (t: DiveTrace) => { outbound(t); surface(t); }, detail: "missing owned dive return" },
  { name: "reflex-owned return", drive: (t: DiveTrace) => { outbound(t); returnToPool(t, "BREATH"); surface(t); }, detail: "missing owned dive return" },
  { name: "another request's return", drive: (t: DiveTrace) => { outbound(t); returnToPool(t, "navigate", 8); surface(t); }, detail: "missing owned dive return" },
  { name: "death followed by respawn", drive: async (t: DiveTrace) => {
    driveDive(t);
    using respawn = new DisposableStack();
    let spawned = false;
    const onSpawn = () => { spawned = true; };
    t.bot.once("spawn", onSpawn);
    respawn.defer(() => t.bot.off("spawn", onSpawn));
    t.combat.setHealth(0);
    await new Promise<void>((resolve) => {
      const stop = t.server.onTick(() => { if (spawned) { stop(); resolve(); } });
    });
    assert.equal(t.bot.health, 20);
  }, detail: "actor died or changed body" },
]) {
  test(`rejects ${name} before action 3 and removes its observers`, async () => {
    const trial = arrangeDive({ drive });
    using _timers = trial.clock.install();
    const { pending } = await start(trial);
    assert.deepEqual(await trial.clock.settle(pending, 500), { status: "failed", detail: `action 2: ${detail}` });
    surface(trial);
    seal(trial, LOWER);
    assert.equal(trial.calls.length, 2);
    trial.clean();
  });
}

for (const answer of ["air", "arrival"] as const) {
  for (const [rate, ticks, want] of [[20, 40, "succeeded"], [20, 41, "failed"], [10, 40, "succeeded"], [10, 41, "failed"]] as const) {
    test(`${answer} at receipt age + ${ticks} at ${rate} tps ends ${want}`, () => checkAnswerWindow(answer, rate, ticks, want));
  }
}

/** Deliver the final eligible or first ineligible packet before the next look at the clock. */
async function checkAnswerWindow(answer: "air" | "arrival", rate: number, ticks: number, want: "succeeded" | "failed") {
  const arrival = answer === "arrival";
  const trial = arrangeDive(arrival ? { rate, arrival: "no-answer" } : { rate, drive: (t) => { outbound(t); returnToPool(t); } });
  using _timers = trial.clock.install();
  const { pending, assertCleanAfterExit } = await start(trial);
  const age = trial.bot.time.age;
  assert.equal(trial.calls.length, arrival ? 3 : 2);
  const stop = trial.server.onTick(() => {
    if (trial.server.gameTime !== age + ticks) return;
    stop();
    trial.server.resendTime();
    if (arrival) emitArrival(trial, PRIMARY_ARRIVAL);
    else surface(trial);
  });
  // Deliver time and answer in the same simulated event-loop turn before the next poll.
  const elapsed = ticks * 1_000 / rate;
  await trial.clock.advance(elapsed, elapsed);
  assert.equal(trial.bot.time.age - age, ticks);
  assert.equal((await trial.clock.settle(pending, 100)).status, want);
  assert.equal(trial.calls.length, !arrival && want === "failed" ? 2 : 3);
  await assertCleanAfterExit();
}

test("unreported air exhausts the answer window and a late packet cannot start action 3", async () => {
  const trial = arrangeDive({ rate: 10, drive: (t) => {
    outbound(t, { reportAir: false }); returnToPool(t); t.place([-0.4, -59.7, 0.5]);
  } });
  using _timers = trial.clock.install();
  const { pending } = await start(trial);
  const age = trial.bot.time.age;
  assert.deepEqual(await trial.clock.settle(pending, 4_050), { status: "failed", detail: "action 2: missing dry pool air rise (moved)" });
  assert.equal(trial.bot.time.age - age, 40);
  surface(trial);
  await trial.clock.advance(SERVER_CLOCK_STOPPED_MS + 25);
  assert.equal(trial.calls.length, 2);
  trial.clean();
});

for (const { options, calls, detail } of [
  { options: { drive: (t: DiveTrace) => { outbound(t); returnToPool(t); } }, calls: 2, detail: "action 2: missing dry pool air rise (stalled)" },
  { options: { arrival: "no-answer" }, calls: 3, detail: "action 3: missing server confirmation of the selected cell (stalled)" },
] satisfies readonly { options: DiveCase; calls: number; detail: string }[]) {
  test(`a stopped clock ends the wait in action ${calls}`, async () => {
    const trial = arrangeDive(options);
    using _timers = trial.clock.install();
    const { pending, assertCleanAfterExit } = await start(trial);
    const age = trial.bot.time.age;
    trial.server.stop();
    assert.deepEqual(await trial.clock.settle(pending, SERVER_CLOCK_STOPPED_MS + 25), { status: "failed", detail });
    assert.equal(trial.bot.time.age, age);
    assert.equal(trial.calls.length, calls);
    await assertCleanAfterExit();
  });
}

for (const when of ["in action 2", "at the handoff", "after a qualifying air packet", "during arrival confirmation"]) {
  test(`host abort ${when} propagates once and leaves no observer`, async () => {
    const reason = new Error(when);
    const waitsForArrival = when === "during arrival confirmation";
    const trial = arrangeDive(waitsForArrival ? { arrival: "no-answer" } : { drive: (t) => {
      outbound(t); returnToPool(t);
      if (when === "in action 2") t.controller.abort(reason);
    } });
    using _timers = trial.clock.install();
    const { pending, assertCleanAfterExit } = await start(trial);
    if (when === "after a qualifying air packet") surface(trial);
    trial.controller.abort(reason);
    await assert.rejects(trial.clock.settle(pending, 25), (error) => error === reason);
    surface(trial);
    assert.equal(trial.calls.length, waitsForArrival ? 3 : 2);
    await assertCleanAfterExit();
  });
}

test("a thrown action-2 call propagates and removes the observers", async () => {
  const reason = new Error("transport broke");
  const trial = arrangeDive({ drive: (t) => { outbound(t); throw reason; } });
  using _timers = trial.clock.install();
  const { pending } = await start(trial);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(trial.calls.length, 2);
  trial.clean();
});

for (const when of ["registration", "cleanup"] as const) {
  test(`a navigation ${when} exception leaves no other observer or terminal result`, async () => {
    const reason = new Error(when);
    const trial = arrangeDive({ observerError: { when, reason } });
    using _timers = trial.clock.install();
    const { pending, assertCleanAfterExit } = await start(trial);
    await assert.rejects(pending, (error) => error === reason);
    surface(trial);
    await assertCleanAfterExit();
  });
}

for (const { name, options } of [
  { name: "a successful receipt", options: { failFollow: true } },
  { name: "movement", options: { noMovement: true } },
  { name: "arrival in the exact target cell", options: { followY: -60.45 } },
  { name: "an actor-private server confirmation", options: { arrival: "no-answer" } },
  { name: "a confirmation of the selected cell", options: { arrival: "wrong-cell" } },
  { name: "a system confirmation", options: { arrival: "chat" } },
] satisfies readonly { name: string; options: DiveCase }[]) {
  test(`rejects the follow-up without ${name}`, async () => {
    const trial = arrangeDive(options);
    using _timers = trial.clock.install();
    const { pending } = await start(trial);
    const result = await trial.clock.settle(pending, 2_050);
    assert.equal(result.status, "failed");
    assert.match(result.detail ?? "", /^action 3:/u);
    assert.equal(trial.calls.length, 3);
    trial.clean();
  });
}
