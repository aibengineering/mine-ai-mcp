import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter, getEventListeners } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { blockClass, observeMineflayerBlock } from "../navigation/mineflayer/world.js";
import { UNLOADED, type Position3 } from "../navigation/world/world.js";
import { Vec3 } from "vec3";
import { MemoryWorld } from "../navigation/world/memory-world.js";
import { type FakeBotOptions, type FakeClock, createFakeBot, createFakeClock, flush, itemOf, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { decideFootingResponse } from "../survival/policy/environment.js";
import { bucketAvailable, bucketDropTotals, placeWaterInto, predictWaterLanding, saveWaterLanding, waterLandingActive, waterableLanding } from "../navigation/mineflayer/water-landing.js";
import { attachEndermanGazeControl } from "../survival/guards/enderman-gaze.js";
import { acquireWaterLandingAim, waterLandingAimActive } from "./water-landing-aim.js";

for (const rate of [20, 10]) {
  test(`water aim preserves required pour and ends on ordinary, refused or throwing pour at ${rate} tps`, async () => {
    for (const refusal of ["floor", "reach", "item", "permission", "throw", "ordinary", "required"] as const) {
      const h = bucketBot(new Vec3(1.5, -57.9, .5), {}, {
        groundY: -61, server: { ticksPerSecond: rate },
        entities: { 7: { name: "enderman", position: new Vec3(1.5, -60, .5) } },
      });
      using _timers = h.clock.install();
      using _guard = attachEndermanGazeControl(h.bot, () => null);
      let permitted = true;
      const look = h.bot.lookAt;
      if (refusal !== "required") h.bot.lookAt = async (point, force) => {
        if (refusal === "throw") throw new Error("aim failed");
        if (refusal === "floor") h.world.setCell(new Vec3(1, -61, 0), "air");
        if (refusal === "reach") h.bot.entity.position.y += 10;
        if (refusal === "item") h.setSlot(36, null);
        if (refusal === "permission") permitted = false;
        if (refusal === "ordinary") assert.equal(waterLandingAimActive(h.bot), false);
        await look(point, force);
      };
      const abort = new AbortController();
      let beforeUses = 0;
      const result = placeWaterInto(h.bot, { x: 1, y: -60, z: 0 }, abort.signal, () => permitted, {
        ...(refusal === "ordinary" ? {} : { lifeSaving: true as const }),
        beforeUse: () => { beforeUses++; assert.equal(h.server.packets.filter(p => p.name === "use_item").length, 0); },
      });
      if (refusal === "throw") await assert.rejects(result, /aim failed/);
      else assert.equal(await result, refusal === "ordinary" || refusal === "required");
      assert.equal(waterLandingAimActive(h.bot), false, refusal);
      assert.equal(getEventListeners(abort.signal, "abort").length, 0);
      const uses = h.server.packets.filter(p => p.name === "use_item");
      assert.equal(beforeUses, uses.length, "the send callback runs only immediately before an admitted use");
      assert.equal(uses.length, refusal === "ordinary" || refusal === "required" ? 1 : 0);
      if (refusal === "required") {
        assert.ok((uses[0]!.data as { rotation: { y: number } }).rotation.y > 89, "required water use must point down");
        await h.clock.advance(1000 / rate);
        assert.equal(h.bot.blockAt(new Vec3(1, -60, 0))?.name, "water");
        assert.equal(h.bot.heldItem?.name, "bucket");
      }
      using _fresh = acquireWaterLandingAim(h.bot, new AbortController().signal);
    }
  });

  test(`pending landing aim releases immediately on abort, death or body loss at ${rate} tps`, async () => {
    for (const stop of ["abort", "death", "forcedMove", "permission"] as const) {
      let finish!: () => void;
      const h = bucketBot(new Vec3(1.5, -58.9, .5), {
        lookAt: () => new Promise<void>(resolve => { finish = resolve; }),
      }, { groundY: -61, server: { ticksPerSecond: rate } });
      using _timers = h.clock.install();
      const added = listenersAddedSince(h.bot), clientAdded = listenersAddedSince(h.bot._client);
      const inventoryAdded = listenersAddedSince(h.bot.inventory);
      const abort = new AbortController();
      let permitted = true;
      falling(h.bot, -.65);
      const work = saveWaterLanding(h.bot, { signal: abort.signal, permitted: () => permitted });
      const rejected = assert.rejects(work);
      await flush();
      assert.equal(waterLandingAimActive(h.bot), true);
      h.server.stop();
      if (stop === "permission") { permitted = false; await h.clock.advance(50); }
      else {
        h.bot.physicsEnabled = false;
        if (stop === "abort") abort.abort(new Error("cancel pending aim"));
        else h.bot.emit(stop);
      }
      await h.clock.settle(rejected, 50);
      assert.equal(waterLandingAimActive(h.bot), false, "pending aim must release without its answer");
      assert.equal(waterLandingActive(h.bot), false);
      using _fresh = acquireWaterLandingAim(h.bot, new AbortController().signal);
      finish();
      await flush();
      assert.equal(waterLandingAimActive(h.bot), true, "old completion must leave the new owner intact");
      await h.clock.advance(15001);
      assert.equal(h.server.packets.filter(p => p.name === "use_item").length, 0);
      for (const event of ["death", "respawn", "forcedMove", "end", "game", "physicsTick", "move", "blockUpdate", "heldItemChanged"])
        assert.equal(added(event), 0, event);
      assert.equal(clientAdded("entity_velocity"), 0);
      assert.equal(added("blockUpdate:(1, -60, 0)"), 0);
      assert.equal(inventoryAdded("updateSlot"), 0);
      assert.equal(getEventListeners(abort.signal, "abort").length, 0);
    }
  });

  for (const relaunch of [false, true]) {
    test(`required scoop keeps aim and ${relaunch ? "relaunch replaces a pending ordinary scoop" : "ordinary recovery settles"} at ${rate} tps`, async () => {
      const h = bucketBot(new Vec3(1.5, -58.9, .5), {}, {
        groundY: -61, server: { ticksPerSecond: rate },
        entities: { 7: { name: "enderman", position: new Vec3(1.5, -60, .5) } },
      });
      using _timers = h.clock.install();
      using _guard = attachEndermanGazeControl(h.bot, () => null);
      const abort = new AbortController();
      falling(h.bot, -.65);
      const work = saveWaterLanding(h.bot, { signal: abort.signal, permitted: () => true });
      const settled = work.then(value => ({ value }), error => ({ error }));
      try {
        await h.clock.advance(1000 / rate);
        assert.equal(h.bot.heldItem?.name, "bucket");
        assert.equal(waterLandingAimActive(h.bot), false, "flight alone does not exempt gaze");
        h.bot.entities[7]!.position.y = -61.8;
        let aims = 0;
        let finishOld!: () => void, finishNew!: () => void;
        const look = h.bot.lookAt;
        h.bot.lookAt = async (point, force) => {
          await look(point, force);
          aims++;
          assert.equal(waterLandingAimActive(h.bot), true, "confirmed scoop owns its look/use pair");
          if (relaunch) await new Promise<void>(resolve => {
            if (aims === 1) finishOld = resolve; else finishNew = resolve;
          });
        };
        landed(h.bot, -60, true);
        await tickUntil(h.clock, () => aims > 0, 8);
        if (relaunch) {
          assert.equal(aims, 1);
          h.bot.entity.velocity.y = 1.91175;
          h.bot.entity.onGround = false;
          h.bot._client.emit("entity_velocity", { entityId: h.bot.entity.id, velocity: { y: 15294 } });
          await flush();
          assert.equal(aims, 2, "relaunch must acquire without waiting for the obsolete aim");
          finishOld();
          await flush();
          assert.equal(waterLandingAimActive(h.bot), true);
          assert.equal(h.server.packets.filter(p => p.name === "use_item").length, 1, "obsolete scoop cannot use an item");
          finishNew();
          await h.clock.advance(1000 / rate);
          assert.equal(h.bot.heldItem?.name, "water_bucket");
          assert.equal(h.bot.blockAt(new Vec3(1, -60, 0))?.name, "air");
          abort.abort(new Error("relaunch recovery witnessed"));
          assert.ok("error" in await h.clock.settle(settled, 50));
        } else {
          const result = await h.clock.settle(settled, 400);
          assert.ok("value" in result && result.value.waterRecovered);
        }
        const uses = h.server.packets.filter(p => p.name === "use_item");
        assert.deepEqual(uses.map(use => (use.data as { rotation: { y: number } }).rotation.y > 89), [true, true], "pour and scoop rays point down");
        assert.equal(waterLandingAimActive(h.bot), false);
      } finally {
        abort.abort();
        await settled;
      }
    });
  }
}

test("a water pour cancelled during aim releases its wait and cannot issue after aim finishes", async () => {
  const { bot } = createFakeBot({ carried: { water_bucket: 1 } });
  let finishAim!: () => void;
  bot.lookAt = () => new Promise<void>(resolve => { finishAim = resolve; });
  const abort = new AbortController();
  const result = placeWaterInto(bot, bot.entity.position.floored(), abort.signal).then(() => null, error => error);
  await flush();
  abort.abort(new Error("cancel aim"));
  assert.match((await result).message, /cancel aim/);
  assert.equal(getEventListeners(abort.signal, "abort").length, 0, "cancelled ownership must release its listener even if aim never answers");
  finishAim();
  await flush();
  assert.equal(bot.inventory.items().find(item => item.name === "water_bucket")?.count, 1);
  assert.equal(bot.blockAt(bot.entity.position.floored())?.name, "air");
});
function floor(y: number) {
  const world = new MemoryWorld();
  for (let x = -3; x <= 40; x++)
    for (let z = -3; z <= 10; z++)
      for (let height = y - 1; height <= 150; height++)
        world.load({ x, y: height, z }, { stateId: height === y - 1 ? 1 : 0 });
  return world;
}
/** Constructed dry surroundings; only the recorded poses/supports below are measured End inputs. */
function raisedFloor(step: Position3) {
  const world = new MemoryWorld();
  for (let x = step.x - 3; x <= step.x + 3; x++)
    for (let z = step.z - 3; z <= step.z + 3; z++)
      for (let y = step.y - 1; y <= step.y + 5; y++)
        world.load({ x, y, z }, { stateId: y < step.y ? 1 : 0 });
  world.load(step, { stateId: 1 });
  return world;
}

/** Independent pinned engine, with the shared fake supplying real block shapes and no control input. */
function nativeMoves(step: Position3, position: Position3, velocity: Position3, cells: Record<string, string> = {}) {
  const h = createFakeBot({ groundY: step.y - 1, position, cells: { [`${step.x},${step.y},${step.z}`]: "stone", ...cells } });
  try {
    const { Physics, PlayerState } = createRequire(import.meta.url)("prismarine-physics");
    h.bot.entity.onGround = false;
    h.bot.entity.velocity.set(velocity.x, velocity.y, velocity.z);
    const state = new PlayerState(h.bot, { ...h.bot.controlState });
    const physics = Physics(h.bot.registry, h.bot.world);
    return [1, 2].map(() => {
      physics.simulatePlayer(state, h.bot.world);
      return { position: { x: state.pos.x, y: state.pos.y, z: state.pos.z }, grounded: state.onGround };
    });
  } finally { h.server.stop(); }
}

const recordedSteps = [
  { step: { x: 9, y: 61, z: 22 }, poses: [
    [{ x: 9.396117068479699, y: 63.26991250340526, z: 23.883070776105573 }, { x: -0.003443804351156527, y: -1.7740878430634515, z: -0.3683773324848578 }],
    [{ x: 9.392673264128542, y: 61.49582466034181, z: 23.514693443620715 }, { x: -0.0031338619595524396, y: -1.8170061215661015, z: -0.33522337256122064 }],
  ] },
  { step: { x: 2, y: 60, z: 44 }, poses: [
    [{ x: 3.354909968928724, y: 62.17316704351719, z: 44.45735412639507 }, { x: -0.039486909823252384, y: -1.5635637632876598, z: 0 }],
    [{ x: 3.3154230591054716, y: 60.60960328022953, z: 44.45735412639507 }, { x: -0.03593308793915967, y: -1.6106925193703976, z: 0 }],
  ] },
  // old20 census s4, frames 59/60, independently raw-contact revalidated (LC8 analysis, 2026-12-03).
  { step: { x: 8, y: -60, z: 0 }, poses: [
    [{ x: 7.641872002741573, y: -57.29960327224609, z: .5 }, { x: .05798973376494608, y: -2.0034891752711106, z: 0 }],
    [{ x: 7.699861736506519, y: -59.3030924475172, z: .5 }, { x: .052770657726100935, y: -2.0418194315050906, z: 0 }],
  ] },
] as const;
for (const { step, poses } of recordedSteps) for (const [index, [position, velocity]] of poses.entries())
  test(`raised landing from recorded ${step.x} pose ${index} keeps native cell and warning`, () => {
    const moves = nativeMoves(step, position, velocity);
    assert.equal(moves[1 - index]!.position.y, step.y + 1);
    assert.equal(moves[1 - index]!.grounded, true);
    const prediction = predictWaterLanding(position, velocity, raisedFloor(step));
    assert.deepEqual(prediction?.cell, { ...step, y: step.y + 1 });
    assert.equal(prediction?.ticks, 2 - index);
  });

const signedSteps = [
  { sign: 1, speed: .1999, feet: [[.6999, 1], [.7, 1]], upper: false, ticks: 1 },
  { sign: 1, speed: .2, feet: [[.7, 1.5], [.8819999999999999, 2]], upper: true, ticks: 2 },
  { sign: 1, speed: .2001, feet: [[.7001, 2], [.882191, 2]], upper: true, ticks: 1 },
  { sign: -1, speed: .1999, feet: [[1.3001, 1], [1.3, 1]], upper: false, ticks: 1 },
  { sign: -1, speed: .2, feet: [[1.3, 1], [1.3, 1]], upper: false, ticks: 1 },
  { sign: -1, speed: .2001, feet: [[1.2999, 2], [1.117809, 2]], upper: true, ticks: 1 },
] as const;
for (const axis of ["x", "z"] as const) for (const { sign, speed, feet, upper, ticks } of signedSteps)
  test(`raised landing selects native ${axis} ${sign} branch at ${speed}`, () => {
    const step = { x: 0, y: 1, z: 0, [axis]: sign > 0 ? 1 : 0 };
    const position = { x: .5, y: 1.5, z: .5, [axis]: sign > 0 ? .5 : 1.5 };
    const velocity = { x: 0, y: -1, z: 0, [axis]: sign * speed };
    const moves = nativeMoves(step, position, velocity);
    for (const [index, [horizontal, y]] of feet.entries())
      assert.deepEqual(moves[index], { position: { x: .5, y, z: .5, [axis]: horizontal }, grounded: true });
    const cell = upper ? { ...step, y: 2 } : { x: 0, y: 1, z: 0, [axis]: sign > 0 ? 0 : 1 };
    assert.deepEqual(predictWaterLanding(position, velocity, raisedFloor(step)), { cell, ticks, drop: 1.5 - cell.y });
  });

test("raised landing keeps native rise, downward clipping, cutoff and strict support boundaries", () => {
  const step = { x: 1, y: 1, z: 0 }, world = raisedFloor(step);
  for (const y of [1.399, 1.4, 1.401]) {
    assert.equal(nativeMoves(step, { x: .5, y, z: .5 }, { x: .5, y: -1, z: 0 })[0]!.position.y, y < 1.4 ? 1 : 2);
    assert.deepEqual(predictWaterLanding({ x: .5, y, z: .5 }, { x: .5, y: -1, z: 0 }, world)?.cell,
      y < 1.4 ? undefined : { x: 1, y: 2, z: 0 }, `rise from ${y}`);
  }
  for (const y of [-.4999, -.5, -.5001]) {
    const move = nativeMoves(step, { x: .5, y: 1.5, z: .5 }, { x: .5, y, z: 0 })[0]!;
    assert.equal(move.grounded, y < -.5);
    assert.deepEqual(predictWaterLanding({ x: .5, y: 1.5, z: .5 }, { x: .5, y, z: 0 }, world)?.cell,
      y >= -.5 ? undefined : { x: 1, y: 2, z: 0 }, `vertical speed ${y}`);
  }
  assert.deepEqual(predictWaterLanding({ x: .5, y: 1.5, z: .5 }, { x: 0, y: -1, z: 0 }, world)?.cell, { x: 0, y: 1, z: 0 });
  for (const axis of ["x", "z"] as const) for (const sign of [1, -1]) {
    const at = { x: .5, y: 1.5, z: .5, [axis]: sign > 0 ? .6999 : .3001 };
    const support = { x: 0, y: 1, z: 0, [axis]: sign > 0 ? 1 : -1 }, view = raisedFloor(support);
    for (const speed of [.0029, .003, .0031]) {
      const velocity = { x: 0, y: -1, z: 0, [axis]: sign * speed };
      assert.equal(nativeMoves(support, at, velocity)[0]!.position.y, speed < .003 ? 1 : 2);
      assert.deepEqual(predictWaterLanding(at, velocity, view)?.cell,
        speed < .003 ? { x: 0, y: 1, z: 0 } : { ...support, y: 2 });
    }
    view.load(support, { stateId: 0 });
    assert.deepEqual(predictWaterLanding({ x: .5, y: 2, z: .5, [axis]: sign > 0 ? .999 : .001 },
      { x: 0, y: -1, z: 0, [axis]: sign * .0029 }, view)?.cell, { x: 0, y: 1, z: 0, [axis]: sign > 0 ? 1 : -1 });
  }
});

test("raised landing refuses unknown, partial, liquid, unsafe and obstructed geometry", () => {
  const step = { x: 1, y: 1, z: 0 }, position = { x: .5, y: 1.5, z: .5 }, velocity = { x: .5, y: -1, z: 0 };
  const world = raisedFloor(step);
  assert.deepEqual(predictWaterLanding(position, velocity, world)?.cell, { x: 1, y: 2, z: 0 });
  for (const traits of [{ waterloggable: true }, { waterlogged: true }, { falling: true }, { damaging: true },
    { entangling: true }, { liquid: "lava" as const }, { liquid: "water" as const }]) {
    world.load(step, { stateId: 1, traits });
    assert.equal(predictWaterLanding(position, velocity, world), null);
  }
  world.load(step, { stateId: 1, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: .5, maxZ: 1 }] });
  assert.equal(predictWaterLanding(position, velocity, world), null);
  world.load(step, { stateId: 1 });
  world.load({ x: 1, y: 3, z: 0 }, { stateId: 1 });
  assert.equal(predictWaterLanding(position, velocity, world), null);
  world.load({ x: 1, y: 3, z: 0 }, { stateId: 0 });
  const missing = { blockAt: (x: number, y: number, z: number) => x === 1 && y === 2 && z === 0 ? UNLOADED : world.blockAt(x, y, z) };
  assert.equal(predictWaterLanding(position, velocity, missing), null);
  const forecasts: ReturnType<typeof predictWaterLanding>[] = [];
  for (const axis of ["x", "z"] as const) for (const sign of [1, -1]) {
    const farStep = { x: 0, y: 1, z: 0, [axis]: sign * 3 };
    const obstacle = { x: 0, y: 2, z: 0, [axis]: sign > 0 ? 1 : -1 };
    const fast = { x: 0, y: -1, z: 0, [axis]: sign * 3 };
    const moves = nativeMoves(farStep, position, fast, { [`${obstacle.x},2,${obstacle.z}`]: "stone" });
    for (const move of moves)
      assert.deepEqual(move, { position: { x: .5, y: 1, z: .5, [axis]: sign > 0 ? .7 : .3 }, grounded: true });
    const crossed = raisedFloor(farStep);
    crossed.load(obstacle, { stateId: 1 });
    forecasts.push(predictWaterLanding(position, fast, crossed));
    const unknown = { blockAt: (x: number, y: number, z: number) =>
      x === obstacle.x && y === obstacle.y && z === obstacle.z ? UNLOADED : crossed.blockAt(x, y, z) };
    forecasts.push(predictWaterLanding(position, fast, unknown));
  }
  assert.deepEqual(forecasts, Array(8).fill(null), "intermediate head blocks and unknown cells must refuse raised landing");
});

