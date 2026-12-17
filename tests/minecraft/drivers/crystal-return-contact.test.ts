/** Driver controls exercise coordinate/lifetime boundaries; none counts as native contact evidence. */
import assert from "node:assert/strict";
import test from "node:test";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { contactCoordinates, contactProofHooks, contactProofState, observeContact, run } from "./crystal-return-contact.ts";

const source = { head: "a".repeat(40), predicateHash: "b".repeat(64), packet: 0, frame: 0, age: 0 };

test("the contact driver translates its crystal and next navigation together", () => {
  const scenario = scenarioDefinitionSchema.parse({ params: { crystal: [0.5, 64, 20.5], next: [10, 61, 0], rate: 10 }, goal: { kind: "completion" } });
  assert.deepEqual(contactCoordinates({ scenario, arena: arenaFrame({ x: 64, z: -1536 }) }),
    { crystal: [64.5, 64, -1515.5], next: [74, 61, -1536], rate: 10 });
});

test("contact observers capture the current prefix and release maps/listeners on dispose or abort", async () => {
  for (const rate of [20, 10]) for (const abort of [true, false]) {
    const clock = createFakeClock({ mode: "mocked" }), h = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    using _timers = clock.install();
    const added = listenersAddedSince(h.bot), rawAdded = listenersAddedSince(h.bot._client), stop = new AbortController();
    let off = 0;
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    const context = { ...scenarioTestContext({ scenario, bot: h.bot, call: async () => { throw new Error("no call"); } }),
      signal: stop.signal, onNavigationEvent: () => () => { off++; }, log() {} };
    const observer = observeContact(context, source);
    try {
      assert.equal(contactProofHooks.has(h.bot), true); assert.equal(contactProofState.has(h.bot), true);
      h.bot._client.emit("packet", undefined, { name: "bundle_delimiter" });
      await clock.advance(20_000 / rate);
      const state = contactProofState.get(h.bot)!;
      assert.equal(state.source.packet, 1); assert.ok(state.source.frame > 0);
      if (abort) stop.abort();
      observer[Symbol.dispose](); observer[Symbol.dispose]();
      assert.equal(contactProofHooks.has(h.bot), false); assert.equal(contactProofState.has(h.bot), false); assert.equal(off, 1);
      assert.equal(added("physicsTick"), 0); assert.equal(rawAdded("packet"), 0);
    } finally { observer[Symbol.dispose](); h.server.stop(); }
  }
});

test("contact acquisition rejects a cancelled host before taking a body or installing trace state", async () => {
  const h = createFakeBot(), stop = new AbortController(); stop.abort(new Error("contact preflight cancelled"));
  const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
  try { await assert.rejects(run({ ...scenarioTestContext({ scenario, bot: h.bot, call: async () => { throw new Error("no call"); } }), signal: stop.signal }), /contact preflight cancelled/u);
    assert.equal(contactProofHooks.has(h.bot), false); }
  finally { h.server.stop(); }
});

test("contact scenes preserve one natural dragon condition and differ only by rate/name", async () => {
  const scenes = await Promise.all([20, 10].map(rate => loadScenario(`tests/minecraft/held/scenarios/dragon/crystal-return-contact-${rate}.yaml`)));
  const normalize = (scene: typeof scenes[number]) => ({ ...scene, name: "same", params: { ...scene.params, rate: 0 },
    setup: scene.setup?.filter(line => !line.startsWith("tick rate")), reset: [] });
  assert.deepEqual(normalize(scenes[0]!), normalize(scenes[1]!));
  for (const scene of scenes) {
    assert.equal(scene.world.dimension, "the_end"); assert.equal(scene.goal.stillTicks, 520);
    assert.equal(scene.setup?.some(line => /DragonPhase|ender_dragon.*(?:Pos|Motion|Rotation)/u.test(line)), false);
  }
});
