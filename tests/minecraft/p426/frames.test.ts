// check-reads: tests/minecraft/p426/scenarios/combat/*.yaml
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
import { declaredSlots } from "../drivers/hunger-server-fixture.test.ts";
import { traceFromPhysics } from "../drivers/p426-trace-fake.ts";
import { HIDE_DEPTH, WALL_IN_BLOCKS } from "../../../src/survival/responses/shelter-construction.ts";

const directory = new URL("./scenarios/combat/", import.meta.url);
const files = readdirSync(directory).filter(file => file.endsWith(".yaml")).sort();
// Six scenes of the arm, hold, knock and second-flight modes, plus the four shell scenes (`shell-*.yaml`).
assert.equal(files.length, 10);
// A hide that can wall in centres only a body standing off its cell's middle, which the takeover's timing decides:
// the knock proof then met no owned phase (15 of 15 trials at 20 tps and at 10, 2026-12-06). With too few blocks the
// hide digs a shaft, an owned phase wherever the body stops.
test("hide-knocked-skeleton carries only dirt to cap with, too little to wall in, a whole shaft's drops included", async () => {
  const loaded = await loadScenario(new URL("hide-knocked-skeleton.yaml", directory).pathname);
  const [actor] = settingsOf(loaded, FRESH_SERVER_GAMERULES).scenario.players;
  assert.deepEqual(actor!.inventory!.map(stack => stack.item), ["dirt"]);
  const carried = actor!.inventory![0]!.count ?? 1;
  assert.ok(carried + HIDE_DEPTH < WALL_IN_BLOCKS, `carries ${carried} blocks, walls in at ${WALL_IN_BLOCKS}`);
});