test("recorded last End fall gives two ticks warning at y65.1477 above y63", () => {
  const world = floor(63);
  const prediction = predictWaterLanding({ x: 31.323681772084086, y: 65.14768631197818, z: 5.989563027916829 }, { x: -0.19148831448772918, y: -2.0903660598821356, z: -0.006973863590911662 }, world);
  assert.equal(prediction?.ticks, 2);
  assert.deepEqual(prediction?.cell, { x: 30, y: 63, z: 5 });
});
test("water admission rejects partial floors, lava, existing sources and unloaded cells", () => {
  const world = floor(1);
  const cell = { x: 0, y: 1, z: 0 };
  assert.equal(waterableLanding(world, cell), true);
  // A waterloggable floor is the fatal case: leaves pass every other check,
  // then absorb the pour instead of holding a source above them.
  const { bot } = createFakeBot();
  const redSand = observeMineflayerBlock(blockClass(bot).fromStateId(bot.registry.blocksByName.red_sand!.defaultState, 0));
  for (const block of [{ stateId: 1, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.5, maxZ: 1 }] }, { stateId: 1, traits: { liquid: "lava" as const } }, { stateId: 1, traits: { damaging: true } }, {stateId: 1, traits: {waterlogged: true}}, {stateId: 1, traits: {waterloggable: true}}, redSand]) {
    world.load({ x: 0, y: 0, z: 0 }, block);
    assert.equal(waterableLanding(world, cell), false);
  }
  world.load({ x: 0, y: 0, z: 0 }, { stateId: 1 });
  world.load(cell, { stateId: 2, collisionShapes: [], traits: { liquid: "water", liquidSource: true } });
  assert.equal(waterableLanding(world, cell), false);
  assert.equal(waterableLanding(world, { x: 90, y: 1, z: 0 }), false);
});
test("bucket rescue precedence reports combat truthfully", () => {
  assert.equal(decideFootingResponse({ combatActive: true, bucketNeeded: true }).kind, "respond");
  assert.equal(decideFootingResponse({ combatActive: true, bucketNeeded: false }).kind, "handled");
});
test("forecast refuses partial ledges and walls touching the body while its centre column is clear", () => {
  const world = floor(1);
  const position = {x:0.75, y:5, z:0.5}, velocity = {x:0,y:-1,z:0};
  assert.ok(predictWaterLanding(position,velocity,world));
  world.load({x:1,y:3,z:0},{stateId:1,collisionShapes:[{minX:0,minY:0,minZ:0,maxX:1,maxY:0.5,maxZ:1}]});
  assert.equal(predictWaterLanding(position,velocity,world),null);
});

