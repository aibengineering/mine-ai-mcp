// Real navigation through the retained terminal staircase from dragon-dnc's saved scene.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, installNativeDigClock, type NavigationRuntime } from "../../../navigation/index.js";
import { TestEndCombat } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { PerchObservation } from "../../perception/combat/perch.js";
import { FootingRecovery } from "../footing.js";

/** The palette of tools/diag-stair.yaml (dragon-dnc, 2026-11-28), with the observed fountain and lower floor. */
function retainedScene(rate: number) {
  const cells: Record<string, string> = {};
  for (let x = 3; x <= 12; x++) for (let y = 60; y <= 65; y++) for (let z = -4; z <= 4; z++)
    cells[`${x},${y},${z}`] = "end_stone";
  const air = [
    [3,60,0,3,60,0], [6,60,0,6,60,0], [3,61,0,7,61,0], [3,61,1,3,61,4],
    [4,62,-1,5,62,-1], [3,62,0,10,62,0], [3,62,1,5,62,1], [3,62,2,3,62,4],
    [7,63,0,10,63,0], [10,63,1,10,63,1], [7,63,2,7,63,2], [9,63,2,10,63,2],
    [10,63,3,10,63,3], [3,63,4,10,63,4],
    [3,64,-4,7,64,-2], [9,64,-4,12,64,-2], [3,64,-1,6,64,-1], [10,64,-1,12,64,-1],
    [3,64,0,6,64,0], [8,64,0,12,64,0], [3,64,1,5,64,2], [10,64,1,12,64,1],
    [7,64,2,7,64,2], [9,64,2,12,64,2], [3,64,3,5,64,3], [8,64,3,12,64,3], [3,64,4,12,64,4],
    [3,65,-4,12,65,0], [3,65,1,5,65,3], [8,65,1,12,65,1], [9,65,2,12,65,2],
    [8,65,3,12,65,3], [3,65,4,12,65,4],
  ];
  for (const [x1,y1,z1,x2,y2,z2] of air) for (let x = x1!; x <= x2!; x++)
    for (let y = y1!; y <= y2!; y++) for (let z = z1!; z <= z2!; z++) cells[`${x},${y},${z}`] = "air";
  for (let y = 63; y <= 66; y++) cells[`0,${y},0`] = "bedrock";
  for (const [x,z] of [[3,0],[-3,0],[0,3],[0,-3],[3,-1],[3,1]]) cells[`${x},63,${z}`] = "bedrock";
  // The loaded set is the scene's chunks, not the default 329 columns: the landing-centre scan (`end-fight.ts:49`)
  // reads every loaded column within 128 blocks (4.2 s on the default 329, 2026-12-06 measurement; plan
  // 2026-12-06-survival-test-speed T2). The scene's cells and walks (radius 3) lie in these four chunks.
  const scene = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    dimension: "the_end", groundY: 59, cells, simulatePhysics: true,
    loadedColumns: [[-1, -1], [-1, 0], [0, -1], [0, 0]],
    position: new Vec3(7.3032377915913544, 63, 2.496814886891063),
    carried: { diamond_sword: 1, diamond_pickaxe: 1, cooked_beef: 64, end_stone: 256 },
    entities: { 42: { name: "ender_dragon", position: new Vec3(0, 100, 0) } } });
  const keys = scene.bot.registry.entitiesByName.ender_dragon!.metadataKeys!;
  Object.assign(scene.bot.entities[42]!.metadata, { [keys.indexOf("phase")]: 0, [keys.indexOf("health")]: 200 });
  installNativeDigClock(scene.bot);
  // With `loadedColumns` set, a named cell's chunk is not listed by itself: every named cell must read loaded.
  for (const key of Object.keys(cells)) {
    const [x, y, z] = key.split(",").map(Number);
    assert.notEqual(scene.bot.blockAt(new Vec3(x!, y!, z!)), null, `named cell ${key} is outside the loaded chunks`);
  }
  return scene;
}

