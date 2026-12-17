/** Mixed-contact observes its native population and staged intruder before starting. */
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../src/test-support/fake-bot/index.ts";
import { watch } from "../../src/test-support/pending.ts";
import { prepare } from "./dragon-mixed-contact.ts";
import type { MineAiScenarioContext } from "./scenario-client.ts";

const retained = await loadScenario(new URL("../default/end/perch-enderman.yaml", import.meta.url).pathname);

for (const rate of [20, 10]) for (const end of ["answer", "ticks", "cancel-before", "cancel-during", "stopped"] as const) {
  test(`mixed-contact count-only readiness ${end} at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
    const commands: string[] = []; let chunksReady = false;
    const h = createFakeBot({ clock, dimension: "the_end", loadedColumns: [],
      server: { startAge: 1_000, ticksPerSecond: rate }, overrides: {
        chat: command => { assert.ok(chunksReady); commands.push(command); },
        // Chunk loading and the old fixed client settle are outside the observation under test.
        waitForChunksToLoad: async () => { chunksReady = true; }, waitForTicks: async () => {},
      } });
    const added = listenersAddedSince(h.bot), controller = new AbortController(), reason = new Error("cancel mixed census");
    const native = h.entities.spawn({ id: 90, name: "ender_dragon", position: { x: 0, y: 128, z: 0 } });
    const intruderPosition = h.bot.entity.position.offset(0, 0, 3);
    if (end === "answer") {
      native.isValid = false;
      h.entities.spawn({ id: 80, name: "enderman", position: intruderPosition });
    }
    const spawn = (id: number) => h.entities.spawn({ id, name: "end_crystal", position: { x: id, y: 70, z: 4 } });
    for (let id = 100; id < 109; id++) spawn(id);
    const context: MineAiScenarioContext = {
      bot: h.bot, signal: controller.signal, log() {}, progress() {},
      scenario: scenarioDefinitionSchema.parse({ params: retained.params, goal: { kind: "completion" } }),
      get navigation(): never { throw new Error("preparation does not navigate"); },
      get pathfinder(): never { throw new Error("preparation does not read telemetry"); },
    };
    if (end === "cancel-before") controller.abort(reason);
    if (end === "stopped") h.server.stop();
    const pending = prepare(context), state = watch(pending), caught = pending.catch(error => error);
    await clock.advance(0);
    assert.deepEqual(commands, [], "mixed-contact fixture commands must wait for ten current crystals");
    if (end === "answer") {
      spawn(109); spawn(110); await clock.advance(20_000 / rate);
      assert.equal(h.bot.time.age, 1_020); assert.equal(state.over, false); assert.deepEqual(commands, []);
      h.entities.remove(110); await clock.advance(50);
      assert.equal(state.over, false); assert.deepEqual(commands, [], "ten crystals alone cannot admit an invalid native dragon");
      native.isValid = true; await clock.advance(50);
      assert.equal(commands.length, 3); assert.equal(commands[0], "/kill @e[type=enderman]");
      assert.match(commands[1]!, /DragonPhase:10/u); assert.match(commands[2]!, /^\/summon enderman /u);
      assert.equal(state.over, false, "the previous Enderman cannot acknowledge the tagged summon");
      h.entities.remove(80);
      h.entities.spawn({ id: 81, name: "enderman", position: intruderPosition.offset(4, 0, 0) });
      await clock.advance(50); assert.equal(state.over, false, "another Enderman cannot acknowledge the tagged summon");
      const staged = h.entities.spawn({ id: 82, name: "enderman", position: intruderPosition });
      staged.isValid = false;
      await clock.advance(50); assert.equal(state.over, false, "an invalid intruder is not observed");
      staged.isValid = true; native.isValid = false;
      await clock.advance(50); assert.equal(state.over, false, "the native dragon must still be observed");
      native.isValid = true;
      await clock.settle(pending, 50);
      assert.equal(h.bot.time.age, 1_020);
    } else {
      if (end === "cancel-during") controller.abort(reason);
      if (end === "ticks" || end === "stopped") {
        await clock.advance(end === "ticks" ? 420_000 / rate : 19_999);
        assert.equal(state.over, false); assert.equal(h.bot.time.age, end === "ticks" ? 1_420 : 1_000);
      }

      const result = await clock.settle(caught, end === "ticks" ? 50 : end === "stopped" ? 1 : 0);
      if (end.startsWith("cancel")) assert.equal(result, reason);
      else assert.match(String(result), new RegExp(`ten native crystals.*${end === "ticks" ? "ticks" : "stalled"}`, "u"));
      assert.deepEqual(commands, []);
    }
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    for (const event of h.bot.eventNames()) assert.equal(added(String(event)), 0, String(event));
    const before = commands.length; await clock.advance(70_000); assert.equal(commands.length, before);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

for (const rate of [20, 10]) for (const end of ["native-timeout", "intruder-timeout", "cancel", "stopped"] as const) {
  test(`mixed-contact observes native dragon and staged intruder: ${end} at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
    const commands: string[] = [];
    const h = createFakeBot({ clock, dimension: "the_end", server: { startAge: 1_000, ticksPerSecond: rate },
      overrides: { chat: command => { commands.push(command); },
        waitForChunksToLoad: async () => {}, waitForTicks: async () => {},
      } });
    for (let id = 100; id < 110; id++) h.entities.spawn({ id, name: "end_crystal", position: { x: id, y: 70, z: 4 } });
    const intruderPosition = h.bot.entity.position.offset(0, 0, 3);
    h.entities.spawn({ id: 80, name: "enderman", position: intruderPosition });
    if (end !== "native-timeout") h.entities.spawn({ id: 90, name: "ender_dragon", position: { x: 0, y: 120, z: 0 } });
    const controller = new AbortController(), reason = new Error("cancel staged observation");
    const added = listenersAddedSince(h.bot);
    const context: MineAiScenarioContext = {
      bot: h.bot, signal: controller.signal, log() {}, progress() {},
      scenario: scenarioDefinitionSchema.parse({ params: retained.params, goal: { kind: "completion" } }),
      get navigation(): never { throw new Error("preparation does not navigate"); },
      get pathfinder(): never { throw new Error("preparation does not read telemetry"); },
    };
    const pending = prepare(context), state = watch(pending), caught = pending.catch(error => error);
    await clock.advance(0);
    assert.equal(state.over, false, "preparation cannot complete without both observed fixture entities");
    assert.equal(commands.length, end === "native-timeout" ? 0 : 3,
      "the dragon merge must not run before the native dragon exists");
    if (end === "cancel") controller.abort(reason);
    if (end === "stopped") {
      h.server.stop(); await clock.advance(29_999);
      assert.equal(state.over, false); assert.equal(h.bot.time.age, 1_000);
    }
    if (end === "native-timeout" || end === "intruder-timeout") {
      await clock.advance((end === "native-timeout" ? 420_000 : 59_000) / rate);
      assert.equal(state.over, false); assert.equal(h.bot.time.age, end === "native-timeout" ? 1_420 : 1_040);
    }
    const result = await clock.settle(caught, end === "native-timeout" ? 50 : end === "intruder-timeout" ? 1_000 / rate :
      end === "stopped" ? 1 : 0);
    if (end === "cancel") assert.equal(result, reason);
    else assert.match(String(result), new RegExp(`${end === "native-timeout" ? "native dragon" : "staged Enderman"}.*${end === "stopped" ? "stalled" : end === "native-timeout" ? "ticks" : "moved"}`, "u"));
    if (end === "native-timeout") assert.deepEqual(commands, []);
    if (end === "intruder-timeout") assert.equal(h.bot.time.age, 1_060);
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    for (const event of h.bot.eventNames()) assert.equal(added(String(event)), 0, String(event));
    const before = commands.length; await clock.advance(70_000); assert.equal(commands.length, before);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}
