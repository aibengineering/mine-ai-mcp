// Obstructed bow handovers use real guard, shot and fight lifetimes.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, type NavigateOptions, type NavigationRuntime } from "../../../navigation/index.js";
import { NO_TICK_CANCEL_MS } from "../../../navigation/execution/no-tick-cancel.js";
import { createTestCombatController } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock, flush, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { PHYSICS_TICK_WALL_MS } from "../../../utils/physics-ticks.js";
import { observation } from "../../../test-support/navigation.js";
import { STANDING_EYE_HEIGHT } from "../../../world/block-visibility.js";
import { entityMetadata } from "../../../world/end-fight.js";
import { aimPoint } from "../../weapons/aim.js";
import { bowTrajectory, clearBowTrajectory } from "../../weapons/bow-trajectory.js";
import { serverPacedWallMs } from "../../../world/world-age.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { ProtectedAttackProgress } from "../../control/combat/attack-progress.js";
import type { CombatDecision } from "../../control/combat/contract.js";
import { EndermanProgress } from "../../control/combat/enderman-progress.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { survivalResources } from "../../state/resources.js";
import { SurvivalPolicyState } from "../../state/survival-policy.js";
import { FootingRecovery } from "../footing.js";
import { CoverFight } from "./cover.js";
import { FightMovement } from "./movement.js";
import { runRangedTurn } from "./ranged-turn.js";
import { FightScene } from "./scene.js";
import { FightWeapons } from "./weapons.js";
import { FoeMarks } from "../../state/foe-marks.js";

/** An exposed charge off the quarry's obstructed firing line. */
function obstructedBow(rate: number, spare = false, lagMs = 0, simulatePhysics = false) {
  const fixture = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    lagMs, simulatePhysics,
    position: new Vec3(0.5, 64, 0.5), slots: { 36: { name: "bow" }, 37: { name: "arrow", count: 4 }, 45: { name: "shield" },
      38: spare ? { name: "shield" } : null },
    cells: { "3,65,0": "stone" }, entities: {
      7: { name: "zombie", position: new Vec3(8.5, 64, 0.5) },
      8: { name: "blaze", position: new Vec3(8.5, 64, 3.5) },
    } });
  const { bot, world } = fixture;
  const warning = bot.entities[8]!;
  const flags = bot.registry.entitiesByName.blaze!.metadataKeys!.indexOf("flags");
  Reflect.set(warning.metadata, flags, 1);
  return { ...fixture, target: bot.entities[7]!, warning, openShot: () => world.setCell(new Vec3(3, 65, 0), "air"),
    clearWarning: () => Reflect.set(warning.metadata, flags, 0) };
}

test("compatibility: an occluded warning permits terrain approach until a block reveals it", async () => {
  const { bot, clock, target, world } = obstructedBow(20);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const screen = new Vec3(3, 65, 1);
  world.setCell(screen, "stone");
  const parent = new AbortController();
  let routes = 0;
  const controller = createTestCombatController(bot, { ...runtime, navigate: async request => {
    routes++;
    assert.equal(request.supportedWalkGuard, undefined);
    assert.equal(request.stopSignal?.aborted, false);
    assert.equal(request.movements.allowDigging, true);
    world.setCell(screen, "air");
    bot.emit("physicsTick");
    assert.equal(request.stopSignal?.reason, "incoming projectile needs combat facing");
    parent.abort("observed the revealed warning");
    return { status: "stopped", reason: "revealed warning", elapsedMs: 0 };
  } });
  await clock.advance(8_000);
  const result = await clock.settle(controller.engage(target.id, parent.signal, "pursue"), 2_000);
  assert.equal(result.kind, "cancelled");
  assert.equal(routes, 1);
  assert.equal(result.attacks, 0);
});

