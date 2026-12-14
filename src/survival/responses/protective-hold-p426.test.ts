// Protective holds wait for threats, independently of food, health and healing answers.
import assert from "node:assert/strict";
import test from "node:test";
import { setCarriedCount } from "../../test-support/carried-counts.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { protectiveHoldScope, recoveryScope } from "../control/combat/scopes/recovery.js";
import { DEFAULT_SURVIVAL_POLICY } from "../policy/contract.js";
import { survivalResources } from "../state/resources.js";
import { recoverUnderCover, type CoveredRecoveryOptions } from "./recover.js";

/** The real recovery loop with scripted threat departure; no simulated regeneration or consumption. */
function holdScene(recover: "never" | "when_possible" = "when_possible") {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), health: 6, food: 4 });
  const { clock } = harness;
  const survival = survivalResources();
  const owner = new AbortController();
  let near = true, protectedNow = true, waits = 0, defences = 0;
  const policy = () => ({ ...DEFAULT_SURVIVAL_POLICY, combat: { ...DEFAULT_SURVIVAL_POLICY.combat, recover } });
  const options = {
    signal: owner.signal, recoverTo: 18, maximumMs: 10_000, survival, policy,
    protective: { near: () => near }, isProtected: () => protectedNow,
    defendIntruder: async () => { defences++; }, releaseItemUse: () => {},
    wait: async () => { owner.signal.throwIfAborted(); waits++; await clock.sleep(50); },
  } satisfies CoveredRecoveryOptions;
  return { ...harness, survival, owner, options, policy,
    depart: () => { near = false; }, expose: () => { protectedNow = false; },
    counts: () => ({ waits, defences }) };
}

for (const recover of ["when_possible", "never"] as const) {
  test(`protective ${recover} stays pending through tick 100 and healed health, then departs at tick 200 without eating`, async () => {
    const scene = holdScene(recover);
    const { bot, clock, server, options, survival } = scene;
    using _timers = clock.install();
    const added = listenersAddedSince(bot);
    const startTick = server.gameTime;
    let consumed = false, finished = false;
    bot.consume = async () => { consumed = true; };
    const pending = recoverUnderCover(bot, options).then(result => { finished = true; return result; });
    await clock.advance(5_050);
    assert.ok(server.gameTime - startTick >= 100);
    assert.equal(finished, false, "a near threat keeps the no-food hold pending at tick 100");
    bot.health = 20;
    await clock.advance(50);
    assert.equal(finished, false, "healed health does not open the shell");
    await clock.advance(4_900);
    assert.ok(server.gameTime - startTick >= 200);
    const departedAt = clock.now();
    scene.depart();
    const result = await clock.settle(pending, 100);
    assert.equal(result.kind === "held" && result.stop, "unavailable");
    assert.match(result.kind === "held" ? result.reason : "", /nothing carried can restore it/);
    assert.ok(clock.now() - departedAt <= 50);
    assert.equal(consumed, false);
    assert.equal(bot.food, 4);
    assert.deepEqual(survival.answered.snapshot(), []);
    assert.deepEqual(survival.budgets.snapshot(), []);
    assert.equal(added("physicsTick"), 0);
    const calls = scene.counts();
    await clock.advance(40_000);
    assert.deepEqual(scene.counts(), calls);
  });
}

test("protective expiry remembers its own cell answer and skips a second hold even when healing was answered", async () => {
  const scene = holdScene();
  const { bot, clock, survival, options, policy } = scene;
  using _timers = clock.install();
  survival.answered.remember(recoveryScope(bot, policy, 18), { kind: "unavailable", why: "healing answered" });
  const first = await clock.settle(recoverUnderCover(bot, options), 40_000);
  assert.equal(first.kind === "held" && first.stop, "exhausted", "healing answer must not block protection");
  assert.match(first.kind === "held" ? first.reason : "", /the threat still prevents leaving cover/);
  const answers = survival.answered.snapshot();
  assert.equal(answers.filter(answer => answer.capability === "combat.protective_hold").length, 1);
  const calls = scene.counts();
  const second = await recoverUnderCover(bot, options);
  assert.equal(second.kind === "held" && second.stop, "answered");
  assert.deepEqual(scene.counts(), calls, "answered protection must not wait or defend again");
});

