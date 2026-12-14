// Combat a3 Task 1 (the on-foot evade): when its caller's fresh reading selects a hide for a ranged contact that joined,
// the evade stops its route through navigation's own settled stop and returns `reconsidered`. The callback here is a
// double that answers from the entities; its decision is the pure helper's (`evade-reconsider-a3.test.ts` in policy).
// Rates: every execution case runs at 20 and 10 tps; a stopped server has its own case. Server time is read from the
// fixture's world age, never from client ticks.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createFootingClaim } from "../control/combat/context.js";
import type { EvadeResponseResult } from "../control/combat/response-result.js";
import { completeResponse } from "../control/combat/settlement.js";
import type { EvadeReconsideration, ReconsideredHide } from "../policy/combat/evade-reconsider-a3.js";
import { itemOf } from "../../test-support/fake-bot/index.js";
import { incomingShieldProjectiles } from "../perception/combat/shield-projectiles.js";
import { RETREAT_PROJECTILE_ALLOWANCE } from "../weapons/projectile-guard.js";
import { evade } from "./evade.js";
import { FootingRecovery } from "./footing.js";
import { EVADE_BUDGET_MS, evadeWallMs, leavesNothing, PACKET_TICKS, reachFixture } from "./evade-fixture.test.js";

const JOINER = 9;
const HIDE: ReconsideredHide = { kind: "hide", reason: "cover",
  threats: [{ id: 7, name: "zombie", position: { x: 17.5, y: 64, z: 0.5 }, distance: 17 },
    { id: JOINER, name: "skeleton", position: { x: 0.5, y: 64, z: 6.5 }, distance: 6 }] };
const BUDGET_TICKS = EVADE_BUDGET_MS / 50;

/** A 3 s (60 server ticks) evade whose callback answers HIDE while the joiner is loaded; `calls` counts its reads. */
function joinFixture(ticksPerSecond: number, joinAtTick: number | null = 10, extra: { budget?: number; shooter?: boolean; distance?: number; cover?: boolean } = {}) {
  const fixture = reachFixture({ ticksPerSecond, budget: EVADE_BUDGET_MS, ...extra });
  const start = fixture.server.gameTime;
  const state = { calls: 0, fault: null as Error | null };
  const reconsider: EvadeReconsideration = () => {
    state.calls++;
    if (state.fault) throw state.fault;
    return fixture.bot.entities[JOINER]?.isValid ? HIDE : null;
  };
  const join = (at = new Vec3(0.5, 64, 6.5)) => {
    const shooter = fixture.entities.spawn({ id: JOINER, name: "skeleton", position: at });
    shooter.equipment[0] = itemOf(fixture.bot.registry, "bow");
  };
  if (joinAtTick !== null) {
    const stop = fixture.server.onTick(() => {
      if (fixture.server.gameTime - start !== joinAtTick) return;
      stop();
      join();
    });
  }
  const begin = (signal = new AbortController().signal, context = fixture.context) => evade(fixture.bot,
    fixture.navigation as unknown as NavigationRuntime, { ...fixture.request, reconsider }, context, fixture.bot.health, signal);
  const run = (signal?: AbortSignal, context?: typeof fixture.context) =>
    fixture.clock.settle(begin(signal, context), evadeWallMs(fixture.context.policy.evade_timeout_ms) + 1_000);
  return { ...fixture, state, join, begin, run, ticksSince: () => fixture.server.gameTime - start };
}

function kindOf({ result }: EvadeResponseResult): string { return result.kind; }

for (const rate of [20, 10]) test(`a ranged contact that joins stops the route and hands over a reconsidered hide at ${rate} tps`, async () => {
  const f = joinFixture(rate);
  using _timers = f.clock.install();
  const nothingLeft = leavesNothing(f);
  const result = await f.run();
  assert.equal(kindOf(result), "reconsidered", JSON.stringify(result.result));
  assert.ok(result.result.kind === "reconsidered");
  assert.deepEqual(result.result.hide, HIDE);
  assert.equal(f.routes(), 1, "one route, stopped through its stop signal, not run on to its end");
  assert.match(f.stops[0]!, /ranged contact joined/, "navigation settled on the handoff's own stop reason");
  assert.ok(f.ticksSince() >= 10 && result.elapsedTicks! < BUDGET_TICKS, `handed over at ${result.elapsedTicks} of ${BUDGET_TICKS} ticks`);
  assert.ok(f.bot.entities[JOINER], "the evade removes nothing: the hide meets the shooter where it is");
  await nothingLeft();
});

