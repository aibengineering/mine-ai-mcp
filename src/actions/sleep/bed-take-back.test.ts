/** The take-back after a night slept to the morning (plan 2026-12-07-l4b-bed-take-back T2b, spec D1-D3), at 20 and 10 tps. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime, type NavigationRuntime } from "../../navigation/index.js";
import type { FakeHarness } from "../../test-support/fake-bot/index.js";
import { startOwnPlacement } from "../../world/index.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { personalRespawnObservation, retainRespawnKnowledge } from "../portal-entry/respawn-knowledge.js";
import { BED_WAKE_OCCUPIED_TICKS, pickupTimeoutMs } from "./bed-take-back.js";
import { SLEEP_DESCRIPTION, type SleepResult, sleepOutcomes } from "./contract.js";
import { ownBedAt } from "./own-beds.js";
import { executeSleep } from "./sleep.js";
import {
  AT_HEAD, BED, DAY, FOOT, HEAD, NIGHT, RATES, REGION_TEXT, SETTLE_MS, type Facing,
  assertBrokenNotTaken, assertNotBroken, assertStayed, assertTaken, bedCells, bedPocketWorld, breakBedAtWake, carried, digStarts, freeAfter,
  holdDrop, itemsLying, leftoverCheck, names, night, oneSleep, ownBedNight, region, sentToCells, setBed, sleepOnce, watchedTakeBack,
} from "./sleep-fixtures.test.js";
import { DROP_BOUND } from "./bed-take-back-fixtures.test.js";

/** Calls where nothing is taken back: the answer carries no `bedTakeBack` and the bed stands, with what each case also keeps. */
const NO_TAKE_BACK: readonly { why: string; start: (tps: number) => FakeHarness; also: (h: FakeHarness, result: SleepResult) => void }[] = [
  {
    why: "a day use of an own bed inside a region, which says it stays",
    start: (tps) => {
      const h = ownBedNight(tps, { server: { timeOfDay: DAY } });
      region(h, FOOT, HEAD);
      return h;
    },
    also: (_h, result) => {
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.equal(result.sleep?.warning, sleepOutcomes.noBedInInventory(BED, result.sleep!.bedPosition!));
    },
  },
  {
    why: "a thunderstorm sleep by day inside a region",
    start: (tps) => {
      const h = ownBedNight(tps, { server: { timeOfDay: DAY, weather: "thunder" } });
      region(h, FOOT, HEAD);
      return h;
    },
    also: (_h, result) => assert.match(result.sleep?.observation ?? "", /^Bed used by day/),
  },
  {
    why: "a hurt that wakes her at night",
    start: (tps) => {
      const h = ownBedNight(tps, { server: { playersSleepingPercentage: 101 } });
      h.bot.once("sleep", () => h.combat.hurtBot(1, null));
      return h;
    },
    also: (h, result) => {
      assert.equal(result.status, "partial", JSON.stringify(result));
      assert.match(result.sleep?.observation ?? "", /BED_WOKE_AT_NIGHT/);
      assert.notEqual(ownBedAt(h.bot, HEAD, BED), null);
    },
  },
  {
    why: "a bed another player placed",
    start: (tps) => night(tps, { cells: bedCells(BED, FOOT) }),
    also: (_h, result) => assert.equal(result.status, "succeeded", JSON.stringify(result)),
  },
];

