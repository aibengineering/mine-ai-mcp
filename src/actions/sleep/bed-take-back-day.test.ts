/** The take-back by day: an own bed outside every safe zone is taken back, not used (plan 2026-12-07-l4b-shelter-bed-2 T10, spec D3), at 20 and 10 tps. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { type FakeBotOptions, type FakeHarness } from "../../test-support/fake-bot/index.js";
import { setCarriedCount } from "../../test-support/carried-counts.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { recordPersonalRespawn } from "../portal-entry/respawn-knowledge.js";
import { type SleepResult, sleepOutcomes } from "./contract.js";
import { ownBedAt, rememberOwnBed, takingBackBed } from "./own-beds.js";
import {
  AT_HEAD, BED, DAY, FOOT, HEAD, NIGHT, RATES, SETTLE_MS,
  assertStayed, assertTaken, bedCells, bedPocketWorld, carried, digStarts, leftoverCheck, names, night, oneSleep, region, setBed, sleepOnce,
} from "./sleep-fixtures.test.js";
import { bedUses, midDig, onceWhen, reflexWhen, runSleep } from "./bed-take-back-fixtures.test.js";

// By day, an own bed outside every safe zone is not used: it is taken back (plan 2026-12-07-l4b-shelter-bed-2 T10, spec D3).

const DAY_TAKEN_ANSWER = `${sleepOutcomes.takeBack.dayTakeBack} ${sleepOutcomes.takeBack.taken(BED, AT_HEAD)}`;

/** Her own red bed standing on `FOOT`/`HEAD` in a closed pocket, as a night in it left it; she stands in the shaft. */
function ownPocketBed(tps: number, options: FakeBotOptions = {}): FakeHarness {
  const h = night(tps, { ...options, server: { timeOfDay: DAY, ...options.server } });
  bedPocketWorld(h, { floorY: 63, dir: "east" });
  setBed(h, BED, FOOT);
  rememberOwnBed(h.bot, h.bot.blockAt(HEAD)!);
  return h;
}

/** The answer of a day call that took its bed back instead of using it. */
function assertDayTaken(h: FakeHarness, result: SleepResult, why: string): void {
  assertTaken(h, result, why);
  assert.equal(result.sleep?.observation, DAY_TAKEN_ANSWER, why);
  assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "taken", position: AT_HEAD }, why);
  assert.deepEqual([result.sleep?.asleep, result.sleep?.morning, result.sleep?.placedBed], [false, false, false], why);
  assert.equal(result.sleep?.warning, undefined, why);
}

/** A day use as before this rule: the respawn is set and the bed stands. */
function assertDayUse(h: FakeHarness, result: SleepResult, why: string): void {
  assert.equal(result.sleep?.observation, sleepOutcomes.daytimeRespawnSet(result.sleep!.timeOfDay), `${why}: ${JSON.stringify(result)}`);
  assert.equal(result.sleep?.bedTakeBack, undefined, why);
  assertStayed(h, why);
}

