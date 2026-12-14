// An evade retains its attempt through a knock, including its original deadline and ownership cleanup.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { ActionRunner } from "../../session/action-runner.js";
import { engagingCombat, unexpectedEngage } from "../../test-support/combat.js";
import { ReflexDriver } from "../control/driver.js";
import type { SurvivalTransition } from "../control/contract.js";
import { attachHostileReflex } from "../reflexes/hostile.js";
import { attachFootingReflex } from "../reflexes/footing.js";
import { guardFooting } from "../weapons/footing-guard.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createFootingClaim } from "../control/combat/context.js";
import { completeResponse, encounterReceipt, responseFailure } from "../control/combat/settlement.js";
import { flush } from "../../test-support/fake-bot/index.js";
import { observation } from "../../test-support/navigation.js";
import { FootingRecovery } from "./footing.js";
import { evade } from "./evade.js";
import { leavesNothing, NAVIGATION_TIMEOUT, reachFixture } from "./evade-fixture.test.js";

/** Use the shared bot's real pending-impulse detector; only recovery outcomes are injected in exit tests. */
function knockedFixture(rate = 20, shield = false, cover = false) {
  const fixture = reachFixture({ distance: 9, ticksPerSecond: rate, shooter: cover, cover,
    slots: shield ? { 45: { name: "shield" } } : undefined });
  fixture.bot.entities[7]!.position.x = fixture.bot.entity.position.x - 9;
  const stopPursuit = fixture.server.onTick(() => {
    fixture.bot.entity.position.x += 0.1;
    const threat = fixture.bot.entities[7];
    if (threat) threat.position.x += 0.1;
  });
  if (cover) { stopPursuit(); fixture.bot.entities[7]!.position.x = 9.5; }
  const footingClaim = createFootingClaim();
  const footingRecovery = new FootingRecovery(fixture.bot, fixture.navigation.world);
  const context = { ...fixture.context, footingClaim, footingRecovery };
  const recover = footingRecovery.recover.bind(footingRecovery);
  let recoveries = 0;
  footingRecovery.recover = async (signal, guard) => {
    recoveries++;
    assert.equal(footingClaim.owned(), true, "claim spans recovery and guard");
    return await recover(signal, guard);
  };
  const knock = () => {
    const at = fixture.bot.entity.position.floored();
    // Pending impulse projects off a ledge; the current support remains valid for the observed landing.
    for (let x = at.x + 1; x <= at.x + 8; x++) for (let z = -2; z <= 2; z++)
      fixture.navigation.world.load({ x, y: 63, z }, { stateId: 0 });
    fixture.bot._client.emit("entity_velocity", { entityId: fixture.bot.entity.id, velocity: { x: 8_000, y: 3_200, z: 0 } });
    assert.equal(footingRecovery.needed, true, "the velocity packet must exercise the detector");
  };
  const begin = (signal = new AbortController().signal) => evade(fixture.bot, fixture.navigation as unknown as NavigationRuntime,
    fixture.request, context, fixture.bot.health, signal);
  return { ...fixture, context, footingClaim, footingRecovery, knock, stopPursuit, recoveries: () => recoveries,
    begin, run: (signal?: AbortSignal) => fixture.clock.settle(begin(signal), 46_000) };
}

for (const rate of [20, 10]) test(`a knock at tick 100 keeps the evade's 300-tick budget and clock anchor at ${rate} tps`, async () => {
  const f = knockedFixture(rate);
  using _timers = f.clock.install();
  using _recovery = f.footingRecovery;
  const clean = leavesNothing(f);
  const start = f.server.gameTime;
  let knocked = false;
  const stop = f.server.onTick(() => {
    if (!knocked && f.server.gameTime - start >= 100) { knocked = true; f.knock(); }
  });
  const result = await f.run();
  stop();
  assert.equal(f.recoveries(), 1, "the evade must recover its own knock");
  assert.equal(result.knocks, 1);
  assert.equal(result.result.kind, "exhausted");
  assert.equal(result.elapsedTicks, 300, "recovery cannot restart the clock or its world-age anchor");
  assert.equal(result.elapsedMs, 300 * 1_000 / rate);
  assert.equal(f.footingClaim.owned(), false);
  assert.equal(Reflect.get(encounterReceipt(completeResponse(result, new AbortController().signal)), "knocks"), 1);
  f.stopPursuit();
  await clean();
  // A distinct next response leaves the recovered route endpoint with no old ownership.
  f.bot.entities[7]!.position.x = f.bot.entity.position.x + 80;
  assert.equal((await f.run()).result.kind, "separated");
});