for (const tps of RATES) {
  test(`a night slept to the morning in a bed sleep placed in a closed pocket takes it back, at ${tps} tps`, async () => {
    // The pocket is the one site a carried bed may take outside a safe zone (spec D4); the morning takes it back all the same.
    const h = night(tps, { carried: { [BED]: 1 } });
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    const result = await oneSleep(h);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.placedBed, true);
    const position = result.sleep!.bedPosition!;
    assert.equal(result.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(result.sleep));
    assert.equal(h.bot.blockAt(new Vec3(position.x, position.y, position.z))?.name, "air");
    assert.equal(carried(h), 1);
    assert.equal(ownBedAt(h.bot, position, BED), null);
    assert.equal(personalRespawnObservation(h.bot), null);
    assert.equal(result.sleep?.respawnSet, false);
  });

  test(`the answer is the morning sentence then the taken sentence, with no collect_block request, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    const result = await oneSleep(h);
    assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.taken(BED, AT_HEAD)}`);
    assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "taken", position: AT_HEAD });
    assert.equal(result.sleep?.warning, undefined);
    assert.doesNotMatch(JSON.stringify(result), /collect_block/);
    assertTaken(h, result, "the answered bed");
  });

  test(`an own bed with either half inside a region stays, naming the region, whichever half the record was made from, at ${tps} tps`, async () => {
    for (const [why, min, max] of [
      ["both halves inside", { x: -5, y: 60, z: -5 }, { x: 5, y: 70, z: 5 }],
      ["the foot inside, the head outside", { x: -5, y: 60, z: -5 }, { x: 1, y: 70, z: 5 }],
      ["the head inside, the foot outside", { x: 2, y: 60, z: -5 }, { x: 8, y: 70, z: 5 }],
    ] as const) {
      for (const recordedFrom of [HEAD, FOOT]) {
        const h = ownBedNight(tps, {}, recordedFrom);
        region(h, min, max);
        const result = await oneSleep(h);
        const label = `${why}, recorded from ${recordedFrom}`;
        assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "kept_region", position: AT_HEAD, region: REGION_TEXT }, label);
        assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.keptRegion(BED, AT_HEAD, REGION_TEXT)}`, label);
        assert.equal(result.sleep?.respawnSet, true, label);
        assertStayed(h, label);
      }
    }
  });

  test(`a region one cell short of the bed on either side does not keep it, at ${tps} tps`, async () => {
    for (const [why, min, max] of [
      ["it ends before the foot", { x: -5, y: 60, z: -5 }, { x: 0, y: 70, z: 5 }],
      ["it starts after the head", { x: 3, y: 60, z: -5 }, { x: 8, y: 70, z: 5 }],
    ] as const) {
      const h = ownBedNight(tps);
      region(h, min, max);
      assertTaken(h, await oneSleep(h), why);
    }
  });

  test(`an own bed in a dug hole with no region is taken, at ${tps} tps`, async () => {
    // The bed and the bot one block under the ground around them: stone on every side of the hole at y 64.
    const walls: Record<string, string> = {};
    for (let x = -1; x <= 3; x += 1) for (let z = -1; z <= 1; z += 1) if (z !== 0 || x === -1 || x === 3) walls[`${x},64,${z}`] = "stone";
    const h = ownBedNight(tps, { cells: walls });
    assertTaken(h, await oneSleep(h), "a night hole");
  });

  test(`nothing is taken back after a day use, a night wake or a bed that is not ours, at ${tps} tps`, async () => {
    for (const { why, start, also } of NO_TAKE_BACK) {
      const h = start(tps);
      const result = await oneSleep(h);
      also(h, result);
      assert.equal(result.sleep?.bedTakeBack, undefined, `${why}: ${JSON.stringify(result)}`);
      assertStayed(h, why);
    }
  });

  test(`the own bed still flagged occupied after the wake is taken back, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    h.bot.once("entityWake", () => {
      setBed(h, BED, FOOT, { occupied: true });
      h.server.onTick(freeAfter(h, BED_WAKE_OCCUPIED_TICKS));
    });
    assertTaken(h, await oneSleep(h), "occupied is not read");
  });

  test(`an own bed another player sleeps in at the morning stays, naming the player, at ${tps} tps`, async () => {
    const h = ownBedNight(tps, { players: { Alice: { sleeping: true } } });
    const keys = h.bot.registry.entitiesByName.player!.metadataKeys!;
    // Hand-set and unmeasured: that another player's `sleeping_pos` names the bed's head waits for a two-player contract check.
    h.bot.once("entityWake", () => {
      Reflect.set(h.bot.players.Alice!.entity.metadata, keys.indexOf("sleeping_pos"), { ...AT_HEAD });
    });
    const result = await oneSleep(h);
    assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "kept_occupied", position: AT_HEAD, detail: "Alice" }, JSON.stringify(result));
    assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.keptOccupied(BED, AT_HEAD, "Alice")}`);
    assert.equal(result.sleep?.respawnSet, true);
    assertStayed(h, "another sleeper");
  });

  test(`an own bed a spectator sleeps in at the morning is taken back, at ${tps} tps`, async () => {
    // Camera watches in spectator mode: it is no sleeper of the bed, so the bed is taken.
    // Unmeasured: the entity stays loaded with `sleeping: true` (Task 1 measured it unset). `sleeping: true` only lets the
    // fake's night skip wait for every listed player (fake-bot-sleep.ts:326-327); the spectator's sleeping pose is unverified.
    const h = ownBedNight(tps, { players: { Camera: { sleeping: true, gamemode: 3 } } });
    const keys = h.bot.registry.entitiesByName.player!.metadataKeys!;
    // Hand-set and unmeasured, as in the test above: the spectator's `sleeping_pos` names the bed's head.
    h.bot.once("entityWake", () => {
      Reflect.set(h.bot.players.Camera!.entity.metadata, keys.indexOf("sleeping_pos"), { ...AT_HEAD });
    });
    assertTaken(h, await oneSleep(h), "a spectator sleeper");
  });

  test(`a bed of another name standing in a recorded cell is never broken, at ${tps} tps`, async () => {
    const before = ownBedNight(tps);
    setBed(before, "blue_bed", FOOT);
    const sleptBlue = await oneSleep(before);
    assert.equal(sleptBlue.sleep?.bedTakeBack, undefined, JSON.stringify(sleptBlue));
    assert.deepEqual(names(before, FOOT, HEAD), ["blue_bed", "blue_bed"]);
    assert.equal(digStarts(before), 0);

    const during = ownBedNight(tps);
    during.bot.once("entityWake", () => setBed(during, "blue_bed", FOOT));
    const swapped = await oneSleep(during);
    assert.equal(swapped.sleep?.bedTakeBack?.outcome, "gone", JSON.stringify(swapped));
    assert.equal(swapped.sleep?.warning, undefined, "the red bed the answer names does not stay");
    assert.deepEqual(names(during, FOOT, HEAD), ["blue_bed", "blue_bed"]);
    assert.equal(digStarts(during), 0);
  });

  test(`a same-colour bed sharing one cell with a recorded bed is never broken, at ${tps} tps`, async () => {
    for (const [why, foot, facing] of [
      ["its foot on the record's head", HEAD, "east"],
      ["its head on the record's foot", FOOT.offset(0, 0, 1), "north"],
    ] as const) {
      const h = ownBedNight(tps);
      for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
      setBed(h, BED, foot, { facing: facing as Facing });
      const result = await oneSleep(h);
      assert.equal(result.status, "succeeded", `${why}: ${JSON.stringify(result)}`);
      assert.equal(result.sleep?.bedTakeBack, undefined, why);
      assert.equal(digStarts(h), 0, why);
    }
  });

  test(`a full inventory keeps the bed: no dig, nothing dropped, at ${tps} tps`, async () => {
    const slots = Object.fromEntries(Array.from({ length: 36 }, (_, index) => [index + 9, { name: "dirt", count: 64 }]));
    const h = ownBedNight(tps, { slots });
    const result = await oneSleep(h);
    assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "kept_no_room", position: AT_HEAD }, JSON.stringify(result));
    assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.keptNoRoom(BED, AT_HEAD)}`);
    assert.equal(result.sleep?.respawnSet, true);
    assert.equal(itemsLying(h).length, 0);
    assertStayed(h, "no room");
  });

  test(`an own bed broken before the morning, in a region or not, answers gone and forgets it, with no stays warning, at ${tps} tps`, async () => {
    for (const inRegion of [false, true]) {
      const h = ownBedNight(tps);
      if (inRegion) region(h, { x: -5, y: 60, z: -5 }, { x: 5, y: 70, z: 5 });
      breakBedAtWake(h);
      const result = await oneSleep(h);
      const label = `in a region: ${inRegion}`;
      assert.deepEqual(result.sleep?.bedTakeBack, { outcome: "gone", position: AT_HEAD }, `${label}: ${JSON.stringify(result)}`);
      assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.gone(BED, AT_HEAD)}`, label);
      assert.equal(result.sleep?.respawnSet, false, label);
      assert.equal(result.sleep?.warning, undefined, label);
      assert.equal(ownBedAt(h.bot, HEAD, BED), null, label);
      assert.equal(personalRespawnObservation(h.bot), null, label);
      assert.equal(digStarts(h), 0, label);
    }
  });

  test(`a night wake warns that the bed stays only while it stands, at ${tps} tps`, async () => {
    for (const broken of [true, false]) {
      const h = ownBedNight(tps, { server: { playersSleepingPercentage: 101 } });
      h.bot.once("sleep", () => h.combat.hurtBot(1, null));
      if (broken) breakBedAtWake(h);
      const result = await oneSleep(h);
      assert.match(result.sleep?.observation ?? "", /BED_WOKE_AT_NIGHT/, JSON.stringify(result));
      assert.equal(result.sleep?.warning, broken ? undefined : sleepOutcomes.noBedInInventory(BED, result.sleep!.bedPosition!), `broken ${broken}`);
    }
  });
}

test("the pickup walk's timeout is the bed walk's rate over the distance, never under 5 000 ms", () => {
  assert.equal(pickupTimeoutMs(1), 5_000);
  assert.equal(pickupTimeoutMs(10), 7_250);
});


for (const tps of RATES) {
  test(`a dig refused before the break says the bed stays and keeps the record and the respawn, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using native = createNavigationRuntime(h.bot);
    // Both ways the collect can break a block: in place, and on the way of a route.
    const refuse = async () => { throw new Error("planted dig refusal"); };
    const navigation: NavigationRuntime = { ...native, breakBlockInPlace: refuse, navigate: refuse };
    const result = await sleepOnce(h, navigation);
    // Beside the bed no walk back is asked: the detail is the dig's.
    assertNotBroken(h, result, /^(?!could not walk back).*planted dig refusal/, "refused dig");
    assert.deepEqual(names(h, FOOT, HEAD), [BED, BED]);
  });

  test(`a drop that appears late within the bound is picked up, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    const drop = holdDrop(h);
    let ticks = 0;
    h.server.onTick(() => { if (drop.held() && (ticks += 1) === DROP_BOUND - 20) drop.put(); });
    assertTaken(h, await oneSleep(h), "a late drop");
  });

  test(`a drop that never appears fails at the bound from the break and not a tick before, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    holdDrop(h);
    const watched = watchedTakeBack(h, navigation);
    // The client hears the age of the tick before the bound and of the bound itself, off the packets' 20-tick cadence.
    h.server.onTick(() => {
      const brokenAt = watched.seen.state?.brokenAtAge;
      if (brokenAt == null) return;
      const left = brokenAt + DROP_BOUND - h.server.gameTime;
      if (left === 1 || left === 0) h.server.resendTime();
    });
    let answeredAge: number | null = null;
    const execution = executeSleep(h.bot, navigation, {}, undefined, startOwnPlacement(), watched.operations)
      .then((result) => { answeredAge = h.bot.time.age; return result; });
    const result = await h.clock.settle(execution, SETTLE_MS);
    assertBrokenNotTaken(h, result, new RegExp(`never appeared within ${DROP_BOUND} server ticks`), "no drop");
    assert.ok(result.sleep?.observation?.endsWith("The dropped bed may still lie at that place."), result.sleep?.observation ?? "no observation");
    assert.equal(answeredAge, watched.seen.state!.brokenAtAge! + DROP_BOUND);
  });

  test(`a bed item already lying by the bed is not taken for the drop, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    h.entities.spawn({ name: "item", position: new Vec3(4.5, 64, 0.5), item: { name: BED, count: 1 }, pickupDelayTicks: 1_000_000 });
    h.bot.once("entityWake", () => void holdDrop(h));
    assertBrokenNotTaken(h, await oneSleep(h), /never appeared/, "only the old item lies");
    assert.equal(itemsLying(h).length, 1, "the old item still lies");
  });

  for (const phase of ["dig", "drop wait", "pickup walk"] as const) {
    test(`a server stopped during the ${phase} ends the take-back once, within the stall bound, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      const assertNothingLeft = leftoverCheck(h);
      await using native = createNavigationRuntime(h.bot);
      let stoppedAt: number | null = null;
      const stop = () => { stoppedAt ??= h.clock.now(); h.server.stop(); };
      let navigation: NavigationRuntime = native;
      if (phase === "dig") h.server.onPacket("block_dig", () => stop());
      else {
        const drop = holdDrop(h);
        let ticks = 0;
        h.server.onTick(() => {
          if (!drop.held() || (ticks += 1) !== 5) return;
          if (phase === "drop wait") stop();
          else drop.put(new Vec3(5.5, 64, 0.5));
        });
        if (phase === "pickup walk") navigation = { ...native, navigate: (options) => { if (ticks >= 5) stop(); return native.navigate(options); } };
      }
      const result = await sleepOnce(h, navigation);
      assert.notEqual(stoppedAt, null, "the server was stopped in that phase");
      // The route retries a dig the server never confirmed once, so the dig phase spends two stall bounds (40 000 ms at 20 and 10 tps).
      const stalls = phase === "dig" ? 2 : 1;
      assert.ok(h.clock.now() - stoppedAt! <= stalls * SERVER_CLOCK_STOPPED_MS + 10_000, `answered ${h.clock.now() - stoppedAt!} ms after the stop: ${JSON.stringify(result.sleep?.bedTakeBack)}`);
      if (phase === "dig") assertNotBroken(h, result, /Server confirmation deadline elapsed/, "stopped before the break was seen");
      else assertBrokenNotTaken(h, result, phase === "drop wait" ? /server clock stopped before the dropped red_bed/ : /pickup of the dropped red_bed ended/, `stopped during the ${phase}`);
      await assertNothingLeft(native);
    });
  }

  test(`a cancel during the drop wait rejects with its reason and leaves no listener or timer, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const controller = new AbortController();
    holdDrop(h);
    const watched = watchedTakeBack(h, navigation);
    let abortedAt = Number.NaN;
    // The break is recorded as the drop wait starts: a cancel from then on lands in that wait.
    h.server.onTick(() => {
      if (watched.seen.state?.brokenAtAge == null || controller.signal.aborted) return;
      abortedAt = h.clock.now();
      controller.abort(new Error("cancel the take-back"));
    });
    let rejectedAt = Number.NaN;
    const execution = executeSleep(h.bot, navigation, {}, controller.signal, startOwnPlacement(), watched.operations)
      .finally(() => { rejectedAt = h.clock.now(); });
    await h.clock.settle(assert.rejects(execution, /cancel the take-back/), SETTLE_MS);
    // At once: the drop bound is over 2 000 ms of server time at either rate.
    assert.ok(rejectedAt - abortedAt <= 1_000, `rejected ${rejectedAt - abortedAt} ms after the cancel`);
    // A cancelled call has no resume: the broken bed is already neither ours nor the respawn.
    assert.equal(ownBedAt(h.bot, HEAD, BED), null);
    assert.equal(personalRespawnObservation(h.bot), null);
    await assertNothingLeft(navigation);
  });

  test(`a take-back that ends by completing leaves no listener or timer, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    assertTaken(h, await sleepOnce(h, navigation), "completion");    await assertNothingLeft(navigation);
  });

  test(`a failure thrown after the break still carries the bed and never says it stays, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using native = createNavigationRuntime(h.bot);
    // Either way of breaking runs for real, then fails once the head is air.
    const failAfter = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      const done = await run(...args);
      if (h.bot.blockAt(HEAD)?.name === "air") throw new Error("planted failure after the break");
      return done;
    };
    let thrown = false;
    const once = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => (...args: A): Promise<R> =>
      thrown ? run(...args) : failAfter(run)(...args).catch((error: unknown) => { thrown = true; throw error; });
    const navigation: NavigationRuntime = { ...native, navigate: once(native.navigate), breakBlockInPlace: once(native.breakBlockInPlace) };
    assertTaken(h, await sleepOnce(h, navigation), "thrown after the break");
    assert.equal(thrown, true, "the failure was planted");
  });

  test(`a new bed item farther than the drop search is not taken for the drop, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const drop = holdDrop(h);
    const watched = watchedTakeBack(h, navigation);
    let put = false;
    // After the break is recorded, so the dig's collect (which targets lying beds too) has ended.
    h.server.onTick(() => {
      if (put || watched.seen.state?.brokenAtAge == null) return;
      put = true;
      drop.put(new Vec3(7, 64, 0.5));
    });
    const result = await h.clock.settle(executeSleep(h.bot, navigation, {}, undefined, startOwnPlacement(), watched.operations), SETTLE_MS);
    assertBrokenNotTaken(h, result, /never appeared/, "an item 5 blocks from the head");
    assert.equal(itemsLying(h).length, 1);
  });

  test(`a bot far from its bed that cannot walk back leaves it without a dig, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    h.bot.once("entityWake", () => { h.bot.entity.position = new Vec3(14.5, 64, 0.5); });
    using _timers = h.clock.install();
    await using native = createNavigationRuntime(h.bot);
    const navigation: NavigationRuntime = { ...native, navigate: async () => { throw new Error("planted route refusal"); } };
    assertNotBroken(h, await sleepOnce(h, navigation), /^could not walk back to the bed: planted route refusal/, "no way back");
    assert.equal(digStarts(h), 0);
  });

  test(`the next night after a take-back, sleep places the carried bed again and sleeps, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    assertTaken(h, await sleepOnce(h, navigation), "the first night");
    // The own bed is gone; the next night's carried bed may go only into a closed pocket (spec D2), built where the bot now stands.
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    h.server.setDayTime(24_000 + NIGHT);
    const next = await sleepOnce(h, navigation);
    assert.equal(next.status, "succeeded", JSON.stringify(next));
    assert.equal(next.sleep?.placedBed, true);
    assert.equal(next.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(next.sleep));
    assert.equal(carried(h), 1);
  });

  test(`the next night after a bed broken and not picked up, sleep places another carried bed, at ${tps} tps`, async () => {
    const h = ownBedNight(tps, { carried: { blue_bed: 1 } });
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    holdDrop(h);
    assertBrokenNotTaken(h, await sleepOnce(h, navigation), /never appeared/, "the first night");
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    h.server.setDayTime(24_000 + NIGHT);
    const next = await sleepOnce(h, navigation);
    assert.equal(next.status, "succeeded", JSON.stringify(next));
    assert.equal(next.sleep?.placedBed, true);
    assert.equal(next.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(next.sleep));
    assert.equal(carried(h, "blue_bed"), 1);
  });
}