test("the body's edge catches a raised full floor before its centre reaches the lower floor", () => {
  const world = floor(1);
  world.load({ x: 1, y: 1, z: 0 }, { stateId: 1 });
  assert.deepEqual(predictWaterLanding({ x: 0.95, y: 5, z: 0.5 }, { x: 0, y: -1, z: 0 }, world)?.cell,
    { x: 1, y: 2, z: 0 });
  // A falling body can step onto a corner entered during horizontal movement.
  assert.deepEqual(predictWaterLanding({ x: 0.5, y: 2.1, z: 0.5 }, { x: 0.5, y: -0.5, z: 0 }, world)?.cell,
    { x: 1, y: 2, z: 0 });
  assert.equal(predictWaterLanding({ x: 0.5, y: 1.6, z: 0.5 }, { x: 0.5, y: -0.5, z: 0 }, world), null,
    "a wall whose top is already above the feet is still refused");
});

test("the recorded eighth-tower diagonal corner gives two ticks to pour", () => {
  const world = floor(61);
  world.load({ x: 15, y: 61, z: -12 }, { stateId: 1 });
  // Expand this fixture's loaded air and lower floor into the recorded Z range.
  for (let x = 14; x <= 18; x++) for (let z = -13; z <= -9; z++)
    for (let y = 60; y <= 100; y++)
      world.load({ x, y, z }, { stateId: y === 60 || (x === 15 && y === 61 && z === -12) ? 1 : 0 });
  const prediction = predictWaterLanding(
    { x: 16.261140129946366, y: 63.99085709970178, z: -10.625247083269196 },
    { x: -0.06087846289653137, y: -1.7610066999476315, z: -0.05201980584702637 }, world);
  assert.equal(prediction?.ticks, 2);
  assert.deepEqual(prediction?.cell, { x: 15, y: 62, z: -12 });
});