/** Disposal may report both the original refusal and its failed cleanup. */
const failures = (error: unknown): string => error instanceof SuppressedError ? `${failures(error.error)} ${failures(error.suppressed)}` : String(error);
for (const file of files) for (const rate of [20, 10]) for (const exit of file === "evade-knocked-zombie.yaml" ? ["normal", "recovered", "refused", "pending", "late", "boundary", "after_boundary", "query_error", "mismatch", "not_exercised", "ambiguous", "death", "abort", "stalled", "uncleared"] : file === "hide-knocked-skeleton.yaml" ? ["normal", "not_exercised"] : file === "hurt-no-food-zombie.yaml" || file === "hurt-no-food-zombies.yaml" ? ["normal", "death"] : ["normal"]) test(`${file}/${exit}: actual driver at ${rate} tps in both frames`, async () => {
  const loaded = await loadScenario(new URL(file, directory).pathname);
  const lifted = settingsOf(loaded, FRESH_SERVER_GAMERULES);
  const results: unknown[] = [];
  for (const offset of [{ x: 0, z: 0 }, { x: 64, z: 1536 }]) {
    const base = laneOf(3);
    const lane = { ...base, offset, cell: { minX: offset.x - 512, maxX: offset.x + 1535, minZ: offset.z - 256, maxZ: offset.z + 255 } };
    const shifted = shiftScenario(lifted.scenario, lane);
    assert.ok(shifted.ok, shifted.ok ? "" : shifted.reason);
    const { client: _client, ...definition } = shifted.scenario;
    const scenario = scenarioDefinitionSchema.parse(exit === "after_boundary" ? { ...definition, params: { ...definition.params, successor_ticks: 679 } } : definition);
    const frame = arenaFrame(offset);
    const clock = createFakeClock({ mode: "mocked" });
    const actor = shifted.scenario.players[0]!;
    assert.ok(Array.isArray(actor.pos));
    const food = offset.x === 0 ? 3 : 4;
    // A shell scene's declared stacks are its subject (the driver asserts them); the other scenes keep the fake's empty inventory.
    const h = createFakeBot({ clock, username: actor.name, health: 6, food, slots: (scenario.params as { mode?: string }).mode === "shell" ? declaredSlots(actor.inventory ?? []) : {},
      position: new Vec3(...actor.pos), groundY: actor.pos[1] - 1, server: { ticksPerSecond: rate } });
    const { bot } = h;
    const baseline = (["death", "messagestr", "blockUpdate"] as const).map(event => bot.listenerCount(event));
    const controller = new AbortController();
    const policy = new SurvivalPolicyState(bot, clock.now);
    const commands: string[] = [];
    const calls: Record<string, unknown>[] = [];
    let observer: (receipt: SurvivalReceipt) => void = () => {};
    let admitted = false, traceOrdinal = 0, cancelled = 0, successorAge = 0;
    let finish: (value: ScenarioCall) => void = () => {};
    const p = scenario.params as { mode: string; hide_policy: string; successor_ticks: number; mobs: { type: string; at: number[] }[] };
    const response = p.hide_policy === "never" ? "evade" : "hide";
    const result = (action: string): ScenarioCall => ({ action, result: { status: "succeeded" }, summary: action, durationMs: 0 });
    const status = { request: { requestId: 4 }, budgets: [] } as unknown as SurvivalReceipt["status"];
    const send = (kind: "claim" | "outcome") => observer({ kind, source: "hostile_reflex", status,
      evidence: kind === "claim" ? { response } : { outcome: { response, outcome: response === "hide" && p.mode !== "knock" ? "hidden" : "cancelled",
        error: "External impulse threatens footing", ...(exit === "normal" ? {} : { outcome: "capability_limit", elapsedTicks: 300, knocks: 1 }) }, decision: { selection: { inputs: { recoveryAvailable: false, policy: policy.snapshot().effective.combat } } } } });
    // Captured t00223/t00173 boundaries: claim, owned pending impulse, cancelled terminal; command replies are server tellraw/NBT.
    bot.chat = command => {
      commands.push(command);
      if (command.startsWith("/summon") && !admitted) {
        admitted = true; send("claim");
        clock.after(50, () => globalThis.__p426Trace?.({ ordinal: ++traceOrdinal, worldAge: bot.time.age, monotonicMs: clock.now(), requestId: exit === "ambiguous" ? 5 : 4,
          session: { busy: true, owner: "takeover", activeAction: { action: "hostile_reflex", startedAt: "2026-11-28T15:59:48.238Z" } },
          footing: exit === "not_exercised" ? null : { phase: "pending", support: bot.entity.position.floored(), impulse: { x: 0.4, y: 0.36075, z: 0 }, startedAt: 1795881588826, placement: null },
          phase: response === "hide" ? "center" : null }));
        clock.after(100, () => { send("outcome"); finish(result("navigate")); });
      }
      if (command.startsWith("/tellraw @s ")) {
        const message = JSON.parse(command.slice("/tellraw @s ".length));
        const text = Array.isArray(message) ? `${message[0].text}${exit === "uncleared" ? 0 : 1}` : exit === "query_error" ? `${message.text}invalid` : `${message.text}1 ${bot.time.age} [${bot.entity.position.toArray().join(", ")}]`;
        const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(bot.version);
        h.server.answer(() => clock.after(["late", "boundary", "after_boundary"].includes(exit) && !Array.isArray(message) ? (exit === "late" ? 40_000 : 20_000) / rate : 0, () => bot.emit("messagestr", text, "system", new ChatMessage("reply"))));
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
      successorAge = bot.time.age;
      if (exit === "refused") return { ...result(action), result: { status: "failed", error: "fixture refusal" } };
      if (["pending", "stalled", "abort"].includes(exit)) return await new Promise<ScenarioCall>(resolve => {
        finish = resolve;
        if (exit === "stalled") h.server.stop();
        if (exit === "abort") controller.abort(new Error("successor aborted"));
      });
      if (["late", "boundary", "after_boundary"].includes(exit)) await new Promise<void>(resolve => clock.after((p.successor_ticks - (exit === "after_boundary" ? 19 : 20)) * 1000 / rate, resolve));
      if (exit === "death") bot.emit("death");
      bot.entity.position = new Vec3(Number(input.x) + 0.5, Number(input.y), Number(input.z) + 0.5);
      if (exit === "mismatch") bot.entity.position.x += 10;
      bot.emit("move", bot.entity.position);
      return result(action);
    } }), signal: controller.signal, onSurvivalReceipt: (callback: typeof observer) => { observer = callback; return () => { observer = () => {}; }; } };
    using _timers = clock.install();
    const pending = clock.settle(run(context), 250_000, 50);
    if (["abort", "stalled", "uncleared"].includes(exit)) {
      await assert.rejects(pending, error => /successor aborted|stalled|threat cleanup unconfirmed/.test(failures(error)));
      assert.equal(cancelled, exit === "uncleared" ? 0 : 1); if (exit === "stalled") assert.equal(bot.time.age, successorAge);
      assert.deepEqual((["death", "messagestr", "blockUpdate"] as const).map(event => bot.listenerCount(event)), baseline);
      const before = commands.length; await clock.advance(250_000, 1000); assert.equal(commands.length, before); continue;
    }
    const completion = await pending;
    const detail = JSON.parse(completion.detail!);
    assert.equal(detail.food, food);
    assert.equal(detail.horizon.died, false); assert.equal(detail.lateDeath, exit === "death");
    if (p.mode === "arm" || p.mode === "shell") assert.equal(detail.horizon.tick - detail.admission, 600);
    assert.equal(cancelled, exit === "pending" ? 1 : 0); assert.deepEqual((["death", "messagestr", "blockUpdate"] as const).map(event => bot.listenerCount(event)), baseline);
    // A shell scene's proof is its declared expectation met (green) or not (red): the fake hides for every shell scene, so only `hide` expectations are green.
    const shellExpect = (scenario.params as { expect?: string }).expect;
    const expectedProof = p.mode === "arm" ? "counted" : p.mode === "shell" ? (shellExpect === "hide" ? "green" : "red") : exit === "not_exercised" ? "not_exercised" : ["query_error", "late", "ambiguous"].includes(exit) ? "not_counted" : ["recovered", "boundary"].includes(exit) ? "green" : "red";
    assert.equal(detail.proof, expectedProof);
    // trialStatus: arm and shell scenes finish succeeded whatever their proof; the proof carries the verdict.
    assert.equal(completion.status, p.mode === "shell" || ["counted", "green"].includes(expectedProof) ? "succeeded" : "failed");
    if (["query_error", "late"].includes(exit)) assert.equal(detail.cause, detail.successor.observationError);
    if (exit === "boundary") assert.equal(detail.successor.ticks, p.successor_ticks);
    if (exit === "after_boundary") assert.ok(detail.successor.ticks > p.successor_ticks);
    assert.equal(detail.successor.arrived, !["refused", "pending", "late", "after_boundary", "query_error", "mismatch"].includes(exit));
    assert.deepEqual(calls, [{ x: offset.x + 48, y: -60, z: offset.z, range: 1, dig: true, scaffold: true },
      { x: offset.x + 8, y: -60, z: offset.z + 8, range: 1, dig: true, scaffold: true }]);
    const summons = commands.filter(command => command.startsWith("/summon"));
    const declared = p.mode === "knock" ? p.mobs.slice(0, 1) : p.mobs;
    for (const mob of declared) assert.ok(summons.some(command => command.startsWith(`/summon minecraft:${mob.type} ${mob.at[0]! + offset.x} ${mob.at[1]} ${mob.at[2]! + offset.z} `)));
    if (p.mode === "knock") assert.ok(commands.some(command => command.startsWith("/damage @s 1 minecraft:mob_attack")));
    results.push({ policy: detail.policy.effective, proof: detail.proof });
  }
  assert.deepEqual(results[1], results[0]);
});
