/** Which surface cell beside the prepared passage the strafing dragon's sightline may use, and its owned route. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, type NavigationRuntime } from "../../../navigation/index.js";
import { createAttackDragonPerchAction } from "../../../actions/attack-dragon-perch/index.js";
import { ActionRunner } from "../../../session/action-runner.js";
import { TestEndCombat, createTestCombatController } from "../../../test-support/combat.js";
import { swingReadiness } from "../../weapons/swing-readiness.js";
import { createFakeBot, createFakeClock, listenerCounts, type FakeBotOptions, type FakeCell, type FakeEntitySpec }
  from "../../../test-support/fake-bot/index.js";
import { dragonExposure, readDragonBreathHazards } from "../../../world/dragon-hazards.js";
import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { PerchObservation } from "../../perception/combat/perch.js";
import { FootingRecovery } from "../footing.js";
import { selectPerchEntrance } from "./perch-entrance.js";

// Feet, cloud 123 and the requested cell (1,62,6) of full-10-b1 t00032 call 17
// (reports/2026-11-28-dragon-full-failure-analysis.md). The terrain around them was not recorded:
// the supports and the farther cell are arranged for the predicate.
const FEET = new Vec3(0.5067873928091149, 60, 6.352455373667999);
const POCKET = new Vec3(0, 60, 6);
const NEAR = new Vec3(1, 62, 6), FAR = new Vec3(2, 64, 6);
const SUPPORTS = { "0,59,6": "end_stone", "1,61,6": "end_stone", "2,63,6": "end_stone" };
const breath = (x: number, y: number, z: number, radius = 7): FakeEntitySpec =>
  ({ name: "area_effect_cloud", position: new Vec3(x, y, z), metadata: { 8: radius, 10: { type: "dragon_breath" } } });
const RECORDED = breath(2, 62.693065170322505, 6.442109866461404);
const OVER_FAR = breath(2.5, 63.7, 6.5);

/** The End on a mocked clock with real navigation: the shared fake answers every block, entity and tick. */
function entranceScene(options: FakeBotOptions) {
  const harness = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }), groundY: null, ...options });
  const timers = harness.clock.install();
  const runtime = createNavigationRuntime(harness.bot);
  const footing = new FootingRecovery(harness.bot, runtime.world);
  return { ...harness, runtime, footing,
    async [Symbol.asyncDispose]() { footing[Symbol.dispose](); await runtime[Symbol.asyncDispose](); timers[Symbol.dispose](); } };
}

/** `unloaded` hides one cell from the selector's world view, answering as navigation's own view does far outside the sent chunks. */
function select(scene: ReturnType<typeof entranceScene>, unloaded?: Vec3): Vec3 | null {
  const view = scene.runtime.world;
  return selectPerchEntrance(scene.bot, { ...view, blockAt: (x, y, z) =>
    view.blockAt(unloaded?.equals(new Vec3(x, y, z)) ? 100_000 : x, y, z) }, POCKET, readDragonBreathHazards(scene.bot));
}

type Column = { readonly cells?: Record<string, FakeCell>; readonly clouds?: FakeEntitySpec[]; readonly feet?: Vec3; readonly unloaded?: Vec3; readonly entrance: Vec3 | null };
const OVER_LOWER = { ...SUPPORTS, "2,63,6": "air" };
const SELECTION: Record<string, Column> = {
  "the nearest clear cell": { entrance: NEAR },
  "the farther cell when the recorded cloud holds the nearer one": { clouds: [RECORDED], entrance: FAR },
  // The bot stands above these two clouds' tops (feet 64), west enough that (1,62,6) stays the nearer cell.
  "a cell whose feet are level with a cloud's top": { clouds: [breath(1.5, 61.5, 6.5)], feet: new Vec3(-4.5, 64, 6.5), entrance: NEAR },
  "not a cell just below a cloud's top": { clouds: [breath(1.5, 61.51, 6.5)], feet: new Vec3(-4.5, 64, 6.5), entrance: FAR },
  "a cell exactly on a cloud's horizontal edge": { clouds: [breath(8.8, 62, 6.5)], entrance: NEAR },
  "not a cell just inside a cloud's edge": { clouds: [breath(8.79, 62, 6.5)], entrance: FAR },
  "not a cell on damaging support": { cells: { "1,61,6": "magma_block" }, entrance: FAR },
  "not a cell with a cobweb at the head": { cells: { "1,63,6": "cobweb" }, entrance: FAR },
  "not a cell with lava at the feet": { cells: { "1,62,6": "lava" }, entrance: FAR },
  "not a cell on unloaded support": { unloaded: new Vec3(1, 61, 6), entrance: FAR },
  "not a cell with an unloaded body": { unloaded: NEAR, entrance: FAR },
  "not a cell with an unloaded head": { unloaded: new Vec3(1, 63, 6), entrance: FAR },
  "nothing below an unsafe highest surface": { cells: { ...OVER_LOWER, "1,65,6": "magma_block" }, entrance: null },
  "nothing below a clouded highest surface": { cells: { ...OVER_LOWER, "1,65,6": "end_stone" }, clouds: [breath(1.5, 66, 6.5)], entrance: null },
  "nothing below a surface obstructed above the search": { cells: { ...OVER_LOWER, "1,76,6": "end_stone", "1,77,6": "end_stone" }, entrance: null },
  "nothing on or below a bottom slab": { cells: { ...OVER_LOWER, "1,65,6": "end_stone_brick_slab" }, entrance: null },
  "the lower x of two equally near columns": { cells: { ...OVER_LOWER, "-1,61,6": "end_stone" }, feet: new Vec3(0.5, 60, 6.5), entrance: new Vec3(-1, 62, 6) },
  "the lower z of two equally near columns": { cells: { "0,59,6": "end_stone", "0,61,5": "end_stone", "0,61,7": "end_stone" }, feet: new Vec3(0.5, 60, 6.5), entrance: new Vec3(0, 62, 5) },
};
for (const [name, column] of Object.entries(SELECTION)) test(`the strafe entrance is ${name}`, async () => {
  await using scene = entranceScene({ position: (column.feet ?? FEET).clone(), cells: { ...SUPPORTS, ...column.cells },
    entities: Object.fromEntries((column.clouds ?? []).map((cloud, index) => [123 + index, cloud])) });
  assert.equal(dragonExposure(scene.bot, scene.bot.entity.position), 0, "the bot's own cell stays clear");
  assert.deepEqual(select(scene, column.unloaded), column.entrance);
});

