// Causal ownership survives the interval between a pour receipt and recovery.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { trackIssuedWater } from "./water-landing-source.js";

const cell = new Vec3(1, 1, 0);

/** Native bucket answers are slot-before-cell (bucket-pour-and-fill, real/fake contract). */
function pouringBot(rate: number) {
  return createFakeBot({ position: new Vec3(1.5, 1, .5), groundY: 0,
    slots: { 36: { name: "water_bucket" } }, server: { ticksPerSecond: rate, startAge: 0 },
    clock: createFakeClock({ mode: "mocked" }) });
}

for (const rate of [20, 10]) {
  test(`only a matching sent pour acknowledges source and slot at ${rate} tps`, () => {
    for (const foreign of ["unsent", "preexisting", "other-cell", "other-slot", "double-send", "wrong-item"] as const) {
      const h = pouringBot(rate);
      using _timers = h.clock.install();
      if (foreign === "preexisting") h.world.setCell(cell, "water");
      if (foreign === "wrong-item") h.inventory.updateSlot(36, itemOf(h.bot.registry, "bucket", 1));
      using own = trackIssuedWater(h.bot, cell, new AbortController().signal);
      if (foreign !== "unsent") own.markSent();
      if (foreign === "double-send") own.markSent();
      h.inventory.updateSlot(foreign === "other-slot" ? 37 : 36, itemOf(h.bot.registry, "bucket", 1));
      h.world.setCell(foreign === "other-cell" ? cell.offset(1, 0, 0) : cell, "water");
      assert.equal(own.acknowledged(), false, foreign);
    }
  });

  test(`observed loss stays invalid after replacement before helper entry at ${rate} tps`, async () => {
    for (const loss of ["remove", "flow", "solid", "unload", "slot-correction", "slot-count", "slot-removal",
      "abort", "death", "respawn", "forcedMove", "end", "dimension", "body", "health"] as const) {
      const h = pouringBot(rate);
      using _timers = h.clock.install();
      const abort = new AbortController();
      const added = listenersAddedSince(h.bot), inventoryAdded = listenersAddedSince(h.inventory);
      using own = trackIssuedWater(h.bot, cell, abort.signal);
      await h.bot.lookAt(new Vec3(1.5, 1, .5), true);
      own.markSent();
      h.bot.activateItem();
      await h.clock.advance(1000 / rate);
      assert.equal(own.acknowledged(), true, loss);
      if (loss === "remove" || loss === "solid" || loss === "unload" || loss === "flow") {
        h.world.setCell(cell, loss === "remove" ? "air" : loss === "solid" ? "stone" : loss === "unload" ? "void"
          : { name: "water", properties: { level: 1 } });
        h.world.setCell(cell, "water");
      } else if (loss.startsWith("slot-")) {
        h.inventory.updateSlot(36, loss === "slot-removal" ? null as never
          : itemOf(h.bot.registry, loss === "slot-correction" ? "water_bucket" : "bucket", loss === "slot-count" ? 2 : 1));
        h.inventory.updateSlot(36, itemOf(h.bot.registry, "bucket", 1));
      } else if (loss === "abort") abort.abort();
      else if (loss === "dimension") { h.bot.game.dimension = "the_end"; h.bot.emit("game"); }
      else if (loss === "body") { h.bot.entity.id++; h.bot.emit("physicsTick"); }
      else if (loss === "health") { h.bot.health = 0; h.bot.emit("physicsTick"); }
      else h.bot.emit(loss as "death");
      assert.equal(own.valid(), false, `${loss}: observed replacement must invalidate ownership`);
      assert.equal(own.acknowledged(), false, loss);
      own[Symbol.dispose]();
      await h.clock.advance(15001);
      for (const event of [`blockUpdate:${cell}`, "death", "respawn", "forcedMove", "end", "game", "physicsTick"])
        assert.equal(added(event), 0, event);
      assert.equal(inventoryAdded("updateSlot"), 0);
      assert.equal(getEventListeners(abort.signal, "abort").length, 0);
    }
  });

  test(`a marked scoop retains its paired receipts but rejects correction at ${rate} tps`, async () => {
    for (const recovery of ["native", "corrected", "replaced", "premature", "duplicate", "selection"] as const) {
      const h = pouringBot(rate);
      using _timers = h.clock.install();
      const abort = new AbortController();
      const added = listenersAddedSince(h.bot), inventoryAdded = listenersAddedSince(h.inventory);
      using own = trackIssuedWater(h.bot, cell, abort.signal);
      if (recovery === "premature") { own.markRecoverySent(); assert.equal(own.valid(), false); continue; }
      await h.bot.lookAt(new Vec3(1.5, 1, .5), true);
      own.markSent();
      if (recovery === "native") {
        assert.equal(own.valid(), true);
        assert.equal(own.acknowledged(), false);
        assert.deepEqual(own.cell, { x: 1, y: 1, z: 0 });
        assert.equal(own.sent?.slot, 36);
        assert.equal(own.sent?.age, h.bot.time.age);
        assert.ok(own.sent?.baseline);
        assert.ok(own.sent?.expectedEmpty);
      }
      h.bot.activateItem();
      await h.clock.advance(1000 / rate);
      if (recovery === "native") {
        assert.equal(h.server.gameTime, 1);
        assert.equal(h.clock.now(), 1000 / rate);
        assert.equal(own.acknowledged(), true);
        assert.deepEqual(own.history.map(entry => entry.kind), ["sent", "empty", "source"]);
      }
      h.world.resend(cell);
      h.inventory.updateSlot(36, itemOf(h.bot.registry, "bucket", 1));
      assert.equal(own.acknowledged(), true, "duplicate receipts do not replace the source");
      await h.bot.lookAt(new Vec3(1.5, 1.9, .5), true);
      if (recovery === "selection") {
        h.inventory.updateSlot(37, itemOf(h.bot.registry, "bucket", 1));
        h.bot.setQuickBarSlot(1);
        own.markRecoverySent();
        assert.equal(own.valid(), false, "a different selected empty bucket cannot settle this pour");
        continue;
      }
      own.markRecoverySent();
      if (recovery === "duplicate") own.markRecoverySent();
      h.bot.activateItem();
      await h.clock.advance(1000 / rate);
      if (recovery === "corrected") h.inventory.updateSlot(36, itemOf(h.bot.registry, "bucket", 1));
      if (recovery === "replaced") h.world.setCell(cell, "water");
      assert.equal(own.valid(), recovery === "native", recovery);
      if (recovery === "native") {
        assert.deepEqual(own.history.map(entry => entry.kind), ["sent", "empty", "source", "recovery-sent", "filled", "removed"]);
        assert.equal(h.server.gameTime, 2);
        assert.equal(h.clock.now(), 2000 / rate);
        own[Symbol.dispose]();
        own[Symbol.dispose]();
        assert.equal(own.valid(), false);
        for (const event of [`blockUpdate:${cell}`, "death", "respawn", "forcedMove", "end", "game", "physicsTick"])
          assert.equal(added(event), 0, event);
        assert.equal(inventoryAdded("updateSlot"), 0);
        assert.equal(getEventListeners(abort.signal, "abort").length, 0);
        const history = own.history.length;
        await h.clock.advance(15001);
        assert.equal(own.history.length, history, "disposed record must ignore late answers");
      }
    }
  });

  test(`unsent, aborted and stopped-clock records dispose without work at ${rate} tps`, async () => {
    for (const stop of ["unsent", "aborted", "pending"] as const) {
      const h = pouringBot(rate);
      using _timers = h.clock.install();
      h.server.stop();
      const abort = new AbortController();
      if (stop === "aborted") abort.abort();
      using own = trackIssuedWater(h.bot, cell, abort.signal);
      await h.bot.lookAt(new Vec3(1.5, 1, .5), true);
      if (stop !== "unsent") own.markSent();
      if (stop === "pending") h.bot.activateItem();
      await h.clock.advance(15001);
      assert.equal(h.server.gameTime, 0);
      assert.equal(h.bot.time.age, 0);
      assert.equal(own.valid(), stop === "pending");
      assert.equal(own.acknowledged(), false);
      own[Symbol.dispose]();
      assert.equal(h.server.packets.filter(packet => packet.name === "use_item").length, stop === "pending" ? 1 : 0);
      assert.equal(getEventListeners(abort.signal, "abort").length, 0);
    }
  });
}