for (const rate of [20, 10]) test(`the callback is read only once a contact the request did not begin with is loaded, at ${rate} tps`, async () => {
  const f = joinFixture(rate, 30);
  using _timers = f.clock.install();
  const reads: number[] = [];
  f.server.onTick(() => { if (f.ticksSince() === 29) reads.push(f.state.calls); });
  assert.equal(kindOf(await f.run()), "reconsidered");
  assert.deepEqual(reads, [0], "no read in the 29 ticks before the contact joined");
});

for (const rate of [20, 10]) test(`a candidate that vanishes while the stop settles leaves the evade running on its original clock at ${rate} tps`, async () => {
  const f = joinFixture(rate);
  using _timers = f.clock.install();
  const nothingLeft = leavesNothing(f);
  const navigate = f.navigation.navigate;
  f.navigation.navigate = async (options) => {
    const route = await navigate(options);
    if (f.routes() === 1) f.entities.remove(JOINER);
    return route;
  };
  const result = await f.run();
  assert.equal(kindOf(result), "exhausted", JSON.stringify(result.result));
  assert.ok(f.routes() >= 2, "the evade went on after the stale candidate");
  assert.ok(result.elapsedTicks! >= BUDGET_TICKS && result.elapsedTicks! < BUDGET_TICKS + PACKET_TICKS,
    `the clock was not renewed: ${result.elapsedTicks} ticks of ${BUDGET_TICKS}`);
  await nothingLeft();
});

for (const rate of [20, 10]) test(`a contact flickering out and back buys no new attempt: one clock covers every handoff at ${rate} tps`, async () => {
  const f = joinFixture(rate);
  using _timers = f.clock.install();
  const nothingLeft = leavesNothing(f);
  const navigate = f.navigation.navigate;
  f.navigation.navigate = async (options) => {
    const route = await navigate(options);
    if (f.routes() <= 3) {
      f.entities.remove(JOINER);
      // It is back three server ticks later, as a packet pair reordered by a lagging server would show it.
      const back = f.ticksSince() + 3;
      const stop = f.server.onTick(() => { if (f.ticksSince() >= back) { stop(); f.join(); } });
    }
    return route;
  };
  const result = await f.run();
  // The contact is back for good after the third stop: that attempt hands over, on the same clock as the first.
  assert.equal(kindOf(result), "reconsidered", JSON.stringify(result.result));
  assert.equal(f.routes(), 4, "three routes whose candidate vanished, and the fourth, which the returning contact stopped");
  assert.ok(result.elapsedTicks! < BUDGET_TICKS, `one clock for every attempt: ${result.elapsedTicks} ticks`);
  await nothingLeft();
});

for (const rate of [20, 10]) test(`an exception of the callback is the evade's failure, never permission to hide, at ${rate} tps`, async () => {
  const f = joinFixture(rate);
  using _timers = f.clock.install();
  const nothingLeft = leavesNothing(f);
  f.state.fault = new Error("the reading broke");
  const result = await f.run();
  assert.equal(result.result.kind, "failed");
  assert.ok(result.result.kind === "failed");
  assert.match(result.result.reason, /the reading broke/);
  await nothingLeft();
});

for (const rate of [20, 10]) test(`a cancel during the settled stop is a cancel: the request alone is released and nothing is handed over at ${rate} tps`, async () => {
  const f = joinFixture(rate);
  using _timers = f.clock.install();
  const nothingLeft = leavesNothing(f);
  const cancel = new AbortController();
  const navigate = f.navigation.navigate;
  f.navigation.navigate = async (options) => {
    const route = await navigate(options);
    cancel.abort(new Error("the request was cancelled"));
    return route;
  };
  const result = await f.run(cancel.signal);
  assert.notEqual(kindOf(result), "reconsidered");
  assert.equal(completeResponse(result, cancel.signal).kind, "cancelled");
  await nothingLeft();
});

for (const rate of [20, 10]) test(`the clock ending during the stop outranks the stale candidate at ${rate} tps`, async () => {
  const f = joinFixture(rate);
  using _timers = f.clock.install();
  const navigate = f.navigation.navigate;
  f.navigation.navigate = async (options) => {
    const route = await navigate(options);
    // Past the 3 s budget (60 server ticks at either rate), inside the wall: the clock's ticks end it, not the wall.
    if (f.routes() === 1) await f.clock.sleep(EVADE_BUDGET_MS * (20 / rate) + 500);
    return route;
  };
  const result = await f.run();
  assert.equal(kindOf(result), "exhausted", JSON.stringify(result.result));
  assert.ok(result.result.kind === "exhausted");
  assert.equal(result.result.endedBy, "clock");
});