/** A walkable roof over the pocket: from its near end the nearest entrance is (0,64,4). */
const ROOF = Object.fromEntries([-3, -2, -1, 0, 1, 2, 3].flatMap(x =>
  Array.from({ length: 12 }, (_, i) => [`${x},63,${i - 2}`, "end_stone"] as const)));
const FIRST = new Vec3(0, 64, 4);
function strafing(rate: number, airborne: boolean) {
  const scene = entranceScene({ cells: ROOF, server: { ticksPerSecond: rate },
    position: new Vec3(0.5, airborne ? 70 : 64, 0.5), simulatePhysics: true,
    entities: { 42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
  scene.bot.entity.onGround = !airborne;
  return scene;
}
const CONTROLS = ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const;
const heldControls = (scene: ReturnType<typeof entranceScene>) => CONTROLS.filter(control => scene.bot.getControlState(control));

/** Every entrance request that reaches real navigation, with the body's state as it was admitted. */
function admissions(scene: ReturnType<typeof entranceScene>) {
  const seen: { cell: Vec3; stop: AbortSignal; busy: boolean; controls: string[]; status?: string }[] = [];
  const navigation: NavigationRuntime = { ...scene.runtime, world: scene.runtime.world, navigate: async options => {
    const goal = options.goal.resolve({} as never);
    const cell = goal.kind === "active" && goal.endpoints?.(1)?.cells[0];
    if (!cell) return scene.runtime.navigate(options);
    const admitted: (typeof seen)[number] = { cell: new Vec3(cell.x, cell.y, cell.z), stop: options.stopSignal!,
      busy: scene.runtime.active, controls: heldControls(scene) };
    seen.push(admitted);
    const result = await scene.runtime.navigate(options);
    admitted.status = result.status;
    return result;
  } };
  return { seen, navigation };
}

/** Run once, on the first physics tick on which the entrance request is in the phase the case is about. */
function onPhase(scene: ReturnType<typeof entranceScene>, airborne: boolean, selected: () => boolean, change: () => void) {
  const tick = () => {
    if (!selected() || (airborne ? scene.bot.entity.onGround : !scene.bot.getControlState("forward"))) return;
    scene.bot.off("physicsTick", tick);
    change();
  };
  scene.bot.prependListener("physicsTick", tick);
}

/** Read before a request exists; the check wants every listener and timer back, also after old deadlines pass. */
function cleanupCensus({ bot, clock }: ReturnType<typeof entranceScene>) {
  // Installed once per connection on first use and kept with it: swing readiness (with the tick pace and body ticks)
  // and the movement policy's own-effect watch.
  swingReadiness(bot);
  createMovements(bot);
  const owned = () => [listenerCounts(bot), listenerCounts(bot._client), clock.pendingTimers(), clock.pendingGlobalTimers()];
  const before = owned();
  return async () => {
    await clock.advance(10_000);
    assert.deepEqual(owned(), before);
  };
}

async function assertBodyReleasedForNextRoute(scene: ReturnType<typeof entranceScene>) {
  assert.equal(scene.runtime.active, false);
  assert.deepEqual(heldControls(scene), []);
  const next = await scene.clock.settle(scene.runtime.navigate({ goal: exactBlockGoal(new Vec3(1, 64, 1)),
    movements: createMovements(scene.bot), signal: new AbortController().signal }), 15_000);
  assert.equal(next.status, "completed", next.status === "completed" ? "" : next.reason);
}

const CHANGES: Record<string, { apply: (scene: ReturnType<typeof entranceScene>) => void; next: Vec3 | null; unavailable?: true }> = {
  "a new cloud covers it": { apply: scene => scene.entities.spawn({ id: 7, ...breath(0.5, 64, 9.5, 5) }), next: new Vec3(-2, 64, 4) },
  "its support is removed": { apply: scene => scene.world.setCell(FIRST.offset(0, -1, 0), "air"), next: new Vec3(-1, 64, 4) },
  "clouds cover every entrance": { apply: scene => scene.entities.spawn({ id: 7, ...breath(0.5, 64, 11.5) }), next: null, unavailable: true },
  "the strafe ends": { apply: scene => Object.assign(scene.bot.entities[42]!.metadata, { 16: 0 }), next: null },
  "the dragon perches": { apply: scene => Object.assign(scene.bot.entities[42]!.metadata, { 16: 6 }), next: null },
};
for (const rate of [20, 10]) for (const airborne of [true, false]) for (const [name, change] of Object.entries(CHANGES)) {
  test(`a selected entrance is dropped when ${name} during ${airborne ? "settlement" : "travel"} at ${rate} tps`, async () => {
    await using scene = strafing(rate, airborne);
    const { seen, navigation } = admissions(scene);
    const caller = new AbortController(), seenEnough = new Error("outcome observed");
    let selected = false, changed = false;
    const assertNothingLeft = cleanupCensus(scene);
    onPhase(scene, airborne, () => selected, () => { changed = true; change.apply(scene); });
    const end = new TestEndCombat(scene.bot, navigation, scene.footing, facts => {
      const reason = (facts as { reason?: string }).reason;
      if (reason === "moving_to_surface_entrance") selected = true;
      // A dropped route reports waiting once before reselecting: with a next entrance, wait for the arrival there.
      else if (changed && !change.unavailable && (!change.next ||
        (reason === "waiting_for_perched_head" && scene.bot.entity.position.floored().equals(change.next)))) caller.abort(seenEnough);
    });
    using observation = new PerchObservation(scene.bot, 42);
    observation.preparationTarget = POCKET.clone();
    const result = await scene.clock.settle(end.perch(42, caller.signal, observation), 30_000)
      .catch(error => { if (error !== seenEnough) throw error; return null; });
    const requested = [...(airborne ? [] : [FIRST]), ...(change.next ? [change.next] : [])];
    assert.deepEqual(seen.map(route => route.cell), requested, "no stale admission");
    if (!airborne) assert.deepEqual([seen[0]!.stop.aborted, seen[0]!.status], [true, "stopped"], "the owned route is stopped");
    for (const route of seen) assert.deepEqual([route.busy, route.controls], [false, []], "released once before admission");
    if (change.next) assert.deepEqual([scene.bot.entity.position.floored(), seen.at(-1)!.status], [change.next, "completed"]);
    assert.equal(result?.outcome ?? null, change.unavailable ? "stopped" : null);
    if (change.unavailable) assert.match(result!.reason!, /^\[PERCH_ENTRANCE_UNAVAILABLE\] /);
    observation[Symbol.dispose]();
    await assertNothingLeft();
    await assertBodyReleasedForNextRoute(scene);
  });
}

for (const rate of [20, 10]) test(`a strafe with every observed entrance clouded stops before navigation at ${rate} tps`, async () => {
  await using scene = entranceScene({ position: FEET.clone(), server: { ticksPerSecond: rate }, simulatePhysics: true,
    cells: { ...SUPPORTS, "0,59,5": "end_stone" }, entities: { 123: RECORDED, 124: OVER_FAR,
      42: { name: "ender_dragon", position: new Vec3(0.5, 120, 0.5), metadata: { 9: 200, 16: 1 } } } });
  const { seen, navigation } = admissions(scene);
  const caller = new AbortController();
  // The old request is captured at the real navigation seam and abandoned there; no successful answer is scripted.
  const refusing: NavigationRuntime = { ...navigation, navigate: options => {
    const goal = options.goal.resolve({} as never);
    caller.abort(new Error(`requested ${goal.kind === "active" && goal.revision}`));
    return navigation.navigate(options);
  } };
  const end = new TestEndCombat(scene.bot, refusing, scene.footing);
  const assertNothingLeft = cleanupCensus(scene);
  using observation = new PerchObservation(scene.bot, 42);
  observation.preparationTarget = POCKET.clone();
  const result = await scene.clock.settle(end.perch(42, caller.signal, observation), 5_000);
  observation[Symbol.dispose]();
  await assertNothingLeft();
  assert.deepEqual(seen, []);
  assert.equal(result.outcome, "stopped");
  assert.match(result.reason!, /^\[PERCH_ENTRANCE_UNAVAILABLE\] No loaded, supported, breath-clear entrance .*perch attack again/);
  const next = await scene.clock.settle(scene.runtime.navigate({ goal: exactBlockGoal(new Vec3(0, 60, 5)),
    movements: createMovements(scene.bot), signal: new AbortController().signal }), 10_000);
  assert.equal(next.status, "completed");
});

const EXITS = ["request cancel", "active-run cancel", "reflex takeover", "physics silence", "stopped server"] as const;
for (const rate of [20, 10]) for (const airborne of [true, false]) for (const exit of EXITS) {
  test(`an entrance request releases the body on a ${exit} during ${airborne ? "settlement" : "travel"} at ${rate} tps`, async () => {
    await using scene = strafing(rate, airborne);
    const { bot, clock, server, runtime } = scene;
    const { seen, navigation } = admissions(scene);
    const runner = new ActionRunner({ clock, worldAge: () => bot.time.age, physicsStallMs: 1_000 });
    const combat = createTestCombatController(bot, navigation, undefined, scene.footing);
    let selected = false, settled = 0, reflexHeldJump = false, frozenAge: number | undefined;
    combat.onDecision(event => {
      if (JSON.stringify(event).includes("moving_to_surface_entrance")) selected = true;
    });
    using cleanup = new DisposableStack();
    const observe = () => runner.observePhysicsTick();
    bot.on("physicsTick", observe);
    cleanup.defer(() => bot.off("physicsTick", observe));
    const assertNothingLeft = cleanupCensus(scene);
    let reflex: Promise<unknown> = Promise.resolve();
    onPhase(scene, airborne, () => selected, () => {
      if (exit === "request cancel") runner.cancelRequest(runner.request()!.id, "cancel the perch request");
      if (exit === "active-run cancel") runner.cancelActive("cancel the perch run");
      if (exit === "physics silence") bot.physicsEnabled = false;
      if (exit === "stopped server") { server.stop(); frozenAge = server.gameTime; }
      if (exit !== "reflex takeover") return;
      const claim = runner.claim("hostile_reflex", "contact", async signal => {
        assert.deepEqual([runtime.active, heldControls(scene)], [false, []], "the entrance route released the body first");
        bot.setControlState("jump", true);
        await waitForPhysicsTicks(bot, 5, signal);
        reflexHeldJump = bot.getControlState("jump") && !runtime.active;
        bot.setControlState("jump", false);
        return { value: null, continuation: { kind: "return" as const, reason: "[CONTACT] the reflex kept the body" } };
      });
      assert.equal(claim.kind, "claimed");
      if (claim.kind === "claimed") reflex = claim.outcome;
    });
    const action = createAttackDragonPerchAction(bot, { ...combat, runEnd: (input, signal) => {
      if (input.kind === "perch") input.observation.preparationTarget ??= POCKET.clone();
      return combat.runEnd(input, signal);
    } });
    const pending = runner.run(action, { entity_id: 42 }).finally(() => { settled++; });
    if (exit === "stopped server") {
      // Client physics runs on: the route arrives and releases the body. The wait for the head that follows re-asks the
      // arrived cell and has no world-age bound (the runner watches physics silence only): pending until cancelled.
      await clock.advance(30_000);
      assert.deepEqual(new Set(seen.map(route => `${route.cell} ${route.status}`)), new Set([`${FIRST} completed`]));
      assert.deepEqual([server.gameTime, settled, runtime.active, heldControls(scene)], [frozenAge, 0, false, []]);
      runner.cancelActive("the server stayed stopped");
    }
    const { result } = await clock.settle(pending, 15_000);
    await clock.settle(reflex, 5_000);
    assert.equal(result.status, exit === "physics silence" ? "failed" : "cancelled", JSON.stringify(result));
    if (exit === "physics silence") {
      assert.match("error" in result ? result.error : "", /physics/i);
      bot.physicsEnabled = true;
    }
    if (frozenAge !== undefined) server.resume();
    assert.equal(reflexHeldJump, exit === "reflex takeover");
    const routes = seen.length;
    if (airborne && exit !== "stopped server") assert.equal(routes, 0, "no admission after the body was taken");
    await clock.advance(10_000);
    assert.deepEqual([settled, seen.length, runner.status().owner], [1, routes, "idle"]);
    await assertNothingLeft();
    await assertBodyReleasedForNextRoute(scene);
  });
}