const endWallCell = { x: 14, y: 60, z: 35 };
const endWallApproach = [
  {
    position: { x: 14.516780823485927, y: 63.105261631592526, z: 35.308881666079316 },
    velocity: { x: 0, y: -1.947672144161608, z: 0.20663342408641894 },
    ticks: 2,
  },
  {
    position: { x: 14.516780823485927, y: 61.15758948743092, z: 35.515515090165735 },
    velocity: { x: 0, y: -1.9871187399531527, z: 0.18803641591864123 },
    ticks: 1,
  },
];

for (const { position, velocity, ticks } of endWallApproach) {
  test(`t00356 forecasts the floor beside the wall ${ticks} tick(s) before contact`, () => {
    const world = new MemoryWorld();
    for (let z = 34; z <= 36; z++)
      for (let y = 59; y <= 65; y++)
        world.load({ x: 14, y, z }, { stateId: y === 59 || (z === 36 && y <= 61) ? 1 : 0 });
    assert.deepEqual(predictWaterLanding(position, velocity, world),
      { cell: endWallCell, ticks, drop: position.y - 60 });
  });
}

function terminalWall(x: number, z: number) {
  const world = new MemoryWorld();
  for (let fx = -1; fx <= 4; fx++)
    for (let fz = -1; fz <= 4; fz++)
      for (let y = -1; y <= 5; y++)
        world.load({ x: fx, y, z: fz }, { stateId: y === 0 || (fx === x && fz === z && (y === 1 || y === 2)) ? 1 : 0 });
  return world;
}