for (const mode of ["guarded", "cover", "unready"] as const) for (const rate of [20, 10])
test(`${mode === "cover" ? "compatibility: the cover plan keeps the obstructed bow holding" : `the first obstructed-bow approach checks ${mode} readiness`} at ${rate} tps`, async () => {
  const { bot, clock, target, clearWarning, server } = obstructedBow(rate);
  using _timers = clock.install();
  using _pace = serverTickPace(bot);
  await using runtime = createNavigationRuntime(bot);
  using perception = new CombatPerception(bot, new FoeMarks());
  using footingRecovery = new FootingRecovery(bot, runtime.world);
  const survival = survivalResources(), policy = new SurvivalPolicyState(bot);
  using protectedProgress = new ProtectedAttackProgress(survival.budgets, target.id, 300);
  using endermanProgress = new EndermanProgress(survival.budgets, 300);
  const stop = new AbortController();
  const requests: unknown[] = [];
  const navigation: NavigationRuntime = { ...runtime, navigate: async ({ movements, stopSignal }) => {
    requests.push({ usingHeldItem: bot.usingHeldItem, shieldRaised: weapons.itemUse.shieldRaised,
      sprinting: movements.allowSprinting, stopped: stopSignal?.aborted, time: clock.now() });
    stop.abort("observed approach");
    return { status: "completed", elapsedMs: 0 };
  } };
  using scene = new FightScene({ bot, navigation, perception, footingRecovery, survival, policy, reportDecision: () => {} },
    { target, movement: "pursue", signal: stop.signal, ownerSignal: stop.signal, minimumHealth: 0 }, protectedProgress, endermanProgress);
  const weapons = new FightWeapons(scene, { recoverFooting: async () => {}, returnToCover: () => false });
  using _readiness = weapons.readiness;
  const locomotion = new FightMovement(scene, weapons);
  const cover = new CoverFight(scene, weapons, locomotion);
  const loadout = weapons.currentLoadout();
  assert.equal(loadout.kind, "bow");
  assert.equal(weapons.hasClearShot(), false);
  await clock.advance(8_000);
  if (mode === "unready") {
    await weapons.faceGuard();
    weapons.itemUse.activateShield();
    const age = server.gameTime;
    await clock.advance(4_000 / rate);
    assert.equal(server.gameTime - age, 4);
    assert.equal(entityMetadata(bot, bot.entity, "living_entity_flags"), 3);
    clock.after(1_000 / rate, clearWarning);
  } else assert.equal(await clock.settle(weapons.guardIncoming(), 3_000), true);
  assert.equal(weapons.projectileDefence()?.aligned, true);
  const time = clock.now();
  if (mode === "cover") {
    const cell = bot.entity.position.floored();
    scene.position.plan = { protected: cell, fighting: cell, corner: cell, entrance: cell, placements: [] };
  }
  try {
    const turn = runRangedTurn(scene, weapons, locomotion, cover, loadout);
    await clock.settle(turn.catch(error => { if (!stop.signal.aborted) throw error; }), 1_000, 1);
    if (mode !== "guarded") {
      assert.deepEqual(requests, []);
      assert.equal(bot.usingHeldItem, true);
      if (mode === "cover") assert.equal(scene.execution.snapshot(scene.attacks).phase, "hold");
      return;
    }
    assert.deepEqual(requests, [{ usingHeldItem: true, shieldRaised: true, sprinting: false, stopped: false, time }],
      "The first bow approach starts with the shield raised and the stop signal clear.");
  } finally {
    weapons.itemUse.lowerShield();
    locomotion.footing.release();
  }
});

