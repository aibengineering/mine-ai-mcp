import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { serverPacedWallMs } from "../../world/world-age.js";
import { type FakeClock, createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import type { StopWhen } from "./contract.js";
import { type FightWatch, watchFight } from "./fight-watch.js";

/** A bot at the origin, a player two blocks east and a second player, on a mocked clock the world age follows. */
function watchFixture(stopWhen: StopWhen, ticksPerSecond = 20) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, position: new Vec3(0, 64, 0), server: { ticksPerSecond } });
  const rival = harness.otherPlayers.join("Rival", new Vec3(2, 64, 0));
  const bystander = harness.otherPlayers.join("Bystander", new Vec3(-2, 64, 0));
  const target = rival.entity()!;
  return { harness, clock, rival, bystander, target, timers: clock.install(), stopWhen, watch: () => watchFight(harness.bot, target, stopWhen) };
}

/** The server ticks that passed until the watch was satisfied, asked ten times a time packet, for at most `packets` of them. */
async function serverTicksUntilSatisfied(clock: FakeClock, watch: FightWatch, ticksPerSecond: number, packets: number): Promise<number> {
  const packetMs = (1_000 * 20) / ticksPerSecond;
  let waitedMs = 0;
  while (!watch.satisfied() && waitedMs < packets * packetMs) {
    await clock.advance(packetMs / 10);
    waitedMs += packetMs / 10;
  }
  return (waitedMs * ticksPerSecond) / 1_000;
}

test("hits landed counts a hit by the bot on the target; another player's hit on the target and a hit on someone else are not counted", async () => {
  const f = watchFixture({});
  using _timers = f.timers;
  using watch = f.watch();
  f.harness.combat.hurt(f.target.id, f.bystander.entity()!.id, 2);
  assert.equal(watch.hitsLanded, 0, "the Bystander hit the target");
  await f.clock.advance(1_500);
  f.harness.combat.hurt(f.bystander.entity()!.id, f.harness.bot.entity.id, 2);
  assert.equal(watch.hitsLanded, 0, "the bot hit the Bystander, not the target");
  f.harness.combat.hurt(f.target.id, f.harness.bot.entity.id, 2);
  assert.equal(watch.hitsLanded, 1);
});

test("hits taken counts a hit on the bot caused by the target and no other", async () => {
  const f = watchFixture({});
  using _timers = f.timers;
  using watch = f.watch();
  f.harness.combat.hurtBot(2, f.bystander.entity()!.id, undefined, "player_attack");
  assert.equal(watch.hitsTaken, 0);
  await f.clock.advance(1_500);
  f.harness.combat.hurtBot(2, f.target.id, undefined, "player_attack");
  assert.equal(watch.hitsTaken, 1);
});

test("the listener is gone when the watch is disposed", () => {
  const f = watchFixture({});
  using _timers = f.timers;
  const added = listenersAddedSince(f.harness.bot._client);
  const watch = f.watch();
  assert.equal(added("damage_event"), 1);
  watch[Symbol.dispose]();
  assert.equal(added("damage_event"), 0);
});

test("target_farther_than holds only beyond the distance: at it, not; a hair past it, yes", async () => {
  const f = watchFixture({ target_farther_than: 8 });
  using _timers = f.timers;
  using watch = f.watch();
  // x 8 is 6 blocks from where the fight began: past the walk-up, only the distance decides.
  await f.clock.advance(10_000);
  f.target.position.set(8, 64, 0);
  assert.equal(watch.satisfied(), false);
  f.target.position.set(8.01, 64, 0);
  assert.equal(watch.satisfied(), true);
  assert.equal(watch.met, "target_farther_than");
});

// A gap the fight made is not the target getting away (`fight-watch.ts`): in reach, or still by where it stood at the last push.
test("a player 6 blocks from where the fight began is not away yet; a hair past 6 is", () => {
  const f = watchFixture({ target_farther_than: 3 });
  using _timers = f.timers;
  using watch = f.watch();
  f.target.position.set(8, 64, 0);
  assert.equal(watch.satisfied(), false);
  f.target.position.set(8.01, 64, 0);
  assert.equal(watch.satisfied(), true);
});

