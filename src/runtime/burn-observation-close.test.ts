// Lazy body observations belong to their consumers, not the connected bot's remaining lifetime.
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createFakeBot, createFakeClock } from "../test-support/fake-bot/index.js";
import { listenersAddedSince } from "../test-support/fake-bot/listener-counts.js";
import { burnLeft, recordFireContact } from "../survival/perception/burn.js";
import { createCombatController } from "../survival/control/combat/controller.js";
import { createMinecraftRuntime } from "./minecraft-runtime.js";
import { diedSince, retainBiteObservation, startBite } from "../actions/eat-food/bite.js";

for (const mode of ["close", "failed open", "throwing shutdown", "death", "no contact"] as const) {
  test(`runtime releases its burn observation after ${mode}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot } = createFakeBot({ clock, simulatePhysics: false, carried: { cooked_beef: 1 } });
    const added = listenersAddedSince(bot);
    let burnDeath: Function | undefined;
    let removals = 0;
    let shutdownThrew = false;
    const removed = (event: string | symbol, listener: Function) => {
      if (event === "death" && listener === burnDeath) removals++;
    };
    EventEmitter.prototype.on.call(bot, "removeListener", removed);
    let runtime: Awaited<ReturnType<typeof createMinecraftRuntime>> | undefined;
    try {
      const opening = createMinecraftRuntime(bot, {
        botData: { storage: { kind: "temporary" }, identity: { worldId: "burn-close", scope: { kind: "bot", botId: bot.username } } },
        createCombatController: (...args) => {
          const real = createCombatController(...args);
          if (mode !== "no contact" && mode !== "throwing shutdown") {
            const before = bot.listeners("death");
            recordFireContact(bot, "lava", bot.time.age);
            burnDeath = bot.listeners("death").find(listener => !before.includes(listener));
            const bite = startBite(bot, () => Promise.resolve(), bot.inventory.slots[36]!);
            assert.equal(diedSince(bot, bite.mark), false);
          }

          return { ...real, onDecision: listener => {
            if (mode === "failed open") throw new Error("planted later open failure");
            const unsubscribe = real.onDecision(listener);
            return () => {
              unsubscribe();
              if (mode === "throwing shutdown" && !shutdownThrew) {
                const before = bot.listeners("death");
                recordFireContact(bot, "lava", bot.time.age);
                burnDeath ??= bot.listeners("death").find(callback => !before.includes(callback));
                startBite(bot, () => Promise.resolve(), bot.inventory.slots[36]!);
                shutdownThrew = true;
                throw new Error("planted shutdown failure");
              }
            };
          } };
        },
      });
      if (mode === "failed open") await assert.rejects(opening, /planted later open failure/);
      else {
        runtime = await opening;
        if (mode === "death") bot.emit("death");
        const closing = runtime.close();
        assert.equal(runtime.close(), closing);
        if (mode === "throwing shutdown") {
          await assert.rejects(closing, /planted shutdown failure/);
          await assert.rejects(runtime.close(), /planted shutdown failure/);
        } else { await closing; await runtime.close(); }
      }
      assert.equal(added("death"), 0, "runtime disposal must remove its lazy burn and bite death callbacks");
      assert.deepEqual(burnLeft(bot), { ticks: 0, hp: 0 }, "runtime disposal must forget its burn episode");
      assert.equal(removals, mode === "no contact" ? 0 : 1, "detach the exact burn callback once");
      await clock.advance(40_000);
      assert.equal(added("death"), 0, "shutdown must not rearm a burn callback after disposal");
    } finally {
      if (runtime) await runtime.close().catch(cause => {
        assert.equal(mode, "throwing shutdown"); assert.match(String(cause), /planted shutdown failure/);
      });
      bot.emit("death");
      EventEmitter.prototype.off.call(bot, "removeListener", removed);
    }
  });
}

test("successive runtime burn cleanup preserves the independent bite death history", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock, simulatePhysics: false, carried: { cooked_beef: 2 } });
  const releaseBite = retainBiteObservation(bot);
  const beforeBite = EventEmitter.prototype.listeners.call(bot, "death");
  const bite = startBite(bot, () => Promise.resolve(), bot.inventory.slots[36]!);
  const biteDeath = EventEmitter.prototype.listeners.call(bot, "death").find(listener => !beforeBite.includes(listener))!;
  const added = listenersAddedSince(bot);
  let runtime: Awaited<ReturnType<typeof createMinecraftRuntime>> | undefined;
  try {
    for (let life = 0; life < 2; life++) {
      runtime = await createMinecraftRuntime(bot, {
        botData: { storage: { kind: "temporary" }, identity: { worldId: "burn-bite", scope: { kind: "bot", botId: bot.username } } },
      });
      recordFireContact(bot, "lava", bot.time.age);
      assert.equal(burnLeft(bot).ticks, 300, "the next ordinary runtime can observe a new contact");
      await runtime.close();
      assert.equal(added("death"), 0, "only the pre-existing bite callback remains");
      assert.ok(bot.listeners("death").includes(biteDeath), "burn cleanup must preserve the independent callback");
      assert.deepEqual(burnLeft(bot), { ticks: 0, hp: 0 });
      assert.equal(diedSince(bot, bite.mark), life > 0);
      bot.emit("death");
      assert.equal(diedSince(bot, bite.mark), true, "the bite still detects a death after runtime close");
    }
  } finally {
    await runtime?.close();
    bot.emit("death");
    releaseBite();
    assert.ok(!bot.listeners("death").includes(biteDeath));
  }
});