for (const rate of [20, 10]) test(`a stopped server with no joiner reaches the existing wall with no reconsidered at ${rate} tps`, async () => {
  const f = joinFixture(rate, null);
  using _timers = f.clock.install();
  const nothingLeft = leavesNothing(f);
  f.server.stop();
  const result = await f.run();
  assert.equal(f.state.calls, 0, "no contact joined, so the callback was never read");
  assert.equal(kindOf(result), "exhausted", JSON.stringify(result.result));
  assert.ok(result.result.kind === "exhausted");
  assert.equal(result.result.clockEnd, "wall");
  await nothingLeft();
});

for (const rate of [20, 10]) test(`a joiner in the air waits for supported feet before the stop is asked for at ${rate} tps`, async () => {
  const f = joinFixture(rate);
  using _timers = f.clock.install();
  f.bot.entity.onGround = false;
  const land = f.ticksSince() + 25;
  let landedAt = -1;
  const stop = f.server.onTick(() => { if (f.ticksSince() >= land) { stop(); f.bot.entity.onGround = true; landedAt = f.ticksSince(); } });
  const navigate = f.navigation.navigate;
  let stoppedAt = -1;
  f.navigation.navigate = async (options) => {
    const route = await navigate(options);
    stoppedAt = f.ticksSince();
    return route;
  };
  const result = await f.run();
  assert.equal(kindOf(result), "reconsidered", JSON.stringify(result.result));
  assert.ok(landedAt >= 25 && stoppedAt >= landedAt, `the stop came at tick ${stoppedAt}, the body landed at ${landedAt}`);
});

for (const rate of [20, 10]) test(`a joiner during a footing recovery is judged after it, never in the middle of it at ${rate} tps`, async () => {
  const f = joinFixture(rate, 4);
  using _timers = f.clock.install();
  const footingClaim = createFootingClaim();
  const footingRecovery = new FootingRecovery(f.bot, f.navigation.world);
  using _recovery = footingRecovery;
  const context = { ...f.context, footingClaim, footingRecovery };
  const recover = footingRecovery.recover.bind(footingRecovery);
  const events: string[] = [];
  footingRecovery.recover = async (signal, guard) => {
    events.push("recovery starts");
    const outcome = await recover(signal, guard);
    events.push("recovery ends");
    return outcome;
  };
  const navigate = f.navigation.navigate;
  f.navigation.navigate = async (options) => {
    events.push(`route ${f.routes() + 1}`);
    const route = await navigate(options);
    events.push(`stopped: ${f.stops.at(-1)}`);
    return route;
  };
  // A velocity packet at tick 3 over a ledge, a tick before the joiner loads: the impulse is pending when it does.
  const at = f.bot.entity.position.floored();
  for (let x = at.x + 1; x <= at.x + 8; x++) for (let z = -2; z <= 2; z++) f.navigation.world.load({ x, y: 63, z }, { stateId: 0 });
  const knockAt = f.ticksSince() + 3;
  const stop = f.server.onTick(() => {
    if (f.ticksSince() < knockAt) return;
    stop();
    f.bot._client.emit("entity_velocity", { entityId: f.bot.entity.id, velocity: { x: 8_000, y: 3_200, z: 0 } });
  });
  const result = await f.run(undefined, context);
  const handoff = events.findIndex((event) => /ranged contact joined/.test(event));
  const recovered = events.indexOf("recovery ends");
  assert.ok(recovered >= 0, `the impulse needed a recovery: ${events.join(" | ")}`);
  assert.ok(handoff < 0 || handoff > recovered, `the handoff stop came before the recovery ended: ${events.join(" | ")}`);
  assert.equal(footingClaim.owned(), false, "the claim is released");
  assert.equal(kindOf(result), "reconsidered", `the joiner is judged once the recovery is over: ${events.join(" | ")}`);
});

/** A bow-armed arrow flying at the bot from 6 blocks up and 8 along z, the shape the shield guard's own tests use. */
function arrowAtBot(f: ReturnType<typeof joinFixture>) {
  const arrow = f.entities.spawn({ id: 8, name: "arrow", position: f.bot.entity.position.offset(0, 6, 8), velocity: new Vec3(0, 0, -0.5) });
  assert.ok(incomingShieldProjectiles(f.bot, RETREAT_PROJECTILE_ALLOWANCE).includes(arrow), "the fixture's arrow threatens the body");
  return arrow;
}

