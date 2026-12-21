import assert from "node:assert/strict";
import test from "node:test";
import { ActionRunner } from "../../session/action-runner.js";
import { stubAction } from "../../session/action-runner-fixtures.test.js";
import { parseFightPlayerRequest, type FightPlayerResult } from "./contract.js";
import { combatResult, controllerLikeEngage, fightFixture } from "./fight-player-fixtures.test.js";

const callOffRequest = { player: "Rival" };
const context = () => ({ signal: new AbortController().signal });

test("call_off_fight during the fight ends it called_off, drops the mark, and says so on both sides", async () => {
  let callOff: ReturnType<typeof f.callOffFight.execute> | undefined;
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn, swing }) => {
    swing();
    if (turn === 3) callOff = f.callOffFight.execute(callOffRequest, context());
  }));
  using _timers = f.clock.install();
  const result = await f.clock.settle(f.fightPlayer.execute(parseFightPlayerRequest({ player: "Rival" }), context()), 60_000);
  assert.equal(result.status, "succeeded");
  assert.deepEqual([result.fight?.outcome, result.fight?.marked, result.fight?.swings], ["called_off", false, 4]);
  assert.match(result.fight?.reason ?? "", /you called it off/);
  const off = await callOff!;
  assert.deepEqual([off.status, "wasMarked" in off && off.wasMarked, "fightEnded" in off && off.fightEnded], ["succeeded", true, true]);
  assert.deepEqual(f.foes.list(), []);
  assert.equal(f.registry.size(), 0);
  assert.deepEqual(f.eventRows().map((row) => [row.type, row.payload.state ?? row.payload.outcome, row.payload.why ?? row.payload.marked]), [
    ["foe_mark", "marked", "fight_player"],
    ["foe_mark", "unmarked", "call_off_fight"],
    ["fight_ended", "called_off", false],
  ]);
});

test("call_off_fight with a mark and no fight drops the mark and ends nothing", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("died", 0)));
  using _timers = f.clock.install();
  await f.clock.settle(f.fightPlayer.execute(parseFightPlayerRequest({ player: "Rival" }), context()), 60_000);
  assert.deepEqual(f.foes.list(), ["Rival"], "the fight ended and kept the mark");
  const off = await f.callOffFight.execute(callOffRequest, context());
  assert.deepEqual([off.status === "succeeded" && off.wasMarked, off.status === "succeeded" && off.fightEnded], [true, false]);
  assert.deepEqual(f.foes.list(), []);
  assert.equal(f.callOffFight.formatResult(off), "Dropped the mark on Rival: if they hit you now, only your brain hears of it, your reflexes do not answer until fight_player marks them again. No fight with Rival was running.");
});

test("call_off_fight with neither a mark nor a fight changes nothing, writes no row and says so", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => undefined));
  const off = await f.callOffFight.execute({ player: "Stranger" }, context());
  assert.deepEqual([off.status === "succeeded" && off.wasMarked, off.status === "succeeded" && off.fightEnded], [false, false]);
  assert.deepEqual(f.eventRows(), []);
  assert.equal(f.callOffFight.formatResult(off), "Stranger was not marked and no fight with them was running: nothing changed.");
});

test("after a call-off a hit from that player names no attacker: the reflexes do not answer it", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => void (turn === 3 && f.callOffFight.execute(callOffRequest, context()))));
  using _timers = f.clock.install();
  await f.clock.settle(f.fightPlayer.execute(parseFightPlayerRequest({ player: "Rival" }), context()), 60_000);
  f.harness.combat.hurtBot(2, f.rivalId, undefined, "player_attack");
  assert.equal(f.perception.attackerIds.has(f.rivalId), false);
});

test("the control action runs beside the running fight in the action runner, and the next action starts once it ended", async () => {
  const runner = new ActionRunner();
  let callOff: Promise<unknown> | undefined;
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => {
    if (turn === 3) callOff = runner.run(f.callOffFight, callOffRequest);
  }));
  using _timers = f.clock.install();
  const fight = await f.clock.settle(runner.run(f.fightPlayer, { player: "Rival" }), 60_000);
  assert.equal("fight" in fight.result && fight.result.fight?.outcome, "called_off");
  const off = (await callOff) as { result: { wasMarked: boolean; fightEnded: boolean } };
  assert.deepEqual([off.result.wasMarked, off.result.fightEnded], [true, true]);
  let ran = 0;
  const next = await runner.run(stubAction(async () => (ran += 1, { status: "succeeded" })), { block_name: "stone" });
  assert.equal(next.result.status, "succeeded");
  assert.equal(ran, 1, "the body was handed back: the next action ran");
  assert.equal(runner.status().busy, false);
});

test("the same result type reaches the brain whichever way the request ended: a refusal, a death, a partial, an interrupt, an unsafe handoff", async () => {
  const unsafe = { kind: "unsafe" as const, reason: "Standing in lava.", position: { x: 0, y: 64, z: 0 }, observedAt: 1 };
  const noDamage = () => combatResult("unreachable", 3, { premise: "no_confirmed_damage", observation: "No confirmed damage." });
  const stop = new AbortController();
  const ends: { name: string; player: string; engage: () => ReturnType<typeof combatResult> | void; finish?: () => Promise<typeof unsafe>; signal?: AbortSignal }[] = [
    { name: "refusal", player: "Nobody", engage: () => undefined },
    { name: "death", player: "Rival", engage: () => combatResult("died", 0) },
    { name: "partial", player: "Rival", engage: noDamage },
    { name: "interrupt", player: "Rival", engage: () => void stop.abort("another request"), signal: stop.signal },
    { name: "unsafe handoff", player: "Rival", engage: () => combatResult("died", 0), finish: async () => unsafe },
  ];
  for (const end of ends) {
    using f = fightFixture((clock) => controllerLikeEngage(clock, end.engage), { finish: end.finish });
    using _timers = f.clock.install();
    const result: FightPlayerResult = await f.clock.settle(f.fightPlayer.execute(parseFightPlayerRequest({ player: end.player }), { signal: end.signal ?? new AbortController().signal }), 60_000);
    assert.ok(f.fightPlayer.outputSchema.safeParse({ action: "fight_player", durationMs: 1, result }).success, end.name);
  }
});
