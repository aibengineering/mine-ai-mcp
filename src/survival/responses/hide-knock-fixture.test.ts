// Shared fixture of the hide knock tests (`hide-knocks-p426.test.ts`: owned phases; `shelter-knocks-p426.test.ts`: the
// phases the footing reflex keeps). A helper file, not a test file: it registers no test.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, installNativeDigClock, type NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { combatTestContext, engagingCombat, unexpectedEngage } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeBotOptions } from "../../test-support/fake-bot/index.js";
import { useNativeDigging } from "../../test-support/fake-bot/native-digging.js";
import { createFootingClaim } from "../control/combat/context.js";
import type { SurvivalTransition } from "../control/contract.js";
import { ReflexDriver } from "../control/driver.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { attachFootingReflex } from "../reflexes/footing.js";
import { attachHostileReflex } from "../reflexes/hostile.js";
import { guardFooting } from "../weapons/footing-guard.js";
import { FootingRecovery } from "./footing.js";
import { hideInPlace, type HideOptions } from "./hide.js";
import { FoeMarks } from "../state/foe-marks.js";

export const HIDE_SETTLE_MS = 150_000;

type KnockOptions = Pick<FakeBotOptions, "carried" | "slots" | "entities" | "cells" | "position" | "health" | "food"> &
  { readonly rate?: number };

/**
 * A bot on open stone with the runtime's real impulse detector and one claim, as production wires them. The returned
 * fixture owns the mocked timers, the navigation runtime and the detector (`await using`).
 */
export function knockedHide({ rate = 20, ...options }: KnockOptions = {}) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), simulatePhysics: true,
    server: { ticksPerSecond: rate }, ...options });
  const { bot, clock, world } = harness;
  const timers = clock.install();
  useNativeDigging(harness);
  installNativeDigClock(bot);
  const navigation = createNavigationRuntime(bot);
  const footingRecovery = new FootingRecovery(bot, navigation.world);
  const footingClaim = createFootingClaim();
  const context = { ...combatTestContext(bot), footingRecovery, footingClaim };
  const recover = footingRecovery.recover.bind(footingRecovery);
  const recoveries: { readonly claimed: boolean }[] = [];
  footingRecovery.recover = async (signal, guard) => {
    recoveries.push({ claimed: footingClaim.owned() });
    return await recover(signal, guard);
  };
  /** A velocity packet whose projected landing is off a ledge: the floor ahead is only missing while the packet is read. */
  const knock = () => {
    const at = bot.entity.position.floored();
    const floor: { cell: Vec3; stateId: number }[] = [];
    // Three layers: a body already dropping into a broken cell stands between two floor heights.
    for (let x = at.x + 1; x <= at.x + 8; x++) for (let y = at.y - 2; y <= at.y; y++) for (let z = at.z - 2; z <= at.z + 2; z++) {
      const cell = new Vec3(x, y, z);
      floor.push({ cell, stateId: bot.blockAt(cell)!.stateId });
      world.setCell(cell, "air");
    }
    bot._client.emit("entity_velocity", { entityId: bot.entity.id, velocity: { x: 8_000, y: 3_200, z: 0 } });
    for (const { cell, stateId } of floor) world.setCell(cell, stateId);
    assert.equal(footingRecovery.needed, true, "the velocity packet must exercise the detector");
  };
  const hideOptions = (overrides: Partial<HideOptions> = {}): HideOptions => ({ navigation,
    signal: new AbortController().signal, threatContext: context, recoverTo: 7, maximumMs: 90_000, ...overrides });
  const run = (overrides: Partial<HideOptions> = {}) => clock.settle(hideInPlace(bot, hideOptions(overrides)), HIDE_SETTLE_MS);
  /** Taken now, checked after the hide: every listener it added is gone and the claim is free. */
  const leavesNothing = () => {
    const added = listenersAddedSince(bot);
    return async () => {
      await clock.advance(HIDE_SETTLE_MS);
      for (const event of ["physicsTick", "entityGone", "death"]) assert.equal(added(event), 0, event);
      assert.equal(footingClaim.owned(), false);
      assert.equal(Object.values(bot.controlState).some(Boolean), false);
      assert.equal(bot.usingHeldItem, false);
    };
  };
  return { ...harness, navigation, context, footingRecovery, footingClaim, recoveries, knock, run, leavesNothing,
    hideOptions,
    [Symbol.asyncDispose]: async () => {
      footingRecovery[Symbol.dispose]();
      await navigation[Symbol.asyncDispose]();
      timers[Symbol.dispose]();
    } };
}