/**
 * The respawn bed is taken back, then a bed stands in its cells again by day. The server kept its spawn there, so a day use
 * of it answers `no_sleep` alone (contract check `bed-break`, the second day use, real 1.21.4 at 20 and 10 tps).
 */
async function bedBackInTakenCells(h: FakeHarness, navigation: NavigationRuntime): Promise<void> {
  assertTaken(h, await sleepOnce(h, navigation), "the night before");
  setBed(h, BED, FOOT);
}

for (const tps of RATES) {
  test(`a day use of a bed placed again where the respawn bed was taken back succeeds and records it, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    await bedBackInTakenCells(h, navigation);
    const result = await sleepOnce(h, navigation);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.observation, sleepOutcomes.respawnAlready(result.sleep!.timeOfDay));
    assert.equal(result.sleep?.respawnSet, true);
    assert.deepEqual(personalRespawnObservation(h.bot)?.position, result.sleep?.bedPosition);
  });

  for (const [why, forget] of [
    ["another bed became the respawn", async (h: FakeHarness, navigation: NavigationRuntime) => {
      // The bot stands beside the other bed, out of reach of the old cells.
      setBed(h, "blue_bed", new Vec3(1, 64, 6));
      h.bot.entity.position = new Vec3(0.5, 64, 6.5);
      const other = await sleepOnce(h, navigation);
      assert.equal(other.sleep?.observation, sleepOutcomes.daytimeRespawnSet(other.sleep!.timeOfDay), JSON.stringify(other));
      h.bot.entity.position = new Vec3(0.5, 64, 0.5);
    }],
    ["the server reset the spawn", async (h: FakeHarness) => void h.bot.emit("spawnReset")],
    ["the runtime let go of the bot", async (h: FakeHarness) => retainRespawnKnowledge(h.bot)()],
  ] as const) {
    test(`after ${why}, no_sleep alone at the taken bed's cells is rejected, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      assertTaken(h, await sleepOnce(h, navigation), "the night before");
      const serverSpawn = h.server.respawnPoint!;
      await forget(h, navigation);
      h.server.setRespawnPoint(serverSpawn);
      setBed(h, BED, FOOT);
      const result = await sleepOnce(h, navigation);
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.match(result.sleep?.observation ?? "", /BED_RESPAWN_REJECTED/);
    });
  }
}