for (const axis of ["x", "z"] as const) {
  for (const direction of [1, -1]) {
    test(`a terminal wall clips the supported fall on ${axis} in direction ${direction}`, () => {
      const wallColumn = direction === 1 ? 2 : 1;
      const startingAxis = direction === 1 ? 1.5 : 2.5;
      const world = axis === "x" ? terminalWall(wallColumn, 0) : terminalWall(0, wallColumn);
      const position = { x: 0.5, y: 2.1, z: 0.5, [axis]: startingAxis };
      for (const speed of [0.199, 0.2, 0.202]) {
        const velocity = { x: 0, y: -1.2, z: 0, [axis]: direction * speed };
        assert.deepEqual(predictWaterLanding(position, velocity, world)?.cell,
          { x: 0, y: 1, z: 0, [axis]: Math.floor(startingAxis) }, `at speed ${speed}`);
      }
    });
  }
}

test("the other axis can touch its column boundary during a terminal clip", () => {
  const world = terminalWall(2, 0);
  const position = { x: 1.5, y: 2.1, z: 0.5 };
  for (const z of [0.199, 0.2, 0.201]) {
    assert.deepEqual(predictWaterLanding(position, { x: 0.3, y: -1.2, z }, world)?.cell,
      z <= 0.2 ? { x: 1, y: 1, z: 0 } : undefined, `transverse displacement ${z}`);
  }
});

test("a terminal clip keeps only the crossed floor still under the clipped footprint", () => {
  const world = terminalWall(2, 0);
  const position = { x: 0.9, y: 2.1, z: 0.5 };
  const velocity = { x: 0.9, y: -1.2, z: 0 };
  assert.deepEqual(predictWaterLanding(position, velocity, world)?.cell, { x: 1, y: 1, z: 0 });
  world.load({ x: 1, y: 0, z: 0 }, { stateId: 0 });
  assert.equal(predictWaterLanding(position, velocity, world), null, "the clip leaves the starting support behind");
  world.load({ x: 0, y: 0, z: 0 }, { stateId: 0 });
  assert.equal(predictWaterLanding(position, velocity, world), null, "there is no starting support");
});

test("a terminal clip requires the highest floor top within this vertical step", () => {
  const world = terminalWall(2, 0);
  const velocity = { x: 0.3, y: -1.2, z: 0 };
  assert.equal(predictWaterLanding({ x: 1.5, y: 2.201, z: 0.5 }, velocity, world), null);
  assert.deepEqual(predictWaterLanding({ x: 1.5, y: 2.199, z: 0.5 }, velocity, world)?.cell, { x: 1, y: 1, z: 0 });
  world.load({ x: 0, y: 1, z: 0 }, { stateId: 1 });
  assert.equal(predictWaterLanding({ x: 1.2, y: 1.999, z: 0.5 }, { ...velocity, x: 0.6 }, world), null,
    "the starting body overlaps the raised floor");
});

const halfBlock = [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.5, maxZ: 1 }];
const terminalRefusals = [
  { name: "a partial side face", at: [2, 1, 0], block: { stateId: 1, collisionShapes: halfBlock } },
  { name: "a one-block wall above native step reach", at: [2, 1, 0], block: { stateId: 1 }, clearUpper: true, fromY: 1.3 },
  { name: "an earlier partial top", at: [0, 1, 0], block: { stateId: 1, collisionShapes: halfBlock } },
  { name: "an unsafe floor", at: [1, 0, 0], block: { stateId: 1, traits: { damaging: true } } },
  { name: "a waterloggable floor", at: [1, 0, 0], block: { stateId: 1, traits: { waterloggable: true } } },
  { name: "a damaging block in the clipped path", at: [1, 1, 0], block: { stateId: 0, traits: { damaging: true } } },
  { name: "an entangling block in the clipped path", at: [1, 2, 0], block: { stateId: 0, traits: { entangling: true } } },
  { name: "unknown geometry in the vertical sweep", at: [0, 3, 0] },
  { name: "unknown geometry in the horizontal sweep", at: [1, 2, 0] },
] as const;

for (const { name, at: [x, y, z], ...fixture } of terminalRefusals) {
  test(`the terminal fallback refuses ${name}`, () => {
    const world = terminalWall(2, 0);
    if ("block" in fixture) world.load({ x, y, z }, fixture.block);
    if ("clearUpper" in fixture) world.load({ x: 2, y: 2, z: 0 }, { stateId: 0 });
    const read = { blockAt: (bx: number, by: number, bz: number) =>
      !("block" in fixture) && bx === x && by === y && bz === z ? UNLOADED : world.blockAt(bx, by, bz) };
    const startsOverFloor = y === 0 || x === 2;
    const position = { x: startsOverFloor ? 1.5 : 0.9, y: "fromY" in fixture ? fixture.fromY : 1.9, z: 0.5 };
    assert.equal(predictWaterLanding(position, { x: 1.8 - position.x, y: -1.1, z: 0 }, read), null);
  });
}

test("the terminal fallback refuses a corner crossed on two axes and a body already inside the wall", () => {
  const world = terminalWall(2, 0);
  for (const y of [1, 2]) world.load({ x: 1, y, z: 1 }, { stateId: 1 });
  assert.equal(predictWaterLanding({ x: 1.5, y: 1.9, z: 0.5 }, { x: 0.4, y: -1.1, z: 0.4 }, world), null);
  assert.equal(predictWaterLanding({ x: 1.71, y: 1.9, z: 0.5 }, { x: 0.1, y: -1.1, z: 0 }, world), null);
});

test("Nether and unknown dimensions never admit a water bucket", () => {
  for (const dimension of ["the_nether", "custom:void"]) assert.equal(bucketAvailable(createFakeBot({ dimension, carried: { water_bucket: 1 } }).bot), false);
});

/**
 * A bot at `position` over stone at and below `groundY` (open air when null), a water bucket in hotbar slot 36 unless
 * `slots` says otherwise, its clock driving the timers. The use of the bucket, the windows and the hand are the fake's
 * (contract check `bucket-pour-and-fill`); `overrides` are what a test scripts, such as a use whose answer it shapes.
 */
function bucketBot(position: Vec3, overrides: FakeBotOptions["overrides"] = {}, options: FakeBotOptions = {}) {
  const harness = createFakeBot({
    position,
    groundY: 0,
    slots: { 36: { name: "water_bucket" } },
    clock: createFakeClock({ mode: "mocked" }),
    ...options,
    overrides,
  });
  /** The server's `set_slot` for a hotbar slot: the stack becomes `name` (one item), or nothing. */
  const setSlot = (slot: number, name: string | null) =>
    harness.inventory.updateSlot(slot, name === null ? (null as never) : itemOf(harness.bot.registry, name, 1));
  return { ...harness, setSlot };
}

/** A body falling fast enough that the pour is due within two ticks of `y`. */
function falling(bot: Bot, velocityY: number): void {
  bot.entity.onGround = false;
  bot.entity.velocity.y = velocityY;
}