test("the route's committed goal survives stop settlement and footing recovery", async () => {
  const f = knockedFixture();
  using _timers = f.clock.install();
  using _recovery = f.footingRecovery;
  const navigate = f.navigation.navigate;
  const revisions: unknown[] = [];
  let routes = 0;
  f.navigation.navigate = async (options) => {
    const resolved = options.goal.resolve({ ...observation(), position: f.bot.entity.position });
    revisions.push(resolved.kind === "active" ? resolved.revision : resolved.kind);
    if (++routes === 1) {
      f.knock();
      await flush();
    }
    const result = await navigate(options);
    if (routes === 1) {
      assert.equal(f.footingClaim.owned(), true, "route settlement retains ownership");
      await f.clock.sleep(100, options.signal);
      assert.equal(f.footingClaim.owned(), true, "asynchronous settlement retains ownership");
    }
    return result;
  };
  const result = await f.run();
  assert.equal(result.knocks, 1);
  assert.ok(revisions.length >= 2, "the route continues after the recovery");
  assert.deepEqual(revisions[1], revisions[0], "a knock does not renew the committed stretch");
});

for (const exit of ["failed", "throws", "release throws", "cancel", "death", "deadline"] as const) {
  test(`a ${exit} during footing recovery releases the claim and settles once`, async () => {
    const f = knockedFixture();
    using _timers = f.clock.install();
    using _recovery = f.footingRecovery;
    const clean = leavesNothing(f);
    const parent = new AbortController();
    let recoverSignal: AbortSignal | undefined;
    f.footingRecovery.recover = async (signal, guard) => {
      recoverSignal = signal;
      assert.equal(f.footingClaim.owned(), true);
      await guard?.();
      if (exit === "failed") return "failed";
      if (exit === "throws") throw new Error("landing refused");
      if (exit === "release throws") {
        f.bot.deactivateItem = () => { throw new Error("shield release refused"); };
        return "landed";
      }
      if (exit === "death") { f.bot.health = 0; f.bot.emit("death"); }
      if (exit !== "deadline") parent.abort(new Error(exit));
      await f.clock.sleep(60_000, signal);
      assert.fail("the enclosing abort must end recovery");
    };
    f.clock.after(exit === "deadline" ? 14_500 : 100, f.knock);
    let settlements = 0;
    const result = await f.clock.settle(f.begin(parent.signal).then(result => { settlements++; return result; }), 46_000);
    assert.ok(recoverSignal, "the tested exit must occur in recovery");
    const settled = completeResponse(result, parent.signal);
    if (exit === "cancel" || exit === "death") {
      assert.equal(settled.kind, "cancelled");
      assert.equal(responseFailure(settled), null, "outer abort/death cannot remember a landing failure");
      assert.equal(result.healthAfter, exit === "death" ? 0 : 20);
    } else {
      assert.equal(result.result.kind, "exhausted");
      assert.ok(result.result.reason.includes(exit === "deadline"
        ? NAVIGATION_TIMEOUT : "footing recovery failed"), result.result.reason);
      if (exit === "deadline") assert.equal(result.elapsedTicks, 300);
    }
    assert.equal(f.footingClaim.owned(), false);
    assert.equal(f.bot.usingHeldItem, false);
    assert.equal(Object.values(f.bot.controlState).some(Boolean), false);
    assert.equal(getEventListeners(recoverSignal, "abort").length, 0);
    await clean();
    assert.equal(settlements, 1);
  });
}

