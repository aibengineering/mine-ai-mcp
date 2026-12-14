// check-reads: tests/minecraft/p426-reach/scenarios/combat/*.yaml
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { policyEditSchema } from "../../../src/survival/policy/contract.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { arenaFrame } from "../arena/frame.ts";
import { laneOf } from "../arena/lanes.ts";
import { settingsOf } from "../arena/settings.ts";
import { FRESH_SERVER_GAMERULES } from "../arena/gamerule-defaults.ts";
import { shiftScenario } from "../arena/shift-scenario.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { run } from "../drivers/hurt-no-food.ts";
import { traceFromPhysics } from "../drivers/p426-trace-fake.ts";

const directory = new URL("./scenarios/combat/", import.meta.url);
const files = readdirSync(directory).filter(file => file.endsWith(".yaml")).sort();
assert.equal(files.length, 2);
for (const file of files) for (const rate of [20, 10]) test(`${file}: actual driver at ${rate} tps in both frames`, async () => {
  const loaded = await loadScenario(new URL(file, directory).pathname);
  const lifted = settingsOf(loaded, FRESH_SERVER_GAMERULES);
  const results: unknown[] = [];
  for (const offset of [{ x: 0, z: 0 }, { x: 64, z: 1536 }]) {
    const base = laneOf(3);
    const lane = { ...base, offset, cell: { minX: offset.x - 512, maxX: offset.x + 1535, minZ: offset.z - 256, maxZ: offset.z + 255 } };
    const shifted = shiftScenario(lifted.scenario, lane);
    assert.ok(shifted.ok, shifted.ok ? "" : shifted.reason);
    const { client: _client, ...definition } = shifted.scenario;
    const scenario = scenarioDefinitionSchema.parse(definition);
    const frame = arenaFrame(offset);
    const clock = createFakeClock({ mode: "mocked" });
    const actor = shifted.scenario.players[0]!;
    assert.ok(Array.isArray(actor.pos));
    const food = offset.x === 0 ? 3 : 4;
    const h = createFakeBot({ clock, username: actor.name, health: 6, food,
      position: new Vec3(...actor.pos), groundY: actor.pos[1] - 1, server: { ticksPerSecond: rate } });
    const { bot } = h;
    const baseline = (["death", "messagestr", "blockUpdate"] as const).map(event => bot.listenerCount(event));
    const policy = new SurvivalPolicyState(bot, clock.now);
    const commands: string[] = [];
    const calls: Record<string, unknown>[] = [];
    let observer: (receipt: SurvivalReceipt) => void = () => {};
    let admitted = false, traceOrdinal = 0, cancelled = 0;
    let finish: (value: ScenarioCall) => void = () => {};
    const p = scenario.params as { hide_policy: string; mobs: { type: string; at: number[] }[] };
    const response = p.hide_policy === "never" ? "evade" : "hide";
    const result = (action: string): ScenarioCall => ({ action, result: { status: "succeeded" }, summary: action, durationMs: 0 });
    const status = { request: { requestId: 4 }, budgets: [] } as unknown as SurvivalReceipt["status"];
    const send = (kind: "claim" | "outcome") => observer({ kind, source: "hostile_reflex", status,
      evidence: kind === "claim" ? { response } : { outcome: { response, outcome: "hidden" },
        decision: { selection: { inputs: { recoveryAvailable: false, policy: policy.snapshot().effective.combat } } } } });
    // Recorded claims interrupt navigation; server tellraw/NBT acknowledges cleanup and position.
    bot.chat = command => {
      commands.push(command);
      if (command.startsWith("/summon") && !admitted) {
        admitted = true; send("claim");
        clock.after(50, () => globalThis.__p426Trace?.({ ordinal: ++traceOrdinal, worldAge: bot.time.age, monotonicMs: clock.now(), requestId: 4,
          session: { busy: true, owner: "takeover", activeAction: { action: "hostile_reflex", startedAt: "2026-11-28T15:59:48.238Z" } },
          footing: null,
          phase: response === "hide" ? "center" : null }));
        clock.after(100, () => { send("outcome"); finish(result("navigate")); });
      }
      if (command.startsWith("/tellraw @s ")) {
        const message = JSON.parse(command.slice("/tellraw @s ".length));
        const text = Array.isArray(message) ? `${message[0].text}1` : `${message.text}1 ${bot.time.age} [${bot.entity.position.toArray().join(", ")}]`;
        const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(bot.version);
        h.server.answer(() => clock.after(0, () => bot.emit("messagestr", text, "system", new ChatMessage("reply"))));
      }
    };
    using _trace = { [Symbol.dispose]: h.server.onTick(() => { if (admitted && clock.now() >= 350)
      globalThis.__p426Trace?.({ ordinal: ++traceOrdinal, worldAge: bot.time.age, monotonicMs: clock.now(), requestId: 4,
        session: { busy: false, owner: "idle", activeAction: null }, footing: null, phase: null }); }) };
    using _physics = traceFromPhysics(bot, () => admitted);
    const context = { ...scenarioTestContext({ bot, arena: frame, scenario, call: async (action, input) => {
      if (action === "view_status") return { ...result(action), survivalPolicy: policy.snapshot(), survival: status };
      if (action === "set_survival_policy") { await policy.edit(policyEditSchema.parse(input)); return result(action); }
      if (action === "cancel_foreground_action") { cancelled++; finish(result("navigate")); return result(action); }
      assert.equal(action, "navigate"); calls.push(input);
      if (calls.length === 1) return await new Promise<ScenarioCall>(resolve => {
        finish = resolve;
        clock.after(50, () => { bot.entity.position.x += 0.25; bot.emit("move", bot.entity.position); });
      });
      assert.ok(clock.now() >= 350, "successor raced the observed hostile owner release");
      bot.entity.position = new Vec3(Number(input.x) + 0.5, Number(input.y), Number(input.z) + 0.5);
      bot.emit("move", bot.entity.position);
      return result(action);
    } }), onSurvivalReceipt: (callback: typeof observer) => { observer = callback; return () => { observer = () => {}; }; } };
    using _timers = clock.install();
    const pending = clock.settle(run(context), 250_000, 50);
    const completion = await pending;
    const detail = JSON.parse(completion.detail!);
    assert.equal(detail.food, food);
    assert.equal(detail.horizon.died, false); assert.equal(detail.lateDeath, false);
    assert.equal(detail.horizon.tick - detail.admission, 600);
    assert.equal(cancelled, 0); assert.deepEqual((["death", "messagestr", "blockUpdate"] as const).map(event => bot.listenerCount(event)), baseline);
    assert.equal(detail.proof, "counted");
    assert.equal(completion.status, "succeeded");
    assert.equal(detail.successor.arrived, true);
    assert.deepEqual(calls, [{ x: offset.x + 48, y: -60, z: offset.z, range: 1, dig: true, scaffold: true },
      { x: offset.x + 8, y: -60, z: offset.z + 8, range: 1, dig: true, scaffold: true }]);
    const summons = commands.filter(command => command.startsWith("/summon"));
    for (const mob of p.mobs) assert.ok(summons.some(command => command.startsWith(`/summon minecraft:${mob.type} ${mob.at[0]! + offset.x} ${mob.at[1]} ${mob.at[2]! + offset.z} `)));
    results.push({ policy: detail.policy.effective, proof: detail.proof });
  }
  assert.deepEqual(results[1], results[0]);
});