for (const tps of RATES) {
  for (const weather of ["clear", "thunder"] as const) {
    test(`a day sleep beside an own pocket bed a refused night left takes it back, not using it, in ${weather} weather, at ${tps} tps`, async () => {
      const h = night(tps, { carried: { [BED]: 1 }, server: { weather } });
      bedPocketWorld(h, { floorY: 63, dir: "east" });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const zombie = h.entities.spawn({ name: "zombie", position: new Vec3(0.5, 67, 0.5) });
      const refused = await sleepOnce(h, navigation);
      assert.match(refused.sleep?.observation ?? "", /BED_HOSTILES_NEARBY/, JSON.stringify(refused));
      assert.deepEqual(names(h, FOOT, HEAD), [BED, BED], "the case's start: the refused night left the bed standing");
      h.entities.remove(zombie.id);
      h.server.setDayTime(24_000 + DAY);
      await h.clock.advance(0);
      const usesBefore = bedUses(h);
      assertDayTaken(h, await sleepOnce(h, navigation), weather);
      assert.equal(bedUses(h), usesBefore, "no day use and no bed click");
    });
  }

  for (const [why, start] of [
    ["only its foot is in her region", () => { const h = ownPocketBed(tps); region(h, { x: -5, y: 60, z: -5 }, { x: 1, y: 70, z: 5 }); return h; }],
    ["only its head is in her region", () => { const h = ownPocketBed(tps); region(h, { x: 2, y: 60, z: -5 }, { x: 8, y: 70, z: 5 }); return h; }],
    ["it is in another player's region", () => {
      const h = ownPocketBed(tps);
      setProtectedRegionsProvider(h.bot, () => [{ regionId: 8, dimension: "overworld", owner: "Alice", label: "hers", min: { x: -5, y: 60, z: -5 }, max: { x: 5, y: 70, z: 5 }, heldBy: "TestBot", peer: false }]);
      return h;
    }],
    ["she did not place it", () => {
      const h = night(tps, { server: { timeOfDay: DAY } });
      bedPocketWorld(h, { floorY: 63, dir: "east" });
      setBed(h, BED, FOOT);
      return h;
    }],
  ] as const) {
    test(`a day sleep beside a pocket bed is a day use when ${why}, at ${tps} tps`, async () => {
      const h = start();
      assertDayUse(h, await oneSleep(h), why);
    });
  }

  test(`a day sleep that places the carried bed in a pocket uses it and does not take it back, at ${tps} tps`, async () => {
    const h = night(tps, { carried: { [BED]: 1 }, server: { timeOfDay: DAY } });
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    const result = await oneSleep(h);
    assert.deepEqual([result.sleep?.placedBed, result.sleep?.respawnSet], [true, true], JSON.stringify(result));
    assert.equal(result.sleep?.bedTakeBack, undefined);
    assert.equal(digStarts(h), 0);
  });

  test(`by day with no bed carried, an own bed out of reach is only named, and from beside it the next call takes it back, at ${tps} tps`, async () => {
    const h = night(tps, { cells: bedCells(BED, FOOT), server: { timeOfDay: DAY } });
    rememberOwnBed(h.bot, h.bot.blockAt(HEAD)!);
    h.bot.entity.position = new Vec3(-4.5, 64, 0.5);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const served = h.server.respawnPoint;
    const named = await sleepOnce(h, navigation);
    assert.equal(named.status, "failed", JSON.stringify(named));
    assert.match(named.status === "failed" ? named.error : "", /^\[BED_OUT_OF_REACH_BY_DAY\] .*stands at 1,64,0,/);
    assert.deepEqual(h.server.respawnPoint, served, "the respawn point is unchanged");
    assert.equal(digStarts(h), 0);
    assert.equal(h.bot.entity.position.x, -4.5, "no walk was made");
    // The next action from that answer: the model goes to the bed and calls sleep again; the own bed in reach is taken back by day.
    h.bot.entity.position = new Vec3(0.5, 64, 0.5);
    const again = await sleepOnce(h, navigation);
    assert.equal(again.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(again));
  });

  for (const [record, at] of [["no respawn record", null], ["the respawn at its head", HEAD], ["the respawn at its foot", FOOT]] as const) {
    test(`a day take-back with no free slot keeps the bed, with ${record}, and a call with a slot takes it, at ${tps} tps`, async () => {
      const slots = Object.fromEntries(Array.from({ length: 36 }, (_, index) => [index + 9, { name: "dirt", count: 64 }]));
      const h = ownPocketBed(tps, { slots });
      if (at) recordPersonalRespawn(h.bot, at);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const result = await sleepOnce(h, navigation);
      const kept = `The ${BED} at 2,64,0 stays: no free inventory slot to carry it${at ? "; it is still your respawn point" : ""}.`;
      assert.equal(result.sleep?.observation, `${sleepOutcomes.takeBack.dayTakeBack} ${kept} ${sleepOutcomes.takeBack.dayRetry}`, JSON.stringify(result));
      assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "kept_no_room", position: AT_HEAD });
      assert.equal(result.sleep?.respawnSet, false, "this call set no respawn");
      assert.equal(result.sleep?.warning, sleepOutcomes.noBedInInventory(BED, result.sleep!.bedPosition!));
      assert.equal(digStarts(h), 0);
      assert.equal(bedUses(h), 0);
      // One stack of the 36 gone: one slot free.
      setCarriedCount(h.inventory, h.bot.registry, h.bot.registry.itemsByName.dirt!.id, 35 * 64);
      assert.equal((await sleepOnce(h, navigation)).sleep?.bedTakeBack?.outcome, "taken", "the next call, as the text says");
    });
  }

  test(`a reflex during the day take-back: the resume takes it once, with no day use, at ${tps} tps`, async () => {
    const h = ownPocketBed(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const { runner, pending } = runSleep(h, navigation);
    const reflex = reflexWhen(h, runner, midDig(h));
    const output = await h.clock.settle(pending, SETTLE_MS);
    assert.equal(reflex.took, true, "the reflex took the body mid-dig");
    assertDayTaken(h, output.result as SleepResult, "resumed");
    assert.equal(bedUses(h), 0);
    assert.deepEqual(output.interruptions, ["a reflex"]);
    await h.clock.advance(60_000);
    await assertNothingLeft(navigation);
  });

  test(`a cancelled day take-back leaves the bed and its record, and the next day call takes it, at ${tps} tps`, async () => {
    const h = ownPocketBed(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const { runner, pending } = runSleep(h, navigation);
    onceWhen(h, midDig(h), () => void runner.cancelActive("model cancel"));
    const output = await h.clock.settle(pending, SETTLE_MS);
    assert.equal(output.result.status, "cancelled", JSON.stringify(output.result));
    assert.equal(takingBackBed(h.bot), false);
    assert.notEqual(ownBedAt(h.bot, HEAD, BED), null);
    await h.clock.advance(2_000);
    assertDayTaken(h, await sleepOnce(h, navigation), "the next day call");
    await h.clock.advance(60_000);
    await assertNothingLeft(navigation);
  });

  test(`a server stopped during the day take-back ends it BED_NOT_TAKEN_BACK within the stall bound, nothing left, at ${tps} tps`, async () => {
    const h = ownPocketBed(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    let stoppedAt: number | null = null;
    h.server.onPacket("block_dig", () => { stoppedAt ??= h.clock.now(); h.server.stop(); });
    const result = await sleepOnce(h, navigation);
    assert.notEqual(stoppedAt, null, "the server was stopped during the dig");
    // As the night take-back: the route retries an unconfirmed dig once, so two stall bounds.
    assert.ok(h.clock.now() - stoppedAt! <= 2 * SERVER_CLOCK_STOPPED_MS + 10_000, `answered ${h.clock.now() - stoppedAt!} ms after the stop`);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    const detail = result.sleep!.bedTakeBack!.detail!;
    const { dayTakeBack, dayRetry, failed } = sleepOutcomes.takeBack;
    assert.equal(result.sleep?.observation, `${dayTakeBack} ${failed(BED, AT_HEAD, detail)} ${dayRetry}`);
    assert.match(result.sleep!.observation, /\[BED_NOT_TAKEN_BACK\]/);
    assert.deepEqual([result.sleep?.respawnSet, result.sleep?.morning], [false, false]);
    assert.notEqual(ownBedAt(h.bot, HEAD, BED), null);
    await assertNothingLeft(navigation);
  });

  test(`next action: the night after a day take-back, sleep places the carried bed in the same pocket again, at ${tps} tps`, async () => {
    const h = ownPocketBed(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    assertDayTaken(h, await sleepOnce(h, navigation), "by day");
    h.server.setDayTime(NIGHT + 24_000);
    await h.clock.advance(0);
    const next = await sleepOnce(h, navigation);
    assert.equal(next.status, "succeeded", `from ${h.bot.entity.position}: ${JSON.stringify(next)}`);
    assert.equal(next.sleep?.placedBed, true);
    assert.equal(next.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(next.sleep));
    assert.equal(carried(h), 1);
  });

  // Spec D9: the bed in a roofed pocket, the bot elsewhere with no bed carried. The walk's budget: `sleep.test.ts` "bed walk".
  test(`next action: an own pocket bed 6 blocks off is walked to at night, slept in and taken back after the dawn wake, at ${tps} tps`, async () => {
    // Late in the night and a share above 100: the wake is the measured dawn one (contract `bed-wake-position-pocket`), not the unmeasured skip.
    const h = ownPocketBed(tps, { server: { timeOfDay: 23_300, playersSleepingPercentage: 101 } });
    h.bot.entity.position = new Vec3(-4.5, 64, 0.5);
    const result = await oneSleep(h);
    assert.deepEqual([result.status, result.sleep?.morning, result.sleep?.bedTakeBack?.outcome], ["succeeded", true, "taken"], JSON.stringify(result));
    assert.equal(carried(h), 1);
    assert.deepEqual(names(h, FOOT, HEAD), ["air", "air"]);
  });
}
