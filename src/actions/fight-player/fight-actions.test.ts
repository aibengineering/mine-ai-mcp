// `createFightActions`: the two actions it builds share one registry, so the one that ends a fight finds the one that began it.
import assert from "node:assert/strict";
import test from "node:test";
import { parseFightPlayerRequest } from "./contract.js";
import { createFightActions } from "./fight-actions.js";
import { controllerLikeEngage, fightFixture } from "./fight-player-fixtures.test.js";

test("call_off_fight of the built pair ends the fight_player of the same pair", async () => {
  const holder: { callOff?: Promise<unknown> } = {};
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => {
    if (turn === 2) holder.callOff = callOffFight.execute({ player: "Rival" }, { signal: new AbortController().signal });
  }));
  const [fightPlayer, callOffFight] = createFightActions({ bot: f.harness.bot, combat: f.combat, foes: f.foes, perception: f.perception, events: f.events });
  assert.deepEqual([fightPlayer.name, callOffFight.name], ["fight_player", "call_off_fight"]);
  using _timers = f.clock.install();
  const result = await f.clock.settle(fightPlayer.execute(parseFightPlayerRequest({ player: "Rival" }), { signal: new AbortController().signal }), 60_000);
  assert.equal(result.fight?.outcome, "called_off", JSON.stringify(result));
  const off = (await holder.callOff) as { fightEnded: boolean };
  assert.equal(off.fightEnded, true, "the call-off found the fight in the registry of its own pair");
});