test("a player in reach is not away, at 3.2 blocks feet to feet; at 3.4 it is", async () => {
  const f = watchFixture({ target_farther_than: 3 });
  using _timers = f.timers;
  using watch = f.watch();
  await f.clock.advance(10_000);
  f.target.position.set(3.2, 64, 0);
  assert.equal(watch.satisfied(), false);
  f.target.position.set(3.4, 64, 0);
  assert.equal(watch.satisfied(), true);
});

for (const ticksPerSecond of [20, 10])
  test(`a pushed player that stays beyond the distance holds after 100 to 120 server ticks, at ${ticksPerSecond} tps`, async () => {
    const f = watchFixture({ target_farther_than: 3 }, ticksPerSecond);
    using _timers = f.timers;
    using watch = f.watch();
    f.target.position.set(5, 64, 0);
    const serverTicks = await serverTicksUntilSatisfied(f.clock, watch, ticksPerSecond, 20);
    assert.equal(watch.met, "target_farther_than");
    assert.ok(serverTicks >= 100 && serverTicks <= 120, `${serverTicks} server ticks`);
  });

/** What happens once the first walk-up has run out, and whether the distance stop then holds. */
const HITS_AFTER_THE_WALK_UP: readonly { name: string; happens: (f: ReturnType<typeof watchFixture>) => void; holds: boolean }[] = [
  {
    name: "a hit of the bot starts the walk-up again",
    happens: (f) => {
      f.target.position.set(5, 64, 0);
      f.harness.combat.hurt(f.target.id, f.harness.bot.entity.id, 2);
      f.target.position.set(7, 64, 0);
    },
    holds: false,
  },
  {
    name: "a hit of the target on the bot starts the walk-up again: the bot was pushed, not the target gone",
    happens: (f) => {
      f.harness.combat.hurtBot(2, f.target.id, undefined, "player_attack");
      f.harness.bot.entity.position.set(-2, 64, 0);
    },
    holds: false,
  },
  {
    name: "another player's hit on the target starts no walk-up",
    happens: (f) => {
      f.target.position.set(5, 64, 0);
      f.harness.combat.hurt(f.target.id, f.bystander.entity()!.id, 2);
    },
    holds: true,
  },
];

for (const { name, happens, holds } of HITS_AFTER_THE_WALK_UP)
  test(name, async () => {
    const f = watchFixture({ target_farther_than: 3 });
    using _timers = f.timers;
    using watch = f.watch();
    await f.clock.advance(10_000);
    happens(f);
    assert.equal(watch.satisfied(), holds);
  });

test("my_health_at_most holds at the value and under it, not above", () => {
  const f = watchFixture({ my_health_at_most: 13 });
  using _timers = f.timers;
  using watch = f.watch();
  f.harness.combat.setHealth(14);
  assert.equal(watch.satisfied(), false);
  f.harness.combat.setHealth(13);
  assert.equal(watch.satisfied(), true);
  assert.equal(watch.met, "my_health_at_most");
});

test("target_health_at_most reads the target's health metadata, and holds at the value and under it", async () => {
  const f = watchFixture({ target_health_at_most: 11 });
  using _timers = f.timers;
  using watch = f.watch();
  assert.equal(watch.satisfied(), false);
  assert.equal(watch.targetHealth, 20, "the player entity comes with full health");
  f.harness.combat.hurt(f.target.id, f.harness.bot.entity.id, 5);
  await f.clock.advance(200);
  assert.equal(watch.satisfied(), false, "15 health");
  await f.clock.advance(1_500);
  f.harness.combat.hurt(f.target.id, f.harness.bot.entity.id, 4);
  await f.clock.advance(200);
  assert.equal(watch.satisfied(), true, "11 health");
  assert.equal(watch.met, "target_health_at_most");
});

test("target_health_at_most does not hold while the target's health is unknown", () => {
  const f = watchFixture({ target_health_at_most: 20 });
  using _timers = f.timers;
  using watch = f.watch();
  const healthKey = f.harness.bot.registry.entitiesByName.player!.metadataKeys!.indexOf("health");
  Reflect.deleteProperty(f.target.metadata, healthKey);
  assert.equal(watch.satisfied(), false);
  assert.equal(watch.targetHealth, null);
});

