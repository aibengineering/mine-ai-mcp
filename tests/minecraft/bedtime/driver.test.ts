// The scene's observation waits must fail when the server clock stops.
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeBot, createFakeClock, listenerCounts } from "../../../src/test-support/fake-bot/index.ts";
import { columnRevision } from "../../../src/world/column-changes.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "../drivers/server-ticks.ts";
import { scenarioDefinitionSchema } from "mine-labs";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { arenaFrame } from "../arena/frame.ts";
import { Vec3 } from "vec3";
import { run, waitForSceneObservation, waitForShelterHold, assertShelterHandoff } from "./driver.ts";

test("the handoff requires a completed shelter on the upper exit and every shelter span attributed", () => {
  const dig = { kind: "step", objective: "night", requester: null, step: "dig", input: { skill: "dig_shelter" }, thought: "", outcome: "done", detail: "done", ms: 10, purpose: null, times: [{ activity: "sheltering", purpose: "sheltering", ms: 10 }] } as const;
  assert.doesNotThrow(() => assertShelterHandoff(dig, -60));
  assert.throws(() => assertShelterHandoff(undefined, -60));
  assert.throws(() => assertShelterHandoff({ ...dig, outcome: "failed" }, -60));
  assert.throws(() => assertShelterHandoff(dig, -61));
  assert.throws(() => assertShelterHandoff({ ...dig, times: [...dig.times, { activity: "sheltering", purpose: "caring", ms: 10 }] }, -60));
});

test("the exclusive scene refuses a nonzero lane offset", async () => {
  const { bot } = createFakeBot();
  const context = scenarioTestContext({ bot, arena: arenaFrame({ x: 512, z: 0 }), scenario: scenarioDefinitionSchema.parse({ goal: { kind: "completion" } }), call: async () => assert.fail("no action") });
  assert.deepEqual(await run(context), { status: "failed", detail: "bedtime requires zero lane offset" });
});

for (const rate of [20, 10] as const) for (const arrives of [true, false]) {
  test(`observation ${arrives ? "at the boundary" : "expires"} on moving ${rate} tps world age`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
    const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    await clock.advance(2_000);
    const start = server.age;
    let observed = false;
    if (arrives) clock.after(350 * 1_000 / rate, () => { observed = true; });
    const result = waitForSceneObservation(bot, "boundary", 360, () => observed, { now: clock.now, sleep: clock.sleep });
    if (arrives) await clock.settle(result, 45_000);
    else await assert.rejects(clock.settle(result, 45_000), /boundary: moved/u);
    assert.ok(server.age - start >= (arrives ? 340 : 380));
    assert.ok(server.age - start <= 400);
  });
}

for (const rate of [20, 10] as const) test(`a stopped server fails the shelter hold before releasing the answer at ${rate} tps`, async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  await clock.advance(2_000); const age = server.age;
  server.stop();
  await assert.rejects(clock.settle(waitForShelterHold(bot, { now: clock.now, sleep: clock.sleep }), DRIVER_CLOCK_STOPPED_MS + 1_000), /shelter hold: stalled/u);
  assert.equal(server.age, age);
});

for (const rate of [20, 10] as const) test(`an observation follows advancing world age at ${rate} tps`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  await clock.advance(2_000);
  const age = server.age, started = clock.now();
  let observed = false;
  clock.after(2_000, () => { observed = true; });
  await clock.settle(waitForSceneObservation(bot, "watch observation", 200, () => observed, { now: clock.now, sleep: clock.sleep }), 3_000);
  assert.equal(clock.now() - started, 2_000);
  assert.equal(server.age - age, 2 * rate);
});

for (const rate of [20, 10] as const) test(`the real scene tears down after its initial watch stalls at ${rate} tps`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, username: "Bedtime", server: { timeOfDay: 11_900, ticksPerSecond: rate } });
  bot.setMaxListeners(40);
  const context = scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ goal: { kind: "completion" }, params: { mode: "carried" } }), call: async () => assert.fail("the scene uses its own real runtime") });
  const watching = Promise.withResolvers<void>();
  const started = run(context, { beforeWait: label => { if (label === "initial watch observation") watching.resolve(); } });
  await watching.promise;
  await clock.advance(2_000);
  const age = server.age;
  server.stop();
  await clock.advance(DRIVER_CLOCK_STOPPED_MS + 10_000);
  const result = await started;
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /initial watch observation: stalled/u);
  assert.equal(server.age, age);
  const listeners = bot.listenerCount("sleep") + bot.listenerCount("wake");
  await clock.advance(2_000);
  assert.equal(server.age, age);
  assert.equal(bot.listenerCount("sleep") + bot.listenerCount("wake"), listeners);
});

