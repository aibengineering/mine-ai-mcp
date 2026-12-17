// Hunger drained to a declared food level.
import test from "node:test";
import assert from "node:assert/strict";
import { listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { hungerServer } from "./hunger-server-fixture.test.ts";
import { drainFood } from "./fixture-food.ts";

for (const rate of [20, 10]) {
  // A scene's still-goal bound can be 100 game ticks (evade-knocked-zombie): the drain says it is alive within it.
  test(`a long drain at ${rate} tps reports progress and releases hunger once, at the declared food`, async () => {
    const h = hungerServer(rate, 20);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const marks = [h.server.gameTime];
    // 300 ticks before the first food point: about twice the longest measured drain, still inside the bound.
    const chat = h.bot.chat;
    h.bot.chat = command => { if (command.startsWith("/effect give")) h.clock.after(300_000 / rate, () => chat(command)); else chat(command); };
    await h.clock.settle(drainFood({ bot: h.bot, progress: () => marks.push(h.server.gameTime) }, 4), 60_000, 50);
    marks.push(h.server.gameTime);
    const gaps = marks.slice(1).map((tick, i) => tick - marks[i]!);
    assert.ok(Math.max(...gaps) <= 40, `gaps ${gaps}`);
    assert.deepEqual([h.draining(), h.bot.food, h.clears(), added("health"), added("messagestr")], [false, 4, 1, 0, 0]);
    const settled = [h.bot.food, h.commands.length];
    await h.clock.advance(60_000, 1000);
    assert.deepEqual([h.bot.food, h.commands.length], settled);
  });

  test(`each failed exit of a drain at ${rate} tps releases hunger once and leaves nothing`, async () => {
    for (const [end, expected] of [["abort", /trial cancelled/], ["stalled", /server clock stalled/],
      ["ignores", /hunger did not drain to 4/], ["keeps", /hunger release unconfirmed/], ["throws", /chat closed/]] as const) {
      const h = hungerServer(rate, 20, end === "ignores" || end === "keeps" ? end : "answers");
      using _timers = h.clock.install();
      const abort = new AbortController();
      const added = listenersAddedSince(h.bot);
      const chat = h.bot.chat;
      if (end === "throws") h.bot.chat = command => { chat(command); if (command.startsWith("/effect clear")) throw new Error("chat closed"); };
      h.clock.after(2000, () => { if (end === "abort" || end === "throws") abort.abort(new Error("trial cancelled")); if (end === "stalled") h.server.stop(); });
      await assert.rejects(h.clock.settle(drainFood({ bot: h.bot, signal: abort.signal }, 4), 120_000, 50), expected, end);
      assert.deepEqual([h.clears(), added("health"), added("messagestr")], [1, 0, 0], end);
      const sent = h.commands.length;
      await h.clock.advance(60_000, 1000);
      assert.equal(h.commands.length, sent, end);
    }
  });
}

test("a body already at or below the declared food is left alone", async () => {
  const h = hungerServer(20, 4);
  await drainFood({ bot: h.bot }, 4);
  assert.deepEqual(h.commands, []);
});
