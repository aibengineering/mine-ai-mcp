// The held-shooter handshake waits for the measured server reply and cleans up on every exit.
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { holdShooter } from "./evade-flight.ts";
import { waitForNavigationStart } from "./evade-flight-policy.ts";
import { attributeCommand, createMeasureReader } from "../contract/checks/combat-data-measure.ts";

function fixture(ticksPerSecond: number, mob = "skeleton") {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, server: { ticksPerSecond }, entities: { 2: { name: mob, position: new Vec3(0, 64, 3) } } });
  return harness;
}

for (const rate of [20, 10]) {
  test(`a new reader ignores the aborted reader's late reply at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const commands = [attributeCommand("@e[type=minecraft:skeleton,limit=1,sort=nearest]", "minecraft:movement_speed", "total")];
    const reader = createMeasureReader({ bot: h.bot });
    reader.send("attribute @e[type=minecraft:skeleton,limit=1,sort=nearest] minecraft:movement_speed base set 0");
    h.server.stop();
    const abort = new AbortController();
    const old = reader.read(commands, abort.signal);
    abort.abort(new Error("old stopped"));
    await assert.rejects(old, /old stopped/);
    const chat = h.bot.chat.bind(h.bot);
    const deferred: string[] = [];
    h.bot.chat = command => { deferred.push(command); };
    const next = createMeasureReader({ bot: h.bot }).read([...commands, ...commands]);
    let settled = false;
    void next.then(() => { settled = true; }, () => { settled = true; });
    h.server.resume();
    await h.clock.advance(2_000 / rate);
    assert.equal(settled, false, "the retired batch must not answer the new reader");
    h.bot.chat = chat;
    deferred.forEach(command => chat(command));
    assert.deepEqual(await h.clock.settle(next, 2_000), [{ present: true, raw: 0 }, { present: true, raw: 0 }]);
    assert.equal(added("messagestr"), 0);
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
  });

  test(`a pre-aborted hold sends nothing at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const timers = h.clock.pendingGlobalTimers();
    let sends = 0;
    h.bot.chat = () => { sends++; };
    const abort = new AbortController();
    abort.abort(new Error("already stopped"));
    await assert.rejects(holdShooter(h.bot, "skeleton", abort.signal), /already stopped/);
    assert.equal(sends, 0);
    assert.equal(added("messagestr"), 0);
    assert.equal(h.clock.pendingGlobalTimers(), timers);
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
  });

  test(`abort during a storage send stops before tellraw at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const abort = new AbortController();
    const chat = h.bot.chat.bind(h.bot);
    const commands: string[] = [];
    h.bot.chat = command => {
      commands.push(command);
      chat(command);
      if (command.startsWith("/execute store ")) abort.abort(new Error("send stopped"));
    };
    await assert.rejects(holdShooter(h.bot, "skeleton", abort.signal), /send stopped/);
    assert.equal(commands.length, 2, "an abort must prevent sending tellraw");
    assert.equal(added("messagestr"), 0);
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
  });

  test(`held shooter abort releases its pending reply and the next hold at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const timers = h.clock.pendingGlobalTimers();
    const age = h.server.gameTime;
    h.server.stop();
    const abort = new AbortController();
    const pending = holdShooter(h.bot, "skeleton", abort.signal);
    const rejected = assert.rejects(pending, /trial stopped/);
    abort.abort(new Error("trial stopped"));
    await h.clock.settle(rejected, 100);
    assert.equal(h.server.gameTime, age);
    assert.equal(h.clock.pendingGlobalTimers(), timers);
    assert.equal(added("messagestr"), 0);
    h.server.resume();
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
    await h.clock.settle(holdShooter(h.bot, "skeleton"), 2_000);
    assert.equal(added("messagestr"), 0);
  });

  test(`an aborted measure batch cannot consume a later batch at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const timers = h.clock.pendingGlobalTimers();
    const reader = createMeasureReader({ bot: h.bot });
    const commands = [attributeCommand("@e[type=minecraft:skeleton,limit=1,sort=nearest]", "minecraft:movement_speed", "total")];
    reader.send("attribute @e[type=minecraft:skeleton,limit=1,sort=nearest] minecraft:movement_speed base set 0");
    h.server.stop();
    const abort = new AbortController();
    const pending = reader.read(commands, abort.signal);
    const rejected = assert.rejects(pending, /batch stopped/);
    abort.abort(new Error("batch stopped"));
    await h.clock.settle(rejected, 100);
    assert.equal(h.clock.pendingGlobalTimers(), timers);
    assert.equal(added("messagestr"), 0);
    h.server.resume();
    assert.deepEqual(await h.clock.settle(reader.read(commands), 2_000), [{ present: true, raw: 0 }]);
    assert.equal(added("messagestr"), 0);
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
    assert.equal(h.clock.pendingGlobalTimers(), timers);
  });

  test(`navigation starts before summoning at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    const start = h.bot.entity.position.clone();
    const off = h.server.onTick(() => { off(); h.bot.entity.position.x += 0.25; });
    await h.clock.settle(waitForNavigationStart(h.bot, start, () => false), 2_000);
    assert.ok(h.server.gameTime > 0);
    assert.ok(h.bot.entity.position.distanceTo(start) > 0);
  });
}