test("a protect param makes its region before the Agent watches", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, username: "Bedtime", server: { timeOfDay: 12_541 } });
  bot.setMaxListeners(40);
  const corner_a = { x: -3, y: -61, z: -3 }, corner_b = { x: 3, y: -57, z: 3 };
  const context = scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ goal: { kind: "completion" }, params: { mode: "carried", protect: { corner_a, corner_b, label: "bedtime camp" } } }), call: async () => assert.fail("the scene uses its own real runtime") });
  const watching = Promise.withResolvers<unknown[]>();
  const pending = run(context, { beforeWait(label, scene) { if (label === "initial watch observation") watching.resolve(scene.calls.map(call => call.request)); } });
  const requests = await clock.settle(watching.promise, 10_000);
  const protect = requests[0];
  assert.equal(Reflect.get(protect as object, "name"), "protect_region", "protect_region is the first call, before the Agent's watch");
  const args = Reflect.get(protect as object, "arguments") as Record<string, unknown>;
  assert.deepEqual([args.corner_a, args.corner_b, args.label], [corner_a, corner_b, "bedtime camp"]);
  server.stop();
  await clock.advance(DRIVER_CLOCK_STOPPED_MS + 10_000);
  assert.equal((await pending).status, "failed");
});

test("the scene leaves its bot to the host's stop, never quits it itself", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, username: "Bedtime", server: { timeOfDay: 12_541 } });
  bot.setMaxListeners(40);
  let quits = 0;
  const quit = bot.quit.bind(bot);
  bot.quit = reason => { quits += 1; quit(reason); };
  const context = scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ goal: { kind: "completion" }, params: { mode: "carried" } }), call: async () => assert.fail("no host action") });
  const pending = run(context);
  server.stop();
  await clock.advance(DRIVER_CLOCK_STOPPED_MS + 10_000);
  assert.equal((await pending).status, "failed");
  assert.equal(quits, 0, "the host's stop closes the bot; the scene does not quit it too");
});

for (const rate of [20, 10] as const) for (const target of ["bedtime watch observation", "held answer", "shelter hold", "sleep metadata", "wake metadata"]) {
  test(`the composed scene stops at ${target} without a later action at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
    const shelter = target === "shelter hold";
    const { bot, server } = createFakeBot({ clock, username: "Bedtime", server: { timeOfDay: shelter ? 12_099 : 12_541, ticksPerSecond: rate }, ...(shelter ? { position: new Vec3(0.5, -62, 0.5), cells: { "0,-60,0": "dirt", "0,-63,0": "dirt" } } : {}) });
    bot.setMaxListeners(40);
    columnRevision(bot);
    const botListeners = listenerCounts(bot), clientListeners = listenerCounts(bot._client), timers = clock.pendingGlobalTimers();
    const context = scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ goal: { kind: "completion" }, params: { mode: shelter ? "shelter" : "carried" } }), call: async () => assert.fail("no host action") });
    let stoppedAge = -1, callsAtStop = 0, callsAfter = () => -1;
    const watching = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    const pending = run(context, { beforeWait(label, scene, observed) {
      if (label === "initial watch observation") watching.resolve();
      if (label === target) {
        reached.resolve();
        const actions = () => scene.calls.filter(call => {
          const request = call.request;
          return typeof request === "object" && request !== null && typeof Reflect.get(request, "arguments") === "object" && Reflect.get(Reflect.get(request, "arguments"), "submission_id") !== undefined;
        }).length;
        stoppedAge = server.age; callsAtStop = actions(); callsAfter = actions; server.stop(); return;
      }
      if (shelter && label === "initial watch observation") observed.push(12_099);
      if (shelter && label === "dusk decision") scene.events.push({ kind: "situation", event: "decided", situation: "night", text: "night" });
      if (label === "bedtime watch observation") {
        observed.push(12_542);
        scene.events.push({ kind: "situation", event: "raised", situation: "bedtime", text: "bedtime", options: ["go back to your own goals", "sleep"] } as never);
      }
      if (label === "held answer") while (scene.action.requests.length < 2) scene.action.requests.push([{ role: "user", content: '{"done":"carry on"} {"skill":"sleep"}' }]);
      if (label === "sleep metadata") {
        // The server's pose and sleeping_pos metadata are measured by bed-sleep-and-wake.
        const keys = bot.registry.entitiesByName.player!.metadataKeys!;
        Reflect.set(bot.entity.metadata, keys.indexOf("pose"), 2);
        Reflect.set(bot.entity.metadata, keys.indexOf("sleeping_pos"), { x: 1, y: 64, z: 0 });
        bot.emit("sleep");
      }
    } });
    await watching.promise;
    await clock.settle(reached.promise, 90_000);
    await clock.advance(DRIVER_CLOCK_STOPPED_MS + 1_000);
    const result = await pending;
    assert.equal(result.status, "failed");
    assert.match(result.detail ?? "", new RegExp(`${target}: stalled`));
    assert.ok(stoppedAge >= 0);
    assert.equal(server.age, stoppedAge);
    assert.equal(callsAfter(), callsAtStop);
    assert.equal(bot.listenerCount("sleep"), 0);
    assert.equal(bot.listenerCount("wake"), 0);
    await clock.advance(DRIVER_CLOCK_STOPPED_MS + 100);
    assert.equal(server.age, stoppedAge);
    assert.equal(callsAfter(), callsAtStop);
    assert.deepEqual(listenerCounts(bot), botListeners);
    assert.deepEqual(listenerCounts(bot._client), clientListeners);
    assert.ok(clock.pendingGlobalTimers() <= timers);
  });
}