for (const rate of [20, 10]) for (const exit of ["heading", "alignment", "imminent", "impulse", "contact", "local use", "server use", "spare", "last shield", "permission", "warning", "clear shot", "target unload"] as const)
test(`a guarded bow route settles for ${exit} before the fight hands off at ${rate} tps`, async () => {
  const fixture = obstructedBow(rate, exit === "spare");
  const { bot, clock, inventory, target, server } = fixture;
  using _timers = clock.install();
  let reportRequest!: (options: NavigateOptions) => void;
  const flight = new Promise<NavigateOptions>(resolve => { reportRequest = resolve; });
  let settleRoute!: () => void;
  const settling = new Promise<void>(resolve => { settleRoute = resolve; });
  const parent = new AbortController();
  await using runtime = createNavigationRuntime(bot);
  let settlements = 0;
  const controller = createTestCombatController(bot, { ...runtime, navigate: async options => {
    reportRequest(options);
    await settling;
    return { status: "stopped", reason: "guarded route stopped", routeRefused: true, elapsedMs: 0 };
  } });
  await clock.advance(8_000);
  const added = listenersAddedSince(bot);
  const timers = clock.pendingGlobalTimers();
  const fight = controller.engage(target.id, parent.signal, "pursue").then(result => { settlements++; return result; });
  const request = await clock.settle(flight, 3_000);
  const yaw = bot.entity.yaw;
  assert.equal(request.supportedWalkGuard?.(yaw), null);
  assert.equal(request.movements.allowDigging, false);
  assert.equal(request.movements.allowPlacing, false);
  assert.equal(request.movements.allowDoors, false);
  assert.equal(request.stopSignal?.aborted, false);
  const usesBefore = server.packets.filter(({ name }) => name === "use_item").length;
  const edit = changeGuardedRoute(exit, fixture, { controller, yaw, request });
  if (exit === "impulse" || exit === "server use") await clock.advance(200);
  if (exit !== "heading") bot.emit("physicsTick");
  assert.notEqual(request.supportedWalkGuard?.(exit === "heading" ? yaw + Math.PI : yaw), null);
  if (exit !== "heading") assert.equal(request.stopSignal?.aborted, true);
  if (exit === "last shield" || exit === "spare") assert.equal(inventory.slots[45], null);
  assert.equal(server.packets.filter(({ name }) => name === "use_item").length, usesBefore, "no rearm while navigation owns the body");
  assert.equal(settlements, 0);
  settleRoute();
  await flush();
  if (exit === "spare" || exit === "local use" || exit === "server use") {
    await clock.advance(1_000);
    assert.equal(inventory.slots[45]?.name, "shield");
    assert.equal(bot.usingHeldItem, true);
    assert.equal(entityMetadata(bot, bot.entity, "living_entity_flags"), 3);
  }
  if (exit === "permission") await clock.settle(edit, 2_000);
  parent.abort("handoff complete");
  assert.equal((await clock.settle(fight, 2_000)).kind, exit === "target unload" ? "target_lost" : "cancelled");
  assert.equal(bot.usingHeldItem, false);
  assert.equal(settlements, 1);
  assert.equal(added("physicsTick"), 0);
  assert.equal(added("death"), 0);
  assert.equal(clock.pendingGlobalTimers(), timers);
  assert.notEqual(request.supportedWalkGuard?.(yaw), null, "a settled request cannot approve another write");
  assert.equal(controller.activeEngagement(), null);
});

/** Use the observed slot, pose and threat transitions at the retained route boundary. */
function changeGuardedRoute(exit: string, fixture: ReturnType<typeof obstructedBow>, options: {
  controller: ReturnType<typeof createTestCombatController>; yaw: number;
  request: NavigateOptions;
}): Promise<unknown> {
  const { bot, combat, inventory, entities, warning, clearWarning, openShot } = fixture;
  const { controller, yaw, request } = options;
  switch (exit) {
    case "heading":
      assert.equal(request.supportedWalkGuard?.(yaw + 69 * Math.PI / 180), null);
      assert.equal(request.supportedWalkGuard?.(yaw + 71 * Math.PI / 180), "incoming projectile needs combat facing");
      break;
    case "alignment": bot.entity.yaw += Math.PI; break;
    case "imminent": entities.spawn({ name: "small_fireball", position: new Vec3(2.5, 65, 0.5), velocity: new Vec3(-0.5, 0, 0) }); break;
    case "impulse":
      for (let x = -5; x < 0; x++) for (const z of [-2, -1, 0, 1]) fixture.world.setCell(new Vec3(x, 63, z), "air");
      combat.hurtBot(2, warning.id);
      break;
    case "contact": openShot(); fixture.target.position.set(2.5, 64, 0.5); break;
    case "local use": bot.usingHeldItem = false; break;
    case "server use": bot.deactivateItem(); bot.usingHeldItem = true; break;
    case "spare": case "last shield": inventory.tossStack(inventory.slots[45]!); break;
    case "permission": return controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
      changes: { combat: { shield: false } }, lifetime: { kind: "session" }, reason: "Verify guarded route policy handoff." });
    case "warning": clearWarning(); break;
    case "clear shot": openShot(); break;
    case "target unload": entities.remove(fixture.target.id); break;
  }
  return Promise.resolve();
}

