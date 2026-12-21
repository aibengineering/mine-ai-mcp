// Caller pursuit stops use the real combat controller and retain its physical release owner.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, SupportedPositionHold } from "../../../navigation/index.js";
import { createFakeBot, createFakeClock, itemOf, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { FootingRecovery } from "../../responses/footing.js";
import type { FightScene } from "../../responses/fight/scene.js";
import { survivalResources } from "../../state/resources.js";
import { swingReadiness } from "../../weapons/swing-readiness.js";
import { createCombatController } from "./controller.js";
import { CombatTactics } from "./tactics.js";
import type { CombatOutcome } from "./contract.js";
import { FoeMarks } from "../../state/foe-marks.js";

/** Connection observers precede listener snapshots, as in the runtime. */
async function fixture(rate: number, targetX = 2.5) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const harness = createFakeBot({ clock, server: { ticksPerSecond: rate }, groundY: 63,
    position: new Vec3(0.5, 64, 0.5), carried: { diamond_sword: 1 },
    entities: { 7: { name: "cow", position: new Vec3(targetX, 64, 0.5) } } });
  const { bot } = harness;
  const navigation = createNavigationRuntime(bot);
  const perception = new CombatPerception(bot, new FoeMarks());
  const footing = new FootingRecovery(bot, navigation.world);
  const pace = serverTickPace(bot), readiness = swingReadiness(bot);
  const combat = createCombatController(bot, navigation, perception, footing, survivalResources());
  const owner = new AbortController(), stop = new AbortController();
  let read: (() => boolean) | undefined, registrations = 0, removals = 0, damage = 0;
  const pursuit = {
    signal: stop.signal,
    reason: () => "The caller's pursuit allowance ended; choose another target.",
    observeActivity(value: () => boolean) {
      assert.equal(read, undefined, "only one physical fight registers activity");
      read = value; registrations++;
      return () => { read = undefined; removals++; };
    },
    confirmedDamage() { damage++; },
  };
  return { ...harness, navigation, perception, footing, combat, owner, stop, pursuit,
    active: () => read?.() ?? false, counts: () => ({ registrations, removals, damage }),
    async [Symbol.asyncDispose]() {
      owner.abort("fixture closes");
      await clock.settle(combat.stop("fixture closes"), 10_000);
      combat.releasePolicyObservation?.();
      readiness[Symbol.dispose](); pace[Symbol.dispose](); footing[Symbol.dispose](); perception[Symbol.dispose]();
      await navigation[Symbol.asyncDispose](); timers[Symbol.dispose]();
    } };
}

/** Use the released body with real shared-fake damage rather than a synthetic fight outcome. */
async function finishNextQuarry(f: Awaited<ReturnType<typeof fixture>>) {
  const { bot } = f;
  f.inventory.updateSlot(36, itemOf(bot.registry, "diamond_axe"));
  f.entities.remove(7);
  const key = bot.registry.entitiesByName.cow!.metadataKeys!.indexOf("health");
  f.entities.spawn({ id: 8, name: "cow", position: new Vec3(2.5, 64, 0.5), metadata: { [key]: 1 } });
  assert.equal((await f.clock.settle(f.combat.engage(8, new AbortController().signal, "pursue"), 5_000)).kind, "died",
    "the next engagement finishes without the former control");
}

/** Old code ignoring the new option is explicitly cancelled so the red names its wrong outcome. */
async function settleStop(f: Awaited<ReturnType<typeof fixture>>, pending: Promise<CombatOutcome>) {
  let settled = false;
  const observed = pending.then(value => { settled = true; return value; }, cause => { settled = true; throw cause; });
  try { return await f.clock.settle(observed, 10_000); }
  catch (cause) {
    if (settled) throw cause;
    f.owner.abort("fixture: soft stop was ignored");
    return await f.clock.settle(observed, 5_000);
  }
}