test("hits_landed holds on the nth hit, not the one before", async () => {
  const f = watchFixture({ hits_landed: 2 });
  using _timers = f.timers;
  using watch = f.watch();
  f.harness.combat.hurt(f.target.id, f.harness.bot.entity.id, 2);
  assert.equal(watch.satisfied(), false);
  await f.clock.advance(1_500);
  f.harness.combat.hurt(f.target.id, f.harness.bot.entity.id, 2);
  assert.equal(watch.satisfied(), true);
  assert.equal(watch.met, "hits_landed");
});

// The world age moves in packets of 20 ticks, one a second of server time. A watch made just before a packet reads an age up to
// 19 ticks old: the deadline counts from the packet after it (`world-age.ts` origin "packet"), so it never ends before `seconds` of
// server time, whatever the age's staleness when the watch was made.
for (const ticksPerSecond of [20, 10])
  for (const stale of [0, 0.95])
    test(`game_seconds ends no earlier than 3 seconds of server time, made ${stale === 0 ? "at a time packet" : "just before one"}, at ${ticksPerSecond} tps`, async () => {
      const f = watchFixture({ game_seconds: 3 }, ticksPerSecond);
      using _timers = f.timers;
      const packetMs = (1_000 * 20) / ticksPerSecond;
      await f.clock.advance(packetMs * stale);
      using watch = f.watch();
      const serverTicks = await serverTicksUntilSatisfied(f.clock, watch, ticksPerSecond, 10);
      assert.equal(watch.met, "game_seconds");
      assert.ok(serverTicks >= 60, `3 game seconds ended after ${serverTicks} server ticks`);
      assert.ok(serverTicks <= 80, `and not later than one packet after: ${serverTicks} server ticks`);
    });

// A stopped server: each world-tick limit still ends, on the wall backstop of its own tick count.
for (const { name, stopWhen, ticks, targetX } of [
  { name: "game_seconds", stopWhen: { game_seconds: 3 }, ticks: 60, targetX: 2 },
  { name: "the walk-up", stopWhen: { target_farther_than: 3 }, ticks: 100, targetX: 5 },
])
  test(`${name} ends on the real-time backstop when the world age stops`, async () => {
    const f = watchFixture(stopWhen);
    using _timers = f.timers;
    using watch = f.watch();
    f.harness.server.stop();
    f.target.position.set(targetX, 64, 0);
    await f.clock.advance(serverPacedWallMs(ticks) - 1_000);
    assert.equal(watch.satisfied(), false, "a second before the backstop");
    await f.clock.advance(1_100);
    assert.equal(watch.satisfied(), true);
  });

test("the first stop that held is the one named, and it stays named", () => {
  const f = watchFixture({ my_health_at_most: 15, target_farther_than: 8 });
  using _timers = f.timers;
  using watch = f.watch();
  f.harness.combat.setHealth(15);
  assert.equal(watch.satisfied(), true);
  f.target.position.set(20, 64, 0);
  assert.equal(watch.satisfied(), true);
  assert.equal(watch.met, "my_health_at_most", "the later distance does not rename it");
});

test("a fight with no stop_when is never satisfied", async () => {
  const f = watchFixture({});
  using _timers = f.timers;
  using watch = f.watch();
  await f.clock.advance(10_000);
  assert.equal(watch.satisfied(), false);
  assert.equal(watch.met, null);
});

test("the last distance and health seen stay readable after the target is gone", () => {
  const f = watchFixture({});
  using _timers = f.timers;
  using watch = f.watch();
  watch.observe();
  assert.equal(watch.targetDistance, 2);
  f.target.position.set(5, 64, 0);
  watch.observe();
  assert.equal(watch.targetDistance, 5);
  Reflect.set(f.target, "isValid", false);
  watch.observe();
  assert.equal(watch.targetDistance, null, "no longer loaded");
  assert.equal(watch.targetHealth, 20, "the last health seen stays");
});