export type KnockedHide = ReturnType<typeof knockedHide>;

/** Leave the hide through the public navigation runtime: the result and the server ticks it took. */
export async function leave(f: KnockedHide) {
  const start = f.server.gameTime;
  let arrivedAt = 0;
  const route = await f.clock.settle(f.navigation.navigate({ movements: createMovements(f.bot), goal: exactBlockGoal({ x: 4, y: 64, z: 3 }) })
    .then((done) => { arrivedAt = f.server.gameTime; return done; }), 60_000);
  return { route, ticks: arrivedAt - start };
}

export const HORIZONTAL = ["forward", "back", "left", "right"] as const;

/** Whether any horizontal control is held: the centring steer. */
export const steering = (f: KnockedHide) => HORIZONTAL.some((control) => f.bot.controlState[control]);

/** Knock once, on the first physics tick that `when` holds. */
export function knockWhen(f: KnockedHide, when: () => boolean): void {
  let done = false;
  f.bot.on("physicsTick", function watch() {
    if (done || !when()) return;
    done = true;
    f.bot.off("physicsTick", watch);
    f.knock();
  });
}

/**
 * The hostile and footing reflexes on one driver, wired to the fixture's recovery and claim as the runtime wires them,
 * with a higher fire reflex a test can set off. `footingTakeovers` counts the knocks the footing reflex took.
 */
export async function knockedReflexes(f: KnockedHide) {
  const resources = new AsyncDisposableStack();
  const runner = new ActionRunner({ clock: f.clock, worldAge: () => f.bot.time.age });
  const driver = resources.use(new ReflexDriver(f.bot, runner, { now: f.clock.now }));
  const controller = engagingCombat(f.bot, unexpectedEngage);
  const perception = resources.use(new CombatPerception(f.bot, new FoeMarks()));
  let fireDanger = false;
  let footingTakeovers = 0;
  resources.use(driver.register({ name: "fire_reflex",
    sense: () => fireDanger ? { kind: "observed", danger: true, evidence: {} } : null,
    decide: () => ({ kind: "respond", response: true, name: "escape_fire", reason: "fire" }),
    facts: () => ({ capability: "fire", response: "escape_fire", scope: "test", facts: () => null, permissions: () => null }),
    limits: () => ({ ceilingTicks: 100, noProgressTicks: 100, standDownTicks: 20 }),
    failure: () => null, describe: () => ({}),
    act: async () => { fireDanger = false; f.entities.remove(7); return "safe"; }, continuation: () => ({ kind: "resume" }) }));
  await controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { hide: "when_exposed" } }, lifetime: { kind: "session" }, reason: "Exercise hide-owned footing" });
  resources.use(attachFootingReflex(driver, controller, f.footingRecovery,
    () => { footingTakeovers++; assert.equal(f.footingClaim.owned(), false, "the footing reflex takes no knock from an owned phase"); },
    { maintain: () => guardFooting(f.bot, controller.policy.combat), release: () => f.bot.deactivateItem() },
    () => f.footingClaim.owned()));
  resources.use(attachHostileReflex(f.bot, driver, f.navigation as NavigationRuntime, controller, perception,
    { footingRecovery: f.footingRecovery, footingClaim: f.footingClaim }));
  const events: SurvivalTransition[] = [];
  driver.onTransition((event) => events.push(event));
  const outcomes = () => events.filter((event) => event.kind === "outcome" && event.reflex === "hostile_reflex")
    .map((event) => (event.evidence as { outcome: { outcome: string; response: string; knocks?: number } }).outcome);
  /** Advance in client ticks until `done` holds; fails with the outcomes seen when 30 s pass first. */
  const until = async (done: () => boolean, what: string) => {
    for (let waited = 0; waited < 600 && !done(); waited++) await f.clock.advance(50);
    assert.ok(done(), `${what}: ${JSON.stringify(outcomes())}`);
  };
  return { driver, outcomes, until, setFire: () => { fireDanger = true; }, footingTakeovers: () => footingTakeovers,
    [Symbol.asyncDispose]: () => resources.disposeAsync() };
}

/** A zombie west of the shelter, far enough that the hurt bot hides from it. */
export const HIDE_FROM = { 7: { name: "zombie", kind: "Hostile mobs", position: new Vec3(-7.5, 64, 0.5) } };
