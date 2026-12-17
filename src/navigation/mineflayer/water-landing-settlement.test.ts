// Bucket receipts mirror bucket-pour-and-fill; delivery delays/corrections use the shared harness.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, itemOf, listenersAddedSince, flush } from "../../test-support/fake-bot/index.js";
import { trackIssuedWater } from "./water-landing-source.js";
import * as settlement from "./water-landing-settlement.js";
import type { ScoopAttempt } from "./water-landing-settlement.js";
import { waterLandingAimActive } from "../../world/water-landing-aim.js";

const cell = new Vec3(3, 1, 0);
/** Use the actual bucket server for the pour before moving onto the dry raised support. */
function fixture(rate: number) {
  return createFakeBot({ position: new Vec3(.5, 1, .5), groundY: 0, slots: { 36: { name: "water_bucket" } },
    clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate, startAge: 0 } });
}
/** The causal record starts before the send, as in the production water save. */
async function pour(h: ReturnType<typeof fixture>, signal: AbortSignal, rate: number) {
  const own = trackIssuedWater(h.bot, cell, signal);
  await h.bot.lookAt(cell.offset(.5, 0, .5), true);
  own.markSent(); h.bot.activateItem();
  await h.clock.advance(1000 / rate);
  assert.equal(own.acknowledged(), true);
  h.bot.entity.position.set(.5, 2, .5);
  h.world.setCell(new Vec3(0, 1, 0), "stone");
  return own;
}
/** No continuation may select/use or retain observers after the parent ends. */
async function cleaned(h: ReturnType<typeof fixture>, abort: AbortController, own: ReturnType<typeof trackIssuedWater>,
  added: ReturnType<typeof listenersAddedSince>, slots: ReturnType<typeof listenersAddedSince>) {
  own[Symbol.dispose]();
  // The fake turns the sent pitch a step a tick, as Mineflayer does (`physics.js:169-193`): `look` packets of that turn
  // go on for a few ticks after the aim ended, so only the continuation's own packets (a use, a slot) are counted.
  const issued = () => h.server.packets.filter((packet) => packet.name !== "look").length;
  const sent = issued(), selected = h.bot.quickBarSlot;
  await h.clock.advance(15001);
  assert.equal(issued(), sent);
  assert.equal(h.bot.quickBarSlot, selected);
  assert.equal(waterLandingAimActive(h.bot), false);
  for (const event of ["physicsTick", "game", "death", "respawn", "forcedMove", "end", `blockUpdate:${cell}`])
    assert.equal(added(event), 0, event);
  assert.equal(slots("updateSlot"), 0);
  assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  assert.equal(h.clock.pendingGlobalTimers(), 0);
}