test("stopped time packets leave the evade wall backstop running through recovery", async () => {
  const f = knockedFixture();
  using _timers = f.clock.install();
  using _recovery = f.footingRecovery;
  const clean = leavesNothing(f);
  f.server.stop();
  f.footingRecovery.recover = async signal => { await f.clock.sleep(60_000, signal); return "failed"; };
  f.clock.after(100, f.knock);
  const result = await f.run();
  assert.equal(result.knocks, 1);
  assert.equal(result.elapsedTicks, 0);
  assert.equal(result.elapsedMs, 45_000);
  assert.equal(result.result.kind, "exhausted");
  assert.ok(result.result.reason.includes(NAVIGATION_TIMEOUT));
  assert.equal(f.footingClaim.owned(), false);
  await clean();
});

test("a knock in the covered observation wait recovers before the same attempt routes again", async () => {
  const f = knockedFixture(20, false, true);
  using _timers = f.clock.install();
  using _recovery = f.footingRecovery;
  let routes = 0;
  f.navigation.navigate = async () => {
    if (++routes > 1) f.bot.entities[7]!.position.x += 80;
    return { status: "completed", elapsedMs: 0 };
  };
  f.clock.after(100, f.knock);
  const result = await f.run();
  assert.equal(result.knocks, 1);
  assert.equal(f.recoveries(), 1);
  assert.equal(result.result.kind, "separated");
  assert.equal(routes, 2);
  assert.equal(f.footingClaim.owned(), false);
});

test("stopped physics ends the real footing wait within its own wall bound", async () => {
  const f = knockedFixture();
  using _timers = f.clock.install();
  using _recovery = f.footingRecovery;
  const clean = leavesNothing(f);
  const recover = f.footingRecovery.recover;
  f.footingRecovery.recover = async (signal, guard) => {
    f.bot.physicsEnabled = false;
    f.server.stop();
    return await recover(signal, guard);
  };
  f.clock.after(100, f.knock);
  const result = await f.run();
  assert.equal(result.knocks, 1);
  assert.equal(result.result.kind, "exhausted");
  assert.ok(result.elapsedMs < 45_000, "the recovery's stopped-physics bound wins the evade wall");
  assert.ok(result.result.reason.includes("footing recovery failed"));
  assert.equal(f.footingClaim.owned(), false);
  await clean();
});

test("the recovery shield is lowered and retreat melee swings on the continued route", async () => {
  const f = knockedFixture(20, true);
  using _timers = f.clock.install();
  using _recovery = f.footingRecovery;
  let raised = false;
  let swungAfter = false;
  const recover = f.footingRecovery.recover;
  f.footingRecovery.recover = async (signal, guard) => {
    await guard?.();
    raised = f.bot.usingHeldItem;
    return await recover(signal, guard);
  };
  const stop = f.server.onPacket("use_entity", () => { if (raised && !f.bot.usingHeldItem) swungAfter = true; });
  f.clock.after(100, f.knock);
  f.clock.after(500, () => { f.bot.entities[7]!.position.x = f.bot.entity.position.x + 1; });
  const result = await f.run();
  stop();
  assert.equal(result.knocks, 1);
  assert.equal(raised, true);
  assert.equal(f.bot.usingHeldItem, false);
  assert.equal(swungAfter, true);
});

