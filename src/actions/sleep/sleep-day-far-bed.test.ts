/** By day, `sleep` with no bed carried walks to no free bed out of reach: the answer gives the facts (plan 2026-12-10-small-fixes Task 4). */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { respawnPoint } from "../../runtime/respawn-point.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import type { FakeBotOptions, FakeHarness } from "../../test-support/fake-bot/index.js";
import { BEDTIME_START_TICK } from "../../world/daylight.js";
import { sleepOutcomes, type SleepResult } from "./contract.js";
import { executeSleep } from "./sleep.js";
import { DAY, RATES, bedCells, noRouteNavigation, sleeper } from "./sleep-fixtures.test.js";

/** A bot with no bed carried, at the origin, at `timeOfDay`, with a free bed (foot at each of `feet`, facing east). */
function emptyHanded(feet: readonly Vec3[], server: NonNullable<FakeBotOptions["server"]> = {}): FakeHarness {
  const cells = Object.assign({}, ...feet.map((foot) => bedCells("white_bed", foot)));
  return sleeper({ cells, server: { timeOfDay: DAY, ...server } });
}

async function callSleep(h: FakeHarness, navigation: NavigationRuntime): Promise<SleepResult> {
  return await h.clock.settle(executeSleep(h.bot, navigation, {}), 60_000);
}

const failure = (result: SleepResult) => (result.status === "failed" ? result.error : JSON.stringify(result));

/** The call answered the far bed's facts: no route, no use of any bed, and the respawn point as it was. */
function assertFarBedRefused(h: FakeHarness, result: SleepResult, routes: number, why: string): void {
  assert.equal(result.status, "failed", `${why}: ${JSON.stringify(result)}`);
  assert.equal(result.sleep, undefined, `${why}: no bed was used`);
  assert.equal(routes, 0, `${why}: no route walked`);
  assert.deepEqual(h.server.respawnPoint, new Vec3(0, 64, 0), `${why}: the server's respawn point is still where the bot started`);
  assert.notEqual(respawnPoint(h.bot)?.kind, "bed", `${why}: the bot's respawn point is unchanged`);
}

for (const tps of RATES) {
  test(`by day with no bed carried, a free bed out of reach is not walked to: the answer gives its facts, at ${tps} tps`, async () => {
    const h = emptyHanded([new Vec3(12, 64, 0)], { ticksPerSecond: tps });
    using _installed = h.clock.install();
    const nav = noRouteNavigation();

    const result = await callSleep(h, nav.navigation);

    assertFarBedRefused(h, result, nav.routes.count, "bed 12 blocks east");
    assert.match(failure(result), /^\[BED_OUT_OF_REACH_BY_DAY\] /);
    assert.match(failure(result), /It is day, so no one sleeps; you carry no bed and none is within reach\./);
    assert.match(failure(result), /The nearest free bed stands at 12,64,0, 12\.0 blocks away and at your height\./);
    assert.match(failure(result), /Your respawn point is unchanged\. At night, or in a thunderstorm, this call walks to the nearest free bed itself\. By day, go there and call sleep again: it then sets that bed as your respawn point, or takes it back if sleep itself placed it outside a protected region\.$/);
  });
}

test("the answer names the depth: a bed 24 blocks below is said to be below, one above to be above, and 1 is not plural", async () => {
  for (const [y, words] of [[40, /26\.8 blocks away and 24 blocks below you\./], [88, /26\.8 blocks away and 24 blocks above you\./], [63, /12\.0 blocks away and 1 block below you\./]] as const) {
    const h = emptyHanded([new Vec3(12, y, 0)]);
    using _installed = h.clock.install();
    const nav = noRouteNavigation();
    const result = await callSleep(h, nav.navigation);
    assertFarBedRefused(h, result, nav.routes.count, `bed at y ${y}`);
    assert.match(failure(result), words);
  }
});

