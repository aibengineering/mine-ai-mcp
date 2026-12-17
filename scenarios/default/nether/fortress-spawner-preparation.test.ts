// Private measured-answer acceptance and lifetime; native NBT semantics belong to T22m/T22o.
import assert from "node:assert/strict";
import test from "node:test";
import { canResetScenario, loadScenario } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { getEventListeners } from "node:events";
import { DRIVER_CLOCK_STOPPED_MS } from "../../../tests/minecraft/drivers/server-ticks.ts";
import { placeScenario } from "../../../tests/minecraft/shared/placement.ts";
import type { MineAiScenarioContext } from "../../src/scenario-client.ts";
import { acceptSpawnerPreparationAnswer, releaseFortressPreparation } from "./fortress-spawner-preparation.ts";
import * as preparation from "./fortress-spawner-preparation.ts";

const declaration = { position: [4, 70, -9], storage: "measured:trial_7" } satisfies Parameters<typeof preparation.fortressSpawnerCommands>[0];

test("shared six-command descriptors preserve the original paused/resumed bytes", () => {
  assert.equal(preparation.fortressResumeCommand(declaration),
    "/data modify block 4 70 -9 RequiredPlayerRange set from storage measured:trial_7 original.RequiredPlayerRange");
  for (const phase of ["paused", "resumed"] as const) {
    const ignored = phase === "paused" ? "RequiredPlayerRange" : "Delay";
    const range = phase === "paused" ? " if data block 4 70 -9 {RequiredPlayerRange:0s}" : "";
    assert.deepEqual(preparation.fortressSpawnerCommands(declaration, phase, 'frozen_"token'), [
      "/data modify storage measured:trial_7 expected set from storage measured:trial_7 original",
      "/data modify storage measured:trial_7 observed set from block 4 70 -9",
      `/data remove storage measured:trial_7 expected.${ignored}`,
      `/data remove storage measured:trial_7 observed.${ignored}`,
      "/execute store success score #fortress_changed ml_query run data modify storage measured:trial_7 expected set from storage measured:trial_7 observed",
      `/execute if block 4 70 -9 minecraft:spawner if data storage measured:trial_7 original.RequiredPlayerRange${range} if score #fortress_changed ml_query matches 0 run tellraw @s "frozen_\\"token"`,
    ]);
  }
});

/** Capture writes only. Explicit incoming records below never execute a Minecraft command. */
function fixture(rate: number, preparationSpawner: unknown = declaration) {
  const clock = createFakeClock({ mode: "mocked" });
  const f = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  const controller = new AbortController();
  const added = listenersAddedSince(f.bot), rawAdded = listenersAddedSince(f.bot._client);
  const commands: string[] = [];
  f.bot.chat = command => { commands.push(command); };
  const context = { bot: f.bot, signal: controller.signal, scenario: { params: { preparationSpawner } }, log() {} } as unknown as MineAiScenarioContext;
  const record = (phase: "paused" | "resumed") => {
    const expectedToken = JSON.parse(commands.at(-1)!.split("run tellraw @s ")[1]!);
    return { phase, expectedToken, receivedText: expectedToken };
  };
  const incoming = (row: { receivedText: string }) => f.bot.emit("messagestr", row.receivedText, "system", undefined as never);
  const clean = async () => {
    for (const event of ["messagestr", "death", "end", "time"]) assert.equal(added(event), 0, event);
    for (const event of ["update_health", "damage_event"]) assert.equal(rawAdded(event), 0, event);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    const writes = commands.length;
    f.server.stop();
    await clock.advance(DRIVER_CLOCK_STOPPED_MS + 20_000);
    assert.equal(commands.length, writes, "no late write after query closure");
    assert.equal(clock.pendingGlobalTimers(), 0);
  };
  return { ...f, clock, controller, commands, context, record, incoming, clean };
}

test("only the exact current private token is accepted", () => {
  // T22m-v2 proof-paused-20 t00032 client.log:48,61, joined to phase witnesses :50,63.
  for (const row of [
    { phase: "paused", expectedToken: "fblaze_71dd765e-20fe-471c-9007-5769d7f39ee0", receivedText: "fblaze_71dd765e-20fe-471c-9007-5769d7f39ee0" },
    { phase: "resumed", expectedToken: "fblaze_52c7cd9e-c3f3-4e0f-8a6d-dad490cc176b", receivedText: "fblaze_52c7cd9e-c3f3-4e0f-8a6d-dad490cc176b" },
  ]) assert.equal(acceptSpawnerPreparationAnswer(row.receivedText, row.expectedToken), true);
  const expectedToken = "fblaze_71dd765e-20fe-471c-9007-5769d7f39ee0";
  for (const receivedText of ["fblaze_previous", "fblaze_other_trial", `/tellraw @s "${expectedToken}"`, ""]) {
    assert.equal(acceptSpawnerPreparationAnswer(receivedText, expectedToken), receivedText === expectedToken);
  }
});