/** The body has landed at `y`, wet or dry. */
function landed(bot: Bot, y: number, inWater: boolean): void {
  bot.entity.position.y = y;
  bot.entity.onGround = true;
  Object.assign(bot.entity, { isInWater: inWater });
}

/** Physics ticks until `settled()` or `most` of them, each one 50 ms slice of clock; the ticks run. */
async function tickUntil(clock: FakeClock, settled: () => boolean, most: number): Promise<number> {
  let ticks = 0;
  for (; ticks < most && !settled(); ticks++) await clock.advance(50);
  return ticks;
}

function playEndSample(bot: Bot, { position, velocity }: { position: Position3; velocity: Position3 }) {
  bot.entity.position.set(position.x, position.y, position.z);
  bot.entity.velocity.set(velocity.x, velocity.y, velocity.z);
}

for (const [rate, end] of [[20, "recover"], [10, "recover"], [20, "cancel"], [10, "death"], [10, "stopped"]] as const) {
  test(`the armed wall-side rescue settles after ${end} at ${rate} tps`, async () => {
    let finishAim!: () => void;
    const aim = new Promise<void>(resolve => { finishAim = resolve; });
    const aims: Vec3[] = [];
    const uses: number[] = [];
    const receipts: Array<{ use: number; ms: number; age: number; gameTime: number }> = [];
    const target = new Vec3(endWallCell.x, endWallCell.y, endWallCell.z);
    const harness = bucketBot(new Vec3(14.5, 68, 35.5), {
      lookAt: async (point: Vec3) => { aims.push(point); if (aims.length === 1) await aim; },
      activateItem: () => {
        const { server, clock, bot, world, setSlot } = harness;
        uses.push(clock.now());
        const use = uses.length;
        // The bucket-pour-and-fill contract observes the empty/full slot and the independent source update.
        const stop = server.onTick(() => {
          stop();
          setSlot(36, use === 1 ? "bucket" : "water_bucket");
          world.setCell(target, use === 1 ? "water" : "air");
          receipts.push({ use, ms: clock.now(), age: bot.time.age, gameTime: server.gameTime });
        });
      },
    }, { groundY: 59, cells: { "14,60,36": "obsidian", "14,61,36": "obsidian" }, server: { ticksPerSecond: rate } });
    const { bot, clock, server } = harness;
    using _timers = clock.install();
    const added = listenersAddedSince(bot);
    const clientAdded = listenersAddedSince(bot._client);
    const abort = new AbortController();
    const read = { blockAt(x: number, y: number, z: number) {
      const block = bot.blockAt(new Vec3(x, y, z));
      return block ? observeMineflayerBlock(block) : UNLOADED;
    } };
    falling(bot, -1.8);
    const work = saveWaterLanding(bot, { signal: abort.signal, permitted: () => true });
    const settled = work.then(value => ({ value }), error => ({ error }));
    try {
      await flush();
      assert.equal(waterLandingActive(bot), true);
      assert.equal(bot.heldItem?.name, "water_bucket");
      assert.deepEqual(predictWaterLanding(bot.entity.position, bot.entity.velocity, read)?.cell, endWallCell);
      bot.entity.yaw = 0;
      for (const sample of endWallApproach) {
        playEndSample(bot, sample);
        await clock.advance(50);
        assert.deepEqual(aims, sample.ticks === 2 ? [] : [new Vec3(14.5, 60, 35.5)]);
        assert.deepEqual(uses, [], "placement must wait for the look to finish");
        if (sample.ticks === 2) assert.equal(bot.getControlState("forward"), true, "the owner brakes toward the nominated cell");
      }
      if (end === "stopped") server.stop();
      finishAim();
      await flush();
      assert.deepEqual(uses, [100], "the same pose must still qualify after aim");
      if (end === "stopped") {
        bot.physicsEnabled = false;
        await clock.advance(14_900);
        assert.equal(clock.now(), 15_000);
        assert.equal(server.gameTime, 24_001);
        assert.equal(bot.time.age, 24_000);
        assert.deepEqual(receipts, []);
        const receipt = await clock.settle(settled, 0);
        assert.ok("error" in receipt && receipt.error instanceof DOMException && receipt.error.name === "TimeoutError");
      } else {
        await clock.advance(1_000 / rate);
        assert.deepEqual(receipts, [{ use: 1, ms: rate === 20 ? 150 : 200, age: 24_000, gameTime: rate === 20 ? 24_003 : 24_002 }]);
        assert.equal(bot.heldItem?.name, "bucket");
        assert.equal(bot.blockAt(target)?.name, "water");
        if (end === "recover") {
          landed(bot, 60, true);
          const receipt = await clock.settle(settled, 400);
          assert.ok("value" in receipt);
          assert.equal(receipt.value.pours, 1);
          assert.equal(receipt.value.waterRecovered, true);
          assert.deepEqual(receipt.value.cell, endWallCell);
          assert.deepEqual(receipts[1], { use: 2, ms: rate === 20 ? 350 : 400, age: 24_000, gameTime: rate === 20 ? 24_007 : 24_004 });
          assert.equal(bot.blockAt(target)?.name, "air");
          assert.equal(bot.heldItem?.name, "water_bucket");
        } else {
          if (end === "cancel") abort.abort(new Error("cancel after source"));
          else bot.emit("death");
          const receipt = await clock.settle(settled, 0);
          assert.ok("error" in receipt);
          assert.match(String(receipt.error), end === "cancel" ? /cancel after source/ : /lost its body/);
        }
      }
      assert.equal(waterLandingActive(bot), false);
      assert.equal(clock.pendingGlobalTimers(), 0);
      for (const control of ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const)
        assert.equal(bot.getControlState(control), false, control);
      for (const event of ["death", "respawn", "forcedMove", "end", "game", "physicsTick", "move", "blockUpdate", "heldItemChanged"])
        assert.equal(added(event), 0, event);
      assert.equal(clientAdded("entity_velocity"), 0);
      assert.equal(getEventListeners(abort.signal, "abort").length, 0);
      await clock.advance(15_001);
      assert.equal(uses.length, end === "recover" ? 2 : 1);
    } finally {
      abort.abort();
      finishAim();
      await settled;
    }
  });
}

