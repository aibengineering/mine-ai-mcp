import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { type ArenaFrame, arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioContext } from "../scenario.ts";
import { run } from "./dragon-perch-reentry.ts";

const params = { outer: [9, 63, 0], lower: [8, 62, 0], notch: [6, 60, 0], fountain: [0.5, 67, 0.5], tag: "perch_reentry_fixture" };

test("a missing native crystal stops setup without an action or leaked observer", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock });
  const added = listenersAddedSince(bot);
  let calls = 0;
  const context = scenarioTestContext({ bot, arena: arenaFrame({ x: 64, z: 1536 }),
    scenario: scenarioDefinitionSchema.parse({ params, goal: { kind: "completion" } }),
    call: async (action) => { calls++; return { action, durationMs: 0, summary: "unexpected", result: { status: "succeeded" } }; } });
  const result = await clock.settle(run(context), 25_000);
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /ten native crystals/);
  assert.equal(calls, 0);
  assert.equal(added("messagestr"), 0);
});

test("a stopped server bounds setup and releases listeners", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock });
  const added = listenersAddedSince(bot);
  const age = bot.time.age;
  server.stop();
  const context = scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ params, goal: { kind: "completion" } }),
    call: async () => { throw new Error("unexpected action"); } });
  assert.match((await clock.settle(run(context), 21_000)).detail ?? "", /ten native crystals/);
  assert.equal(bot.time.age, age);
  assert.equal(added("messagestr"), 0);
});

test("a moving but very slow server still reaches the setup wall backstop", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: 2 } });
  const age = server.gameTime;
  const context = scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ params, goal: { kind: "completion" } }),
    call: async () => { throw new Error("unexpected action"); } });
  const result = await clock.settle(run(context), 63_100);
  assert.match(result.detail ?? "", /ten native crystals/);
  assert.ok(server.gameTime - age < 400);
  assert.ok(server.gameTime - age >= 120);
});

/** The chunks (`[floor(x / 16), floor(z / 16)]`) holding the given arena-local cells: the fixture's loaded columns. */
function fixtureColumns(arena: ArenaFrame, cells: readonly (readonly [number, number, number])[]): [number, number][] {
  const columns = new Map<string, [number, number]>();
  for (const cell of cells) {
    const [x, , z] = arena.world(cell);
    columns.set(`${Math.floor(x / 16)},${Math.floor(z / 16)}`, [Math.floor(x / 16), Math.floor(z / 16)]);
  }
  return [...columns.values()];
}

