import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { type FakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import type { CombatController, CombatOutcome } from "../../survival/index.js";
import { DEFAULT_COMBAT_POLICY } from "../../survival/policy/combat/contract.js";
import { serverPacedWallMs } from "../../world/world-age.js";
import { parseFightPlayerRequest, type FightPlayerResult } from "./contract.js";
import { combatResult, controllerLikeEngage, fightFixture, type FightFixtureOptions } from "./fight-player-fixtures.test.js";

type Fixture = ReturnType<typeof fightFixture>;

/** Run `fight_player` on the fixture to its result; `input` is the tool's own arguments. */
async function fight(f: Fixture, input: { player: string; stop_when?: object }, signal = new AbortController().signal): Promise<FightPlayerResult> {
  return f.clock.settle(f.fightPlayer.execute(parseFightPlayerRequest(input), { signal }), 600_000);
}

/** The fight evidence of a result that has some. */
function evidenceOf(result: FightPlayerResult) {
  assert.ok(result.fight, `no fight evidence: ${JSON.stringify(result)}`);
  return result.fight;
}

/** A fixture whose controller does nothing at its turns: only `satisfied`, a call-off or a cancel end it. */
function idleFight(options: FightFixtureOptions = {}) {
  const f = fightFixture((clock) => controllerLikeEngage(clock, () => undefined), options);
  return f;
}

// --- admission -----------------------------------------------------------------------------------------------------------

test("a player who is not loaded is refused with the name and a next step, no mark and no engagement", async () => {
  using f = idleFight();
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Nobody" });
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.error : "", /^\[FIGHT_TARGET_NOT_LOADED\] Nobody is not loaded near you\. .*go_to_player/);
  assert.equal(result.fight, null);
  assert.deepEqual([f.engaged.length, f.foes.list(), f.eventRows()], [0, [], []]);
});

test("a player who left the server is not loaded either", async () => {
  using f = idleFight();
  using _timers = f.clock.install();
  f.rival.leave();
  await f.clock.advance(100);
  const result = await fight(f, { player: "Rival" });
  assert.equal(result.status === "failed" && result.error.startsWith("[FIGHT_TARGET_NOT_LOADED]"), true);
});

test("the bot itself is refused as FIGHT_SELF", async () => {
  using f = idleFight();
  using _timers = f.clock.install();
  const result = await fight(f, { player: f.harness.bot.username });
  assert.match(result.status === "failed" ? result.error : "", /^\[FIGHT_SELF\] /);
  assert.equal(f.engaged.length, 0);
});

for (const { blocks, admitted } of [{ blocks: 9, admitted: false }, { blocks: 8, admitted: true }])
  test(`a player ${blocks} blocks away is ${admitted ? "admitted" : "refused"} at the contact range of 8`, async () => {
    using f = idleFight({ rivalAt: new Vec3(blocks, 64, 0) });
    using _timers = f.clock.install();
    const result = await fight(f, { player: "Rival", stop_when: { game_seconds: 1 } });
    assert.equal(f.engaged.length, admitted ? 1 : 0);
    if (admitted) assert.equal(evidenceOf(result).outcome, "goal_met");
    else {
      assert.equal(result.status === "failed" && result.error, `[FIGHT_TARGET_FAR] Rival is ${blocks.toFixed(1)} blocks away: go to them first (go_to_player).`);
      assert.deepEqual([f.foes.list(), f.eventRows()], [[], []], "a refusal marks no one");
    }
  });

// --- the engagement -------------------------------------------------------------------------------------------------------

test("the fight is the shared controller's: a pursuit of the target's entity, the player marked before the first turn", async () => {
  let markedAtStart: boolean | null = null;
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => {
    if (turn === 0) markedAtStart = f.foes.has("Rival");
    return combatResult("died", 1);
  }));
  using _timers = f.clock.install();
  await fight(f, { player: "Rival" });
  assert.deepEqual(f.engaged, [{ targetId: f.rivalId, movement: "pursue" }]);
  assert.equal(markedAtStart, true);
});