for (const rate of [20, 10]) {
  test(`saved-state predicates use the declaration and resume before tagged release at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    const pending = releaseFortressPreparation(h.context);
    assert.deepEqual(h.commands.slice(0, 5), [
      "/data modify storage measured:trial_7 expected set from storage measured:trial_7 original",
      "/data modify storage measured:trial_7 observed set from block 4 70 -9",
      "/data remove storage measured:trial_7 expected.RequiredPlayerRange",
      "/data remove storage measured:trial_7 observed.RequiredPlayerRange",
      "/execute store success score #fortress_changed ml_query run data modify storage measured:trial_7 expected set from storage measured:trial_7 observed",
    ]);
    const paused = h.record("paused");
    assert.deepEqual(h.commands, preparation.fortressSpawnerCommands(declaration, "paused", paused.expectedToken));
    assert.equal(h.commands[5], `/execute if block 4 70 -9 minecraft:spawner if data storage measured:trial_7 original.RequiredPlayerRange if data block 4 70 -9 {RequiredPlayerRange:0s} if score #fortress_changed ml_query matches 0 run tellraw @s "${paused.expectedToken}"`);
    for (const receivedText of ["fblaze_previous", "fblaze_other_trial", h.commands[5]!]) h.incoming({ ...paused, receivedText });
    await h.clock.advance(20_000 / rate);
    assert.equal(h.commands.length, 6, "wrong, stale and command-echo records leave the query unanswered");
    h.incoming(paused);
    await h.clock.advance(100);
    assert.equal(h.commands[6], "/data modify block 4 70 -9 RequiredPlayerRange set from storage measured:trial_7 original.RequiredPlayerRange");
    assert.deepEqual(h.commands.slice(9, 11), [
      "/data remove storage measured:trial_7 expected.Delay", "/data remove storage measured:trial_7 observed.Delay",
    ]);
    assert.equal(h.commands[6], preparation.fortressResumeCommand(declaration));
    const resumed = h.record("resumed");
    assert.deepEqual(h.commands.slice(7), preparation.fortressSpawnerCommands(declaration, "resumed", resumed.expectedToken));
    assert.notEqual(paused.expectedToken, resumed.expectedToken);
    assert.equal(h.commands.at(-1), `/execute if block 4 70 -9 minecraft:spawner if data storage measured:trial_7 original.RequiredPlayerRange if score #fortress_changed ml_query matches 0 run tellraw @s "${resumed.expectedToken}"`);
    h.incoming(paused);
    const age = h.bot.time.age;
    await h.clock.advance(20_000 / rate);
    assert.equal(h.bot.time.age - age, 20);
    assert.equal(h.commands.length, 13, "native time may advance while resumed answer is pending");
    h.incoming(resumed);
    await h.clock.advance(100);
    assert.equal(h.commands[13], "/execute as @e[tag=fortress_trial] run data merge entity @s {NoAI:0b}");
    h.incoming({ receivedText: JSON.parse(h.commands[14]!.slice("/tellraw @s ".length)) });
    await h.clock.settle(pending, 100);
    assert.equal(h.commands.filter(command => command.startsWith("/data modify block")).length, 1);
    await h.clean();
  });

  for (const phase of ["paused", "resumed", "release"] as const) {
    const endings = phase === "release" ? ["abort", "death", "disconnect", "stopped"] as const
      : ["abort", "death", "disconnect", "missing", "stopped"] as const;
    for (const end of endings) {
      test(`${end} closes the actual unanswered ${phase} query at ${rate} tps`, async () => {
        const h = fixture(rate);
        using _timers = h.clock.install();
        const pending = releaseFortressPreparation(h.context);
        let settlements = 0;
        const rejected = assert.rejects(pending, end === "abort" ? /planted abort/ : end === "death" ? /died/
          : end === "disconnect" ? /disconnected/ : /missing|stalled|Did not observe/).then(() => { settlements++; });
        if (phase !== "paused") { h.incoming(h.record("paused")); await h.clock.advance(100); }
        if (phase === "release") { h.incoming(h.record("resumed")); await h.clock.advance(100); }
        const writes = h.commands.length;
        assert(h.bot.listenerCount("messagestr") > 0, "a real query owns its listener");
        assert(h.clock.pendingGlobalTimers() > 0, "a real query owns its cancellable wait");
        if (end === "abort") h.controller.abort(new Error("planted abort"));
        if (end === "death") h.combat.setHealth(0);
        if (end === "disconnect") h.bot.emit("end", "planted disconnect");
        if (end === "stopped") h.server.stop();
        await h.clock.settle(rejected, DRIVER_CLOCK_STOPPED_MS + 120_000 / rate + 100);
        assert.equal(settlements, 1);
        assert.equal(h.commands.length, writes);
        await h.clean();
      });
    }
  }
}

for (const preparationSpawner of [undefined, { ...declaration, position: [0.5, 1, 2] }, { ...declaration, storage: "bad id" }]) {
  test(`invalid spawner declaration sends nothing: ${JSON.stringify(preparationSpawner)}`, async () => {
    const h = fixture(20, preparationSpawner ?? null);
    using _timers = h.clock.install();
    await assert.rejects(releaseFortressPreparation(h.context));
    assert.deepEqual(h.commands, []);
    await h.clean();
  });
}

for (const caller of ["fortress-six-rods-rate", "fortress-twelve-rods", "fortress-expedition-kit"]) {
  test(`${caller} snapshots and pauses before placement and retains disposable admission`, async () => {
    const scenario = await loadScenario(new URL(`./${caller}.yaml`, import.meta.url).pathname);
    assert(scenario);
    assert.deepEqual(scenario.params.preparationSpawner, { position: [-28, 82, 357], storage: "mine_ai_fortress:preparation" });
    assert.deepEqual(scenario.setup, [
      "data modify storage mine_ai_fortress:preparation original set from block -28 82 357",
      "data merge block -28 82 357 {RequiredPlayerRange:0s}",
    ]);
    assert.deepEqual(scenario.reset, [], "Authored fortress reset must preserve dedicated-server disposal");
    assert.equal(canResetScenario(scenario), false);
    const placement = placeScenario(scenario, {});
    assert.equal(placement.kind, "own");
    assert(placement.kind === "own" && !placement.reusable);
  });
}
