/**
 * Stuck a3 Task 10 (plan 2026-12-04-stuck-a3): the helpers of contract check `attribute-keys`. The check itself is real-server only (the shared fake sends
 * no entity_update_attributes beyond armour); these cases hold what it is built from: the comparison that names a swapped key, and the wait for the
 * client's own entry. The test writes `bot.entity.attributes` itself, as Mineflayer files it (`entities.js` `updateAttributes`): no new fake answer.
 */
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../../src/test-support/fake-bot/index.ts";
import { DEFAULT_MINECRAFT_VERSION } from "../../../../src/server/config.ts";
import { attributeBaseSetCommand, attributeLabelOf, mislabeledKeys, setOwnAttributeBase, waitForOwnAttribute } from "./attribute-keys.ts";

const registry = minecraftData(DEFAULT_MINECRAFT_VERSION);
/** The attribute the fall rule reads: the stale-id case is this key holding another attribute's value. */
const STALE_KEY = "generic.safe_fall_distance";
/** One element past the wait's own bound: the outer bound for a call that must end by itself (the stall bound is 30 s). */
const OUTER_MS = 31_000;
/** Fake-clock time before the abort: half a second is 10 server ticks at 20 tps, inside the wait. */
const ABORT_AFTER_MS = 500;
/** Past the wait's bound (40 ticks plus the time packet's margin: 60 observed ticks), where an entry is too late. */
const LATE_TICKS = 100;

test("mislabeledKeys names no key when every held value equals the server's", () => {
  assert.deepEqual(mislabeledKeys({ "generic.max_health": 20, [STALE_KEY]: 3 }, { "generic.max_health": 20, [STALE_KEY]: 3 }), []);
});

test("mislabeledKeys names the stale key: the client holds 20 where the server's total is 3", () => {
  assert.deepEqual(mislabeledKeys({ "generic.max_health": 20, [STALE_KEY]: 20 }, { "generic.max_health": 20, [STALE_KEY]: 3 }), [STALE_KEY]);
});

test("mislabeledKeys names a key the server does not know", () => {
  assert.deepEqual(mislabeledKeys({ "23": 1, "generic.max_health": 20 }, { "23": null, "generic.max_health": 20 }), ["23"]);
  assert.deepEqual(mislabeledKeys({ "generic.max_health": 20 }, {}), ["generic.max_health"], "a key with no server answer at all is named");
});

test("mislabeledKeys: a difference of 1e-4 passes and of 2e-4 is named (the reader's scale is four decimals)", () => {
  assert.deepEqual(mislabeledKeys({ a: 1.0001 }, { a: 1 }), []);
  assert.deepEqual(mislabeledKeys({ a: 1 }, { a: 1.0001 }), []);
  assert.deepEqual(mislabeledKeys({ a: 1.00014 }, { a: 1 }), ["a"], "1.4e-4 is over the line, never rounded down to 1e-4");
  assert.deepEqual(mislabeledKeys({ a: 1.0002 }, { a: 1 }), ["a"]);
  assert.deepEqual(mislabeledKeys({ a: 1 }, { a: 1.0002 }), ["a"]);
});

test("attributeBaseSetCommand is the operator's base-set command of the registry name, with no slash", () => {
  assert.equal(attributeBaseSetCommand("max_health", 24), "attribute @s minecraft:max_health base set 24");
});

test("attributeLabelOf gives the label the packet mapper has for a registry name, by its suffix", () => {
  for (const { resource } of registry.attributesArray) {
    const name = resource.replace("minecraft:", "");
    assert.equal(attributeLabelOf(name).split(".").slice(1).join("."), name, name);
  }
  assert.throws(() => attributeLabelOf("no_such_attribute"), /no_such_attribute/u);
});

/** A fake bot on a harness clock whose own entity gets `label` at `ticks` server ticks after now. */
function botWhere(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  const entity = bot.entity as unknown as { attributes: Record<string, { value: number; modifiers: never[] }> };
  entity.attributes = {};
  const arriveAfterTicks = (ticks: number, label: string, value: number) =>
    void setTimeout(() => { entity.attributes[label] = { value, modifiers: [] }; }, (ticks / rate) * 1_000);
  return { clock, bot, server, entity, arriveAfterTicks };
}