test("a hit the server confirms in the very tick the fight starts counts toward hits_landed", async () => {
  using f = fightFixture((clock) => {
    const inner = controllerLikeEngage(clock, () => undefined);
    // the hit lands as the engagement is entered: the request's listener must already be on
    return (...args) => {
      f.harness.combat.hurt(f.rivalId, f.harness.bot.entity.id, 2);
      return inner(...args);
    };
  });
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival", stop_when: { hits_landed: 1, game_seconds: 5 } });
  assert.deepEqual([evidenceOf(result).met, evidenceOf(result).hitsLanded], ["hits_landed", 1]);
});

test("target_farther_than names the distance to one decimal, so a target 8.4 blocks away does not read as 8 blocks against a limit of 8", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => void (turn === 3 && f.rival.moveTo(new Vec3(8.4, 64, 0)))));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival", stop_when: { target_farther_than: 8 } });
  assert.equal(evidenceOf(result).met, "target_farther_than");
  assert.match(evidenceOf(result).reason, /Rival was 8\.4 blocks away \(target_farther_than 8\)/);
});

for (const ticksPerSecond of [20, 10]) {
  test(`every stop_when field ends the fight goal_met and names itself (${ticksPerSecond} tps)`, async () => {
    const cases: { stop: object; met: string; act: (f: Fixture, turn: number) => void }[] = [
      { stop: { target_farther_than: 8 }, met: "target_farther_than", act: (f, turn) => void (turn === 3 && f.rival.moveTo(new Vec3(12, 64, 0))) },
      { stop: { my_health_at_most: 13 }, met: "my_health_at_most", act: (f, turn) => void (turn === 3 && f.harness.combat.setHealth(13)) },
      { stop: { target_health_at_most: 15 }, met: "target_health_at_most", act: (f, turn) => void (turn === 3 && f.harness.combat.hurt(f.rivalId, f.harness.bot.entity.id, 5)) },
      { stop: { hits_landed: 2 }, met: "hits_landed", act: (f, turn) => void ((turn === 3 || turn === 60) && f.harness.combat.hurt(f.rivalId, f.harness.bot.entity.id, 2)) },
      { stop: { game_seconds: 3 }, met: "game_seconds", act: () => undefined },
    ];
    for (const { stop, met, act } of cases) {
      const holder: { f?: Fixture } = {};
      using f = holder.f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => act(holder.f!, turn)), { ticksPerSecond });
      using _timers = f.clock.install();
      const age = f.harness.bot.time.age;
      const result = await fight(f, { player: "Rival", stop_when: stop });
      assert.equal(result.status, "succeeded", met);
      assert.equal(evidenceOf(result).outcome, "goal_met", met);
      assert.equal(evidenceOf(result).met, met);
      assert.equal(f.foes.has("Rival"), true, `${met}: the mark stays after a met goal`);
      if (met === "game_seconds") {
        const elapsed = f.harness.bot.time.age - age;
        assert.ok(elapsed >= 60 && elapsed <= 80, `3 game seconds took ${elapsed} ticks of world age at ${ticksPerSecond} tps`);
      }
    }
  });
}

test("game_seconds ends on the real-time backstop when the world age stops", async () => {
  using f = idleFight();
  using _timers = f.clock.install();
  f.harness.server.stop();
  const age = f.harness.bot.time.age;
  const started = f.clock.now();
  const result = await fight(f, { player: "Rival", stop_when: { game_seconds: 3 } });
  assert.equal(evidenceOf(result).met, "game_seconds");
  assert.equal(f.harness.bot.time.age, age, "the world age stood still");
  assert.ok(f.clock.now() - started >= serverPacedWallMs(60), "it waited out the backstop");
});

test("with no stop_when the target's death ends it target_died and the mark is kept", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn, swing }) => (turn < 2 ? swing() : combatResult("died", 0))));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" });
  assert.equal(result.status, "succeeded");
  assert.deepEqual([evidenceOf(result).outcome, evidenceOf(result).met, evidenceOf(result).swings, evidenceOf(result).marked], ["target_died", null, 2, true]);
  assert.deepEqual(f.foes.list(), ["Rival"]);
});

test("a target who left ends target_lost, with the mark kept", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("target_lost", 0)));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" });
  assert.deepEqual([result.status, evidenceOf(result).outcome, evidenceOf(result).marked], ["succeeded", "target_lost", true]);
});