for (const rate of [20, 10]) test(`retained descent bypasses an unsupported outer tread without placing or increasing drop at ${rate} tps`, async () => {
  const { bot, clock, world, server } = retainedScene(rate);
  using _timers = clock.install();
  using _pace = serverTickPace(bot);
  await using runtime = createNavigationRuntime(bot);
  using footing = new FootingRecovery(bot, runtime.world);
  using observation = new PerchObservation(bot, 42);
  observation.preparationTarget = new Vec3(6, 60, 0);
  const legs: Parameters<NavigationRuntime["navigate"]>[0][] = [];
  const navigate: NavigationRuntime["navigate"] = async options => {
    legs.push(options);
    // Keep the mocked compute clock's search finite; every scene leg fits inside this radius (T25ai).
    return runtime.navigate({ ...options, searchLimits: { maximumRadius: 3 } });
  };
  const caller = new AbortController();
  const pending = new TestEndCombat(bot, { ...runtime, navigate }, footing).preparePerch(42, caller.signal, observation);
  const result = await clock.settle(pending, 180_000).catch(async error => {
    const detail = `${error}: ${bot.entity.position}; footing ${JSON.stringify(footing.snapshot())}; legs ${legs.length}`;
    caller.abort(error);
    await clock.settle(pending.catch(() => {}), 5_000);
    throw new Error(detail);
  });

  assert.equal(result.outcome, "perch_ready", result.reason ?? "");
  assert.deepEqual(observation.preparationTarget, new Vec3(6, 60, 0));
  assert.equal(observation.stage, "ready");
  assert.equal(legs[0]!.movements.maximumDrop, 1);
  assert.equal(legs[0]!.movements.allowPlacing, false);
  assert.equal(legs[0]!.movements.scaffold, null);
  assert.equal(world.blockAt(new Vec3(9, 62, 0))!.name, "end_stone", "ordinary ascent reconstructs the upper support");
  assert.ok(legs.slice(-3).every(leg => !leg.movements.allowPlacing && !leg.movements.allowDigging));
  assert.ok(server.gameTime > 24_000, `server age advanced at fake ms ${clock.now()}`);
  console.info(`Retained scene ${rate} tps: ready at ${clock.now()} fake ms, world ${server.gameTime}, ${legs.length} legs`);
  const next = await clock.settle(runtime.navigate({ goal: exactBlockGoal(new Vec3(7, 61, 0)), movements: createMovements(bot) }), 10_000);
  assert.equal(next.status, "completed");
});

test("preparation with no observed supported tread refuses before navigation or readiness", async () => {
  const { bot, clock, world } = retainedScene(20);
  using _timers = clock.install();
  await using navigation = createNavigationRuntime(bot);
  using footing = new FootingRecovery(bot, navigation.world);
  using observation = new PerchObservation(bot, 42);
  observation.preparationTarget = new Vec3(6, 60, 0);
  for (const cell of [new Vec3(9,62,0), new Vec3(8,61,0), new Vec3(7,60,0), new Vec3(6,59,0)]) world.setCell(cell, "air");
  let routes = 0;
  const navigate: NavigationRuntime["navigate"] = options => {
    routes++;
    return navigation.navigate({ ...options, searchLimits: { maximumRadius: 3 } });
  };
  const result = await clock.settle(new TestEndCombat(bot, { ...navigation, navigate }, footing)
    .preparePerch(42, new AbortController().signal, observation), 5_000);
  assert.equal(result.outcome, "stopped");
  assert.match(result.reason!, /PERCH_DESCENT_UNSUPPORTED/);
  assert.equal(observation.preparedPosition, null);
  assert.equal(routes, 0);
});