for (const exit of ["separated", "fire", "death"] as const) test(`real hostile and footing reflexes retain the claim through settlement and guard until ${exit}`, async () => {
  const f = knockedFixture(20, true);
  using _timers = f.clock.install();
  using _recovery = f.footingRecovery;
  f.bot.health = 6;
  f.stopPursuit();
  f.bot.entities[7]!.position.x = f.bot.entity.position.x - 6;
  const runner = new ActionRunner({ clock: f.clock, worldAge: () => f.bot.time.age });
  await using driver = new ReflexDriver(f.bot, runner, { now: f.clock.now });
  const controller = engagingCombat(f.bot, unexpectedEngage);
  Object.assign(f.navigation, { cancel: () => {} });
  let fireDanger = false;
  await using _fire = driver.register({ name: "fire_reflex", sense: () => fireDanger ? { kind: "observed", danger: true, evidence: {} } : null,
    decide: () => ({ kind: "respond", response: true, name: "escape_fire", reason: "fire" }),
    facts: () => ({ capability: "fire", response: "escape_fire", scope: "test", facts: () => null, permissions: () => null }),
    limits: () => ({ ceilingTicks: 100, noProgressTicks: 100, standDownTicks: 20 }),
    failure: () => null, describe: () => ({}),
    act: async () => { fireDanger = false; f.entities.remove(7); return "safe"; }, continuation: () => ({ kind: "resume" }) });
  await controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise response-owned footing" });
  await using _footing = attachFootingReflex(driver, controller, f.footingRecovery, () => assert.equal(f.footingClaim.owned(), false),
    { maintain: () => guardFooting(f.bot, controller.policy.combat), release: () => f.bot.deactivateItem() }, () => f.footingClaim.owned());
  await using hostile = attachHostileReflex(f.bot, driver, f.navigation as unknown as NavigationRuntime, controller, f.context.perception,
    { footingRecovery: f.footingRecovery, footingClaim: f.footingClaim });
  const events: SurvivalTransition[] = [];
  driver.onTransition(event => events.push(event));
  const recovered = f.footingRecovery.recover;
  f.footingRecovery.recover = async (signal, protect) => {
    if (!f.footingClaim.owned()) return await FootingRecovery.prototype.recover.call(f.footingRecovery, signal, protect);
    await protect?.();
    await f.clock.sleep(100, signal);
    assert.equal(f.footingClaim.owned(), true, "claim stays true across an asynchronous shield guard");
    assert.equal((driver.snapshot().find(reflex => reflex.name === "recover_footing")!.decision as { kind: string }).kind, "handled");
    if (exit === "fire") {
      fireDanger = true;
      await f.clock.sleep(100, signal);
    } else if (exit === "death") { f.bot.health = 0; f.bot.emit("death"); }
    return await recovered(signal, protect);
  };
  const navigate = f.navigation.navigate;
  let first = true;
  f.navigation.navigate = async options => {
    if (first) { first = false; f.clock.after(100, f.knock); }
    const result = await navigate(options);
    if (f.footingRecovery.needed && !options.signal?.aborted) {
      assert.equal(f.footingClaim.owned(), true);
      await f.clock.sleep(100, options.signal);
      assert.equal(f.footingClaim.owned(), true, "a real driver sense interleaves during stop settlement");
    }
    return result;
  };
  await f.clock.advance(500);
  assert.equal(f.recoveries(), exit === "fire" ? 0 : 1, "the real hostile executor forwards the shared recovery; fire can cancel inside its guard");
  if (exit === "separated") { f.bot.entities[7]!.position.x += 80; }
  await f.clock.advance(200);
  const outcomes = events.filter(event => event.kind === "outcome" && event.reflex === "hostile_reflex");
  assert.equal(outcomes.length, 1, JSON.stringify(outcomes.map(event => event.evidence)));
  const outcome = (outcomes[0]!.evidence as { outcome: { outcome: string; knocks: number } }).outcome;
  assert.equal(outcome.outcome, exit === "separated" ? "safe_separation" : exit === "fire" ? "cancelled" : "bot_died");
  assert.equal(outcome.knocks, 1);
  assert.equal(driver.answered.snapshot().filter(entry => entry.response === "evade").length, 0,
    "cancel/death/separation cannot remember a hostile recovery failure");
  assert.equal(f.footingClaim.owned(), false);
  f.stopPursuit();
  await f.clock.advance(46_000);
  assert.equal(events.filter(event => event.kind === "outcome" && event.reflex === "hostile_reflex").length, 1);
  assert.equal(f.bot.usingHeldItem, false);
  assert.equal(hostile.threats.footingRecovery, f.footingRecovery);
});