for (const rate of [20, 10]) test(`a joiner is judged only after the projectile in flight is gone, at ${rate} tps`, async () => {
  const f = joinFixture(rate, 5, { budget: 15_000 });
  using _timers = f.clock.install();
  const nothingLeft = leavesNothing(f);
  f.context.policy.shield = false; // no guard to raise: the arrow is refused trajectories, the route goes on
  const handoffStops: number[] = [];
  const navigate = f.navigation.navigate;
  f.navigation.navigate = async (options) => {
    const route = await navigate(options);
    if (/ranged contact joined/.test(f.stops.at(-1) ?? "")) handoffStops.push(f.ticksSince());
    return route;
  };
  const clear = f.ticksSince() + 30;
  const spawnAt = f.ticksSince() + 5;
  let arrow: ReturnType<typeof arrowAtBot> | undefined;
  const stop = f.server.onTick(() => {
    if (!arrow && f.ticksSince() >= spawnAt) arrow = arrowAtBot(f);
    if (arrow && f.ticksSince() >= clear) { stop(); f.entities.remove(arrow.id); }
  });
  const result = await f.run();
  assert.equal(kindOf(result), "reconsidered", JSON.stringify(result.result));
  assert.ok(handoffStops.length === 1 && handoffStops[0]! >= 30, `the handoff stop came at tick ${handoffStops}, the arrow cleared at 30`);
  await nothingLeft();
});

for (const rate of [20, 10]) test(`a joiner is judged only after a fuse's clearance is over, at ${rate} tps`, async () => {
  const f = joinFixture(rate, 5, { budget: 15_000 });
  using _timers = f.clock.install();
  const handoffStops: number[] = [];
  const navigate = f.navigation.navigate;
  f.navigation.navigate = async (options) => {
    const route = await navigate(options);
    if (/ranged contact joined/.test(f.stops.at(-1) ?? "")) handoffStops.push(f.ticksSince());
    return route;
  };
  const creeperAt = f.ticksSince() + 5, gone = f.ticksSince() + 30;
  const stop = f.server.onTick(() => {
    if (f.ticksSince() === creeperAt) f.entities.spawn({ id: 10, name: "creeper", position: new Vec3(3.5, 64, 0.5) });
    if (f.ticksSince() === gone) {
      stop();
      f.entities.remove(10);
      f.bot.entity.position.x -= 12; // the clearance ends once the separation from where it stood is sustained
    }
  });
  const result = await f.run();
  assert.equal(kindOf(result), "reconsidered", JSON.stringify(result.result));
  assert.ok(handoffStops.length === 1 && handoffStops[0]! > 30, `the handoff stop came at tick ${handoffStops}, after the creeper left at 30 and its clearance`);
});

// A joiner the bot cannot see is no contact (`observeExposedAvoidanceContact`), so only an exposed one can end the wait.
for (const rate of [20, 10]) test(`an exposed joiner during the cover wait ends the wait and is handed over at once, at ${rate} tps`, async () => {
  const f = joinFixture(rate, null, { shooter: true, distance: 9, cover: true });
  using _timers = f.clock.install();
  const nothingLeft = leavesNothing(f);
  f.navigation.navigate = async () => ({ status: "completed", elapsedMs: 0 });
  const joinAt = f.ticksSince() + 10;
  const stop = f.server.onTick(() => { if (f.ticksSince() === joinAt) { stop(); f.join(); } });
  const result = await f.run();
  assert.equal(kindOf(result), "reconsidered", JSON.stringify(result.result));
  // The same cover with no joiner holds 40 ticks until its observation window fills (`evade.test.ts`, "holds until cover").
  // World ticks of the fixture's server (the clock's own count moves with each 20-tick time packet).
  assert.ok(f.ticksSince() >= 10 && f.ticksSince() < 40, `handed over at server tick ${f.ticksSince()}, not at the end of the wait`);
  await nothingLeft();
});

for (const rate of [20, 10]) test(`a bot that died during the handoff stop ends the evade with nothing handed over, at ${rate} tps`, async () => {
  const f = joinFixture(rate, 5, { budget: 15_000 });
  using _timers = f.clock.install();
  const navigate = f.navigation.navigate;
  f.navigation.navigate = async (options) => {
    const route = await navigate(options);
    f.bot.health = 0;
    return route;
  };
  const result = await f.run();
  assert.notEqual(kindOf(result), "reconsidered");
  assert.ok(result.elapsedTicks! < 60, `ended at ${result.elapsedTicks} ticks of 300, not at the budget`);
});