for (const rate of [20, 10]) for (const how of ["wet refusal", "physics silent", "server stopped"] as const)
test(`a refused guarded bow walk uses one bounded volley at ${rate} tps with ${how}`, async () => {
  const { bot, clock, target, server } = obstructedBow(rate);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  let routes = 0, since = 0, age = 0;
  const controller = createTestCombatController(bot, { ...runtime, navigate: async options => {
    routes++;
    assert.ok(options.supportedWalkGuard);
    since = clock.now();
    age = server.gameTime;
    if (how === "physics silent") bot.physicsEnabled = false;
    if (how === "server stopped") server.stop();
    Reflect.set(bot.entity, "isInWater", true);
    const route = await runtime.navigate(options);
    assert.equal(route.status === "stopped" && route.routeRefused, true);
    Reflect.set(bot.entity, "isInWater", false);
    return route;
  } });
  await clock.advance(8_000);
  const added = listenersAddedSince(bot), timers = clock.pendingGlobalTimers();
  const volleyTicks = controller.policy.combat.volley_wait_ticks;
  const wallMs = serverPacedWallMs(volleyTicks);
  const result = await clock.settle(controller.engage(target.id, new AbortController().signal, "pursue"),
    3_000 + wallMs + PHYSICS_TICK_WALL_MS);
  assert.equal(routes, 1);
  assert.equal(result.kind, "unreachable");
  assert.ok("observation" in result);
  assert.match(result.observation, /did not observe a finished volley/);
  const elapsed = clock.now() - since;
  if (how === "wet refusal") {
    assert.equal(elapsed, volleyTicks * 1_000 / rate + 50);
    assert.equal(server.gameTime - age, volleyTicks + (rate === 20 ? 1 : 0));
  } else if (how === "server stopped") {
    assert.equal(server.gameTime - age, 0);
    assert.equal(elapsed, wallMs + PHYSICS_TICK_WALL_MS);
  } else {
    assert.ok(server.gameTime - age >= volleyTicks);
    assert.equal(elapsed, wallMs + PHYSICS_TICK_WALL_MS);
  }
  assert.equal(bot.usingHeldItem, false);
  assert.equal(bot.getControlState("forward"), false);
  assert.equal(added("physicsTick"), 0);
  assert.equal(clock.pendingGlobalTimers(), timers);
});

for (const rate of [20, 10]) for (const before of ["abort", "death", "takeover"] as const)
test(`guarded footing handoff remains cancellable before route admission on ${before} at ${rate} tps`, async () => {
  const { bot, clock, target, combat } = obstructedBow(rate);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const parent = new AbortController();
  let routes = 0;
  const controller = createTestCombatController(bot, { ...runtime, navigate: async () => {
    routes++;
    return { status: "completed", elapsedMs: 0 };
  } });
  const stopObserving = controller.onDecision(event => {
    if (event.kind !== "phase" || event.phase !== "approach") return;
    bot.entity.onGround = false;
    bot.physicsEnabled = false;
    clock.after(50, () => {
      if (before === "abort") parent.abort("abort with footing in flight");
      else if (before === "death") combat.setHealth(0);
      else void controller.stop("reflex cancelled the handoff");
    });
  });
  await clock.advance(8_000);
  const added = listenersAddedSince(bot), timers = clock.pendingGlobalTimers();
  try {
    const outcome = await clock.settle(controller.engage(target.id, parent.signal, "pursue"), 7_500);
    assert.equal(outcome.kind, before === "death" ? "bot_died" : "cancelled");
    assert.equal(routes, 0);
    assert.equal(added("physicsTick"), 0);
    assert.equal(clock.pendingGlobalTimers(), timers);
    assert.equal(bot.usingHeldItem, false);
    assert.equal(bot.getControlState("forward"), false);
  } finally { stopObserving(); }
});

for (const rate of [20, 10]) for (const clears of ["warning", "shot"] as const)
test(`controller carries guard through bow obstruction and reconsiders when the ${clears} clears at ${rate} tps`, async () => {
  const { bot, clock, target, openShot, clearWarning } = obstructedBow(rate);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events: CombatDecision[] = [];
  const handovers: { active: boolean; stopped: boolean | undefined; guarded: boolean }[] = [];
  const controller = createTestCombatController(bot, { ...runtime, navigate: async ({ stopSignal, supportedWalkGuard }) => {
    handovers.push({ active: bot.usingHeldItem, stopped: stopSignal?.aborted, guarded: !!supportedWalkGuard });
    if (clears === "shot" || handovers.length > 1) openShot();
    else clearWarning();
    bot.emit("physicsTick");
    return { status: "stopped", reason: "handover observed", elapsedMs: 0 };
  } });
  let checkedBowWindow = false;
  const stopObserving = controller.onDecision(event => {
    events.push(event);
    if (clears === "shot" && event.kind === "response" && event.evidence && typeof event.evidence === "object" &&
        "boundary" in event.evidence && event.evidence.boundary === "bow_window" && event.evidence.safe === false) {
      checkedBowWindow = true;
      clearWarning();
    }
  });
  const arrowsBefore = bot.inventory.count(bot.registry.itemsByName.arrow!.id, null);
  await clock.advance(8_000);
  try {
    const result = await clock.settle(controller.engage(target.id, new AbortController().signal, "pursue", {
      satisfied: () => events.some(releasedBow),
    }), 6_000);
    await clock.advance(1_000 / rate);
    const phases = events.flatMap(event => event.kind === "phase" ? [event.phase] : []);
    assert.ok(phases.indexOf("guard") < phases.indexOf("shoot") && phases.indexOf("shoot") < phases.indexOf("approach"), phases.join(", "));
    assert.equal(result.attacks, 1);
    assert.equal(bot.inventory.count(bot.registry.itemsByName.arrow!.id, null), arrowsBefore - 1);
    assert.equal(checkedBowWindow, clears === "shot");
    assert.deepEqual(handovers, [{ active: true, guarded: true, stopped: false },
      ...(clears === "warning" ? [{ active: false, guarded: false, stopped: false }] : [])]);
  } finally {
    stopObserving();
  }
});

