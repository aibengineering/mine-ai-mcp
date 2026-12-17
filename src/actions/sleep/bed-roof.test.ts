/**
 * The roof a walk back opened over an own pocket bed is closed before the night is slept
 * (plan 2026-12-07-l4b-shelter-bed-3 T15b, spec 2026-12-07-l4b-shelter-bed D9), at 20 and 10 tps.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import type { FakeBotOptions, FakeHarness } from "../../test-support/fake-bot/index.js";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { sleepOutcomes, sleepResultSchema, type SleepResult } from "./contract.js";
import { rememberOwnBed } from "./own-beds.js";
import { createSleepAction } from "./sleep.js";
import {
  BED, FOOT, HEAD, RATES, SETTLE_MS,
  assertStayed, assertTaken, bedPocketWorld, carried, night, oneSleep, region, setBed, sleepOnce,
} from "./sleep-fixtures.test.js";

/** The cell over her head, two over her feet: the one a walk back down into the shaft leaves open. */
const ROOF = new Vec3(0, 66, 0);
/** The wall beside her feet, opposite the bed. */
const SIDE = new Vec3(-1, 64, 0);
/** What the answer says of the one dirt placed in `ROOF`. */
const SAID = "Before the night, 1 dirt from your inventory was placed at 0,66,0 to close the roof over your pocket bed.";
const times = (text: string, part: string) => text.split(part).length - 1;
/** The event a placement into the roof cell listens for (Mineflayer `place_block.js`). */
const ROOF_UPDATE = `blockUpdate:${ROOF}`;

/**
 * A bedrock shell around the pocket. The fake's flat world has no edge and the route search's time limits do not run on
 * the mocked clock, so a search with no way up ends only when every reachable cell is searched.
 */
function encloseInBedrock(h: FakeHarness): void {
  for (let x = -3; x <= 5; x += 1) {
    for (let z = -3; z <= 3; z += 1) {
      for (let y = 62; y <= 69; y += 1) {
        if (x === -3 || x === 5 || z === -3 || z === 3 || y === 62 || y === 69) h.world.setCell(new Vec3(x, y, z), "bedrock");
      }
    }
  }
}

/** A red bed in a closed pocket at night, hers unless `own` is false; she stands in the shaft and `open` cells are air. */
function openPocket(tps: number, options: FakeBotOptions = {}, open: readonly Vec3[] = [ROOF], own = true): FakeHarness {
  const h = night(tps, options);
  bedPocketWorld(h, { floorY: 63, dir: "east" });
  setBed(h, BED, FOOT);
  if (own) rememberOwnBed(h.bot, h.bot.blockAt(HEAD)!);
  for (const cell of open) h.world.setCell(cell, "air");
  return h;
}

/** Calls that place no roof block, each carrying one `block` (dirt) under `open` cells (the roof). */
const NOTHING_PLACED: readonly {
  why: string;
  open?: readonly Vec3[];
  block?: string;
  own?: boolean;
  region?: readonly [{ x: number; y: number; z: number }, { x: number; y: number; z: number }];
  also?: (h: FakeHarness, result: SleepResult) => void;
}[] = [
  { why: "only sand is carried, no building block", block: "sand", also: (h, result) => assertTaken(h, result, "only sand") },
  { why: "her own region holds the bed", region: [{ x: -5, y: 60, z: -5 }, { x: 5, y: 70, z: 5 }], also: (h) => assertStayed(h, "own region") },
  { why: "a region holds only the foot", region: [{ x: 1, y: 60, z: -5 }, { x: 1, y: 70, z: 5 }] },
  { why: "a region holds only the head", region: [{ x: 2, y: 60, z: -5 }, { x: 2, y: 70, z: 5 }] },
  { why: "she has no record of placing the bed", own: false },
  { why: "the roof and one side wall are open", open: [ROOF, SIDE] },
  { why: "one side wall is open and the roof closed", open: [SIDE] },
];

/** The block over her head at the `sleep` event, once the server has her in bed. */
function roofAtSleep(h: FakeHarness): { name: string | null } {
  const seen: { name: string | null } = { name: null };
  h.bot.once("sleep", () => { seen.name = h.bot.blockAt(ROOF)!.name; });
  return seen;
}

/** The place packets aimed at the roof: against a neighbour's face, so the packet's cell plus its face is the roof. */
function roofPlacements(h: FakeHarness): number {
  const faces = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)];
  return h.server.packets.filter((packet) => {
    if (packet.name !== "block_place") return false;
    const { location, direction } = packet.data as { location: { x: number; y: number; z: number }; direction: number };
    return new Vec3(location.x, location.y, location.z).plus(faces[direction]!).equals(ROOF);
  }).length;
}