test("abort and body resets during one pending storage swap permit no later selection, click or use", async () => {
  for (const event of ["abort", "death", "end", "respawn", "forcedMove", "game"] as const) {
    let clicks = 0, effects = 0;
    let settle!: () => void;
    const { bot, clock } = bucketBot(new Vec3(0.5, 20, 0.5), {
      clickWindow: (slot:number,button:number,mode:number) => {
        assert.deepEqual([slot,button,mode],[9,0,2]); clicks++;
        return new Promise<void>(resolve => {settle=resolve;});
      }, activateItem: () => { effects++; }, updateHeldItem: () => {effects++;}, setQuickBarSlot: () => {effects++;},
    }, { groundY: null, slots: { 9: { name: "water_bucket" } } });
    using _timers = clock.install();
    const abort = new AbortController();
    const work = saveWaterLanding(bot, { signal: abort.signal, permitted: () => true });
    assert.equal(waterLandingActive(bot), true);
    if (event === "abort") abort.abort(new Error("cancelled"));
    // The bot's typed `emit` wants each event's own arguments; these resets carry none the code reads.
    else { if(event === "game") bot.game.dimension="the_nether"; EventEmitter.prototype.emit.call(bot, event); }
    await assert.rejects(work);
    assert.equal(waterLandingActive(bot), false);
    settle(); await flush();
    assert.equal(clicks,1); assert.equal(effects,0);
  }
});

test("revoked policy or a lost reserved bucket stops before the next body effect", async () => {
  for (const loseBucket of [false,true]) {
    let permitted = true, controls = 0;
    const { bot, clock, setSlot } = bucketBot(new Vec3(.5,20,.5), { clearControlStates:()=>{}, setControlState:()=>{controls++;} });
    using _timers = clock.install();
    const work = saveWaterLanding(bot,{signal:new AbortController().signal,permitted:()=>permitted});
    await flush();
    const before=controls;
    if(loseBucket) setSlot(36, null); else permitted=false;
    const stopped = assert.rejects(work,/revoked|lost/);
    await clock.advance(50);
    await stopped;
    assert.equal(controls,before); assert.equal(waterLandingActive(bot),false);
  }
});

test("another full bucket plus removed source cannot falsely prove this attempt recovered its bucket", async () => {
  let uses = 0;
  const { bot, clock, world, setSlot } = bucketBot(new Vec3(.5,2.1,.5), { activateItem:()=>{
    uses++;
    if(uses===1) {
      setSlot(36, "bucket"); world.setCell(new Vec3(0,1,0), "water");
      landed(bot, 1, true);
    } else { world.setCell(new Vec3(0,1,0), "air"); }
  }}, { slots: { 36: { name: "water_bucket" }, 37: { name: "water_bucket" } } });
  using _timers = clock.install();
  falling(bot, -.65);
  let settled=false;
  const work=saveWaterLanding(bot,{signal:new AbortController().signal,permitted:()=>true}).finally(()=>{settled=true;});
  await tickUntil(clock, () => settled, 250);
  const evidence=await work;
  assert.equal(uses,2); assert.equal(evidence.waterRecovered,false);
  assert.match(evidence.reason??"",/not both observed/);
});


test("native collision-empty fluids and hazards are refused in both feet and head cells", () => {
  for (const height of [1,2]) for (const name of ["water","lava","fire","kelp"]) {
    const { bot } = createFakeBot({ cells: { [`0,${height},0`]: name }, groundY: 0 });
    const world={blockAt:(x:number,y:number,z:number)=>{
      const block=bot.blockAt(new Vec3(x,y,z));
      return block?observeMineflayerBlock(block):UNLOADED;
    }};
    assert.equal(waterableLanding(world,{x:0,y:1,z:0}),false,`${name} at ${height}`);
  }
});


test("an unconfirmed pour releases the body promptly after dry impact", async () => {
  const { bot, clock } = bucketBot(new Vec3(.5,2.1,.5), { activateItem:()=>landed(bot, 1, false) });
  using _timers = clock.install();
  falling(bot, -.65);
  let settled=false;
  const work=saveWaterLanding(bot,{signal:new AbortController().signal,permitted:()=>true}).finally(()=>{settled=true;});
  const ticks = await tickUntil(clock, () => settled, 20);
  const result=await work;
  assert.ok(ticks<12);assert.match(result.reason??"",/did not confirm water protection/);
  assert.equal(waterLandingActive(bot),false);
});

test("a slow approach keeps its bucket until the final two forecast ticks", async () => {
  const heights: number[] = [];
  const { bot, clock } = bucketBot(new Vec3(.5,3.592,.5), { activateItem:()=>{heights.push(bot.entity.position.y);} });
  using _timers = clock.install();
  falling(bot, -.422);
  const abort = new AbortController();
  const work = saveWaterLanding(bot,{signal:abort.signal,permitted:()=>true});
  await flush();
  assert.deepEqual(heights,[]);
  for(const [height,velocity] of [[3.170,-.492],[2.678,-.560],[2.118,-.627]]) {
    bot.entity.position.y=height!; bot.entity.velocity.y=velocity!;
    await clock.advance(50);
    if(height!>2.2) assert.deepEqual(heights,[]);
  }
  assert.deepEqual(heights,[2.118]);
  abort.abort(new Error("done")); await assert.rejects(work,/done/);
});

test("cancellation during a relaunch aim prevents a late scoop and releases packet ownership", async () => {
  let uses=0, aims=0;
  let settleAim!:()=>void;
  const { bot, clock, world, setSlot } = bucketBot(new Vec3(.5,2.1,.5), {
    lookAt:()=>{aims++; return aims===1 ? Promise.resolve() : new Promise<void>(resolve=>{settleAim=resolve;});},
    activateItem:()=>{uses++;setSlot(36, "bucket");world.setCell(new Vec3(0,1,0), "water");}
  });
  using _timers = clock.install();
  falling(bot, -.65);
  const abort=new AbortController();
  const work=saveWaterLanding(bot,{signal:abort.signal,permitted:()=>true});
  await flush();
  assert.equal(uses,1);
  bot._client.emit("entity_velocity",{entityId:bot.entity.id,velocity:{y:15294}});
  assert.equal(aims,2);
  abort.abort(new Error("cancel relaunch"));
  await assert.rejects(work,/cancel relaunch/);
  settleAim();await flush();
  assert.equal(uses,1);assert.equal(waterLandingActive(bot),false);
  assert.equal(bot._client.listenerCount("entity_velocity"),0);
});

for (const verticalImpulse of [15294, -4168])
test(`an impulse before a planned pour redirects its landing: y=${verticalImpulse}`, async () => {
  const aims: Vec3[]=[];
  let uses=0;
  const { bot, clock } = bucketBot(new Vec3(.5,20,.5), {
    lookAt:async(point:Vec3)=>{aims.push(point);},activateItem:()=>{uses++;}
  });
  using _timers = clock.install();
  falling(bot, -.1);
  const abort=new AbortController();
  const work=saveWaterLanding(bot,{signal:abort.signal,permitted:()=>true,target:{x:0,y:1,z:0}});
  await flush();
  bot._client.emit("entity_velocity",{entityId:bot.entity.id,velocity:{y:verticalImpulse}});
  bot.entity.position.set(10.5,2.1,.5);bot.entity.velocity.set(0,-.65,0);
  await clock.advance(50);
  assert.equal(uses,1);assert.deepEqual(aims,[new Vec3(10.5,1,.5)]);
  abort.abort(new Error("done"));await assert.rejects(work,/done/);
});