for (const rate of [20, 10]) {
  test(`dry accessible issued water recovers once, including delayed consumption at ${rate} tps`, async () => {
    const times: number[] = [];
    for (const late of [false, true]) {
      const h = fixture(rate);
      using _timers = h.clock.install();
      const abort = new AbortController(), added = listenersAddedSince(h.bot), slots = listenersAddedSince(h.inventory);
      using own = await pour(h, abort.signal, rate);
      let attempt: ScoopAttempt | undefined;
      if (late) h.server.stop();
      assert.equal(typeof settlement.recoverFailedWaterLanding, "function", "dry recovery helper must exist");
      const work = settlement.recoverFailedWaterLanding({ bot: h.bot, issuedWater: own, signal: abort.signal,
        epoch: 7, current: epoch => epoch === 7, check: () => {}, onAttempt: value => { attempt = value; } });
      await flush();
      assert.equal(attempt?.sent, true);
      assert.equal(attempt?.epoch, 7);
      assert.equal(attempt?.sentAtAge, h.bot.time.age);
      if (late) {
        await h.clock.advance(400);
        assert.equal(h.bot.heldItem?.name, "bucket", "settlement read precedes server consumption");
        h.server.resume();
      }
      assert.equal(await h.clock.settle(work, 15000), "recovered");
      assert.equal(await attempt!.receipt, "recovered");
      const send = h.server.packets.filter(packet => packet.name === "use_item");
      assert.equal(send.length, 2, "one pour and one scoop");
      assert.equal(h.bot.heldItem?.name, "water_bucket");
      assert.notEqual(h.bot.blockAt(cell)?.name, "water");
      times.push(h.clock.now() - send[1]!.atMs);
      assert.equal(h.server.gameTime, rate === 10 ? 1 : late ? 10 : 2);
      assert.equal(h.bot.time.age, 0, "cached age has not reached its 20-tick broadcast");
      await cleaned(h, abort, own, added, slots);
    }
    console.log(`paired receipt ${rate}tps: min=${Math.min(...times)} max=${Math.max(...times)} n=${times.length} ms`);
  });

  test(`live admission is rechecked through selection and aim at ${rate} tps`, async () => {
    for (const change of ["wall", "foreign", "unloaded", "near", "far", "replace", "support", "drift", "wet",
      "airborne", "dimension", "death", "body", "bucket", "cursor", "selected", "revoke", "throw", "abort", "epoch", "selection-revoke", "observer-throw"] as const) {
      const h = fixture(rate);
      using _timers = h.clock.install();
      const abort = new AbortController(), added = listenersAddedSince(h.bot), slots = listenersAddedSince(h.inventory);
      using own = await pour(h, abort.signal, rate);
      let allowed = true, current = true;
      if (change === "wall" || change === "foreign" || change === "unloaded")
        h.world.setCell(new Vec3(1, 2, 0), change === "wall" ? "stone" : change === "foreign" ? "water" : "void");
      if (change === "near" || change === "far") {
        const x = 3.5 - Math.sqrt(3.5 ** 2 - 1.72 ** 2) + (change === "near" ? .001 : -.001);
        h.bot.entity.position.x = x;
        h.world.setCell(new Vec3(Math.floor(x), 1, 0), "stone");
      }
      if (change === "cursor") h.bot.currentWindow = h.inventory;
      if (change === "selected") h.bot.setQuickBarSlot(1);
      if (change === "selection-revoke") {
        h.bot.setQuickBarSlot(1);
        h.bot.once("heldItemChanged", () => { allowed = false; });
      }
      const look = h.bot.lookAt.bind(h.bot);
      h.bot.lookAt = async (point, force) => {
        if (change === "throw") throw new Error("aim rejected");
        await look(point, force);
        if (change === "replace") { h.world.setCell(cell, "air"); h.world.setCell(cell, "water"); }
        if (change === "support") h.world.setCell(new Vec3(0, 1, 0), "air");
        if (change === "drift") h.bot.entity.position.x = -20;
        if (change === "wet") h.world.setCell(new Vec3(0, 2, 0), "water");
        if (change === "airborne") h.bot.entity.onGround = false;
        if (change === "dimension") h.bot.game.dimension = "the_end";
        if (change === "death") h.bot.health = 0;
        if (change === "body") h.bot.entity.id++;
        if (change === "bucket") h.inventory.updateSlot(36, itemOf(h.bot.registry, "stone", 1));
        if (change === "revoke") allowed = false;
        if (change === "abort") abort.abort();
        if (change === "epoch") current = false;
      };
      const result = await h.clock.settle(settlement.recoverFailedWaterLanding({ bot: h.bot, issuedWater: own,
        signal: abort.signal, epoch: 1, current: () => current, check: () => { if (!allowed) throw new Error("revoked"); },
        onAttempt: () => { if (change === "observer-throw") throw new Error("observer failed during setup"); } }), 15000);
      assert.equal(result, change === "near" || change === "selected" ? "recovered" : change === "epoch" ? "replaced" : "unavailable", change);
      assert.equal(h.server.packets.filter(packet => packet.name === "use_item").length,
        change === "near" || change === "selected" ? 2 : 1, change);
      await cleaned(h, abort, own, added, slots);
    }
  });

  test(`paired receipts reject independent absence and correction at ${rate} tps`, async () => {
    for (const answer of ["slot-first", "cell-first", "slot-only", "cell-only", "unrelated", "corrected-cell", "corrected-slot", "replacement"] as const) {
      const h = fixture(rate);
      using _timers = h.clock.install();
      const abort = new AbortController(), added = listenersAddedSince(h.bot), slots = listenersAddedSince(h.inventory);
      using own = await pour(h, abort.signal, rate);
      h.server.stop();
      let done = false;
      const work = settlement.recoverFailedWaterLanding({ bot: h.bot, issuedWater: own, signal: abort.signal,
        epoch: 1, current: () => true, check: () => {} }).then(value => { done = true; return value; });
      await flush();
      const slot = () => h.inventory.updateSlot(answer === "unrelated" ? 37 : 36, itemOf(h.bot.registry, "water_bucket", 1));
      const remove = () => h.world.setCell(cell, "air");
      if (answer === "cell-first" || answer === "cell-only" || answer === "corrected-cell") remove(); else slot();
      await h.clock.advance(200);
      if (answer === "slot-first" || answer === "cell-first" || answer === "slot-only" || answer === "cell-only" || answer === "unrelated")
        assert.equal(done, false, `${answer}: independent receipt must not recover`);
      if (answer === "cell-first" || answer === "cell-only" || answer === "corrected-cell") {
        if (answer !== "cell-only") slot();
        if (answer === "corrected-cell") h.world.setCell(cell, "water");
      } else {
        if (answer === "replacement") h.world.setCell(cell, "stone");
        else if (answer !== "slot-only") remove();
        if (answer === "corrected-slot") h.inventory.updateSlot(36, itemOf(h.bot.registry, "bucket", 1));
      }
      const paired = answer === "slot-first" || answer === "cell-first";
      assert.equal(await h.clock.settle(work, 15000), paired ? "recovered" : "unavailable", answer);
      assert.equal(h.server.gameTime, 1);
      assert.equal(h.bot.time.age, 0);
      assert.equal(h.clock.now(), 1000 / rate + (paired || answer.startsWith("corrected") || answer === "replacement" ? 250 : 15000));
      await cleaned(h, abort, own, added, slots);
    }
  });

  test(`missing receipts, stopped clocks and obsolete aim end safely at ${rate} tps`, async () => {
    for (const exit of ["horizon", "stopped", "no-physics", "hung-aim", "abort-before", "abort-after", "check-after", "handoff", "dispose", "cleanup-throw"] as const) {
      const h = fixture(rate);
      using _timers = h.clock.install();
      const abort = new AbortController(), aim = new AbortController();
      const added = listenersAddedSince(h.bot), slots = listenersAddedSince(h.inventory);
      using own = await pour(h, abort.signal, rate);
      let attempt: ScoopAttempt | undefined, current = true, allowed = true, cleanups = 0;
      if (exit === "horizon") h.server.setServerPosition(h.bot.entity.id, new Vec3(100, 2, .5));
      else h.server.stop();
      if (exit === "no-physics") h.bot.physicsEnabled = false;
      if (exit === "hung-aim") h.bot.lookAt = () => new Promise(() => {});
      if (exit === "abort-before") abort.abort();
      const work = settlement.recoverFailedWaterLanding({ bot: h.bot, issuedWater: own, signal: abort.signal,
        aimSignal: aim.signal, epoch: 3, current: () => current,
        check: () => { if (!allowed) throw new Error("permission revoked after send"); }, onAttempt: value => {
          attempt = value;
          if (exit === "cleanup-throw") {
            const dispose = value[Symbol.dispose].bind(value);
            value[Symbol.dispose] = () => { cleanups++; dispose(); throw new Error("scoop disposal failed"); };
          }
        } });
      await flush();
      if (exit === "abort-after") abort.abort();
      if (exit === "check-after") allowed = false;
      if (exit === "dispose") { attempt![Symbol.dispose](); attempt![Symbol.dispose](); }
      if (exit === "handoff") {
        current = false; aim.abort();
        assert.equal(await h.clock.settle(work, 15000), "replaced");
        assert.equal(attempt!.sent, true);
        h.server.resume();
        assert.equal(await h.clock.settle(attempt!.receipt, 15000), "recovered");
      } else assert.equal(await h.clock.settle(work, 15000), "unavailable", exit);
      if (exit === "cleanup-throw") {
        assert.equal(await attempt!.receipt, "unavailable");
        assert.equal(cleanups, 1, "throwing disposal runs once");
      }
      if (exit === "horizon") { assert.equal(h.bot.time.age, 40); assert.equal(h.clock.now(), 2000 / (rate / 20)); }
      if (exit === "stopped" || exit === "no-physics" || exit === "hung-aim") {
        assert.equal(h.clock.now(), 15000 + 1000 / rate);
        assert.equal(h.bot.time.age, 0); assert.equal(h.server.gameTime, 1);
      }
      await cleaned(h, abort, own, added, slots);
    }
  });
}