for (const rate of [20, 10]) for (const stopped of [false, true]) {
  test(`a soft pursuit stop joins release with a live owner${stopped ? " without physics or time packets" : ""} at ${rate} tps`, async t => {
    await using f = await fixture(rate, stopped ? 10.5 : 2.5);
    const { bot, clock, combat, owner, pursuit, stop } = f;
    const added = listenersAddedSince(bot), packets = listenersAddedSince(bot._client);
    t.mock.method(bot, "attack", () => {});
    let enteredRoute = () => {};
    const route = new Promise<void>(resolve => { enteredRoute = resolve; });
    if (stopped) t.mock.method(f.navigation, "navigate", async request => {
      assert.ok(request.signal);
      enteredRoute();
      await waitForPhysicsTicks(bot, 10_000, request.signal);
      return { status: "arrived" };
    });
    const pending = combat.engage(7, owner.signal, "pursue", { pursuit });
    if (stopped) await clock.settle(route, 5_000);
    else await clock.advance(50);
    assert.equal(f.active(), true, "a physical quarry fight supplies an active reader");
    // Same packet shape as fake-bot-combat.ts:218 / Mineflayer entities.js:398-402.
    for (const packet of [{ entityId: 7, sourceCauseId: 0 }, { entityId: 8, sourceCauseId: bot.entity.id + 1 },
      { entityId: 7, sourceCauseId: bot.entity.id + 2 }]) bot._client.emit("damage_event", packet);
    assert.equal(f.counts().damage, 0, "foreign and other-target receipts never refresh the caller");
    bot._client.emit("damage_event", { entityId: 7, sourceCauseId: bot.entity.id + 1 });
    assert.equal(f.counts().damage, 1, "attributed selected damage is delivered before another tick");
    if (stopped) { f.server.stop(); bot.physicsEnabled = false; }
    const age = bot.time.age;
    stop.abort("caller stop"); stop.abort("duplicate stop");
    const result = await settleStop(f, pending);
    assert.equal(result.kind, "unreachable");
    if (result.kind !== "unreachable") throw new Error("Expected a soft stop.");
    assert.equal(result.observation, pursuit.reason());
    assert.equal(result.premise, undefined, "caller expiry makes no no-damage claim");
    assert.equal(owner.signal.aborted, false);
    if (stopped) assert.equal(bot.time.age, age);
    assert.equal(combat.activeEngagement(), null);
    assert.deepEqual(f.counts(), { registrations: 1, removals: 1, damage: 1 });
    assert.equal(getEventListeners(stop.signal, "abort").length, 0);
    for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death", "entitySwingArm"])
      assert.equal(added(event), 0, event);
    for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
    const counts = f.counts();
    await clock.advance(100_000);
    assert.deepEqual(f.counts(), counts, "no old deadline restarts caller work");
    assert.equal(clock.pendingGlobalTimers(), 0);
    if (stopped) { f.server.resume(); bot.physicsEnabled = true; }
    t.mock.restoreAll();
    await finishNextQuarry(f);
  });
}

