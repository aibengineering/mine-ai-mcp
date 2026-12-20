// Real requested combat must release before the unrelated ranged safety response enters.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Vec3 } from "vec3";
import { createCollectMobDropAction, engageTarget } from "../../actions/hunt-mob/hunt-mob.js";
import { createNavigateAction } from "../../actions/navigate/navigate.js";
import { dependencies } from "../../actions/hunt-mob/hunt-mob-fixtures.test.js";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { BodyAbort } from "../../session/abort.js";
import { createFakeBot, createFakeClock, flush, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { serverTickPace } from "../../world/server-tick-pace.js";
import { createCombatController } from "../control/combat/controller.js";
import { ReflexDriver } from "../control/driver.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { FootingRecovery } from "../responses/footing.js";
import { swingReadiness } from "../weapons/swing-readiness.js";
import { attachHostileReflex } from "./hostile.js";
import { FoeMarks } from "../state/foe-marks.js";

/** A deferred physical release, independent of fake-clock progress. */
function barrier() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

async function fixture(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({ clock, server: { ticksPerSecond: rate, startAge: 1_000 }, groundY: 63,
    position: new Vec3(0.5, 64, 0.5), carried: { diamond_sword: 1 },
    entities: { 7: { name: "pig", kind: "Passive mobs", position: new Vec3(10.5, 64, 0.5) } } });
  const { bot } = h;
  h.entities.remove(7);
  h.entities.spawn({ id: 7, name: "pig", entityType: bot.registry.entitiesByName.pig!.id,
    kind: "Passive mobs", position: new Vec3(10.5, 64, 0.5) });
  const navigation = createNavigationRuntime(bot);
  const perception = new CombatPerception(bot, new FoeMarks());
  const footing = new FootingRecovery(bot, navigation.world);
  const pace = serverTickPace(bot), readiness = swingReadiness(bot);
  const runner = new ActionRunner({ clock, worldAge: () => bot.time.age });
  const driver = new ReflexDriver(bot, runner, { now: clock.now });
  const controller = createCombatController(bot, navigation, perception, footing, driver);
  const hostile = attachHostileReflex(bot, driver, navigation, controller, perception);
  await controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise existing hurt evade" });
  const oldRoute = barrier(), release = barrier(), response = barrier(), finishResponse = barrier();
  let routes = 0, cleanups = 0, attempts = 0;
  const routing = mock.method(navigation, "navigate", async ({ signal, stopSignal }) => {
    if (++routes === 1) {
      oldRoute.release();
      const aborted = () => oldRouteAbort.release();
      const oldRouteAbort = barrier();
      signal!.addEventListener("abort", aborted, { once: true });
      try { await oldRouteAbort.pending; await release.pending; signal!.throwIfAborted(); }
      finally { signal!.removeEventListener("abort", aborted); cleanups++; }
    }
    assert.equal(controller.activeEngagement(), null, "old controller released before physical response");
    assert.equal(cleanups, 1);
    response.release();
    const stop = AbortSignal.any([signal!, stopSignal!]);
    const done = () => finishResponse.release();
    stop.addEventListener("abort", done, { once: true });
    try { await finishResponse.pending; signal!.throwIfAborted(); }
    finally { stop.removeEventListener("abort", done); }
    return { status: "completed", elapsedMs: 0 };
  });
  const action = createCollectMobDropAction(bot, navigation, controller, createDiscardedItems(), {
    ...dependencies(bot, { count: 0 }, []),
    declareQuarry: (signal, species) => controller.policy.declareQuarry(signal, species),
    combatPolicy: () => controller.policy.combat,
    engageTarget: async (target, context, satisfied) => {
      attempts++;
      return engageTarget(bot, controller, target, context, satisfied);
    },
  });
  const outcomes: unknown[] = [];
  const decisions: unknown[] = [];
  const stopTransitions = driver.onTransition(event => {
    if (event.kind === "outcome") outcomes.push(event.evidence);
    if (event.kind === "decision") decisions.push(event.evidence);
  });
  return { ...h, navigation, perception, runner, driver, controller, hostile, action, outcomes, decisions,
    restoreNavigation: () => { routing.mock.restore(); },
    oldRoute, release, response, finishResponse, counts: () => ({ routes, cleanups, attempts }),
    async [Symbol.asyncDispose]() {
      runner.cancelActive("fixture closes"); release.release(); finishResponse.release();
      await clock.settle(Promise.resolve(hostile[Symbol.asyncDispose]()), 10_000);
      await driver[Symbol.asyncDispose](); stopTransitions(); controller.releasePolicyObservation?.();
      routing.mock.restore();
      readiness[Symbol.dispose](); pace[Symbol.dispose](); footing[Symbol.dispose](); perception[Symbol.dispose]();
      await navigation[Symbol.asyncDispose](); installed[Symbol.dispose]();
    } };
}

/** Admit the real passive fight before exposing a separate ranged contact. */
async function expose(f: Awaited<ReturnType<typeof fixture>>) {
  const pending = f.runner.run(f.action, { mob_name: "pig", drop_name: "porkchop", count: 2 });
  await f.clock.settle(f.oldRoute.pending, 5_000);
  assert.deepEqual(f.controller.activeEngagement(), { kind: "mob", targetId: 7 });
  f.entities.spawn({ id: 8, name: "skeleton", position: new Vec3(5.5, 64, 0.5) });
  f.bot.entities[8]!.equipment[0] = itemOf(f.bot.registry, "bow");
  f.combat.setHealth(6);
  await f.clock.advance(50);
  assert.equal(f.runner.ownership().reserved, "hostile_reflex", "unrelated shooter suppressed by combat");
  assert.match(JSON.stringify(f.decisions.at(-1)), /HOSTILE_CONTACT.*evade/);
  assert.match(JSON.stringify(f.decisions.at(-1)), /"activeCombatTargetId":7/);
  assert.equal(f.counts().routes, 1, "response waits for foreground navigation cleanup");
  return { pending };
}

for (const rate of [20, 10]) test(`requested pig collection yields only after physical release (${rate} tps)`, async () => {
  await using f = await fixture(rate);
  const added = listenersAddedSince(f.bot), packets = listenersAddedSince(f.bot._client);
  const { pending } = await expose(f);
  f.release.release();
  await f.clock.settle(f.response.pending, 5_000);
  assert.equal(f.hostile.activeResponse(), "evade");
  assert.deepEqual(f.controller.policy.quarry, ["pig"]);
  assert.deepEqual(f.runner.request()!.objective, { mobName: "pig", dropName: "porkchop", count: 2,
    observeForMs: 0, campSpawner: false, allowWithoutShield: false, allowBelowMargin: false });
  f.entities.remove(8);
  f.entities.remove(7);
  f.finishResponse.release();
  const output = await f.clock.settle(pending, 10_000);
  assert.equal(output.result.status, "failed", "the hunt reports its interrupted resource objective");
  assert.match(JSON.stringify(output.interruptions), /HOSTILE_SETTLED.*evade/);
  assert.equal(f.counts().attempts, 1);
  assert.equal(f.bot.inventory.count(f.bot.registry.itemsByName.porkchop!.id, null), 0);
  f.restoreNavigation();
  const next = createNavigateAction(f.bot, f.navigation);
  const nextOutput = await f.clock.settle(f.runner.run(next, { x: 0, y: 64, z: 0, range: 1 }), 5_000);
  assert.equal(nextOutput.result.status, "succeeded", JSON.stringify(nextOutput.result));
  await flush();
  for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death"]) assert.equal(added(event), 0, event);
  for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
  const count = f.outcomes.length;
  await f.clock.advance(100_000, 1_000);
  assert.equal(f.outcomes.length, count);
  assert.ok(f.bot.time.age > 1_000);
});

for (const rate of [20, 10]) for (const ending of ["request", "body", "death", "dimension", "disconnect", "permission", "policy", "higher", "stopped"] as const)
test(`reserved requested-combat handover respects ${ending} cancellation (${rate} tps)`, async () => {
  await using f = await fixture(rate);
  const added = listenersAddedSince(f.bot), packets = listenersAddedSince(f.bot._client);
  const { pending } = await expose(f);
  const age = f.bot.time.age;
  let higher: ReturnType<ActionRunner["claim"]> | undefined;
  let permission: Promise<unknown> | undefined;
  const releaseHigher = barrier();
  let higherEntered = false;
  if (ending === "request") {
    assert.equal(f.runner.cancelRequest(f.runner.request()!.id, "Cancel only the collection").kind, "cancellation_requested");
  } else if (ending === "higher") {
    higher = f.runner.claim("recover_footing", "Land before hostile defence", async signal => {
      assert.equal(signal.aborted, false); higherEntered = true;
      await releaseHigher.pending;
      assert.equal(signal.aborted, false, "old hostile cleanup cannot cancel the higher reflex");
      return { value: null, continuation: { kind: "return", reason: null } };
    });
    assert.equal(higher.kind, "claimed");
  } else if (ending === "permission") {
    permission = f.driver.cancel("hostile_reflex", new BodyAbort({ kind: "policy_changed", revision: "3" }, "Protective permission withdrawn"));
  } else if (ending === "policy") {
    permission = f.controller.policy.edit({ operation: "set", expected_revision: f.controller.policy.snapshot().revision,
      changes: { combat: { retreat: false } }, lifetime: { kind: "session" }, reason: "Revoke the selected response permission" });
  } else if (ending === "disconnect") f.runner.disconnect("Connection lost before release");
  else if (ending === "death") { f.runner.cancelActive("Died", { kind: "death" }); f.combat.setHealth(0); }
  else if (ending === "dimension") {
    f.runner.cancelActive("Changed dimension", { kind: "dimension_changed", from: "overworld", to: "the_nether" });
    f.bot.game.dimension = "the_nether"; f.bot.emit("game");
  } else if (ending === "body") f.runner.cancelActive("Cancel the active body");
  else { f.server.stop(); f.bot.physicsEnabled = false; }
  f.release.release();
  if (permission) await f.clock.settle(permission, 5_000);
  if (ending === "policy") { f.entities.remove(8); f.entities.remove(7); f.finishResponse.release(); }
  if (ending === "request" || ending === "stopped") {
    await f.clock.settle(f.response.pending, 5_000);
    if (ending === "request") { f.entities.remove(8); f.finishResponse.release(); }
  }
  if (ending === "higher") {
    await f.clock.advance(0);
    assert.equal(higherEntered, true);
    releaseHigher.release();
    if (higher?.kind === "claimed") await f.clock.settle(higher.outcome, 5_000);
  }
  await f.clock.settle(pending, ending === "stopped" ? 60_000 : 10_000);
  assert.equal(f.counts().attempts, 1, "a cancelled collection cannot resume");
  assert.equal(f.controller.activeEngagement(), null);
  if (ending !== "request" && ending !== "stopped") assert.equal(f.counts().routes, 1, "no stale physical response");
  assert.equal(f.driver.answered.snapshot().some(entry => entry.response === "fight"), false, "no failed fight credited");
  if (ending === "stopped") { assert.equal(f.bot.time.age, age); f.server.resume(); f.bot.physicsEnabled = true; }
  if (f.bot.entities[8]) f.entities.remove(8);
  if (ending === "death") f.combat.setHealth(20);
  if (ending !== "disconnect") {
    f.restoreNavigation();
    const next = createNavigateAction(f.bot, f.navigation);
    const nextOutput = await f.clock.settle(f.runner.run(next, { x: 0, y: 64, z: 0, range: 1 }), 5_000);
    assert.equal(nextOutput.result.status, "succeeded", JSON.stringify(nextOutput.result));
  }
  await flush();
  for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death"]) assert.equal(added(event), 0, event);
  for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
  const count = f.outcomes.length;
  await f.clock.advance(100_000, 1_000);
  assert.equal(f.outcomes.length, count, "old deadlines cannot settle again");
});
