/** The day use of a bed and its answers: respawn confirmed, refused, repeated, cancelled. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { respawnPoint } from "../../runtime/respawn-point.js";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForWorldAge } from "../../world/world-age.js";
import { executeRawAction } from "../raw-action/raw-action.js";
import type { FakeHarness } from "../../test-support/fake-bot/index.js";
import { sleepOutcomes } from "./contract.js";
import { beginSleep, executeSleep } from "./sleep.js";
import { DAY, bedCells, fakeNavigation, setBed, sleeper } from "./sleep-fixtures.test.js";
import { blockUses } from "./sleep-placing-fixtures.test.js";

for (const ticksPerSecond of [20, 10]) {
  for (const exit of ["confirmed", "silent", "refused", "cancelled", "stopped", "late", "repeated"] as const) {
    test(`day bed ${exit} waits for the server and cleans up at ${ticksPerSecond} tps`, async () => {
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, lagMs: exit === "late" ? 45 * 1_000 / ticksPerSecond : 300,
        cells: { ...bedCells("white_bed", new Vec3(1, 64, 0)), ...(exit === "refused" ? { "1,65,0": "stone", "2,65,0": "stone" } : {}) },
        ...(exit === "silent" ? { overrides: { activateBlock: async () => undefined } } : {}),
      });
      using _timers = h.clock.install();
      h.bot.spawnPoint = new Vec3(40, 64, 40);
      assert.equal(respawnPoint(h.bot)?.kind, "world_spawn");
      if (exit === "repeated") await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);
      const serverRespawn = h.server.respawnPoint;
      const added = listenersAddedSince(h.bot);
      const controller = new AbortController();
      const globalTimers = h.clock.pendingGlobalTimers();
      const age = h.bot.time.age;
      let answered = false;
      const execution = executeSleep(h.bot, fakeNavigation, {}, controller.signal).then(result => { answered = true; return result; });
      await h.clock.settle(waitForWorldAge(h.bot, 40, {
        wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS, until: () => blockUses(h) > 0 || exit === "silent",
      }), 1_000);
      assert.equal(answered, false, "activateBlock returning does not confirm a respawn");
      if (exit === "cancelled") controller.abort(new Error("cancel day bed wait"));
      if (exit === "stopped") h.server.stop();
      if (exit === "cancelled") await h.clock.settle(assert.rejects(execution, /cancel day bed wait/), 1_000);
      else {
        const result = await h.clock.settle(execution, SERVER_CLOCK_STOPPED_MS + 1_000);
        assert.equal(result.sleep?.respawnSet, exit === "confirmed" || exit === "repeated");
        if (exit === "repeated") {
          // The server sends `set_spawn` only when the spawn changes; the repeated use answers `no_sleep` alone (contract `bed-day-respawn`).
          assert.equal(result.status, "succeeded", JSON.stringify(result));
          assert.match(result.sleep?.observation ?? "", /already/i);
          assert.doesNotMatch(result.sleep?.observation ?? "", /not confirmed/i);
          assert.deepEqual(h.server.respawnPoint, serverRespawn, "the repeated use changes nothing on the server");
        } else if (exit !== "confirmed") assert.match(result.sleep?.observation ?? "", /not confirmed.*sleep again/i);
      }
      const knowsBed = exit === "confirmed" || exit === "repeated";
      assert.equal(respawnPoint(h.bot)?.kind === "bed", knowsBed);
      if (exit === "confirmed") {
        assert.deepEqual(respawnPoint(h.bot), { kind: "bed", dimension: "overworld", x: 1, y: 64, z: 0, distance: 1 });
        assert.deepEqual(h.server.respawnPoint, new Vec3(2.5, 64, 1.5), "the server also keeps the bed spawn");
      }
      if (exit === "silent" || exit === "refused") assert.equal(h.bot.time.age - age, 40, "no answer expires at the world-age bound");
      if (exit === "stopped") assert.equal(h.bot.time.age, age, "wall backstop works while server age stands still");
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), globalTimers);
      if (exit === "stopped") h.server.resume();
      const next = await h.clock.settle(executeRawAction(h.bot, { operation: "look", target: null, yaw: 0, pitch: 0 }, {}), 1_000);
      assert.equal(next.status, "succeeded", "the next body action runs");
      await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
      assert.equal(respawnPoint(h.bot)?.kind === "bed", knowsBed, "late answers cannot record a retired use");
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), globalTimers);
    });
  }
}

for (const ticksPerSecond of [20, 10]) {
  test(`cancelled day bed replies cannot confirm another bed or resumed request at ${ticksPerSecond} tps`, async (t) => {
    // Without draining, 300 ms answers during the next look; 800 ms answers after its send (review R1, 2026-12-05).
    for (const lagMs of [300, 800]) for (const resume of [false, true]) {
      await t.test(`lag ${lagMs}, resumed ${resume}`, async () => {
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, lagMs, cells: bedCells("white_bed", new Vec3(1, 64, 0)) });
      using _timers = h.clock.install();
      const added = listenersAddedSince(h.bot);
      const timers = h.clock.pendingGlobalTimers();
      const controller = new AbortController();
      const attempt = beginSleep(h.bot, fakeNavigation, {}, () => undefined);
      const first = attempt({ signal: controller.signal });
      await h.clock.settle(waitForWorldAge(h.bot, 40, {
        wallMs: Infinity, stallMs: SERVER_CLOCK_STOPPED_MS, until: () => blockUses(h) === 1,
      }), 1_000);
      controller.abort(new Error("cancel first bed use"));
      await h.clock.settle(assert.rejects(first, /cancel first bed use/), 1_000);
      assert.equal(added("message"), 0);
      setBed(h, "red_bed", new Vec3(0, 64, 1), { facing: "south" });
      h.bot.entity.position = new Vec3(-0.5, 64, 0.5);
      h.world.setCell(new Vec3(0, 65, 1), "stone");
      h.world.setCell(new Vec3(0, 65, 2), "stone");
      const second = await h.clock.settle(resume ? attempt({}) : executeSleep(h.bot, fakeNavigation, {}), 10_000);
      assert.equal(second.sleep?.respawnSet, false, "an old acknowledgement must not confirm the refused next bed");
      assert.equal(respawnPoint(h.bot)?.kind === "bed", false);
      assert.deepEqual(h.server.respawnPoint, new Vec3(2.5, 64, 1.5), "only the first bed was accepted on the server");
      assert.equal(blockUses(h), 2);
      const next = await h.clock.settle(executeRawAction(h.bot, { operation: "look", target: null, yaw: 0, pitch: 0 }, {}), 1_000);
      assert.equal(next.status, "succeeded");
      await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
      assert.equal(respawnPoint(h.bot)?.kind === "bed", false);
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), timers);
      });
    }
    for (const exit of ["cancel", "stopped", "activation-pending"]) await t.test(`old-use drain ${exit}`, async () => {
      let activationStarted = false;
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, lagMs: 300, cells: bedCells("white_bed", new Vec3(1, 64, 0)),
        // A planted native non-settlement, not a server answer: an abandoned activation may never finish.
        ...(exit === "activation-pending" ? { overrides: { activateBlock: async () => { activationStarted = true; await new Promise<void>(() => undefined); } } } : {}),
      });
      using _timers = h.clock.install();
      const added = listenersAddedSince(h.bot);
      const firstController = new AbortController();
      const first = executeSleep(h.bot, fakeNavigation, {}, firstController.signal);
      await h.clock.settle(waitForWorldAge(h.bot, 40, {
        wallMs: Infinity, stallMs: SERVER_CLOCK_STOPPED_MS, until: () => blockUses(h) > 0 || activationStarted,
      }), 1_000);
      firstController.abort(new Error("first cancelled"));
      await h.clock.settle(assert.rejects(first, /first cancelled/), 1_000);
      if (exit === "stopped") h.server.stop();
      const controller = new AbortController();
      const second = executeSleep(h.bot, fakeNavigation, {}, controller.signal);
      if (exit === "cancel") {
        h.clock.after(0, () => controller.abort(new Error("cancel draining old use")));
        await h.clock.settle(assert.rejects(second, /cancel draining old use/), 1_000);
      } else assert.equal((await h.clock.settle(second, SERVER_CLOCK_STOPPED_MS + 1_000)).sleep?.respawnSet, false);
      assert.equal(blockUses(h), exit === "activation-pending" ? 0 : 1, "draining never sends another use");
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), 0);
      if (exit === "stopped") h.server.resume();
      assert.equal((await h.clock.settle(executeRawAction(h.bot, { operation: "look", target: null, yaw: 0, pitch: 0 }, {}), 1_000)).status, "succeeded");
      await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
      assert.equal(added("message"), 0);
      assert.equal(h.clock.pendingGlobalTimers(), 0);
    });
  });
}

/**
 * A day use of the bed that the bot's record already names: the server answers only `no_sleep`, and the call succeeds without a second record.
 * Unmeasured on the real server (the contract check `bed-day-respawn` uses the foot half of one bed only): a use at the head half, a use after a night
 * slept in the bed, and a spawn changing between two beds; the fake answers them from `answerDayBedUse` (the same stand-up point from either half).
 */
