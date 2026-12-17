// Exercise the native cloud probe's lifetime and lane-relative spawn.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./dragon-cloud-default-radius.ts";

for (const rate of [20, 10]) for (const offset of [{ x: 0, z: 0 }, { x: 64, z: 1536 }]) {
  for (const outcome of ["success", "abort-before", "abort-after", "late", "missing", "stopped", "disconnect", "cleanup-failure", "abort-cleanup"] as const) {
    if (offset.x === 0 && outcome !== "success") continue;
    test(`cloud probe ${outcome} settles once and cleans its own tag at ${rate} tps in ${offset.x},${offset.z}`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const position = new Vec3(offset.x + 0.5, -60, offset.z + 0.5);
      const h = createFakeBot({ clock, position, server: { ticksPerSecond: rate, startAge: 1000 } });
      const { bot } = h;
      const added = listenersAddedSince(bot);
      const cancellation = new AbortController();
      const commands: string[] = [], logs: string[] = [];
      const abortReason = new Error("trial aborted after observation");
      let tag: string | undefined, removed = false;
      bot.chat = command => {
        commands.push(command);
        if (command.startsWith("/summon")) {
          tag = /Tags:\["([^"]+)"\]/u.exec(command)?.[1];
          if (outcome === "abort-before") cancellation.abort(new Error("trial aborted before observation"));
          if (outcome === "stopped") h.server.stop();
          if (outcome === "disconnect") bot.emit("end", "disconnected");
          if (!["missing", "stopped", "disconnect", "abort-before"].includes(outcome)) {
            clock.after(outcome === "late" ? 81 * 1000 / rate : 1000 / rate, () => {
              const keys = bot.registry.entitiesByName.area_effect_cloud!.metadataKeys!;
              const metadata: unknown[] = [];
              metadata[keys.indexOf("waiting")] = true;
              metadata[keys.indexOf("particle")] = { type: "dragon_breath" };
              h.entities.spawn({ name: "area_effect_cloud", position: position.clone(), metadata });
              if (outcome === "abort-after" || outcome === "abort-cleanup") cancellation.abort(abortReason);
            });
          }
        }
        if (command.startsWith("/kill ")) {
          assert.equal(command, `/kill @e[tag=${tag}]`);
          for (const entity of Object.values(bot.entities)) if (entity.name === "area_effect_cloud") h.entities.remove(entity.id);
          removed = true;
        }
        if (command.includes("unless entity") && outcome !== "cleanup-failure" && outcome !== "abort-cleanup" && outcome !== "stopped" && outcome !== "disconnect") {
          assert.ok(removed);
          assert.ok(command.startsWith(`/execute unless entity @e[tag=${tag}] run tellraw @s `));
          const answer = /"text":"([^"]+)"/u.exec(command)?.[1];
          if (answer) {
            bot.emit("messagestr", "unrelated", "system", {} as never);
            clock.after(50, () => bot.emit("messagestr", answer, "system", {} as never));
          }
        }
      };
      const context = { ...scenarioTestContext({ bot, arena: arenaFrame(offset),
        scenario: scenarioDefinitionSchema.parse({ goal: { kind: "completion" } }),
        call: async () => { throw new Error("unexpected action"); } }), signal: cancellation.signal, log: (s: string) => logs.push(s) };
      let settlements = 0;
      const pending = run(context).finally(() => { settlements++; });
      if (outcome === "success") assert.equal((await clock.settle(pending, 35_000)).status, "succeeded");
      else if (outcome === "abort-cleanup") await assert.rejects(clock.settle(pending, 70_000), error => error === abortReason);
      else await assert.rejects(clock.settle(pending, 70_000), outcome === "abort-before" || outcome === "abort-after" ? /trial aborted/ :
        outcome === "cleanup-failure" ? /cleanup not acknowledged/ : outcome === "disconnect" ? /disconnected before cloud metadata/ : /cloud metadata not observed before deadline/);
      assert.equal(settlements, 1);
      const summons = commands.filter(c => c.startsWith("/summon"));
      assert.equal(summons.length, 1);
      assert.ok(summons[0]!.includes(`${position.x} ${position.y} ${position.z}`));
      assert.ok(tag);
      assert.equal(commands.filter(c => c.startsWith("/kill ")).length, 1);
      assert.ok(commands.find(c => c.startsWith("/kill "))!.includes(`tag=${tag}`));
      const disposed = () => {
        for (const event of ["entitySpawn", "entityUpdate", "messagestr", "end"]) assert.equal(added(event), 0, event);
        assert.equal(getEventListeners(cancellation.signal, "abort").length, 0);
        assert.equal(clock.pendingGlobalTimers(), 0);
      };
      disposed();
      const commandCount = commands.length;
      await clock.advance(31_000, 1_000);
      assert.equal(settlements, 1);
      assert.equal(commands.length, commandCount);
      disposed();
      if (outcome === "stopped" || outcome === "disconnect" || outcome === "abort-cleanup") assert.ok(logs.some(s => s.includes("cleanup")));
    });
  }
}

for (const rate of [20, 10]) for (const mode of ["before", "boundary", "missing", "cleanup", "stopped"] as const) {
  test(`cloud probe ${mode} uses the cached server-age deadline at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate, startAge: 1000 } });
    const { bot } = h;
    let sendAge = 0, cleanupAge = 0, cleanupTime = 0;
    bot.chat = command => {
      if (command.startsWith("/summon")) {
        sendAge = bot.time.age;
        if (mode === "stopped") h.server.stop();
        if (mode === "before" || mode === "boundary" || mode === "cleanup") {
          const ticks = mode === "before" ? 79 : mode === "boundary" ? 80 : 1;
          clock.after(ticks * 1000 / rate, () => {
            const metadata: unknown[] = [];
            const keys = bot.registry.entitiesByName.area_effect_cloud!.metadataKeys!;
            metadata[keys.indexOf("particle")] = { type: "dragon_breath" };
            h.entities.spawn({ name: "area_effect_cloud", position: bot.entity.position.clone(), metadata });
          });
        }
      }
      if (command.startsWith("/kill ")) { cleanupAge = bot.time.age; cleanupTime = clock.now(); }
      if (command.includes("unless entity") && mode !== "cleanup" && mode !== "stopped") {
        const answer = /"text":"([^"]+)"/u.exec(command)?.[1];
        if (answer) bot.emit("messagestr", answer, "system", {} as never);
      }
    };
    const context = scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ goal: { kind: "completion" } }),
      call: async () => { throw new Error("unexpected action"); } });
    const pending = run(context);
    if (mode === "before") assert.equal((await clock.settle(pending, 35_000)).status, "succeeded");
    else await assert.rejects(clock.settle(pending, 70_000), mode === "cleanup" ? /cleanup not acknowledged: moved/ : /cloud metadata not observed before deadline/);
    if (mode === "before") assert.equal(cleanupAge - sendAge, 60);
    if (mode === "boundary" || mode === "missing") assert.equal(cleanupAge - sendAge, 80);
    if (mode === "cleanup") assert.equal(bot.time.age - cleanupAge, 40);
    if (mode === "stopped") { assert.equal(cleanupAge, sendAge); assert.equal(cleanupTime, 30_000); }
  });
}