test("the bot's own death ends bot_died and the failure says it", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("bot_died", 0)));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" });
  assert.equal(result.status, "failed");
  assert.equal(evidenceOf(result).outcome, "bot_died");
});

// --- who counts as an attacker after the fight ------------------------------------------------------------------------------

test("after goal_met the target who hit back is forgotten, and a hit after the end names it again", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => {
    if (turn === 2) f.harness.combat.hurtBot(2, f.rivalId, undefined, "player_attack");
    if (turn === 5) assert.equal(f.perception.attackerIds.has(f.rivalId), true, "the hit during the fight named the marked target an attacker");
  }));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival", stop_when: { game_seconds: 1 } });
  assert.equal(evidenceOf(result).outcome, "goal_met");
  assert.equal(evidenceOf(result).hitsTaken, 1);
  assert.equal(f.perception.attackerIds.has(f.rivalId), false, "the end forgot the attacker");
  await f.clock.advance(1_500);
  f.harness.combat.hurtBot(2, f.rivalId, undefined, "player_attack");
  assert.equal(f.perception.attackerIds.has(f.rivalId), true, "only a hit after the end re-arms the defence");
});

// --- the ends that are not a met goal ------------------------------------------------------------------------------------------

/** The controller's end when swings in reach hurt no one (`quarry-progress.ts`): `ticks` of world age after the fight began, swinging each turn or not at all. */
function findsNoDamage(world: () => { time: { age: number } }, ticks: number, swinging: boolean): (clock: FakeClock) => CombatController["engage"] {
  return (clock) => {
    let started: number | null = null;
    return controllerLikeEngage(clock, ({ swing }) => {
      started ??= world().time.age;
      if (swinging) swing();
      if (world().time.age - started < ticks) return undefined;
      return combatResult("unreachable", 0, { premise: "no_confirmed_damage", observation: "No confirmed damage." });
    });
  };
}

test("swings that hurt no one end no_damage with the server's possible causes, and a second fight_player is refused with the same counts", async () => {
  using f = fightFixture(findsNoDamage(() => f.harness.bot, 600, true));
  using _timers = f.clock.install();
  const first = await fight(f, { player: "Rival" });
  assert.equal(first.status, "partial");
  assert.equal(evidenceOf(first).outcome, "no_damage");
  const swings = evidenceOf(first).swings;
  assert.ok(swings > 0);
  const error = first.status === "partial" ? first.error : "";
  const ticks = Number(/ in (\d+) game ticks/.exec(error)?.[1]);
  assert.ok(ticks >= 600 && ticks < 640, `the fight lasted ${ticks} ticks of world age`);
  assert.equal(
    error,
    `[FIGHT_NO_DAMAGE] ${swings} swings in the fight, none hurt Rival in ${ticks} game ticks: the server may forbid fighting players (pvp off), Rival blocked every hit (a shield), or Rival cannot be hurt (creative or spectator mode).`,
  );
  const engagedBefore = f.engaged.length;
  const second = await fight(f, { player: "Rival" });
  assert.equal(f.engaged.length, engagedBefore, "no engagement");
  assert.equal(second.fight, null);
  assert.match(second.status === "failed" ? second.error : "", new RegExp(`^\\[FIGHT_NO_DAMAGE\\] Earlier, ${swings} swings in the fight, none hurt Rival in ${ticks} game ticks: .*No new fight was started: it clears when a player is seen hurting them`));
});

test("the no-damage refusal ends when another player is seen hurting the target: the next fight is admitted", async () => {
  using f = fightFixture(findsNoDamage(() => f.harness.bot, 100, true));
  using _timers = f.clock.install();
  await fight(f, { player: "Rival" });
  assert.equal((await fight(f, { player: "Rival" })).fight, null, "refused while the record stands");
  f.harness.combat.hurt(f.rivalId, f.bystanderId, 2);
  const engagedBefore = f.engaged.length;
  const third = await fight(f, { player: "Rival" });
  assert.equal(f.engaged.length, engagedBefore + 1, "admitted once a player was seen hurting them");
  assert.equal(evidenceOf(third).outcome, "no_damage");
});

