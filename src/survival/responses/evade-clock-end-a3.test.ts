// Why an evade's clock ended (plan 2026-12-04-combat-a3 Task 3p): the exhausted result keeps `EvadeClock.reason` as
// `clockEnd`, so game ticks spent and a stopped server's wall backstop stay apart. Only a clock end carries it.
// Rates: the clock-ended and thrown-abort cases run at 20 and 10 tps; the no-clock-end exits take the same return path
// at any rate and run at 20 (the exit matrix of `evade-phases.test.ts` covers their cleanup).
import assert from "node:assert/strict";
import test from "node:test";
import type { EvadeResponseResult } from "../control/combat/response-result.js";
import { completeResponse } from "../control/combat/settlement.js";
import { abortedOrStopped, EVADE_BUDGET_MS, evadeWallMs, leavesNothing, pursueEqualSpeed, reachFixture, slowFixture } from "./evade-fixture.test.js";

/** The exhausted half of a result; any other end fails here, with the result quoted. */
function exhausted({ result }: EvadeResponseResult) {
  assert.equal(result.kind, "exhausted", JSON.stringify(result));
  assert.ok(result.kind === "exhausted");
  return result;
}

/** A pursuer 9 blocks off that nothing here outruns, with a budget of 60 server ticks. */
const shortFlight = (ticksPerSecond = 20) => reachFixture({ distance: 9, budget: EVADE_BUDGET_MS, ticksPerSecond });

for (const ticksPerSecond of [20, 10]) for (const routeEnd of ["is still running", "arrives as the clock ends"] as const)
test(`a flight whose route ${routeEnd} says ticks once its server ticks ran out at ${ticksPerSecond} tps`, async () => {
  const fixture = shortFlight(ticksPerSecond);
  using _timers = fixture.clock.install();
  const nothingLeft = leavesNothing(fixture);
  pursueEqualSpeed(fixture);
  if (routeEnd === "arrives as the clock ends") fixture.navigation.navigate = async ({ stopSignal }) => {
    await abortedOrStopped(stopSignal);
    return { status: "completed", elapsedMs: 0 };
  };
  const result = await fixture.run();
  assert.ok(result.elapsedTicks! >= 60, `elapsed ${result.elapsedTicks} ticks`);
  const end = exhausted(result);
  assert.equal(end.endedBy, "clock");
  assert.equal(end.clockEnd, "ticks");
  await nothingLeft();
});

for (const ticksPerSecond of [20, 10]) test(`a flight under a stopped server says wall and claims no game ticks at ${ticksPerSecond} tps`, async () => {
  const fixture = shortFlight(ticksPerSecond);
  using _timers = fixture.clock.install();
  const nothingLeft = leavesNothing(fixture);
  fixture.server.stop();
  const result = await fixture.run();
  assert.equal(result.elapsedMs, evadeWallMs(EVADE_BUDGET_MS), "the fake clock went past the original wall");
  assert.ok(result.elapsedTicks! < 60, `the world age moved ${result.elapsedTicks} ticks of 60`);
  const end = exhausted(result);
  assert.equal(end.endedBy, "clock");
  assert.equal(end.clockEnd, "wall");
  await nothingLeft();
});

// The thrown clock abort: a loadout whose answer never comes is ended by the clock's signal in the catch block.
for (const ticksPerSecond of [20, 10]) for (const stopped of [false, true])
test(`a thrown clock abort during the loadout says ${stopped ? "wall, server stopped" : "ticks"} at ${ticksPerSecond} tps`, async () => {
  const fixture = slowFixture({ ticksPerSecond, slots: { 10: { name: "iron_sword" } } });
  using _timers = fixture.clock.install();
  const nothingLeft = leavesNothing(fixture);
  // Stopgap shared with `evade-phases.test.ts`: the fake equips at once, so the late answer is a promise that never settles.
  fixture.bot.equip = () => new Promise<void>(() => undefined);
  if (stopped) fixture.server.stop();
  const result = await fixture.run();
  assert.equal(fixture.routes(), 0, "the evade never left the loadout");
  if (stopped) assert.ok(fixture.ticksSpent() < 60, `the world age moved ${fixture.ticksSpent()} ticks of 60`);
  const end = exhausted(result);
  assert.equal(end.endedBy, "clock");
  assert.equal(end.clockEnd, stopped ? "wall" : "ticks");
  await nothingLeft();
});

// Each exit its own fixture and fake clock (T1): none of these ends by the clock, so none carries its reason.
for (const { name, endedBy, navigate } of [
  { name: "a stopped route", endedBy: "stopped", navigate: async () => ({ status: "stopped" as const, reason: "no path", elapsedMs: 0 }) },
  { name: "a completed route", endedBy: "route_completed", navigate: async () => ({ status: "completed" as const, elapsedMs: 0 }) },
  { name: "a cancelled flight", endedBy: "stopped", navigate: undefined },
] as const) test(`${name} carries no clock end`, async () => {
  const fixture = shortFlight();
  using _timers = fixture.clock.install();
  if (navigate) fixture.navigation.navigate = navigate;
  const cancel = new AbortController();
  if (!navigate) fixture.clock.after(500, () => cancel.abort(new Error("a reflex took the body")));
  const result = await fixture.run(cancel.signal);
  const end = exhausted(result);
  assert.equal(end.endedBy, endedBy);
  assert.equal("clockEnd" in end, false, "the clock did not end this flight");
  if (!navigate) assert.equal(completeResponse(result, cancel.signal).kind, "cancelled");
});

test("a separated flight has no clock end, and the next flight after a wall end starts and separates", async () => {
  const fixture = shortFlight();
  using _timers = fixture.clock.install();
  fixture.server.stop();
  assert.equal(exhausted(await fixture.run()).clockEnd, "wall");
  fixture.server.resume();
  fixture.bot.entities[7]!.position.x = fixture.bot.entity.position.x + 40;
  const next = await fixture.run();
  assert.equal(next.result.kind, "separated");
  assert.equal("clockEnd" in next.result, false);
});
