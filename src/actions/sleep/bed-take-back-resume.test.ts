/** The take-back when a sleep resumes, the already-asleep path and cancels (plan 2026-12-07-l4b-bed-take-back T2c, spec D4), at 20 and 10 tps. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import type { FakeHarness } from "../../test-support/fake-bot/index.js";
import { startOwnPlacement } from "../../world/index.js";
import { SERVER_ANSWER_TICKS, waitForServerTicks } from "../../world/world-age.js";
import { personalRespawnObservation } from "../portal-entry/respawn-knowledge.js";
import { type SleepResult, sleepOutcomes } from "./contract.js";
import { ownBedAt, takingBackBed } from "./own-beds.js";
import { beginSleep, executeSleep, type SleepMemory } from "./sleep.js";
import {
  AT_HEAD, BED, FOOT, HEAD, NIGHT, RATES, SETTLE_MS,
  assertBrokenNotTaken, assertStayed, assertTaken, bedCells, carried, digStarts, holdDrop, itemsLying, leftoverCheck, names, night, ownBedNight, region, setBed, sleepOnce,
} from "./sleep-fixtures.test.js";
import { DROP_BOUND, bedUses, midDig, onceWhen, reflexWhen, runSleep } from "./bed-take-back-fixtures.test.js";

/** The bed was dug and its drop taken away by `holdDrop`. */
const dugAndHeld = (h: FakeHarness, drop: { held: () => boolean }) => () => drop.held() && h.bot.blockAt(HEAD)?.name === "air";
const TAKEN_ANSWER = `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.taken(BED, AT_HEAD)}`;
const FAR = new Vec3(14.5, 64, 0.5);