test("navigation-start barrier fails when the server stops", async () => {
  const h = fixture(20);
  using _timers = h.clock.install();
  const start = h.bot.entity.position.clone();
  h.server.stop();
  const tick = h.server.gameTime;
  await assert.rejects(h.clock.settle(waitForNavigationStart(h.bot, start, () => false), 31_000), /stalled/);
  assert.equal(h.server.gameTime, tick);
});

for (const rate of [20, 10]) for (const mob of ["skeleton", "wither_skeleton"]) {
  test(`held ${mob} confirms zero speed at ${rate} tps`, async () => {
    const h = fixture(rate, mob);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const start = h.clock.now();
    const age = h.server.gameTime;
    const pending = mob === "skeleton" ? holdShooter(h.bot, mob) : holdShooter(h.bot, mob, new AbortController().signal);
    await h.clock.settle(pending, 2_000);
    assert.equal(h.server.gameTime - age, 1);
    assert.equal(h.clock.now() - start, 1_000 / rate);
    assert.equal(added("messagestr"), 0);
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
  });

}

for (const rate of [20, 10]) test(`held shooter fails on a stopped server and removes its listener at ${rate} tps`, async () => {
  const h = fixture(rate);
  using _timers = h.clock.install();
  const added = listenersAddedSince(h.bot);
  h.server.stop();
  const age = h.server.gameTime;
  const started = h.clock.now();
  const timers = h.clock.pendingGlobalTimers();
  await assert.rejects(h.clock.settle(holdShooter(h.bot, "skeleton"), 31_000), /stalled/);
  assert.equal(h.server.gameTime, age);
  assert.equal(h.clock.now() - started, 30_000);
  assert.equal(h.clock.pendingGlobalTimers(), timers);
  assert.equal(added("messagestr"), 0);
  await h.clock.advance(31_000);
  assert.equal(added("messagestr"), 0);
});

for (const rate of [20, 10]) test(`a late held reply after expiry leaves no listener and the next read succeeds at ${rate} tps`, async () => {
  const h = fixture(rate);
  using _timers = h.clock.install();
  const added = listenersAddedSince(h.bot);
  const startAge = h.bot.time.age;
  const started = h.clock.now();
  const timers = h.clock.pendingGlobalTimers();
  const chat = h.bot.chat.bind(h.bot);
  const pending: string[] = [];
  h.bot.chat = (command) => { pending.push(command); };
  await assert.rejects(h.clock.settle(holdShooter(h.bot, "skeleton"), 4_000), /reply missing/);
  assert.equal(h.bot.time.age - startAge, 40);
  assert.equal(h.clock.now() - started, 40_000 / rate);
  assert.equal(h.clock.pendingGlobalTimers(), timers);
  assert.equal(added("messagestr"), 0);
  h.bot.chat = chat;
  for (const command of pending) chat(command);
  await h.clock.advance(1_000);
  assert.equal(added("messagestr"), 0);
  await h.clock.settle(holdShooter(h.bot, "skeleton"), 2_000);
  assert.equal(added("messagestr"), 0);
  await h.clock.advance(31_000);
  assert.equal(added("messagestr"), 0);
  assert.equal(h.clock.pendingGlobalTimers(), timers);
});

for (const rate of [20, 10]) for (const failureAt of [1, 2, 3]) {
  test(`held shooter removes its listener when command ${failureAt} throws at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const timers = h.clock.pendingGlobalTimers();
    let sent = 0;
    h.bot.chat = () => { if (++sent === failureAt) throw new Error("command failed"); };
    await assert.rejects(holdShooter(h.bot, "skeleton"), /command failed/);
    assert.equal(added("messagestr"), 0);
    assert.equal(h.clock.pendingGlobalTimers(), timers);
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
  });
}

for (const [reply, pattern] of [["1 nope", /malformed reply/], ["1", /malformed reply/], ["1 0 0", /malformed reply/], ["0 0", /movement speed must be zero/], ["1 1", /movement speed must be zero/]] as const) {
  test(`held shooter rejects a ${reply} readback and cleans up`, async () => {
    const h = fixture(20);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    h.bot.chat = (command) => {
      if (!command.startsWith("/tellraw @s ")) return;
      const { text } = JSON.parse(command.slice("/tellraw @s ".length)) as { text: string };
      const off = h.server.onTick(() => {
        off();
        const line = `${text}${reply}`;
        const chat = createRequire(import.meta.url)("prismarine-chat")(h.bot.registry).fromNotch(JSON.stringify({ text: line }));
        h.bot.emit("messagestr", line, "system", chat);
      });
    };
    await assert.rejects(h.clock.settle(holdShooter(h.bot, "skeleton"), 2_000), pattern);
    assert.ok(h.server.gameTime > 0);
    assert.equal(added("messagestr"), 0);
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
  });
}