test("a target that left clears the no-damage refusal: it comes back under the same id and is admitted", async () => {
  using f = fightFixture(findsNoDamage(() => f.harness.bot, 100, true));
  using _timers = f.clock.install();
  await fight(f, { player: "Rival" });
  f.rival.kill();
  await f.clock.advance(1_500);
  assert.equal(f.harness.bot.players.Rival?.entity?.id, f.rivalId, "the same entity id came back");
  const engagedBefore = f.engaged.length;
  await fight(f, { player: "Rival" });
  assert.equal(f.engaged.length, engagedBefore + 1);
});

test("a fight that hurt the target and then ran dry is unreachable with its hits, not no_damage, and the next fight is admitted", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn, swing }) => {
    swing();
    if (turn === 1) f.harness.combat.hurt(f.rivalId, f.harness.bot.entity.id, 2);
    return turn === 5 ? combatResult("unreachable", 0, { premise: "no_confirmed_damage", observation: "No confirmed damage." }) : undefined;
  }));
  using _timers = f.clock.install();
  const first = await fight(f, { player: "Rival" });
  assert.deepEqual([evidenceOf(first).hitsLanded, evidenceOf(first).outcome], [1, "unreachable"]);
  assert.equal(evidenceOf(first).reason, `[FIGHT_UNREACHABLE] You landed 1 hit on Rival, then none for ${DEFAULT_COMBAT_POLICY.quarry_wait_ticks} game ticks: they keep out of reach or block every hit (a shield).`);
  assert.equal(f.registry.noDamage(f.rivalId), null);
  const engagedBefore = f.engaged.length;
  await fight(f, { player: "Rival" });
  assert.equal(f.engaged.length, engagedBefore + 1);
});

test("the reason keeps the health that held, not the one after the handoff healed the bot", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => void (turn === 3 && f.harness.combat.setHealth(9.26))), {
    finish: async () => { f.harness.combat.setHealth(16); return { kind: "safe", basis: "clear", position: { x: 0, y: 64, z: 0 }, observedAt: 1 }; },
  });
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival", stop_when: { my_health_at_most: 13 } });
  assert.equal(evidenceOf(result).reason, "you stopped: your health was 9.3 (my_health_at_most 13)");
  assert.equal(evidenceOf(result).health, 16, "the result's own health is the current one");
});

test("the reason keeps the distance that held when the target steps back in before the fight lets go", async () => {
  using f = fightFixture((clock) => {
    const inner = controllerLikeEngage(clock, ({ turn }) => void (turn === 3 && f.rival.moveTo(new Vec3(9, 64, 0))));
    return async (...args) => {
      const ended = await inner(...args);
      f.rival.moveTo(new Vec3(3, 64, 0));
      await clock.advance(100);
      return ended;
    };
  });
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival", stop_when: { target_farther_than: 8 } });
  assert.match(evidenceOf(result).reason, /Rival was 9\.0 blocks away/);
});

test("a recovery that stopped at or over the floor is too_hurt in the controller's words, with no false claim about the floor", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("capability_blocked", 0, { reason: "recovery", observation: "Recovery stopped at health 14." })), { health: 14 });
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" });
  assert.equal(evidenceOf(result).outcome, "too_hurt");
  assert.equal(evidenceOf(result).reason, "[FIGHT_TOO_HURT] The controller could not recover before it swings. Recovery stopped at health 14.");
});

test("with no swing made the end is no_hit, and nothing is recorded: the next fight is admitted", async () => {
  using f = fightFixture(findsNoDamage(() => f.harness.bot, 100, false));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" });
  assert.equal(evidenceOf(result).outcome, "no_hit");
  assert.match(result.status === "failed" ? result.error : "", /^\[FIGHT_NO_HIT\] No swing reached Rival in \d+ game ticks\.$/);
  const engagedBefore = f.engaged.length;
  await fight(f, { player: "Rival" });
  assert.equal(f.engaged.length, engagedBefore + 1);
});