for (const rate of [20, 10]) {
  for (const ticks of [20, 40]) {
    test(`waitForOwnAttribute resolves when the entry arrives after ${ticks} server ticks, at ${rate} tps`, async () => {
      const { clock, bot, arriveAfterTicks } = botWhere(rate);
      using _timers = clock.install();
      arriveAfterTicks(ticks, "generic.max_health", 24);
      await clock.settle(waitForOwnAttribute(bot, "generic.max_health", 24), OUTER_MS);
    });
  }

  test(`waitForOwnAttribute throws when the entry arrives ${LATE_TICKS} server ticks after the send, past its bound, at ${rate} tps`, async () => {
    const { clock, bot, arriveAfterTicks } = botWhere(rate);
    using _timers = clock.install();
    arriveAfterTicks(LATE_TICKS, "generic.max_health", 24);
    await assert.rejects(clock.settle(waitForOwnAttribute(bot, "generic.max_health", 24), OUTER_MS), /generic\.max_health.*24.*held nothing/su);
  });

  test(`waitForOwnAttribute does not resolve on an entry holding another value, at ${rate} tps`, async () => {
    const { clock, bot, arriveAfterTicks } = botWhere(rate);
    using _timers = clock.install();
    arriveAfterTicks(10, "generic.max_health", 20);
    await assert.rejects(clock.settle(waitForOwnAttribute(bot, "generic.max_health", 24), OUTER_MS), /generic\.max_health.*24.*held 20/su);
  });

  test(`waitForOwnAttribute throws naming the label and the value held when the entry never arrives, at ${rate} tps`, async () => {
    const { clock, bot } = botWhere(rate);
    using _timers = clock.install();
    await assert.rejects(clock.settle(waitForOwnAttribute(bot, "generic.max_health", 24), OUTER_MS), /generic\.max_health.*24.*held nothing/su);
  });

  test(`waitForOwnAttribute ends a stopped server by the stall bound, at ${rate} tps`, async () => {
    const { clock, bot, server } = botWhere(rate);
    using _timers = clock.install();
    server.stop();
    await assert.rejects(clock.settle(waitForOwnAttribute(bot, "generic.max_health", 24), OUTER_MS), /generic\.max_health.*24.*server clock stopped/su);
  });
}

test("waitForOwnAttribute rejects on an aborted signal and leaves no listener behind", async () => {
  const { clock, bot } = botWhere(20);
  using _timers = clock.install();
  const added = listenersAddedSince(bot);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ABORT_AFTER_MS); // on the fake clock installed above: mid-wait, before the 40 ticks end
  // The abort's own error, not the "never held" throw the wait ends with when it ignores the signal (it would run its 60 ticks, about 3 s of fake clock).
  await assert.rejects(clock.settle(waitForOwnAttribute(bot, "generic.max_health", 24, controller.signal), OUTER_MS), { name: "AbortError" });
  await clock.advance(OUTER_MS);
  for (const event of ["time", "physicsTick", "entityAttributes", "spawn"]) assert.equal(added(event), 0, event);
});

test("setOwnAttributeBase sends the command through the reader, then waits for the client's entry", async () => {
  const { clock, bot, arriveAfterTicks } = botWhere(20);
  using _timers = clock.install();
  const sent: string[] = [];
  const reader = { send: (command: string) => { sent.push(command); arriveAfterTicks(10, attributeLabelOf("max_health"), 24); } };
  await clock.settle(setOwnAttributeBase(bot, reader, "max_health", 24), OUTER_MS);
  assert.deepEqual(sent, ["attribute @s minecraft:max_health base set 24"]);
});

test("setOwnAttributeBase throws naming the label when the entry arrives under another label (the stale table)", async () => {
  const { clock, bot, arriveAfterTicks } = botWhere(20);
  using _timers = clock.install();
  const reader = { send: () => arriveAfterTicks(10, STALE_KEY, 24) };
  await assert.rejects(clock.settle(setOwnAttributeBase(bot, reader, "max_health", 24), OUTER_MS), /generic\.max_health.*24/su);
});