for (const tps of RATES) {
  test(`an own pocket bed under an open roof, one dirt carried: the roof is dirt before she sleeps, at ${tps} tps`, async () => {
    const h = openPocket(tps, { carried: { dirt: 1 } });
    const atSleep = roofAtSleep(h);
    // Broken again in the night: the block is still named, it left the inventory.
    h.bot.once("sleep", () => { h.world.setCell(ROOF, "air"); });
    const result = await oneSleep(h);
    assert.equal(h.bot.blockAt(ROOF)?.name, "air");
    assert.equal(atSleep.name, "dirt", JSON.stringify(result));
    assert.equal(result.sleep?.morning, true, JSON.stringify(result));
    assertTaken(h, result, "closed roof");
    assert.equal(carried(h, "dirt"), 0);
    assert.deepEqual(result.sleep?.roofClosed, { x: 0, y: 66, z: 0, item: "dirt" });
    assert.ok(result.sleep?.observation.endsWith(` ${SAID}`), result.sleep?.observation);
    sleepResultSchema.parse(result);
  });

  test(`a hostile near the bed after the roof close: the failed answer still names the block, at ${tps} tps`, async () => {
    const h = openPocket(tps, { carried: { dirt: 1 }, entities: { 17: { name: "zombie", position: new Vec3(5.5, 64, 0.5) } } });
    const result = await oneSleep(h);
    assert.equal(result.status, "failed", JSON.stringify(result));
    const error = result.status === "failed" ? result.error : "";
    assert.match(error, /^\[BED_HOSTILES_NEARBY\]/);
    assert.deepEqual(result.sleep?.roofClosed, { x: 0, y: 66, z: 0, item: "dirt" });
    assert.ok(error.endsWith(` ${SAID}`), error);
    assert.ok(result.sleep?.observation.endsWith(` ${SAID}`), result.sleep?.observation);
    sleepResultSchema.parse(result);
  });

  test(`a second close that places nothing keeps the first block named, at ${tps} tps`, async () => {
    const h = openPocket(tps, { carried: { dirt: 2 } });
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const runner = new ActionRunner({ clock: h.clock });
    h.bot.once("sleep", () => {
      runner.claim("hostile_reflex", "a reflex", async () => {
        await h.bot.wake();
        // The server's answer to the wake: the resumed attempt finds her out of bed.
        await h.clock.sleep(1_000);
        h.world.setCell(ROOF, "air");
        h.entities.spawn({ name: "zombie", position: new Vec3(0.5, 66, 0.5) });
        return { value: null, continuation: { kind: "resume" as const } };
      });
    });
    const output = await h.clock.settle(runner.run(createSleepAction(h.bot, navigation), {}), SETTLE_MS);
    const result = output.result as SleepResult;
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(carried(h, "dirt"), 1);
    assert.deepEqual(result.sleep?.roofClosed, { x: 0, y: 66, z: 0, item: "dirt" }, JSON.stringify(result));
  });

  test(`a reflex taking the body during the take-back after a closed roof: the resumed answer says it once, at ${tps} tps`, async () => {
    const h = openPocket(tps, { carried: { dirt: 1 } });
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const runner = new ActionRunner({ clock: h.clock });
    const claimed = h.server.onPacket("block_dig", () => {
      claimed();
      runner.claim("hostile_reflex", "a reflex", async () => {
        await h.clock.sleep(1_000);
        return { value: null, continuation: { kind: "resume" as const } };
      });
    });
    const output = await h.clock.settle(runner.run(createSleepAction(h.bot, navigation), {}), SETTLE_MS);
    const result = output.result as SleepResult;
    assert.deepEqual(output.interruptions, ["a reflex"]);
    assertTaken(h, result, "resumed take-back");
    assert.deepEqual(result.sleep?.roofClosed, { x: 0, y: 66, z: 0, item: "dirt" });
    assert.equal(times(result.sleep!.observation, SAID), 1, result.sleep!.observation);
  });

  for (const row of NOTHING_PLACED) {
    test(`nothing is placed when ${row.why}, at ${tps} tps`, async () => {
      const { open = [ROOF], block = "dirt" } = row;
      const h = openPocket(tps, { carried: { [block]: 1 } }, open, row.own);
      if (row.region) region(h, ...row.region);
      const result = await oneSleep(h);
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.equal(roofPlacements(h), 0);
      assert.deepEqual(open.map((cell) => h.bot.blockAt(cell)?.name), open.map(() => "air"));
      assert.equal(carried(h, block), 1);
      assert.equal(result.sleep?.roofClosed, undefined);
      row.also?.(h, result);
    });
  }

  test(`the use through the wall from outside places no dirt, at ${tps} tps`, async () => {
    // The surface walk of bed-take-back-day.test.ts: she is walked to within reach and is not beside a half.
    const h = openPocket(tps, { carried: { dirt: 1 } }, []);
    h.bot.entity.position = new Vec3(-4.5, 64, 0.5);
    const atSleep = { carriedDirt: -1 };
    let clickedFrom = new Vec3(0, 0, 0);
    h.server.onPacket("block_place", () => { clickedFrom = h.bot.entity.position.floored(); });
    h.bot.once("sleep", () => { atSleep.carriedDirt = carried(h, "dirt"); });
    const result = await oneSleep(h);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    // The pocket's inside is the line x 0..2 at z 0, y 64.
    assert.ok(clickedFrom.z !== 0 || clickedFrom.x < 0, `clicked from outside the pocket, ${clickedFrom}`);
    assert.equal(atSleep.carriedDirt, 1, "the one dirt is still carried at the click");
  });

  test(`cancel while the roof placement waits: cancelled, nothing left, at ${tps} tps`, async () => {
    const h = openPocket(tps, { carried: { dirt: 1 } });
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    await using navigation = createNavigationRuntime(h.bot);
    const runner = new ActionRunner({ clock: h.clock });
    let cancelledAt = Number.NaN;
    h.server.onPacket("block_place", () => {
      h.server.stop();
      cancelledAt = h.clock.now();
      void runner.cancelActive("model cancel");
    });
    const output = await h.clock.settle(runner.run(createSleepAction(h.bot, navigation), {}), SETTLE_MS);
    assert.equal(output.result.status, "cancelled", JSON.stringify(output.result));
    // At once: the placement's own stall bound has not passed.
    assert.ok(h.clock.now() - cancelledAt < SERVER_CLOCK_STOPPED_MS, `cancelled ${h.clock.now() - cancelledAt} ms after the packet`);
    assert.equal(roofPlacements(h), 1, "that packet was the roof's");
    await h.clock.settle(navigation.close(), 5_000);
    // Past the placement's own deadlines: its block update wait and the stall bound.
    await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
    assert.equal(h.clock.pendingGlobalTimers(), 0, "no timer left");
    for (const event of ["time", "physicsTick", "message", "death", "wake", "sleep", ROOF_UPDATE]) assert.equal(added(event), 0, event);
    assert.equal(h.bot.controlState.sneak, false, "the placement let sneak go");
  });

  for (const ends of ["is resumed", "is cancelled while the reflex holds the body"] as const) {
    test(`a reflex taking the body while the roof placement waits: the sleep ${ends}, at ${tps} tps`, async () => {
      const h = openPocket(tps, { carried: { dirt: 2 } });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const runner = new ActionRunner({ clock: h.clock });
      const atSleep = roofAtSleep(h);
      // Broken again in the night: only the resumed attempt's own look, before the click, can have seen it land.
      h.bot.once("sleep", () => { h.world.setCell(ROOF, "air"); });
      const reflex = { aborted: false, gaveBack: false };
      const claimed = h.server.onPacket("block_place", () => {
        claimed();
        runner.claim("hostile_reflex", "a reflex", async (signal) => {
          if (ends !== "is resumed") void runner.cancelRequest(runner.request()!.id, "model cancel");
          await h.clock.sleep(1_000);
          Object.assign(reflex, { aborted: signal.aborted, gaveBack: true });
          return { value: null, continuation: { kind: "resume" as const } };
        });
      });
      const output = await h.clock.settle(runner.run(createSleepAction(h.bot, navigation), {}), SETTLE_MS);
      await h.clock.advance(2_000);
      assert.deepEqual(reflex, { aborted: false, gaveBack: true }, "the reflex is left untouched");
      assert.equal(roofPlacements(h), 1, "one placement, never a second");
      assert.equal(carried(h, "dirt"), 1);
      if (ends === "is resumed") {
        assert.deepEqual(output.interruptions, ["a reflex"]);
        assert.equal(atSleep.name, "dirt");
        assertTaken(h, output.result as SleepResult, "resumed");
        const { sleep } = output.result as SleepResult;
        assert.deepEqual(sleep?.roofClosed, { x: 0, y: 66, z: 0, item: "dirt" });
        assert.equal(times(sleep!.observation, SAID), 1, sleep!.observation);
      } else {
        assert.equal(output.result.status, "cancelled", JSON.stringify(output.result));
        assert.equal(atSleep.name, null, "no sleep after the cancel");
      }
    });
  }

  test(`the bed gone while a reflex holds the body: the resumed refusal still names the block, at ${tps} tps`, async () => {
    const h = openPocket(tps, { carried: { dirt: 1 } });
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const runner = new ActionRunner({ clock: h.clock });
    const claimed = h.server.onPacket("block_place", () => {
      claimed();
      runner.claim("hostile_reflex", "a reflex", async () => {
        await h.clock.sleep(1_000);
        for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
        return { value: null, continuation: { kind: "resume" as const } };
      });
    });
    const output = await h.clock.settle(runner.run(createSleepAction(h.bot, navigation), {}), SETTLE_MS);
    const result = output.result as SleepResult;
    assert.equal(result.status, "failed", JSON.stringify(result));
    // No bed: no attempt looks at the roof again before the answer, and the answer carries no evidence.
    assert.equal(result.sleep, undefined);
    assert.equal(result.status === "failed" ? result.error : "", `${sleepOutcomes.noBedFound} ${SAID}`);
  });

  /** What shows after a place packet the server never answered: only the block and the lowered count together are proof. */
  const HALF_PROOFS = [
    { why: "another's dirt stands there and ours is still carried", show: (h: FakeHarness) => h.world.setCell(ROOF, "dirt") },
    { why: "ours left the inventory and the cell is empty", show: (h: FakeHarness) => h.inventory.updateSlot(h.bot.inventory.items()[0]!.slot, null as never) },
  ];
  for (const half of HALF_PROOFS) {
    test(`no block is named when ${half.why}, at ${tps} tps`, async () => {
      const h = openPocket(tps, { carried: { dirt: 1 } });
      // The first one only: the bed click sends a block_place too.
      const first = h.server.onPacket("block_place", () => { first(); h.server.stop(); half.show(h); });
      const result = await oneSleep(h);
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.equal(result.sleep?.roofClosed, undefined, JSON.stringify(result));
    });
  }

  test(`no preferred scaffold, planks carried: the roof is closed with them, at ${tps} tps`, async () => {
    const h = openPocket(tps, { carried: { oak_planks: 1 } });
    const atSleep = roofAtSleep(h);
    const result = await oneSleep(h);
    assert.equal(atSleep.name, "oak_planks", JSON.stringify(result));
    assert.equal(result.sleep?.roofClosed?.item, "oak_planks", JSON.stringify(result));
  });

  test(`a server stopped at the roof's place packet ends the sleep BED_SLEEP_REJECTED within the stall bound, at ${tps} tps`, async () => {
    const h = openPocket(tps, { carried: { dirt: 1 } });
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    await using navigation = createNavigationRuntime(h.bot);
    let stoppedAt: number | null = null;
    h.server.onPacket("block_place", () => { stoppedAt ??= h.clock.now(); h.server.stop(); });
    const result = await sleepOnce(h, navigation);
    assert.notEqual(stoppedAt, null, "the server was stopped at a place packet");
    assert.equal(roofPlacements(h), 1, "that packet was the roof's");
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(result.error ?? "", /\[BED_SLEEP_REJECTED\]/);
    // The block never landed: nothing is named.
    assert.equal(result.sleep?.roofClosed, undefined, JSON.stringify(result));
    assert.ok(h.clock.now() - stoppedAt! <= SERVER_CLOCK_STOPPED_MS + 10_000, `answered ${h.clock.now() - stoppedAt!} ms after the stop`);
    await h.clock.settle(navigation.close(), 5_000);
    await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
    assert.equal(h.clock.pendingGlobalTimers(), 0, "no timer left");
    for (const event of ["time", "physicsTick", "message", "death", "wake", ROOF_UPDATE]) assert.equal(added(event), 0, event);
    // Mineflayer's own, not ours: `bed.js` `waitUntilSleep` keeps its `sleep` listener when its 3 s timeout rejects.
    assert.equal(added("sleep"), 1, "sleep");
    assert.equal(h.bot.controlState.sneak, false);
  });

  test(`next action: from the closed pocket with the dirt spent and no tool, a navigate above ends, at ${tps} tps`, async () => {
    const h = openPocket(tps, { carried: { dirt: 1 } });
    encloseInBedrock(h);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const atSleep = roofAtSleep(h);
    assert.equal((await sleepOnce(h, navigation)).sleep?.bedTakeBack?.outcome, "taken");
    assert.equal(atSleep.name, "dirt");
    assert.equal(h.bot.blockAt(ROOF)?.name, "dirt", "she is out of bed in a closed hole");
    const runner = new ActionRunner({ clock: h.clock });
    // What may not happen is a walk that never ends: with nothing to climb with, the answer is a navigation failure.
    const next = await h.clock.settle(runner.run(createNavigateAction(h.bot, navigation), { x: 0, y: 67, z: 0, range: 0.5 }), SETTLE_MS);
    assert.equal(next.result.status, "failed", JSON.stringify(next.result));
    assert.match(String((next.result as { error?: string }).error), /\[NAVIGATION_STOPPED\]/);
  });
}