test("by day the nearest free bed is the one named, though a farther one lies on the other side", async () => {
  const h = emptyHanded([new Vec3(20, 64, 0), new Vec3(-12, 64, 0)]);
  using _installed = h.clock.install();
  const nav = noRouteNavigation();
  const result = await callSleep(h, nav.navigation);
  assertFarBedRefused(h, result, nav.routes.count, "two far beds");
  // The west bed's head (facing east from the foot at -12) lies at -11, 11 blocks off; the east bed's foot at 20.
  assert.match(failure(result), /stands at -11,64,0, 11\.0 blocks away/);
});

test("by day with no free bed found, the not-found answer stands and no route is walked", async () => {
  const h = emptyHanded([]);
  using _installed = h.clock.install();
  const nav = noRouteNavigation();
  const result = await callSleep(h, nav.navigation);
  assert.deepEqual(result, { status: "failed", error: sleepOutcomes.noBedFound });
  assert.equal(nav.routes.count, 0);
});

// The hour is the runtime's own: the last day tick refuses, the first bed-window tick walks (`isBedSleepTime`).
for (const [timeOfDay, walks] of [[BEDTIME_START_TICK - 1, false], [BEDTIME_START_TICK, true]] as const) {
  test(`a far free bed at ${timeOfDay}: ${walks ? "walked to, the night is on" : "refused, it is still day"}`, async () => {
    const h = emptyHanded([new Vec3(12, 64, 0)], { timeOfDay });
    using _installed = h.clock.install();
    const nav = noRouteNavigation();
    const result = await callSleep(h, nav.navigation);
    if (walks) {
      assert.equal(nav.routes.count, 1);
      assert.match(failure(result), /^\[BED_UNREACHABLE\] Could not navigate to bed at 12,64,0/);
    } else assertFarBedRefused(h, result, nav.routes.count, `time ${timeOfDay}`);
  });
}

// The line is `approachBed`'s own: a bed within 3.2 blocks is used with no walk, one farther needs it (BED_USE_DISTANCE).
// A day thunderstorm walks too: the `bed-walk.test.ts` rows run it at both rates.
for (const [footX, used] of [[3, true], [4, false]] as const) {
  test(`by day a free bed ${footX} blocks off is ${used ? "used from where the bot stands" : "named, not walked to"}`, async () => {
    const h = emptyHanded([new Vec3(footX, 64, 0)]);
    using _installed = h.clock.install();
    const nav = noRouteNavigation();
    const result = await callSleep(h, nav.navigation);
    if (used) {
      assert.equal(result.sleep?.respawnSet, true, JSON.stringify(result));
      assert.equal(nav.routes.count, 0);
    } else assertFarBedRefused(h, result, nav.routes.count, `bed ${footX} blocks off`);
  });
}

test("day rain alone is day: the far free bed is not walked to", async () => {
  const h = emptyHanded([new Vec3(12, 64, 0)], { weather: "rain" });
  using _installed = h.clock.install();
  assert.ok(h.bot.isRaining, "the rain is up before the call");
  const nav = noRouteNavigation();
  assertFarBedRefused(h, await callSleep(h, nav.navigation), nav.routes.count, "rain by day");
});

test("by day a free bed within reach sets the respawn point as before, and the next call from beside a far bed does too", async () => {
  const near = emptyHanded([new Vec3(1, 64, 0)]);
  {
    using _installed = near.clock.install();
    const nav = noRouteNavigation();
    const result = await callSleep(near, nav.navigation);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.respawnSet, true);
    assert.equal(nav.routes.count, 0);
  }
  // The next action from the refusal: the model goes to the far bed and calls sleep again.
  const far = emptyHanded([new Vec3(12, 64, 0)]);
  using _installed = far.clock.install();
  const nav = noRouteNavigation();
  assertFarBedRefused(far, await callSleep(far, nav.navigation), nav.routes.count, "far bed");
  far.bot.entity.position = new Vec3(11.5, 64, 0.5);
  const again = await callSleep(far, nav.navigation);
  assert.equal(again.status, "succeeded", JSON.stringify(again));
  assert.equal(again.sleep?.respawnSet, true);
  assert.equal(nav.routes.count, 0, "no walk from beside the bed");
});