/**
 * One safe lane ending at the screened east cell of the directed run (T22c, 2026-11-26): no cell on it has a
 * clear shot. The lane behind is the melee knockback room; the level magma ring offers the cover planner no pit.
 */
function confineToEastStep(fixture: ReturnType<typeof obstructedBow>) {
  for (let x = -5; x <= 2; x++) for (let z = -1; z <= 1; z++)
    if (z !== 0 || x < -4 || x > 1) fixture.world.setCell(new Vec3(x, 63, z), "magma_block");
}

/** The turn's own shot test, from where the body stands: no clear arc from the eye to the quarry. */
function quarryScreened({ bot, target }: ReturnType<typeof obstructedBow>): boolean {
  const trajectory = bowTrajectory(bot.entity.position.offset(0, STANDING_EYE_HEIGHT - 0.1, 0), aimPoint(bot, target));
  return trajectory === null ||
    !clearBowTrajectory(trajectory, (from, direction, distance) => bot.world.raycast(from, direction, distance));
}

for (const rate of [20, 10])
test(`a protected walk with no permitted standing neighbour moves nothing and holds one bounded volley at ${rate} tps`, async () => {
  const fixture = obstructedBow(rate, false, 0, true);
  confineToEastStep(fixture);
  // Only the west neighbour is left to stand on, and it walks out of the guard's arc.
  fixture.world.setCell(new Vec3(1, 63, 0), "magma_block");
  const { bot, clock, target } = fixture;
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const routes: (string | null)[] = [];
  const controller = createTestCombatController(bot, { ...runtime, navigate: async options => {
    const route = await runtime.navigate(options);
    routes.push(route.status === "stopped" ? route.reason : null);
    return route;
  } });
  const forward: boolean[] = [];
  const control = bot.setControlState.bind(bot);
  bot.setControlState = (name, on) => { if (on) forward.push(on); control(name, on); };
  await clock.advance(8_000);
  const added = listenersAddedSince(bot), timers = clock.pendingGlobalTimers();
  const wallMs = serverPacedWallMs(controller.policy.combat.volley_wait_ticks);
  const result = await clock.settle(controller.engage(target.id, new AbortController().signal, "pursue"),
    3_000 + wallMs + PHYSICS_TICK_WALL_MS);
  assert.equal(routes.length, 1, "the same pose is not routed again while the warning persists");
  assert.match(routes[0]!, /no path found/);
  assert.deepEqual(forward, []);
  assert.equal(String(bot.entity.position.floored()), "(0, 64, 0)");
  assert.equal(result.kind, "unreachable");
  assert.ok("observation" in result);
  assert.match(result.observation, /did not observe a finished volley/);
  assert.equal(bot.usingHeldItem, false);
  assert.equal(added("physicsTick"), 0);
  assert.equal(clock.pendingGlobalTimers(), timers);
});