for (const tps of RATES) {
  test(`a reflex taking the body during the take-back: the resume runs only the take-back and answers taken once, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    const assertNothingLeft = leftoverCheck(h);
    await using navigation = createNavigationRuntime(h.bot);
    const { runner, pending } = runSleep(h, navigation);
    const reflex = reflexWhen(h, runner, midDig(h));
    const output = await h.clock.settle(pending, SETTLE_MS);
    const result = output.result as SleepResult;
    assert.equal(reflex.took, true, "the reflex took the body mid-dig");
    assert.equal(bedUses(h), 1, `no day use and no placement after the morning: ${JSON.stringify(result)}`);
    assertTaken(h, result, "resumed");
    assert.equal(result.sleep?.observation, TAKEN_ANSWER);
    assert.deepEqual(output.interruptions, ["a reflex"]);
    await h.clock.advance(60_000);
    await assertNothingLeft(navigation);
  });

  for (const found of ["still lying", "picked up by the reflex"] as const) {
    test(`a reflex after the break, with the drop ${found}: the resume answers taken once, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const drop = holdDrop(h);
      const { runner, pending } = runSleep(h, navigation);
      let carriedAtHandBack: number | null = null;
      let digsAtCut: number | null = null;
      reflexWhen(h, runner, dugAndHeld(h, drop), async () => {
        digsAtCut = digStarts(h);
        // At her feet she picks it up; 3.5 blocks from the head it lies until a walk onto it.
        drop.put(found === "still lying" ? new Vec3(5.5, 64, 0.5) : h.bot.entity.position.clone());
        await waitForServerTicks(h.bot, SERVER_ANSWER_TICKS);
        carriedAtHandBack = carried(h);
      });
      const output = await h.clock.settle(pending, SETTLE_MS);
      assert.equal(carriedAtHandBack, found === "still lying" ? 0 : 1, "the case's start");
      assertTaken(h, output.result as SleepResult, found);
      assert.equal((output.result as SleepResult).sleep?.observation, TAKEN_ANSWER);
      assert.equal(digStarts(h), digsAtCut, "the resume digs nothing");
      assert.equal(bedUses(h), 1);
    });
  }

  test(`a resume 12 blocks from the bed walks back and takes it, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    const { runner, pending } = runSleep(h, navigation);
    const reflex = reflexWhen(h, runner, midDig(h), () => { h.bot.entity.position = FAR.clone(); });
    const output = await h.clock.settle(pending, SETTLE_MS);
    assert.equal(reflex.gaveBack, true);
    assertTaken(h, output.result as SleepResult, "walked back");
    assert.ok(h.bot.entity.position.distanceTo(HEAD) <= 5, `ends by the bed, at ${h.bot.entity.position}`);
  });

  for (const resumedAfter of ["inside the drop bound", "past the drop bound"] as const) {
    test(`a take-back resumed ${resumedAfter} counts the drop wait from the break, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      holdDrop(h);
      const memory: SleepMemory = startOwnPlacement();
      const owner = new AbortController();
      h.server.onTick(() => {
        const brokenAt = memory.woke?.state.brokenAtAge;
        if (brokenAt == null) return;
        owner.abort(new Error("a reflex"));
        // The client hears the age of the tick before the bound and of the bound itself, off the packets' 20-tick cadence.
        const left = brokenAt + DROP_BOUND - h.server.gameTime;
        if (left === 1 || left === 0) h.server.resendTime();
      });
      const first = executeSleep(h.bot, navigation, {}, owner.signal, memory);
      await h.clock.settle(assert.rejects(first, /a reflex/), SETTLE_MS);
      // 1 000 ms spends under half of the bound at either rate; 10 000 ms spends all of it.
      await h.clock.advance(resumedAfter === "inside the drop bound" ? 1_000 : 10_000);
      // The client has heard of the ticks the reflex took.
      h.server.resendTime();
      await h.clock.advance(0);
      const resumedAt = h.bot.time.age;
      assert.ok(resumedAt > memory.woke!.state.brokenAtAge!, "the case's start: the age moved past the break");
      const digsAtCut = digStarts(h);
      let answeredAge: number | null = null;
      const brokenAt = memory.woke!.state.brokenAtAge!;
      const second = executeSleep(h.bot, navigation, {}, undefined, memory)
        .then((result) => { answeredAge = h.bot.time.age; return result; });
      const result = await h.clock.settle(second, SETTLE_MS);
      if (resumedAfter === "inside the drop bound") {
        assertBrokenNotTaken(h, result, new RegExp(`never appeared within ${DROP_BOUND} server ticks`), resumedAfter);
        assert.equal(answeredAge, brokenAt + DROP_BOUND);
      } else {
        assertBrokenNotTaken(h, result, /^no dropped red_bed is seen within 4 blocks of where the bed stood$/, resumedAfter);
        assert.equal(answeredAge, resumedAt, "no second wait");
      }
      assert.equal(digStarts(h), digsAtCut, "the resume digs nothing");
    });
  }

  for (const drop of ["lies there", "is not there"] as const) {
    test(`a dug bed whose break shows only during the reflex is not read as gone, its drop ${drop}, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      const reflex = reflexWhen(h, runner, midDig(h), () => {
        // Planted: the cut dig's break reaching the client late, as `bed-break` measured one (both halves, one item at the head).
        for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
        if (drop === "lies there") h.entities.spawn({ name: "item", position: HEAD.offset(0.5, 0.5, 0.5), item: { name: BED, count: 1 } });
      });
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.equal(reflex.gaveBack, true);
      if (drop === "lies there") assertTaken(h, result, drop);
      else assertBrokenNotTaken(h, result, /never appeared/, drop);
      assert.equal(digStarts(h), 1, "no second dig");
    });
  }

  for (const [during, expected, change] of [
    ["someone broke the bed", "gone", (h: FakeHarness) => { for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air"); }],
    ["a region was drawn over the bed", "kept_region", (h: FakeHarness) => region(h, { x: -5, y: 60, z: -5 }, { x: 5, y: 70, z: 5 })],
  ] as const) {
    test(`a resume before any dig, after ${during}, answers ${expected} and digs nothing, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      h.bot.once("entityWake", () => { h.bot.entity.position = FAR.clone(); });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      // On the walk back, before the dig.
      const reflex = reflexWhen(h, runner, () => h.bot.entity.position.x > 4 && h.bot.entity.position.x < 13, () => change(h));
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.equal(reflex.gaveBack, true);
      assert.equal(result.sleep?.bedTakeBack?.outcome, expected, JSON.stringify(result));
      assert.equal(digStarts(h), 0);
      assert.equal(result.sleep?.respawnSet, expected !== "gone");
      assert.equal(ownBedAt(h.bot, HEAD, BED) === null, expected === "gone");
      assert.equal(personalRespawnObservation(h.bot) === null, expected === "gone");
    });
  }

  /** Her bed is gone and another stands with its head on her head cell, its foot on the far side. */
  const OTHER_FOOT = new Vec3(3, 64, 0);
  const swapBed = (h: FakeHarness, name: string) => {
    for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
    setBed(h, name, OTHER_FOOT, { facing: "west" });
  };

  for (const [why, name] of [["a bed of the same colour", BED], ["a bed of another colour", "blue_bed"]] as const) {
    test(`after a cut dig, ${why} turned onto the head cell is never dug, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      reflexWhen(h, runner, midDig(h), () => swapBed(h, name));
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.deepEqual(names(h, HEAD, OTHER_FOOT), [name, name]);
      assert.equal(digStarts(h), 1, "no dig at the other bed");
      assertBrokenNotTaken(h, result, /never appeared/, why);
    });
  }

  for (const [during, expected, change] of [
    ["a bed of the same colour takes its head cell", "gone", (h: FakeHarness) => swapBed(h, BED)],
    ["a region is drawn over it", "kept_region", (h: FakeHarness) => region(h, { x: -5, y: 60, z: -5 }, { x: 5, y: 70, z: 5 })],
  ] as const) {
    test(`when ${during} on the walk back, the bed there is judged again and not dug, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      h.bot.once("entityWake", () => { h.bot.entity.position = FAR.clone(); });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      onceWhen(h, () => h.bot.entity.position.x > 5 && h.bot.entity.position.x < 13, () => change(h));
      const result = await sleepOnce(h, navigation);
      assert.equal(result.sleep?.bedTakeBack?.outcome, expected, JSON.stringify(result));
      assert.equal(digStarts(h), 0);
      assert.equal(result.sleep?.respawnSet, expected !== "gone");
      assert.equal(ownBedAt(h.bot, HEAD, BED) === null, expected === "gone");
    });
  }

  for (const found of ["someone broke it and she holds its item", "she picked up another red bed"] as const) {
    test(`a resume before any dig, after ${found}, ends with every bed item she was given or owed, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      h.bot.once("entityWake", () => { h.bot.entity.position = FAR.clone(); });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      reflexWhen(h, runner, () => h.bot.entity.position.x > 4 && h.bot.entity.position.x < 13, async () => {
        if (found === "someone broke it and she holds its item") for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
        h.entities.spawn({ name: "item", position: h.bot.entity.position.clone(), item: { name: BED, count: 1 } });
        await waitForServerTicks(h.bot, SERVER_ANSWER_TICKS);
        assert.equal(carried(h), 1, "the case's start");
        // Her own bed's drop is laid 3.5 blocks from the head: only a walk onto it collects it.
        const drop = holdDrop(h);
        onceWhen(h, drop.held, () => drop.put(new Vec3(5.5, 64, 0.5)));
      });
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.equal(result.sleep?.bedTakeBack?.outcome, "taken", JSON.stringify(result));
      assert.equal(result.sleep?.respawnSet, false);
      assert.deepEqual(names(h, FOOT, HEAD), ["air", "air"]);
      // Her own bed dug after the other one was picked up: both are carried. Broken by another: only the one she picked up.
      assert.equal(carried(h), found === "she picked up another red bed" ? 2 : 1);
      assert.equal(itemsLying(h).length, 0);
      assert.equal(ownBedAt(h.bot, HEAD, BED), null);
      assert.equal(personalRespawnObservation(h.bot), null);
    });
  }

  for (const how of ["the run is cancelled", "the request is cancelled while a reflex holds the body"] as const) {
    test(`when ${how} during the take-back the bed and its record stay, and the next night takes it, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      const assertNothingLeft = leftoverCheck(h);
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      let reflex: { gaveBack: boolean; aborted: boolean } | null = null;
      if (how === "the run is cancelled") onceWhen(h, midDig(h), () => void runner.cancelActive("model cancel"));
      else reflex = reflexWhen(h, runner, midDig(h), () => void runner.cancelRequest(runner.request()!.id, "model cancel"));
      const output = await h.clock.settle(pending, SETTLE_MS);
      await h.clock.advance(2_000);
      assert.equal(output.result.status, "cancelled", JSON.stringify(output.result));
      if (reflex) assert.deepEqual([reflex.gaveBack, reflex.aborted], [true, false], "the reflex is left untouched");
      assert.deepEqual(names(h, FOOT, HEAD), [BED, BED]);
      assert.equal(digStarts(h), 1, "nothing digs after the cancel");
      assert.notEqual(ownBedAt(h.bot, HEAD, BED), null);
      assert.notEqual(personalRespawnObservation(h.bot), null);
      assert.equal(takingBackBed(h.bot), false);
      h.server.setDayTime(24_000 + NIGHT);
      assertTaken(h, await sleepOnce(h, navigation), "the next night");
      await h.clock.advance(60_000);
      await assertNothingLeft(navigation);
    });
  }

  test(`after a hurt woke her at night, the next sleep in that bed, slept to the morning, takes it back, at ${tps} tps`, async () => {
    const h = ownBedNight(tps);
    using _timers = h.clock.install();
    await using navigation = createNavigationRuntime(h.bot);
    h.bot.once("sleep", () => h.combat.hurtBot(1, null));
    const woken = await sleepOnce(h, navigation);
    assert.match(woken.sleep?.observation ?? "", /BED_WOKE_AT_NIGHT/, JSON.stringify(woken));
    assertStayed(h, "woken at night");
    assertTaken(h, await sleepOnce(h, navigation), "slept to the morning");
  });

  for (const [which, own, readable] of [
    ["her own bed", true, true],
    ["a bed that is not hers", false, true],
    ["a bed whose cell her metadata does not give", true, false],
  ] as const) {
    test(`a resume with her still asleep in ${which} ${own && readable ? "takes it back" : "leaves it"} at the morning, at ${tps} tps`, async () => {
      const h = own ? ownBedNight(tps) : night(tps, { cells: bedCells(BED, FOOT) });
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      const keys = h.bot.registry.entitiesByName.player!.metadataKeys!;
      // In bed, and the attempt has recorded the respawn: it now waits for the wake.
      const asleep = () => h.bot.isSleeping && personalRespawnObservation(h.bot) !== null;
      const reflex = reflexWhen(h, runner, asleep, () => {
        // A planted unreadable value, not a server answer.
        if (!readable) Reflect.set(h.bot.entity.metadata, keys.indexOf("sleeping_pos"), null);
      });
      const result = (await h.clock.settle(pending, SETTLE_MS)).result as SleepResult;
      assert.equal(reflex.gaveBack, true);
      assert.equal(bedUses(h), 1, "the resume found her in bed");
      if (own && readable) {
        assertTaken(h, result, which);
        assert.equal(result.sleep?.observation, TAKEN_ANSWER);
      } else {
        assert.equal(result.status, "succeeded", JSON.stringify(result));
        assert.equal(result.sleep?.bedTakeBack, undefined);
        assertStayed(h, which);
      }
    });
  }

  for (const end of ["completes", "is aborted"] as const) {
    test(`takingBackBed and the taking_back_bed phase hold during a take-back that ${end}, not before, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      using _timers = h.clock.install();
      await using navigation = createNavigationRuntime(h.bot);
      let read!: Parameters<Parameters<typeof beginSleep>[3]>[0];
      const run = beginSleep(h.bot, navigation, {}, (reader) => { read = reader; });
      const seen = () => [takingBackBed(h.bot), (read().checkpoint as { phase: string }).phase];
      const samples: unknown[] = [];
      const owner = new AbortController();
      h.bot.once("sleep", () => void samples.push(seen()));
      const stopSampling = h.server.onPacket("block_dig", () => {
        stopSampling();
        samples.push(seen());
        if (end === "is aborted") owner.abort(new Error("a reflex"));
      });
      const attempt = run({ signal: owner.signal });
      if (end === "is aborted") await h.clock.settle(assert.rejects(attempt, /a reflex/), SETTLE_MS);
      else await h.clock.settle(attempt, SETTLE_MS);
      assert.deepEqual(samples, [[false, "sleeping"], [true, "taking_back_bed"]]);
      assert.equal(takingBackBed(h.bot), false, "false once the take-back settled");
    });
  }

  // The cancel during the dig, the cancel while a reflex holds the body and a reflex's resume check the same in their own tests.
  for (const exit of ["a cancel on the walk back", "a cancel on the pickup walk"] as const) {
    test(`${exit} leaves no listener or timer 60 s on, at ${tps} tps`, async () => {
      const h = ownBedNight(tps);
      if (exit === "a cancel on the walk back") h.bot.once("entityWake", () => { h.bot.entity.position = FAR.clone(); });
      using _timers = h.clock.install();
      const idle = h.clock.pendingGlobalTimers();
      const assertNothingLeft = leftoverCheck(h);
      await using navigation = createNavigationRuntime(h.bot);
      const { runner, pending } = runSleep(h, navigation);
      const cancel = () => void runner.cancelActive("model cancel");
      if (exit === "a cancel on the walk back") onceWhen(h, () => h.bot.entity.position.x > 4 && h.bot.entity.position.x < 13, cancel);
      else {
        const drop = holdDrop(h);
        onceWhen(h, dugAndHeld(h, drop), () => {
          drop.put(new Vec3(5.5, 64, 0.5));
          onceWhen(h, () => h.bot.entity.position.x > 1, cancel);
        });
      }
      const output = await h.clock.settle(pending, SETTLE_MS);
      assert.equal(output.result.status, "cancelled", JSON.stringify(output.result));
      // At once, not only later: a walk's deadline left armed would run out inside the 60 s and pass.
      await h.clock.settle(navigation.close(), 5_000);
      assert.equal(h.clock.pendingGlobalTimers(), idle, "no timer left at once");
      await h.clock.advance(60_000);
      assert.equal(takingBackBed(h.bot), false);
      await assertNothingLeft(navigation);
    });
  }
}
