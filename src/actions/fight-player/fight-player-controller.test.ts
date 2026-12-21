// `fight_player` over the real combat controller on the shared fake bot: what the scripted-engage tests in fight-player.test.ts assume of it.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { ActionRunner } from "../../session/action-runner.js";
import { stubAction } from "../../session/action-runner-fixtures.test.js";
import { unexpectedEngage } from "../../test-support/combat.js";
import { entityHealth } from "../../world/end-fight.js";
import { parseFightPlayerRequest, type FightPlayerResult } from "./contract.js";
import { fightFixture } from "./fight-player-fixtures.test.js";

const context = () => ({ signal: new AbortController().signal });
const realFixture = (ticksPerSecond: number, rivalAt?: Vec3) =>
  fightFixture(() => unexpectedEngage, { ticksPerSecond, realController: true, ...(rivalAt && { rivalAt }) });

/** The fight's result, once the fake clock has run it out within `maxMs` of fake time. */
async function runFight(f: ReturnType<typeof realFixture>, request: unknown, maxMs = 60_000): Promise<FightPlayerResult> {
  return f.clock.settle(f.fightPlayer.execute(parseFightPlayerRequest(request), context()), maxMs);
}

for (const ticksPerSecond of [20, 10]) {
  test(`hits_landed 2 ends goal_met on server-confirmed hits, keeps the mark and hands the body back (${ticksPerSecond} tps)`, async () => {
    using f = realFixture(ticksPerSecond);
    using _timers = f.clock.install();
    const result = await runFight(f, { player: "Rival", stop_when: { hits_landed: 2 } });
    assert.deepEqual([result.fight?.outcome, result.fight?.met, result.fight?.hitsLanded], ["goal_met", "hits_landed", 2], JSON.stringify(result));
    assert.deepEqual(f.foes.list(), ["Rival"]);
    assert.equal(result.handoff?.kind, "safe");
    assert.equal(f.registry.size(), 0);
  });

  // target_farther_than 3 must not end a fight on a gap the fight made itself.
  for (const { name, rivalAt, hits } of [
    { name: "a still player knocked back by the bot's own hit is hit again", rivalAt: undefined, hits: 2 },
    { name: "a player standing beyond the distance at the start is walked up to and hit", rivalAt: new Vec3(5, 64, 0), hits: 1 },
  ])
    test(`${name} (${ticksPerSecond} tps)`, async () => {
      using f = realFixture(ticksPerSecond, rivalAt);
      using _timers = f.clock.install();
      const result = await runFight(f, { player: "Rival", stop_when: { target_farther_than: 3, hits_landed: hits } });
      assert.deepEqual([result.fight?.met, result.fight?.hitsLanded], ["hits_landed", hits], JSON.stringify(result.fight));
    });

  test(`after goal_met the mark stays and the next action and a second fight_player run to their results (${ticksPerSecond} tps)`, async () => {
    using f = realFixture(ticksPerSecond);
    using _timers = f.clock.install();
    const runner = new ActionRunner();
    const first = await f.clock.settle(runner.run(f.fightPlayer, { player: "Rival", stop_when: { hits_landed: 1 } }), 60_000);
    assert.equal("fight" in first.result && first.result.fight?.outcome, "goal_met");
    assert.deepEqual(f.foes.list(), ["Rival"]);
    let ran = 0;
    const next = await f.clock.settle(runner.run(stubAction(async () => (ran += 1, { status: "succeeded" })), { block_name: "stone" }), 60_000);
    assert.deepEqual([next.result.status, ran], ["succeeded", 1], "the body was handed back");
    await f.clock.advance(1_500);
    const second = await f.clock.settle(runner.run(f.fightPlayer, { player: "Rival", stop_when: { hits_landed: 1 } }), 60_000);
    assert.equal("fight" in second.result && second.result.fight?.outcome, "goal_met", JSON.stringify(second.result));
  });

  test(`call_off_fight while the real controller fights ends it called_off at once and drops the mark (${ticksPerSecond} tps)`, async () => {
    using f = realFixture(ticksPerSecond);
    using _timers = f.clock.install();
    const fight = f.fightPlayer.execute(parseFightPlayerRequest({ player: "Rival" }), context());
    await f.clock.advance(1_500);
    assert.equal(f.registry.size(), 1, "the fight is running");
    const off = await f.callOffFight.execute({ player: "Rival" }, context());
    assert.deepEqual([off.status === "succeeded" && off.wasMarked, off.status === "succeeded" && off.fightEnded], [true, true]);
    const result = await f.clock.settle(fight, 60_000);
    assert.deepEqual([result.fight?.outcome, result.fight?.marked], ["called_off", false], JSON.stringify(result));
    assert.equal(result.handoff?.kind, "safe", "the controller handed the body back");
    assert.equal(f.registry.size(), 0);
  });
}

test("a call-off ends the fight while the server is stopped: world age stands, the fight still ends", async () => {
  using f = realFixture(20);
  using _timers = f.clock.install();
  f.harness.server.stop();
  const ageBefore = f.harness.bot.time.age;
  const fight = f.fightPlayer.execute(parseFightPlayerRequest({ player: "Rival" }), context());
  await f.clock.advance(5_000);
  assert.equal(f.registry.size(), 1, "the fight waits for a server that does not answer");
  await f.callOffFight.execute({ player: "Rival" }, context());
  const result = await f.clock.settle(fight, 60_000);
  assert.equal(result.fight?.outcome, "called_off", JSON.stringify(result));
  assert.equal(f.harness.bot.time.age, ageBefore, "no world tick passed");
  assert.equal(f.registry.size(), 0);
});

test("a second marked player who hit the bot is answered inside the fight: the controller's engagement carries the marks", async () => {
  using f = realFixture(20);
  using _timers = f.clock.install();
  f.foes.mark("Bystander");
  f.harness.combat.hurtBot(1, f.bystanderId, undefined, "player_attack");
  // Three hits: both stand at the same distance, and another attacker is taken first only when strictly nearer (`FightWeapons.contact`).
  await runFight(f, { player: "Rival", stop_when: { hits_landed: 3 } });
  const bystander = f.harness.bot.entities[f.bystanderId]!;
  assert.ok((entityHealth(f.harness.bot, bystander) ?? 20) < 20, "the marked player who hit the bot was hit back");
});

test("the target's death resolves it, and its respawn under the same entity id is fought again (no stale resolved id)", async () => {
  using f = realFixture(20);
  using _timers = f.clock.install();
  f.rival.kill();
  await f.clock.advance(2_000);
  assert.equal(f.perception.resolvedIds.has(f.rivalId), false, "entityGone cleared the id the respawned player keeps");
  assert.equal(f.rival.entity()?.id, f.rivalId, "the respawn kept its entity id");
  const result = await runFight(f, { player: "Rival", stop_when: { hits_landed: 1 } });
  assert.deepEqual([result.fight?.outcome, result.fight?.hitsLanded], ["goal_met", 1], JSON.stringify(result));
});
