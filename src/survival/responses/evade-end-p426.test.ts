// What ended an unseparated flight (`endedBy`, P4-26 D5): its clock, a route that arrived, or something that stopped it short.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createFootingClaim } from "../control/combat/context.js";
import type { EvadeResponseResult } from "../control/combat/response-result.js";
import { completeResponse, responseFailure } from "../control/combat/settlement.js";
import { evade } from "./evade.js";
import { abortedOrStopped, EVADE_BUDGET_MS, evadeWallMs, pursueEqualSpeed, reachFixture } from "./evade-fixture.test.js";
import { FootingRecovery } from "./footing.js";

type Fixture = ReturnType<typeof reachFixture>;

/** The `endedBy` of an evade that did not separate; a separated or failed one has none to read. */
function endOf({ result }: EvadeResponseResult) {
  assert.equal(result.kind, "exhausted", JSON.stringify(result));
  return result.kind === "exhausted" ? result.endedBy : undefined;
}

/** A pursuer 9 blocks off that nothing here outruns, with a budget of 60 server ticks. */
const shortFlight = (ticksPerSecond = 20) => reachFixture({ distance: 9, budget: EVADE_BUDGET_MS, ticksPerSecond });

/** The response-owned footing of the production wiring, and a knock that the real pending-impulse detector sees. */
function ownedFooting(fixture: Fixture) {
  const footingClaim = createFootingClaim();
  const footingRecovery = new FootingRecovery(fixture.bot, fixture.navigation.world);
  const context = { ...fixture.context, footingClaim, footingRecovery };
  const knock = () => {
    const at = fixture.bot.entity.position.floored();
    for (let x = at.x + 1; x <= at.x + 8; x++) for (let z = -2; z <= 2; z++)
      fixture.navigation.world.load({ x, y: 63, z }, { stateId: 0 });
    fixture.bot._client.emit("entity_velocity", { entityId: fixture.bot.entity.id, velocity: { x: 8_000, y: 3_200, z: 0 } });
    assert.equal(footingRecovery.needed, true, "the velocity packet must exercise the detector");
  };
  const run = () => fixture.clock.settle(evade(fixture.bot, fixture.navigation as unknown as NavigationRuntime,
    fixture.request, context, fixture.bot.health, new AbortController().signal), evadeWallMs(EVADE_BUDGET_MS) + 1_000);
  return { footingRecovery, knock, run };
}

for (const ticksPerSecond of [20, 10]) test(`a flight whose server ticks ran out ends by its clock at ${ticksPerSecond} tps`, async () => {
  const fixture = shortFlight(ticksPerSecond);
  using _timers = fixture.clock.install();
  pursueEqualSpeed(fixture);
  const result = await fixture.run();
  assert.ok(result.elapsedTicks! >= 60, `elapsed ${result.elapsedTicks} ticks`);
  assert.equal(endOf(result), "clock");
});

test("a flight under a stopped server ends by its clock, on the wall backstop", async () => {
  const fixture = shortFlight();
  using _timers = fixture.clock.install();
  fixture.server.stop();
  const result = await fixture.run();
  assert.equal(result.elapsedMs, evadeWallMs(EVADE_BUDGET_MS));
  assert.equal(endOf(result), "clock");
});

test("a route that arrives only as the clock runs out ends by the clock, not by the route", async () => {
  const fixture = shortFlight();
  using _timers = fixture.clock.install();
  pursueEqualSpeed(fixture);
  fixture.navigation.navigate = async ({ stopSignal }) => {
    await abortedOrStopped(stopSignal);
    return { status: "completed", elapsedMs: 0 };
  };
  assert.equal(endOf(await fixture.run()), "clock");
});

test("a footing recovery that outlasts the flight's clock ends it by the clock", async () => {
  const fixture = shortFlight();
  using _timers = fixture.clock.install();
  pursueEqualSpeed(fixture);
  const footing = ownedFooting(fixture);
  using _recovery = footing.footingRecovery;
  footing.footingRecovery.recover = async (signal) => {
    await fixture.clock.sleep(60_000, signal);
    return "failed";
  };
  fixture.clock.after(100, footing.knock);
  const result = await footing.run();
  assert.equal(result.knocks, 1);
  assert.equal(endOf(result), "clock");
});

test("routes that arrive with the threat still in reach end the flight by its completed route", async () => {
  const fixture = shortFlight();
  using _timers = fixture.clock.install();
  fixture.navigation.navigate = async () => ({ status: "completed", elapsedMs: 0 });
  const result = await fixture.run();
  assert.ok(result.elapsedTicks! < 60, "the clock still had time");
  assert.equal(endOf(result), "route_completed");
});

test("a flight with no path is stopped short", async () => {
  const fixture = shortFlight();
  using _timers = fixture.clock.install();
  fixture.navigation.navigate = async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 });
  assert.equal(endOf(await fixture.run()), "stopped");
});

for (const status of ["completed", "stopped"] as const)
test(`a footing recovery that fails after a ${status} route stops the flight short`, async () => {
  const fixture = shortFlight();
  using _timers = fixture.clock.install();
  const footing = ownedFooting(fixture);
  using _recovery = footing.footingRecovery;
  footing.footingRecovery.recover = async () => "failed";
  fixture.navigation.navigate = async () => {
    footing.knock();
    return status === "completed" ? { status, elapsedMs: 0 } : { status, reason: "external impulse", elapsedMs: 0 };
  };
  const result = await footing.run();
  assert.match(result.result.kind === "exhausted" ? result.result.reason : "", /footing recovery failed/);
  assert.equal(endOf(result), "stopped");
});

test("a shield guard that gives up after a completed route stops the flight short", async () => {
  const fixture = reachFixture({ distance: 9, budget: EVADE_BUDGET_MS, slots: { 45: { name: "shield" } } });
  using _timers = fixture.clock.install();
  fixture.navigation.navigate = async () => {
    fixture.entities.spawn({ id: 8, name: "small_fireball", width: 0.3125, position: new Vec3(4, 64.9, 0.5),
      velocity: new Vec3(-0.5, 0, 0) });
    return { status: "completed", elapsedMs: 0 };
  };
  // Health falls while the guard holds: the guard gives the body back with most of the flight's clock unspent.
  fixture.clock.after(700, () => fixture.combat.setHealth(2));
  const result = await fixture.run();
  assert.equal(result.projectileGuards, 1, "the guard was entered");
  assert.ok(result.elapsedTicks! < 60, "the clock still had time");
  assert.equal(endOf(result), "stopped");
});

test("a cancelled flight is stopped short and leaves no answer", async () => {
  const fixture = shortFlight();
  using _timers = fixture.clock.install();
  const cancel = new AbortController();
  fixture.clock.after(500, () => cancel.abort(new Error("a reflex took the body")));
  const result = await fixture.run(cancel.signal);
  assert.equal(endOf(result), "stopped");
  assert.equal(responseFailure(completeResponse(result, cancel.signal)), null);
});