for (const tps of RATES) {
  test(`landed-sent: a bed of another colour, or turned the other way round, is not the request's bed, at ${tps} tps`, async () => {
    for (const [why, name, cells] of [
      ["another colour", "blue_bed", bedCells("blue_bed", FOOT)],
      ["turned", BED, bedCells(BED, HEAD, { facing: "west" })],
    ] as const) {
      const h = night(tps, { cells });
      const result = await oneSleep(h, sentToCells(h));
      assert.equal(result.status, "succeeded", `${why}: ${JSON.stringify(result)}`);
      assert.equal(result.sleep?.placedBed, false, why);
      assert.equal(result.sleep?.bedTakeBack, undefined, why);
      assert.equal(ownBedAt(h.bot, HEAD, name), null, why);
    }
  });

  test(`landed-sent: with the bed still carried the bed there is slept in but not remembered, at ${tps} tps`, async () => {
    const h = night(tps, { cells: bedCells(BED, FOOT), carried: { [BED]: 1 } });
    const result = await oneSleep(h, sentToCells(h));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.placedBed, true, "used as before");
    assert.equal(result.sleep?.bedTakeBack, undefined);
    assert.equal(ownBedAt(h.bot, HEAD, BED), null);
    assertStayed(h, "not proven ours");
  });
}

test("the sleep description says a bed outside every protected region is taken back by day too, not that it stays", () => {
  assert.match(SLEEP_DESCRIPTION, /after a night slept to the morning, or when a later sleep call by day would use it \(it is then taken back, not used\)/);
  assert.match(SLEEP_DESCRIPTION, /A bed inside a protected region stays\./);
  assert.doesNotMatch(SLEEP_DESCRIPTION, /by day, or inside a protected region, the bed stays/);
});