for (const ticksPerSecond of [20, 10]) {
  const settleUse = (h: FakeHarness) => h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 60_000);
  const bed1Foot = new Vec3(1, 64, 0);
  const bed2Foot = new Vec3(1, 64, 5);
  const bed2Stand = new Vec3(2.5, 64, 6.5); // `standUpPoint` of bed 2 (head 2,64,5; facing east)

  test(`the respawn is already the bed: success, nothing recorded again, at ${ticksPerSecond} tps`, async () => {
    for (const row of [
      { name: "slept at night, used by day where she stands", head: false },
      { name: "recorded at the foot, used at the head half", head: true },
    ]) {
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: 15_000 }, cells: bedCells("red_bed", bed1Foot) });
      using _timers = h.clock.install();
      const night = await settleUse(h);
      assert.deepEqual(night.sleep?.bedPosition, { x: 1, y: 64, z: 0 }, `${row.name}: the night sleep recorded the foot half`);
      assert.equal(night.sleep?.morning, true, `${row.name}: ${JSON.stringify(night)}`);
      const serverRespawn = h.server.respawnPoint;
      await h.clock.advance(1_000); // the bed is freed one server tick after the wake (contract `bed-wake-occupied`): a use before that finds it occupied
      if (row.head) h.bot.entity.position = new Vec3(3.5, 64, 0.5); // the head half (2,64,0) is now the nearest bed block
      const day = await settleUse(h);
      assert.deepEqual(day.sleep?.bedPosition, row.head ? { x: 2, y: 64, z: 0 } : { x: 1, y: 64, z: 0 }, row.name);
      assert.equal(day.status, "succeeded", `${row.name}: ${JSON.stringify(day)}`);
      assert.equal(day.sleep?.respawnSet, true, row.name);
      assert.match(day.sleep?.observation ?? "", /already/i, row.name);
      assert.doesNotMatch(day.sleep?.observation ?? "", /not confirmed/i, row.name);
      assert.deepEqual(h.server.respawnPoint, serverRespawn, `${row.name}: the use changed nothing on the server`);
    }
  });

  test(`each day use after an already waits only for its answer, never a drain of an old use at ${ticksPerSecond} tps`, async () => {
    const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, lagMs: 300, cells: bedCells("white_bed", bed1Foot) });
    using _timers = h.clock.install();
    for (const use of [1, 2, 3, 4]) {
      const age = h.bot.time.age;
      const result = await settleUse(h);
      assert.equal(result.sleep?.respawnSet, true, `use ${use}: ${JSON.stringify(result)}`);
      assert.ok(h.bot.time.age - age < SERVER_ANSWER_TICKS, `use ${use} took ${h.bot.time.age - age} server ticks: a drain adds ${SERVER_ANSWER_TICKS}`);
    }
  });

  test(`repeated but obstructed: the refusal is not \`no_sleep\`, so the call still fails at ${ticksPerSecond} tps`, async () => {
    const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, cells: bedCells("white_bed", bed1Foot) });
    using _timers = h.clock.install();
    assert.equal((await settleUse(h)).sleep?.respawnSet, true, "the first use records the bed");
    h.world.setCell(new Vec3(1, 65, 0), "stone");
    h.world.setCell(new Vec3(2, 65, 0), "stone");
    const result = await settleUse(h);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.sleep?.respawnSet, false);
    assert.match(result.sleep?.observation ?? "", /BED_RESPAWN_REJECTED/);
  });

  test(`a use at a bed that is not the recorded one: only a changed spawn confirms it, at ${ticksPerSecond} tps`, async () => {
    for (const row of [
      { name: "the spawn changes: set_spawn", serverHoldsBed2: false, bed1Gone: false, confirmed: true },
      { name: "the server already holds bed 2: no_sleep alone", serverHoldsBed2: true, bed1Gone: false, confirmed: false },
      // A broken record cell and an unloaded one (`blockAt` answers null) take the same branch of `recordedRespawnIsBed`.
      { name: "the recorded bed is gone: no_sleep alone", serverHoldsBed2: true, bed1Gone: true, confirmed: false },
    ]) {
      const h = sleeper({ server: { ticksPerSecond, timeOfDay: DAY }, cells: { ...bedCells("white_bed", bed1Foot), ...bedCells("red_bed", bed2Foot) } });
      using _timers = h.clock.install();
      assert.equal((await settleUse(h)).sleep?.respawnSet, true, `${row.name}: record at bed 1`);
      if (row.bed1Gone) for (const cell of [bed1Foot, new Vec3(2, 64, 0)]) h.world.setCell(cell, "air");
      if (row.serverHoldsBed2) h.server.setRespawnPoint(bed2Stand);
      h.bot.entity.position = new Vec3(0.5, 64, 5.5);
      const result = await settleUse(h);
      assert.equal(result.status, row.confirmed ? "succeeded" : "failed", `${row.name}: ${JSON.stringify(result)}`);
      assert.equal(result.sleep?.respawnSet, row.confirmed, row.name);
      if (row.confirmed) assert.equal(result.sleep?.observation, sleepOutcomes.daytimeRespawnSet(DAY), `${row.name}: a changed spawn is not already`);
      else assert.match(result.sleep?.observation ?? "", /not confirmed.*sleep again/i, row.name);
      assert.deepEqual(h.server.respawnPoint, bed2Stand, row.name);
    }
  });
}