for (const rate of [20, 10])
test(`a warning change with a stationary quarry answers anew and the live guard refuses the stale step at ${rate} tps`, async () => {
  const fixture = obstructedBow(rate, false, 0, true);
  confineToEastStep(fixture);
  const { bot, clock, target, warning } = fixture;
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const parent = new AbortController();
  const observed: object[] = [];
  const forward: string[] = [];
  const controller = createTestCombatController(bot, { ...runtime, navigate: async options => {
    const resolve = () => {
      const resolved = options.goal.resolve(observation(0, 64, 0));
      assert.equal(resolved.kind, "active");
      return resolved;
    };
    const answers = (resolved: ReturnType<typeof resolve>) => [1, -1].map(x =>
      resolved.isSatisfied({ feet: { x, y: 64, z: 0 }, remainingScaffolds: 0, overlayId: "0" }, runtime.world));
    const east = resolve();
    assert.equal(resolve().revision, east.revision);
    warning.position.set(-7.5, 64, 3.5);
    const control = bot.setControlState.bind(bot);
    bot.setControlState = (name, on) => { if (on) forward.push(name); control(name, on); };
    try {
      await bot.lookAt(bot.entity.position.offset(-8, 1.62, 3), true);
      const west = resolve();
      const route = await runtime.navigate({ ...options, goal: { resolve: () => east } });
      observed.push({ sameRevision: west.revision === east.revision, east: answers(east), west: answers(west),
        refused: route.status === "stopped" && route.routeRefused === true,
        feet: String(bot.entity.position.floored()), forward: [...forward] });
      return route;
    } finally {
      bot.setControlState = control;
      parent.abort("observed the stale step");
    }
  } });
  await clock.advance(8_000);
  await clock.settle(controller.engage(target.id, parent.signal, "pursue"), 5_000);
  assert.deepEqual(observed, [{ sameRevision: false, east: [true, false], west: [false, true], refused: true,
    feet: "(0, 64, 0)", forward: [] }]);
});

for (const rate of [20, 10])
test(`a protected step walked with the server stopped arrives and holds one wall-bounded volley at ${rate} tps`, async () => {
  const fixture = obstructedBow(rate, false, 0, true);
  confineToEastStep(fixture);
  const { bot, clock, target, server } = fixture;
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  let routes = 0, since = 0, age = 0, arrivedAt = 0;
  const controller = createTestCombatController(bot, { ...runtime, navigate: async options => {
    routes++;
    age = server.gameTime;
    server.stop();
    const route = await runtime.navigate(options);
    assert.equal(route.status, "completed");
    arrivedAt = clock.now();
    return route;
  } });
  await clock.advance(8_000);
  const added = listenersAddedSince(bot), timers = clock.pendingGlobalTimers();
  const wallMs = serverPacedWallMs(controller.policy.combat.volley_wait_ticks);
  since = clock.now();
  const result = await clock.settle(controller.engage(target.id, new AbortController().signal, "pursue"),
    3_000 + 2 * (wallMs + PHYSICS_TICK_WALL_MS));
  assert.equal(routes, 1);
  assert.equal(result.kind, "unreachable");
  assert.ok("observation" in result);
  assert.match(result.observation, /did not observe a finished volley/);
  assert.ok(arrivedAt > since);
  assert.equal(clock.now() - arrivedAt, wallMs + PHYSICS_TICK_WALL_MS);
  assert.equal(server.gameTime - age, 0);
  assert.equal(bot.usingHeldItem, false);
  assert.equal(bot.getControlState("forward"), false);
  assert.equal(added("physicsTick"), 0);
  assert.equal(clock.pendingGlobalTimers(), timers);
});

for (const rate of [20, 10])
test(`an owner abort one server tick after the protected step arrives settles once at ${rate} tps`, async () => {
  const fixture = obstructedBow(rate, false, 0, true);
  confineToEastStep(fixture);
  const { bot, clock, target, server } = fixture;
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const parent = new AbortController();
  let reportArrival!: (status: string) => void;
  const arrival = new Promise<string>(resolve => { reportArrival = resolve; });
  let routes = 0, settlements = 0;
  const controller = createTestCombatController(bot, { ...runtime, navigate: async options => {
    routes++;
    const route = await runtime.navigate(options);
    reportArrival(route.status);
    return route;
  } });
  await clock.advance(8_000);
  const added = listenersAddedSince(bot), timers = clock.pendingGlobalTimers();
  const fight = controller.engage(target.id, parent.signal, "pursue").then(result => { settlements++; return result; });
  assert.equal(await clock.settle(arrival, 3_000), "completed", "the protected step arrives");
  const age = server.gameTime;
  await clock.advance(1_000 / rate);
  assert.equal(server.gameTime - age, 1);
  assert.equal(settlements, 0);
  assert.equal(bot.usingHeldItem, true, "the guard is still held after the arrival");
  const abortedAt = clock.now();
  parent.abort("owner cancelled after the step arrived");
  assert.equal((await clock.settle(fight, 2_000)).kind, "cancelled");
  assert.ok(clock.now() - abortedAt <= PHYSICS_TICK_WALL_MS, `${clock.now() - abortedAt} ms`);
  assert.equal(String(bot.entity.position.floored()), "(1, 64, 0)");
  assert.equal(bot.usingHeldItem, false);
  assert.equal(bot.getControlState("forward"), false);
  assert.equal(added("physicsTick"), 0);
  assert.equal(added("death"), 0);
  assert.equal(clock.pendingGlobalTimers(), timers);
  await clock.advance(30_000);
  assert.equal(routes, 1);
  assert.equal(settlements, 1);
  assert.equal(bot.getControlState("forward"), false);
});