for (const rate of [20, 10]) for (const mode of ["cancel", "footing", "stopped"] as const)
  test(`retained lower entry releases navigation after ${mode} at ${rate} tps`, async () => {
    const scene = retainedScene(rate);
    const { bot, clock, server, combat, entities } = scene;
    using _timers = clock.install();
    using _pace = serverTickPace(bot);
    await using runtime = createNavigationRuntime(bot);
    using footing = new FootingRecovery(bot, runtime.world);
    const added = listenersAddedSince(bot), clientAdded = listenersAddedSince(bot._client);
    const timers = clock.pendingGlobalTimers();
    const observation = new PerchObservation(bot, 42);
    observation.preparationTarget = new Vec3(6, 60, 0);
    const caller = new AbortController();
    let entered = false, calls = 0, stoppedTick = 0;
    const off = runtime.onEvent(event => {
      if (event.kind !== "goal_arrived" || entered) return;
      entered = true;
      assert.deepEqual(bot.entity.position.floored(), new Vec3(8, 62, 0), "reach the supported lower entry before interruption");
      if (mode === "footing") {
        entities.spawn({ id: 43, name: "cow", position: bot.entity.position.offset(1, 0, 0) });
        combat.hurtBot(1, 43);
        assert.equal(footing.needed, true, "the measured shared-fake knockback requires recovery");
      } else if (mode === "cancel") caller.abort(new Error("cancel lower re-entry"));
      else { server.stop(); stoppedTick = server.gameTime; }
    });
    const navigate: NavigationRuntime["navigate"] = options => {
      calls++;
      return runtime.navigate({ ...options, searchLimits: { maximumRadius: 3 } });
    };
    const preparer = new TestEndCombat(bot, { ...runtime, navigate }, footing);
    const pending = preparer.preparePerch(42, caller.signal, observation);
    try {
      if (mode === "cancel") await assert.rejects(clock.settle(pending, 15_000), /cancel lower re-entry/);
      else {
        const result = await clock.settle(pending, 45_000);
        assert.equal(result.outcome, "stopped", result.reason ?? "");
        if (mode === "footing") {
          assert.match(result.reason!, /PERCH_PREPARATION_DAMAGED/);
          assert.equal(footing.snapshot()?.phase, "landed");
        } else {
          assert.match(result.reason!, /DIG_SERVER_CLOCK_STOPPED/);
          assert.equal(server.gameTime, stoppedTick, "no stopped-server ticks credited");
        }
      }
      assert.equal(entered, true);
    } finally {
      caller.abort(new Error("fixture cleanup"));
      bot.physicsEnabled = true;
      server.resume();
      await clock.settle(pending.catch(() => {}), 5_000);
      off();
      observation[Symbol.dispose]();
    }
    const stoppedAt = calls;
    await clock.advance(45_050);
    assert.equal(calls, stoppedAt, "late deadlines cannot request more preparation");
    assert.equal(runtime.active, false);
    assert.ok(Object.values(bot.controlState).every(value => !value));
    assert.equal(clock.pendingGlobalTimers(), timers);
    for (const event of ["physicsTick", "entityDead", "entityUpdate", "blockUpdate", "health", "time"])
      assert.equal(added(event), 0, `${event} listeners released`);
    for (const event of ["block_change", "entity_velocity"]) assert.equal(clientAdded(event), 0, `${event} packet listeners released`);
    if (mode === "cancel") {
      // A thrown preparation reports no result: the next request must still keep the passage out of its routes.
      using resumed = new PerchObservation(bot, 42);
      await assert.rejects(preparer.preparePerch(42, AbortSignal.abort(new Error("second request")), resumed), /second request/);
      assert.deepEqual(resumed.passage, [0, 1, 2, 3].map(step => new Vec3(6 + step, 60 + step, 0)));
    }
    const next = await clock.settle(runtime.navigate({ goal: exactBlockGoal(new Vec3(7, 61, 0)), movements: createMovements(bot) }), 10_000);
    assert.equal(next.status, "completed");
  });