test("a recovery block below the floor ends too_hurt and the text names the health and engage_min_health", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("capability_blocked", 0, { reason: "recovery", observation: "No food remains." })), { health: 10 });
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" });
  assert.equal(evidenceOf(result).outcome, "too_hurt");
  assert.equal(result.status === "failed" && result.error, `[FIGHT_TOO_HURT] Health 10 is below engage_min_health ${DEFAULT_COMBAT_POLICY.engage_min_health}, so the controller recovers before it swings: eat or rest first, or lower the floor with set_survival_policy. No food remains.`);
});

test("another route that no route reaches is unreachable with the controller's own words", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("unreachable", 0, { observation: "no path within 32 blocks" })));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" });
  assert.equal(evidenceOf(result).outcome, "unreachable");
  assert.match(result.status === "failed" ? result.error : "", /^\[FIGHT_UNREACHABLE\] No route reached Rival: no path within 32 blocks/);
});

test("any other combat failure ends failed with the observation", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("failed", 0, { observation: "Combat controller is already engaged." })));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" });
  assert.equal(evidenceOf(result).outcome, "failed");
  assert.match(result.status === "failed" ? result.error : "", /already engaged/);
});

test("a request stopped from outside ends interrupted, keeps the mark and says it was not a call-off", async () => {
  const stop = new AbortController();
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => void (turn === 3 && stop.abort("another request"))));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" }, stop.signal);
  assert.equal(result.status, "cancelled");
  assert.equal(evidenceOf(result).outcome, "interrupted");
  assert.equal(evidenceOf(result).marked, true);
  assert.equal(f.registry.size(), 0);
  assert.deepEqual(f.foes.list(), ["Rival"]);
  assert.equal(result.handoff?.kind, "interrupted", "the handoff was not attempted on a stopped request");
});

// --- the result and the events --------------------------------------------------------------------------------------------------

test("the result text states the end, both hit counts, both healths and that the mark stays", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn, swing }) => {
    if (turn === 3) { swing(); f.harness.combat.hurt(f.rivalId, f.harness.bot.entity.id, 5); }
  }));
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival", stop_when: { hits_landed: 1 } });
  const text = f.fightPlayer.formatResult(result);
  assert.equal(text, [
    "Fight with Rival: you stopped: you landed 1 hit (hits_landed 1).",
    "Hits landed 1, taken 0, swings 1; your health 20; Rival's health 15.",
    "Rival stays marked: if they hit you, your reflexes hit back; call_off_fight drops the mark.",
  ].join("\n"));
});

test("a target whose health was never seen reads unknown in the text", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("target_lost", 0)));
  using _timers = f.clock.install();
  Reflect.deleteProperty(f.rival.entity()!.metadata, f.harness.bot.registry.entitiesByName.player!.metadataKeys!.indexOf("health"));
  const text = f.fightPlayer.formatResult(await fight(f, { player: "Rival" }));
  assert.match(text, /; Rival's health unknown\./);
});

test("a fight leaves a foe_mark row for the mark and a fight_ended row for its end, and no row for a refusal", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn, swing }) => {
    if (turn === 0) swing();
    return turn === 1 ? combatResult("died", 0) : undefined;
  }));
  using _timers = f.clock.install();
  await fight(f, { player: "Nobody" });
  assert.deepEqual(f.eventRows(), []);
  await fight(f, { player: "Rival" });
  assert.deepEqual(f.eventRows(), [
    { type: "foe_mark", payload: { username: "Rival", state: "marked", why: "fight_player" } },
    { type: "fight_ended", payload: { target: "Rival", outcome: "target_died", met: null, hitsLanded: 0, hitsTaken: 0, swings: 1, marked: true } },
  ]);
  await fight(f, { player: "Rival" });
  assert.equal(f.eventRows().filter((row) => row.type === "foe_mark").length, 1, "a player already marked is not marked again");
});

const UNSAFE_HANDOFF = { kind: "unsafe" as const, reason: "Standing in lava.", position: { x: 0, y: 64, z: 0 }, observedAt: 1 };