for (const rate of [20, 10])
test(`a protected step with silent physics settles once when its owner's stall abort arrives at ${rate} tps`, async () => {
  const fixture = obstructedBow(rate, false, 0, true);
  confineToEastStep(fixture);
  const { bot, clock, target } = fixture;
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const parent = new AbortController();
  let routes = 0, abortedAt = 0, settlements = 0, walkingAtAbort = false;
  const controller = createTestCombatController(bot, { ...runtime, navigate: options => {
    routes++;
    const walking = runtime.navigate(options);
    bot.physicsEnabled = false;
    // The step waits on physics ticks; the runner's physics stall is what ends such a request.
    clock.after(2_000, () => {
      walkingAtAbort = bot.getControlState("forward");
      abortedAt = clock.now();
      parent.abort("physics stalled");
    });
    return walking;
  } });
  await clock.advance(8_000);
  const added = listenersAddedSince(bot), timers = clock.pendingGlobalTimers();
  const fight = controller.engage(target.id, parent.signal, "pursue").then(result => { settlements++; return result; });
  const result = await clock.settle(fight, 8_000);
  assert.equal(routes, 1);
  assert.equal(walkingAtAbort, true, "the abort arrives while the step holds its controls");
  assert.equal(result.kind, "cancelled");
  assert.ok(clock.now() - abortedAt <= NO_TICK_CANCEL_MS + PHYSICS_TICK_WALL_MS, `${clock.now() - abortedAt} ms`);
  assert.equal(bot.usingHeldItem, false);
  assert.equal(bot.getControlState("forward"), false);
  assert.equal(added("physicsTick"), 0);
  assert.equal(clock.pendingGlobalTimers(), timers);
  await clock.advance(30_000);
  assert.equal(settlements, 1);
  assert.equal(bot.getControlState("forward"), false);
});

for (const rate of [20, 10]) for (const [x, z] of [[0.5, 0.5], [0.8, 0.65]] as const)
test(`a supported protected first step is reachable while the quarry remains screened, then the opened shot releases a real arrow and the next route is ordinary at ${rate} tps from ${x},${z}`, async () => {
  const fixture = obstructedBow(rate, false, 0, true);
  confineToEastStep(fixture);
  const { bot, clock, target, server, openShot, clearWarning } = fixture;
  bot.entity.position.set(x, 64, z);
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const events: CombatDecision[] = [];
  const walks: object[] = [];
  let oldRouteCalls = 0;
  const controller = createTestCombatController(bot, { ...runtime, navigate: async options => {
    const kinds: string[] = [];
    const stopStepEvents = runtime.onEvent(event => { if (event.kind === "step_started") kinds.push(event.movement); });
    const age = server.gameTime, since = clock.now();
    const guard = options.supportedWalkGuard;
    try {
      const route = await runtime.navigate({ ...options,
        supportedWalkGuard: guard && (yaw => { oldRouteCalls++; return guard(yaw); }),
        goal: { resolve: seen => { oldRouteCalls++; return options.goal.resolve(seen); } } });
      walks.push({ guarded: !!guard, status: route.status,
        reason: route.status === "stopped" ? route.reason : null, kinds, feet: String(bot.entity.position.floored()),
        walkMs: clock.now() - since, worldTicks: server.gameTime - age, screened: quarryScreened(fixture) });
      return route;
    } finally {
      stopStepEvents();
      openShot();
      clearWarning();
    }
  } });
  const stopObserving = controller.onDecision(event => events.push(event));
  const arrows = () => bot.inventory.count(bot.registry.itemsByName.arrow!.id, null);
  const arrowsBefore = arrows();
  await clock.advance(8_000);
  const added = listenersAddedSince(bot), timers = clock.pendingGlobalTimers();
  try {
    const result = await clock.settle(controller.engage(target.id, new AbortController().signal, "pursue", {
      satisfied: () => events.some(releasedBow),
    }), 8_000);
    await clock.advance(1_000 / rate);
    // The one route's record was taken before the shot was opened.
    assert.deepEqual(walks, [{ guarded: true, status: "completed", reason: null, kinds: ["walk"], feet: "(1, 64, 0)",
      walkMs: 400, worldTicks: 400 * rate / 1_000, screened: true }],
    "A supported protected first step is reachable while the quarry remains screened");
    assert.equal(result.attacks, 1);
    assert.equal(arrows(), arrowsBefore - 1);
    assert.equal(String(bot.entity.position.floored()), "(1, 64, 0)");
    assert.equal(added("physicsTick"), 0);
    assert.equal(added("death"), 0);
    assert.equal(clock.pendingGlobalTimers(), timers);
  } finally {
    stopObserving();
  }
  const age = server.gameTime, callsAtEnd = oldRouteCalls;
  assert.ok(callsAtEnd > 0);
  const next = await clock.settle(runtime.navigate({ movements: createMovements(bot),
    goal: exactBlockGoal({ x: -2, y: 64, z: 0 }) }), 5_000);
  assert.equal(next.status, "completed");
  assert.equal(String(bot.entity.position.floored()), "(-2, 64, 0)");
  assert.equal(oldRouteCalls, callsAtEnd);
  assert.ok(server.gameTime > age);
});