for (const rate of [20, 10]) for (const cancelled of [false, true]) {
  test(`a caller stop wakes an armed inter-response wait${cancelled ? " with owner cancellation winning" : ""} at ${rate} tps`, async () => {
    await using f = await fixture(rate);
    const { bot, clock, combat, owner, stop, pursuit } = f;
    f.server.stop(); bot.physicsEnabled = false;
    const age = bot.time.age;
    const added = listenersAddedSince(bot), packets = listenersAddedSince(bot._client);
    f.entities.spawn({ id: 9, name: "fireball", position: new Vec3(4.5, 65, 0.5), velocity: new Vec3(-0.5, 0, 0) });
    let deflections = 0;
    const removeDecision = combat.onDecision(event => {
      if (event.kind === "phase" && event.phase === "defend") {
        // An unload after selection makes the real deflection return without taking a physics tick.
        f.entities.remove(9); deflections++;
      }
    });
    const pending = combat.engage(7, owner.signal, "pursue", { pursuit });
    await clock.advance(0);
    assert.equal(deflections, 1, "the real coordinator completed a same-tick defensive response");
    assert.equal(combat.execution()?.phase, "defend");
    assert.equal(added("physicsTick"), 2, "the engagement observer and inter-response wait are armed");
    assert.equal(f.counts().registrations, 0, "no physical fight supplies a stop listener between responses");
    stop.abort("pursuit ended while the physics wait was armed");
    if (cancelled) owner.abort("real owner cancellation");
    const result = await settleStop(f, pending);
    assert.equal(result.kind, cancelled ? "cancelled" : "unreachable");
    if (result.kind === "unreachable") assert.equal(result.observation, pursuit.reason());
    assert.equal(owner.signal.aborted, cancelled);
    assert.equal(result.attacks, 0);
    assert.equal(bot.time.age, age);
    assert.equal(added("physicsTick"), 0);
    assert.equal(packets("explosion"), 0);
    assert.equal(getEventListeners(stop.signal, "abort").length, 0);
    assert.equal(combat.activeEngagement(), null);
    await clock.advance(100_000);
    assert.equal(added("physicsTick"), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
    removeDecision();
    f.server.resume(); bot.physicsEnabled = true;
    await finishNextQuarry(f);
  });
}

for (const rate of [20, 10]) for (const mode of ["guard", "footing", "blast", "footing_cancel", "blast_cancel", "release", "release_cancel", "cleanup_throw"] as const) {
  test(`${mode} retains the combat owner through a caller soft stop at ${rate} tps`, async t => {
    await using f = await fixture(rate);
    const { bot, clock, combat, owner, pursuit, stop } = f;
    const added = listenersAddedSince(bot), packets = listenersAddedSince(bot._client);
    let scene: FightScene | undefined, obligation = false, cleared = false, released = 0;
    let settleEffect: (() => void) | undefined, releaseOwner: AbortSignal | undefined;
    const safety = mode.startsWith("footing") || mode.startsWith("blast");
    // Existing run.test.ts uses these physical-operation seams for deferred landing/clearance.
    if (mode.startsWith("footing")) {
      Object.defineProperty(f.footing, "needed", { get: () => obligation });
      t.mock.method(f.footing, "recover", async signal => {
        await waitForPhysicsTicks(bot, 40 * 20 / rate, signal);
        obligation = false; cleared = true;
        return "landed";
      });
    }
    if (mode.startsWith("blast")) Object.defineProperty(f.perception.creeperClearance, "pending", { get: () => obligation });
    const observe = CombatTactics.prototype.observe;
    t.mock.method(CombatTactics.prototype, "observe", function(this: CombatTactics, current, weapons) {
      scene = current;
      if (mode === "guard") {
        Object.assign(weapons, {
          projectileDefence: () => cleared ? null : ({ projectiles: [], windingUp: [], windupForecasts: [], coversAll: true, aligned: true }),
          guardIncoming: () => current.execution.run("guard", async () => {
            await new Promise<void>(resolve => { settleEffect = resolve; });
            cleared = true;
            return true;
          }),
        });
        return { kind: cleared ? "act" : "guard" };
      }
      return safety ? { kind: obligation && mode.startsWith("footing") ? "recover_footing" : "act" }
        : observe.call(this, current, weapons);
    });
    const holdStop = SupportedPositionHold.prototype.stop;
    t.mock.method(SupportedPositionHold.prototype, "stop", async function(this: SupportedPositionHold, signal) {
      if (scene?.execution.snapshot(scene.attacks).phase === "release") {
        released++; releaseOwner = signal;
        assert.equal(f.active(), false, "release is paused before its first awaited effect");
        assert.equal(signal?.aborted, false, "release sees the original live owner");
        if (mode === "cleanup_throw") throw new Error("release failed deliberately");
        if (mode.startsWith("release")) await new Promise<void>(resolve => { settleEffect = resolve; });
      }
      return holdStop.call(this, signal);
    });
    t.mock.method(bot, "attack", () => {});
    const pending = combat.engage(7, owner.signal, "pursue", { pursuit });
    let result: Awaited<typeof pending> | undefined;
    void pending.then(value => { result = value; });
    await clock.advance(50);
    assert.ok(scene, "the real physical fight started");
    if (safety) obligation = true;
    if (mode === "guard" || safety) assert.equal(f.active(), false, "protected work pauses caller activity");
    stop.abort("caller stop");
    await clock.advance(50);
    if (mode === "guard" || safety || mode.startsWith("release")) {
      assert.equal(result, undefined, "physical work is joined before the caller returns");
      assert.equal(owner.signal.aborted, false);
    }
    if (mode.endsWith("cancel")) owner.abort("real caller cancellation wins");
    else if (mode.startsWith("blast")) { obligation = false; cleared = true; }
    settleEffect?.();
    result = await settleStop(f, pending);
    assert.equal(result.kind, mode.endsWith("cancel") ? "cancelled" : mode === "cleanup_throw" ? "failed" : "unreachable");
    if (result.kind === "unreachable") assert.equal(result.observation, pursuit.reason());
    if (mode === "footing") assert.equal(cleared, true, "landing completes before release");
    if (mode === "cleanup_throw") {
      assert.equal(result.kind === "failed" && result.observation, "Combat cleanup failed: release failed deliberately");
    } else if (!mode.endsWith("cancel")) {
      assert.equal(released, 1);
      assert.equal(releaseOwner, scene!.ownerSignal);
      assert.equal(scene!.parentSignal.aborted, false);
    }
    assert.equal(f.counts().registrations, 1);
    assert.equal(f.counts().removals, 1);
    assert.equal(getEventListeners(stop.signal, "abort").length, 0);
    assert.equal(combat.activeEngagement(), null);
    await clock.advance(100_000);
    assert.equal(f.counts().removals, 1);
    assert.equal(clock.pendingGlobalTimers(), 0);
    for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death", "entitySwingArm"])
      assert.equal(added(event), 0, event);
    for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
    obligation = false;
    t.mock.restoreAll();
    await finishNextQuarry(f);
  });
}