for (const offset of [{ x: 0, z: 0 }, { x: 64, z: 1536 }]) for (const rate of [20, 10]) {
  for (const outcome of ["success", "refusal", "abort", "stopped", "no-support", "no-lower", "early"] as const) {
    test(`framed ${outcome} releases the pin and observer at ${offset.x},${offset.z} at ${rate} tps`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const arena = arenaFrame(offset);
      const p = (cell: readonly [number, number, number]) => new Vec3(...arena.world(cell));
      const start = [7.303, 63, 2.496] as const;
      const dragonCell = [0, 75, 0] as const;
      const crystalCells = Array.from({ length: 10 }, (_, i) => [i, 80, 0] as const);
      const bedrockCells = [[0, 63, 0], [0, 64, 0], [0, 65, 0], [0, 66, 0], [3, 63, 0], [-3, 63, 0], [0, 63, 3], [0, 63, -3]] as const;
      const airCells = [[9, 62, 0], [9, 63, 0], [9, 64, 0]] as const;
      const columns = fixtureColumns(arena, [start, dragonCell, ...crystalCells, ...bedrockCells, ...airCells, [8, 62, 0], [6, 60, 0]]);
      const h = createFakeBot({ clock, position: p(start), groundY: null, dimension: "the_end", server: { ticksPerSecond: rate }, loadedColumns: columns });
      const { bot, world, entities } = h;
      const added = listenersAddedSince(bot);
      const controller = new AbortController();
      const dragon = entities.spawn({ name: "ender_dragon", position: p(dragonCell), uuid: "00000000-0000-0000-0000-000000000002" });
      const phase = bot.registry.entitiesByName.ender_dragon!.metadataKeys!.indexOf("phase");
      Reflect.set(dragon.metadata, phase, 0);
      const crystals = crystalCells.map(cell => entities.spawn({ name: "end_crystal", position: p(cell) }));
      for (const cell of bedrockCells) world.setCell(p(cell), "bedrock");
      for (const cell of airCells) world.setCell(p(cell), "air");
      assert.deepEqual(new Set(world.getColumns().map(c => `${c.chunkX},${c.chunkZ}`)), new Set(columns.map(([x, z]) => `${x},${z}`)),
        "the fixture world lists exactly the columns holding its cells");
      const commands: string[] = [];
      const log: string[] = [];
      let tagged = false;
      let stopped = false;
      bot.chat = (command) => {
        commands.push(command);
        if (command.includes("kill @e[type=minecraft:end_crystal]")) for (const crystal of crystals) entities.remove(crystal.id);
        if (command.startsWith("/tag ") && command.includes(" add ")) tagged = true;
        if (command.startsWith("/tag ") && command.includes(" remove ") && !stopped) tagged = false;
        const answer = /"text":"(perch_reentry_[a-z_]+)"/u.exec(command)?.[1];
        if (!stopped && answer && (answer.endsWith("armed") ? tagged : answer.includes("support") ? bot.blockAt(p([9, 62, 0]))?.name === "end_stone" : !tagged))
          bot.emit("messagestr", answer, "system", {} as never);
      };
      let observer: Parameters<NonNullable<ScenarioContext["onNavigationEvent"]>>[0] | undefined;
      const calls: string[] = [];
      const context: ScenarioContext = { ...scenarioTestContext({ bot, arena,
        scenario: scenarioDefinitionSchema.parse({ params, goal: { kind: "completion" } }),
        call: async (action) => {
          calls.push(action);
          if (action === "attack_dragon_perch") assert.equal(tagged, false, "the phase pin is released before the next action");
          if (outcome === "abort") { controller.abort(new Error("test abort")); throw controller.signal.reason; }
          if (outcome === "stopped") { stopped = true; h.server.stop(); }
          if (outcome === "refusal" || outcome === "stopped") return { action, durationMs: 0, summary: "original refusal", result: { status: "failed", error: "original refusal" } };
          if (action === "prepare_dragon_perch") {
            const end = p([8, 62, 0]);
            observer?.({ kind: "route_committed", runId: "lower", planId: "lower", atMs: 0, steps: 0,
              plan: { start: bot.entity.position, end, complete: true, steps: [] } }, { current: action, requestId: 1 });
            if (outcome !== "no-lower") observer?.({ kind: "goal_arrived", runId: "lower", atMs: 0, result: "completed" }, { current: action, requestId: 1 });
            if (outcome !== "no-support") world.setCell(p([9, 62, 0]), "end_stone");
          }
          return { action, durationMs: 0, summary: "settled", result: { status: "succeeded", combat: {
            outcome: outcome === "early" ? "perch_approaching" : "perch_ready", attacks: 0, healthBefore: null, healthAfter: null, reason: null } } } as never;
        } }), signal: controller.signal, log: (message) => log.push(message),
        onNavigationEvent: (fn) => { observer = fn; return () => { observer = undefined; }; } };
      const pending = run(context);
      if (outcome === "success") assert.equal((await clock.settle(pending, 10_000)).status, "succeeded");
      else await assert.rejects(clock.settle(pending, 35_000), outcome === "abort" ? /test abort/ : outcome === "no-support" || outcome === "no-lower" ? /Missing lower entry or reconstructed support/ : outcome === "early" ? /did not reach perch_ready/ : /original refusal/);
      assert.equal(tagged, outcome === "stopped", "a stopped server cannot acknowledge removal");
      if (outcome === "stopped") assert.ok(log.some(line => line.includes("cleanup failed")));
      assert.equal(observer, undefined);
      assert.equal(added("messagestr"), 0);
      assert.deepEqual(calls, outcome === "success" ? ["prepare_dragon_perch", "attack_dragon_perch"] : ["prepare_dragon_perch"]);
      if (outcome === "success") assert.ok(commands.some(command => command.includes(`${9 + offset.x} 62 ${offset.z}`)), "support query is framed once");
    });
  }
}