/** The first release command is the caller's boundary; the fake separately confirms the arrow. */
function releasedBow(event: CombatDecision): boolean {
  if (event.kind !== "response" || !event.evidence || typeof event.evidence !== "object") return false;
  return "boundary" in event.evidence && event.evidence.boundary === "item_use" && event.evidence.stage === "bow_released";
}

for (const rate of [20, 10]) for (const exit of ["owner abort", "run cancel", "takeover", "death"] as const)
test(`the next owner writes after ${exit} and server shield release at ${rate} tps`, async () => {
  const fixture = obstructedBow(rate, false, 2_000 / rate, true);
  confineToEastStep(fixture);
  const { bot, clock, target, server, combat, clearWarning } = fixture;
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  const parent = new AbortController();
  const controller = createTestCombatController(bot, runtime);
  const observedGuard = () => entityMetadata(bot, bot.entity, "living_entity_flags");
  const control = bot.setControlState.bind(bot);
  const added = listenersAddedSince(bot), timers = clock.pendingGlobalTimers();
  let moving = false, releasedAt = 0, age = 0, settlements = 0;
  bot.setControlState = (name, on) => {
    control(name, on);
    if (moving || name !== "forward" || !on || !runtime.active) return;
    moving = true;
    assert.equal(observedGuard(), 3);
    clock.after(50, () => {
      releasedAt = clock.now(); age = server.gameTime;
      if (exit === "owner abort") parent.abort("owner cancelled a moving route");
      else if (exit === "run cancel") runtime.cancel("cancel the active guarded run");
      else if (exit === "death") combat.setHealth(0);
      else { runtime.releaseForTakeover("reflex transfers the guarded walk"); void controller.stop("reflex owns the next move"); }
    });
  };
  await clock.advance(8_000);
  const fight = controller.engage(target.id, parent.signal, "pursue").then(result => { settlements++; return result; });
  const result = await clock.settle(fight, 5_000);
  assert.equal(moving, true, "the actual route gave the guarded executor forward control");
  assert.equal(runtime.active, false);
  assert.equal(result.kind, exit === "run cancel" ? "unreachable" : exit === "death" ? "bot_died" : "cancelled");
  const elapsed = clock.now() - releasedAt;
  if (exit !== "death") {
    assert.equal(observedGuard(), 2, `the server ended shield use at clock +${elapsed} ms, world age +${server.gameTime - age}`);
    assert.ok(elapsed >= 2_000 / rate && elapsed <= PHYSICS_TICK_WALL_MS);
  } else {
    combat.setHealth(20);
    await clock.advance(2_000 / rate + 1_000 / rate);
  }
  assert.equal(settlements, 1);
  assert.equal(added("physicsTick"), 0);
  assert.equal(added("entityUpdate"), 0);
  assert.equal(clock.pendingGlobalTimers(), timers);
  clearWarning();
  bot.setControlState = (name, on) => {
    if (name === "forward" && on) assert.equal(observedGuard(), 2);
    control(name, on);
  };
  const next = await clock.settle(runtime.navigate({ movements: createMovements(bot),
    goal: exactBlockGoal({ x: -2, y: 64, z: 0 }) }), 5_000);
  assert.equal(next.status, "completed");
  await clock.advance(10_000);
  assert.equal(settlements, 1);
  assert.equal(bot.getControlState("forward"), false);
});