test("a dead protective caller cannot reuse a remembered answer", async () => {
  const { bot, clock, survival, options, policy } = holdScene();
  using _timers = clock.install();
  const scope = protectiveHoldScope(bot, policy);
  survival.answered.remember(scope, { kind: "exhausted", why: "already protected here" });
  bot.health = 0;
  const result = await recoverUnderCover(bot, options);
  assert.equal(result.kind === "held" && result.stop, "death");
});

test("protective scope consumes only its cell, timeout and range; changed food or health does not rearm it", async () => {
  const { bot, survival, options, policy } = holdScene();
  const scope = protectiveHoldScope(bot, policy);
  const entry = survival.answered.remember(scope, { kind: "exhausted", why: "near threat" });
  assert.equal(scope.capability, "combat.protective_hold");
  assert.equal(scope.scope, `cell:${bot.entity.position.floored()}`);
  assert.deepEqual(entry.consumed, { recovery_timeout_ms: policy().combat.recovery_timeout_ms,
    evade_safe_range: policy().combat.evade_safe_range });
  bot.health = 20; bot.food = 20;
  assert.equal(survival.answered.find(scope.capability, scope.scope)?.id, entry.id);
  bot.entity.position.x += 1;
  const moved = protectiveHoldScope(bot, policy);
  assert.equal(survival.answered.find(moved.capability, moved.scope), null);
  const changed = protectiveHoldScope(bot, () => ({ ...policy(), combat: {
    ...policy().combat, recovery_timeout_ms: options.maximumMs + 1,
  } }));
  assert.notDeepEqual(changed.permissions(), scope.permissions());
});

for (const supplies of ["withheld", "food_arrived", "fed"] as const) {
  test(`protective departure describes current ${supplies} supplies truthfully`, async () => {
    const scene = holdScene();
    const { bot, clock, inventory, options } = scene;
    using _timers = clock.install();
    if (supplies === "withheld") setCarriedCount(inventory, bot.registry, bot.registry.itemsByName.beef!.id, 2);
    const policy = () => ({ ...scene.policy(), food: {
      ...scene.policy().food, raw: { ...scene.policy().food.raw, allow: "never" as const },
    } });
    const result = await clock.settle(recoverUnderCover(bot, { ...options, policy,
      defendIntruder: async () => {
        if (supplies === "food_arrived") setCarriedCount(inventory, bot.registry, bot.registry.itemsByName.cooked_beef!.id, 2);
        if (supplies === "fed") bot.food = 20;
        scene.depart();
      },
    }), 100);
    assert.equal(result.kind === "held" && result.stop, "unavailable");
    assert.equal(result.ate, null);
    assert.ok(result.kind === "held");
    if (supplies === "withheld") assert.match(result.reason, /nothing carried may be eaten: only uncooked beef/);
    else assert.doesNotMatch(result.reason, /no food|below the regeneration bar/);
    assert.deepEqual(scene.survival.answered.snapshot(), []);
  });
}

for (const exit of ["cancel", "death", "exposed"] as const) {
  test(`protective ${exit} during intruder defence settles once without a remembered answer`, async () => {
    const scene = holdScene();
    const { bot, clock, owner, options, survival } = scene;
    using _timers = clock.install();
    const reason = new Error(exit);
    let settlements = 0;
    const defendIntruder = async () => {
      if (exit === "death") bot.health = 0;
      else if (exit === "exposed") scene.expose();
      else owner.abort(reason);
    };
    const pending = recoverUnderCover(bot, { ...options, defendIntruder }).then(
      result => { settlements++; return result; }, cause => { settlements++; return cause; });
    const result = await clock.settle(pending, 100);
    if (exit === "cancel") assert.equal(result, reason);
    else if (exit === "death") assert.equal(result.kind === "held" && result.stop, "death");
    else assert.deepEqual(result, { kind: "exposed", ate: null, cause: "open" });
    assert.equal(settlements, 1);
    assert.deepEqual(survival.answered.snapshot(), []);
    assert.deepEqual(survival.budgets.snapshot(), []);
    await clock.advance(40_000);
    assert.equal(settlements, 1);
    assert.equal(scene.counts().waits, 0);
  });
}