test("a redirected planned drop counts both pours and both independently observed recoveries", async () => {
  let uses=0;
  const { bot, clock, world, setSlot } = bucketBot(new Vec3(.5,2.1,.5), { activateItem:()=>{
    uses++;
    if(uses===1){setSlot(36, "bucket");world.setCell(new Vec3(0,1,0), "water");}
    if(uses===2){setSlot(36, "water_bucket");world.setCell(new Vec3(0,1,0), "air");}
    if(uses===3){setSlot(36, "bucket");world.setCell(new Vec3(10,1,0), "water");landed(bot, 1, true);}
    if(uses===4){setSlot(36, "water_bucket");world.setCell(new Vec3(10,1,0), "air");}
  }});
  using _timers = clock.install();
  falling(bot, -.65);
  const abort=new AbortController();
  let settled=false;
  const work=saveWaterLanding(bot,{signal:abort.signal,permitted:()=>true,target:{x:0,y:1,z:0}}).finally(()=>{settled=true;});
  await flush();assert.equal(uses,1);
  bot._client.emit("entity_velocity",{entityId:bot.entity.id,velocity:{y:15294}});
  await flush();assert.equal(uses,2);
  bot.entity.position.set(10.5,2.1,.5);
  await tickUntil(clock, () => settled, 20);
  if(!settled)abort.abort(new Error("test did not settle"));
  const result=await work;
  assert.equal(uses,4);assert.equal(result.waterRecovered,true);assert.equal(result.relaunchRecoveries,1);
  assert.deepEqual(bucketDropTotals(bot),{count:2,waterRecovered:2});
});

test("a relaunch retains its issued pour when the source arrives seven milliseconds after the launch", async () => {
  for (const inventoryFirst of [true, false]) {
    let uses=0, recoveries=0;
    const { bot, clock, world, setSlot } = bucketBot(new Vec3(.5,2.1,.5), { activateItem:()=>{
      uses++;
      if(uses===1 && inventoryFirst)setSlot(36, "bucket");
      if(uses===2){setSlot(36, "water_bucket");world.setCell(new Vec3(0,1,0), "air");}
    }});
    using _timers = clock.install();
    falling(bot, -.65);
    const abort=new AbortController();
    const work=saveWaterLanding(bot,{signal:abort.signal,permitted:()=>true,observe:e=>{recoveries=e.relaunchRecoveries;}});
    await flush();assert.equal(uses,1);
    bot.entity.velocity.y=1.91175;
    bot._client.emit("entity_velocity",{entityId:bot.entity.id,velocity:{y:15294}});
    await clock.advance(7);
    assert.equal(waterLandingActive(bot),true);assert.equal(uses,1);
    world.setCell(new Vec3(0,1,0), "water");
    if(!inventoryFirst){await flush();assert.equal(uses,1);setSlot(36, "bucket");}
    await flush();
    assert.equal(uses,2,"confirmed source is scooped before the next physics displacement");
    await clock.advance(50);
    assert.equal(recoveries,1);
    abort.abort(new Error("done"));await assert.rejects(work,/done/);
    for(const event of ["blockUpdate","heldItemChanged","move"] as const)assert.equal(bot.listenerCount(event),0);
  }
});

test("pending pour acknowledgment releases listeners on cancellation, lost reach, revoked policy and tick exhaustion", async () => {
  for(const stop of ["abort","move","policy","timeout","no_physics"] as const) {
    let uses=0, permitted=true;
    const { bot, clock, world, setSlot } = bucketBot(new Vec3(.5,2.1,.5), { activateItem:()=>{uses++;setSlot(36, "bucket");} });
    using _timers = clock.install();
    falling(bot, -.65);
    const abort=new AbortController();
    let settled=false;
    const work=saveWaterLanding(bot,{signal:abort.signal,permitted:()=>permitted});
    const rejected=assert.rejects(work,stop==="abort"?/cancelled/:stop==="move"?/lost reach/:stop==="policy"?/revoked/:/not acknowledged/).finally(()=>{settled=true;});
    await flush();assert.equal(uses,1);
    bot._client.emit("entity_velocity",{entityId:bot.entity.id,velocity:{y:15294}});
    assert.equal(bot.listenerCount("blockUpdate"),1);
    if(stop==="abort")abort.abort(new Error("cancelled"));
    if(stop==="move"){bot.entity.position.x=10;bot.emit("move",new Vec3(.5,2.1,.5));}
    if(stop==="policy"){permitted=false;bot.emit("heldItemChanged",bot.heldItem!);}
    // No physics: only the 250 ms relaunch budget on the wall clock ends the wait.
    if(stop==="no_physics"){bot.physicsEnabled=false;await clock.advance(300);}
    else await tickUntil(clock, () => settled, 8);
    await rejected;
    assert.equal(waterLandingActive(bot),false);assert.equal(bot._client.listenerCount("entity_velocity"),0);
    for(const event of ["blockUpdate","heldItemChanged","move","physicsTick"] as const)assert.equal(bot.listenerCount(event),0);
    world.setCell(new Vec3(0,1,0), "water");
    await flush();assert.equal(uses,1);
  }
});

test("dry oak leaves are refused as a landing floor, and the forecast finds no landing above them", () => {
  const world = floor(1);
  const cell = { x: 0, y: 1, z: 0 };
  assert.equal(waterableLanding(world, cell), true, "the plain floor this fixture builds is landable");
  // The block that killed MineAI_v3 on a planned 32-block bucket drop: a full
  // cube, safe support, not yet waterlogged, and it swallows the poured water.
  const { bot } = createFakeBot();
  const leaves = observeMineflayerBlock(
    blockClass(bot).fromStateId(bot.registry.blocksByName.oak_leaves!.defaultState, 0));
  assert.equal(leaves.kind === "loaded" && leaves.traits.waterloggable, true,
    "leaves must be observed as waterloggable before the landing check can refuse them");
  assert.equal(leaves.kind === "loaded" && leaves.traits.waterlogged, false);
  assert.equal(leaves.kind === "loaded" && leaves.geometry.fullCube, true,
    "leaves stop a falling body, which is why every other check admits them");
  world.load({ x: 0, y: 0, z: 0 }, { stateId: 1, traits: { waterloggable: true } });
  assert.equal(waterableLanding(world, cell), false);
  assert.equal(predictWaterLanding({ x: 0.5, y: 33, z: 0.5 }, { x: 0, y: -1, z: 0 }, world), null,
    "a long drop onto a canopy must forecast no landing rather than a pour that cannot work");
});