// Each way a fight ends: the watch's listener is gone, the registry is empty, a `fight_ended` row was written once, and the clock moved
// well past the old game_seconds deadline wakes nothing (T6).
interface FightExit {
  readonly name: string;
  readonly outcome: string;
  /** What the scripted engagement does at its `turn`; a returned result ends it. */
  readonly turn: (f: Fixture, stop: AbortController, turn: number) => CombatOutcome | void;
  readonly finish?: CombatController["finish"];
  readonly rejects?: RegExp;
}
const endAtTurn2 = (turn: number) => (turn === 2 ? combatResult("died", 0) : undefined);
const EXITS: readonly FightExit[] = [
  { name: "game_seconds goal_met", outcome: "goal_met", turn: () => undefined },
  { name: "called_off", outcome: "called_off", turn: (f, _stop, turn) => void (turn === 2 && void f.callOffFight.execute({ player: "Rival" }, { signal: new AbortController().signal })) },
  { name: "interrupted", outcome: "interrupted", turn: (_f, stop, turn) => void (turn === 2 && stop.abort("another request")) },
  { name: "target_died", outcome: "target_died", turn: (_f, _stop, turn) => endAtTurn2(turn) },
  { name: "unsafe handoff", outcome: "target_died", turn: (_f, _stop, turn) => endAtTurn2(turn), finish: async () => UNSAFE_HANDOFF },
  { name: "a thrown engagement", outcome: "failed", rejects: /the controller broke/, turn: (_f, _stop, turn) => { if (turn === 2) throw new Error("the controller broke"); } },
];

for (const exit of EXITS)
  test(`a fight that ends by ${exit.name} leaves no listener, no registry entry and one fight_ended row, and wakes nothing later`, async () => {
    const holder: { f?: Fixture } = {};
    const stop = new AbortController();
    using f = holder.f = fightFixture((clock) => controllerLikeEngage(clock, ({ turn }) => exit.turn(holder.f!, stop, turn)), { finish: exit.finish });
    using _timers = f.clock.install();
    const onBot = listenersAddedSince(f.harness.bot);
    const onClient = listenersAddedSince(f.harness.bot._client);
    const running = f.fightPlayer.execute(parseFightPlayerRequest({ player: "Rival", stop_when: { game_seconds: 1 } }), { signal: stop.signal });
    if (exit.rejects) await assert.rejects(f.clock.settle(running, 600_000), exit.rejects);
    else assert.equal((await f.clock.settle(running, 600_000)).fight?.outcome, exit.outcome);
    assert.equal(onClient("damage_event"), 0);
    for (const event of ["entityGone", "physicsTick"]) assert.equal(onBot(event), 0, event);
    assert.equal(f.registry.size(), 0);
    const rows = f.eventRows().filter((row) => row.type === "fight_ended");
    assert.deepEqual(rows.map((row) => row.payload.outcome), [exit.outcome], "one fight_ended row, written on every exit");
    await f.clock.advance(serverPacedWallMs(40) * 2);
    assert.deepEqual(f.eventRows().filter((row) => row.type === "fight_ended").length, 1, "nothing woke after the end");
  });

test("a request already stopped when it starts ends interrupted, keeps the mark, and engages nobody", async () => {
  using f = idleFight();
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" }, AbortSignal.abort("another request"));
  assert.equal(evidenceOf(result).outcome, "interrupted");
  assert.equal(result.handoff?.kind, "interrupted");
  assert.deepEqual(f.foes.list(), ["Rival"]);
  assert.equal(f.registry.size(), 0);
});

test("a stop that arrives while the body is handed back ends interrupted, not failed", async () => {
  const stop = new AbortController();
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("died", 0)), {
    finish: async () => { stop.abort("another request"); throw stop.signal.reason; },
  });
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" }, stop.signal);
  assert.equal(evidenceOf(result).outcome, "target_died", "the fight itself had ended");
  assert.equal(result.handoff?.kind, "interrupted");
  assert.equal(f.registry.size(), 0);
});

test("an unsafe handoff makes the result partial with the handoff's words and the code", async () => {
  using f = fightFixture((clock) => controllerLikeEngage(clock, () => combatResult("died", 0)), { finish: async () => UNSAFE_HANDOFF });
  using _timers = f.clock.install();
  const result = await fight(f, { player: "Rival" });
  assert.equal(result.status, "partial");
  assert.match(result.status === "partial" ? result.error : "", /\[FIGHT_UNSAFE_HANDOFF\] Standing in lava\./);
  assert.equal(evidenceOf(result).outcome, "target_died");
});
