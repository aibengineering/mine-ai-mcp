// The life around a `fight_player`: the bot's death, the connection's end and a new runtime (plan 2026-12-05-pvp-by-relationship-w1 T4b).
import assert from "node:assert/strict";
import test from "node:test";
import { ActionRunner } from "../../session/action-runner.js";
import { dropMarksOnDeath } from "../../survival/state/foe-marks.js";
import { listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { parseFightPlayerRequest } from "./contract.js";
import { createFightActions } from "./fight-actions.js";
import { combatResult, controllerLikeEngage, fightFixture } from "./fight-player-fixtures.test.js";

const request = parseFightPlayerRequest({ player: "Rival" });

test("the bot dies in the engagement: the fight ends bot_died, the death drops every mark with a row, no registry entry stays", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => {
    if (turn === 2) f.harness.combat.hurtBot(20, f.rivalId, undefined, "player_attack");
    if (f.harness.bot.health <= 0) return combatResult("bot_died", 1);
  }));
  using _timers = f.clock.install();
  using _drop = dropMarksOnDeath(f.harness.bot, f.foes, (names) => names.forEach((name) => f.events.foeMark(name, false, "death")));
  const result = await f.clock.settle(f.fightPlayer.execute(request, { signal: new AbortController().signal }), 60_000);
  assert.equal(result.fight?.outcome, "bot_died", JSON.stringify(result));
  assert.deepEqual(f.foes.list(), [], "the old life's fights are not the new life's");
  assert.equal(f.registry.size(), 0);
  assert.deepEqual(f.eventRows().map((row) => [row.type, row.payload.state ?? row.payload.outcome, row.payload.why ?? row.payload.marked]), [
    ["foe_mark", "marked", "fight_player"],
    ["foe_mark", "unmarked", "death"],
    ["fight_ended", "bot_died", false],
  ]);
});

test("the connection closes mid-fight: the fight ends interrupted, no registry entry or listener stays", async () => {
  // The runtime's own path: `bot.once("end")` calls `runner.disconnect`, which aborts the signal every action of the runner runs under.
  const runner = new ActionRunner();
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => void (turn === 3 && runner.disconnect("Minecraft connection ended: socketClosed"))));
  using _timers = f.clock.install();
  const added = listenersAddedSince(f.harness.bot);
  const output = await f.clock.settle(runner.run(f.fightPlayer, { player: "Rival" }), 60_000);
  assert.equal(output.result.status, "failed", "the runner settles the request at the disconnect");
  assert.match(output.result.status === "failed" ? output.result.error : "", /MINECRAFT_DISCONNECTED/);
  // The fight itself winds down on its own: a state the test waits for, bounded.
  for (let waited = 0; (f.registry.size() > 0 || added("damage_event") > 0) && waited < 5_000; waited += 100) await f.clock.advance(100);
  assert.equal(f.registry.size(), 0);
  assert.equal(added("damage_event"), 0);
  assert.deepEqual(f.eventRows().filter((row) => row.type === "fight_ended").map((row) => row.payload.outcome), ["interrupted"]);
});

test("after the reconnect a new runtime admits fight_player on the same player: its registry, marks and combat are its own", async () => {
  // The first runtime ended its fight with the target unhurtable and was cut off; the reconnect builds everything again.
  {
    using before = fightFixture((clock) => controllerLikeEngage(clock, ({ swing }) => {
      swing();
      return combatResult("unreachable", 0, { premise: "no_confirmed_damage", observation: "No confirmed damage." });
    }));
    using _timers = before.clock.install();
    await before.clock.settle(before.fightPlayer.execute(request, { signal: new AbortController().signal }), 60_000);
    assert.notEqual(before.registry.noDamage(before.rivalId), null, "the old runtime refuses a repeat");
  }
  using next = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("died", 1)));
  using _timers = next.clock.install();
  const again = await next.clock.settle(next.fightPlayer.execute(request, { signal: new AbortController().signal }), 60_000);
  assert.deepEqual([again.fight?.outcome, next.engaged.length], ["target_died", 1], "the new runtime admitted the fight and engaged");
});

// Two tests in a row, each building its actions through `createFightActions` as a runtime does: a fight left a no_damage record in the
// first and none of it is the second's, since the registry belongs to the runtime and not to the module. A bot's entity ids repeat
// from one fake bot to the next, so a record kept at module level would refuse the second test's player.
test("first of two in a row: a fight that ends no_damage leaves its record in its own runtime's actions", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn, swing }) => {
    swing();
    if (turn === 2) return combatResult("unreachable", 0, { premise: "no_confirmed_damage", observation: "No confirmed damage." });
  }));
  const [fightPlayer] = createFightActions({ bot: f.harness.bot, combat: f.combat, foes: f.foes, perception: f.perception, events: f.events });
  using _timers = f.clock.install();
  const result = await f.clock.settle(fightPlayer.execute(request, { signal: new AbortController().signal }), 60_000);
  assert.equal(result.fight?.outcome, "no_damage", JSON.stringify(result));
  const again = await f.clock.settle(fightPlayer.execute(request, { signal: new AbortController().signal }), 60_000);
  assert.match(again.status === "failed" ? again.error : "", /Earlier, \d+ swings/, "the refusal of a repeat stands on this runtime");
});

test("second of two in a row: another runtime's actions admit the same player and hold no entry of the test before", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("died", 0)));
  const [fightPlayer] = createFightActions({ bot: f.harness.bot, combat: f.combat, foes: f.foes, perception: f.perception, events: f.events });
  using _timers = f.clock.install();
  const result = await f.clock.settle(fightPlayer.execute(request, { signal: new AbortController().signal }), 60_000);
  assert.equal(result.fight?.outcome, "target_died", "admitted, not refused by the earlier test's record");
});
