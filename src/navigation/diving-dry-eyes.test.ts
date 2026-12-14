import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { airSupplyTicks, watchAirHistory } from "../world/air-supply.js";
import { botEyesInWater, hasQualifiedEyeWaterSample } from "../world/eyes-in-water.js";
import { Diving } from "./diving.js";
import { MineflayerWorldView } from "./mineflayer/world.js";
import { createMovementPolicy } from "./movements/policy.js";
import { exactBlockGoal } from "./goals/index.js";
import type { NavigateOptions, NavigationResult } from "./navigate.js";

/** Shared-fake source cell from the retained dry-eyed escape; the held packet is cleared only after its answer. */
async function scene(rate: number, timePacketYet = true) {
  const h = createFakeBot({ position: new Vec3(0.5, 63, 0.5), groundY: 62,
    clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate, timePacketYet },
    cells: { "0,63,0": "water", "0,64,0": "air", "0,65,0": "air" } });
  h.breath.hold(300);
  await h.clock.advance(50);
  Reflect.set(h.bot.entity, "metadata", []);
  watchAirHistory(h.bot);
  h.bot.emit("login");
  h.bot.entity.position.y = 62;
  assert.equal(botEyesInWater(h.bot), true);
  h.bot.emit("physicsTick");
  h.bot.entity.position.y = 63;
  assert.equal(hasQualifiedEyeWaterSample(h.bot), true);
  assert.equal(botEyesInWater(h.bot), false);
  assert.equal(airSupplyTicks(h.bot), null);
  return h;
}
const options = { movements: createMovementPolicy(), goal: exactBlockGoal({ x: 3, y: 63, z: 0 }) };
const completed = async (): Promise<NavigationResult> => ({ status: "completed", elapsedMs: 0 });

for (const rate of [20, 10, "stopped", "unobserved"] as const)
  test(`a dry-eyed supported unknown-air route delegates immediately at ${rate} tps`, async () => {
    const h = await scene(rate === 10 ? 10 : 20, rate !== "unobserved");
    using _timers = h.clock.install();
    if (typeof rate === "string") h.server.stop();
    const world = new MineflayerWorldView(h.bot);
    using _world = { [Symbol.dispose]: () => world.close() };
    const diving = new Diving(h.bot, world);
    const left = listenersAddedSince(h.bot);
    const start = h.clock.now();
    const age = h.bot.time.age;
    let calls = 0;
    const navigate = async (request: NavigateOptions): Promise<NavigationResult> => {
      calls++;
      assert.equal(request.movements.dive, undefined);
      assert.equal(airSupplyTicks(h.bot), null);
      assert.equal(h.bot.getControlState("jump"), false);
      return completed();
    };
    const run = diving.run(options, navigate);
    try {
      await h.clock.advance(0);
      assert.equal(calls, 1, "a dry-eyed supported route must reach navigation before an optional air observation");
      assert.equal((await h.clock.settle(run, 0)).status, "completed");
      assert.equal(h.clock.now(), start);
      assert.equal(h.bot.time.age, age);
      assert.equal((await diving.run(options, navigate)).status, "completed");
      assert.equal(calls, 2, "one clean completion of the next ordinary route");
    } finally {
      diving.cancel("test finished");
      await h.clock.settle(run, 0);
      const finishedCalls = calls;
      await h.clock.advance(60_000);
      assert.equal(calls, finishedCalls, "no late route after the former observation window");
      for (const event of ["physicsTick", "death", "respawn", "chunkColumnLoad", "chunkColumnUnload"]) assert.equal(left(event), 0, event);
      assert.equal(h.clock.pendingGlobalTimers(), 0);
      h.bot.emit("end", "test finished");
    }
  });

for (const sample of ["dry cell", "invalid air", "numeric air", "crouching", "flowing"] as const)
  test(`${sample} admission uses the qualified eyes and reported air`, async () => {
    const h = await scene(20);
    using _timers = h.clock.install();
    const world = new MineflayerWorldView(h.bot);
    using _world = { [Symbol.dispose]: () => world.close() };
    const left = listenersAddedSince(h.bot);
    if (sample === "dry cell" || sample === "invalid air") h.world.setCell(new Vec3(0, 63, 0), "air");
    if (sample === "invalid air") {
      const key = h.bot.registry.entitiesByName.player!.metadataKeys!.indexOf("air_supply");
      Reflect.set(h.bot.entity.metadata, key, NaN);
    }
    if (sample === "numeric air") h.breath.setAirSupply(200);
    if (sample === "flowing") h.world.setCell(new Vec3(0, 64, 0), { name: "water", properties: { level: 7 } });
    if (sample === "crouching") {
      h.world.setCell(new Vec3(0, 64, 0), "water");
      h.bot.entity.position.y = 63.7;
      Reflect.set(h.bot.entity.metadata, h.bot.registry.entitiesByName.player!.metadataKeys!.indexOf("pose"), 5);
      Reflect.set(h.bot.entity, "eyeHeight", 1.27);
    }
    assert.equal(hasQualifiedEyeWaterSample(h.bot), true);
    assert.equal(botEyesInWater(h.bot), false);
    const diving = new Diving(h.bot, world);
    const run = diving.run(options, async request => {
      assert.equal(request.movements.dive?.airTicks, sample === "numeric air" ? 200 : undefined);
      return completed();
    });
    try { assert.equal((await h.clock.settle(run, 0)).status, "completed"); }
    finally {
      diving.cancel("test finished"); await h.clock.settle(run, 0); await h.clock.advance(60_000);
      for (const event of ["physicsTick", "death", "respawn", "chunkColumnLoad", "chunkColumnUnload"]) assert.equal(left(event), 0, event);
      assert.equal(h.clock.pendingGlobalTimers(), 0);
      h.bot.emit("end", "test finished");
    }
  });

for (const end of ["aborted", "stop before delegate", "throw", "action", "request", "death", "takeover"] as const)
  test(`dry admission cleans up after ${end} and permits the next route`, async () => {
    const h = await scene(20);
    using _timers = h.clock.install();
    const world = new MineflayerWorldView(h.bot);
    using _world = { [Symbol.dispose]: () => world.close() };
    const left = listenersAddedSince(h.bot);
    const diving = new Diving(h.bot, world);
    const action = new AbortController();
    const stop = new AbortController();
    if (end === "aborted") action.abort("action cancelled");
    let calls = 0;
    let settlements = 0;
    const run = diving.run({ ...options, signal: action.signal, stopSignal: stop.signal }, async request => {
      calls++;
      if (end === "throw") throw new Error("route failed");
      return new Promise<NavigationResult>((resolve, reject) => {
        const finish = () => {
          request.signal?.removeEventListener("abort", finish);
          request.stopSignal?.removeEventListener("abort", finish);
          h.bot.off("death", finish);
          settlements++;
          if (request.signal?.aborted) reject(request.signal.reason);
          else resolve({ status: "stopped", reason: end, elapsedMs: 0 });
        };
        request.signal?.addEventListener("abort", finish, { once: true });
        request.stopSignal?.addEventListener("abort", finish, { once: true });
        h.bot.on("death", finish);
      });
    });
    const outcome = end === "aborted" || end === "action" || end === "throw" ? assert.rejects(run) : run;
    if (end === "stop before delegate") stop.abort(end);
    await h.clock.advance(0);
    assert.equal(calls, end === "aborted" || end === "stop before delegate" ? 0 : 1);
    if (end === "action") action.abort(end);
    if (end === "request") stop.abort(end);
    if (end === "death") { h.bot.health = 0; h.bot.emit("death"); }
    if (end === "takeover") { h.bot.setControlState("jump", true); diving.cancel(end); }
    await h.clock.settle<NavigationResult | void>(outcome, 0);
    assert.equal(settlements, ["action", "request", "death", "takeover"].includes(end) ? 1 : 0);
    assert.equal(diving.active, false);
    assert.equal(h.bot.getControlState("jump"), end === "takeover");
    await h.clock.advance(60_000);
    assert.equal(settlements, ["action", "request", "death", "takeover"].includes(end) ? 1 : 0);
    for (const event of ["physicsTick", "death", "respawn", "chunkColumnLoad", "chunkColumnUnload"]) assert.equal(left(event), 0, event);
    assert.equal(h.clock.pendingGlobalTimers(), 0);
    if (end === "death") { h.bot.health = 20; h.bot.emit("respawn"); }
    assert.equal((await diving.run(options, completed)).status, "completed");
    h.bot.emit("end", "test finished");
  });
