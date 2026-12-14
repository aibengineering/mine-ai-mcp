// Check the old-code fixture's server commands in distinct arena frames.
import assert from "node:assert/strict";
import test from "node:test";
import { loadScenario } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioCall } from "../scenario.ts";
import { inventoryGains, run } from "./requested-fight-ranged-a3.ts";
import { DEFAULT_COMBAT_POLICY } from "../../../src/survival/policy/combat/contract.ts";
import { waitServerTicksOrStall } from "./server-commands.ts";

test("next-action inventory retains every item and records only gains", () => {
  const before = [{ name: "dirt", count: 2 }, { name: "dirt", count: 1 }, { name: "porkchop", count: 2 }];
  assert.deepEqual(inventoryGains(before, [{ name: "porkchop", count: 2 }, { name: "dirt", count: 3 }]), []);
  assert.deepEqual(inventoryGains(before, [{ name: "dirt", count: 3 }, { name: "porkchop", count: 4 }, { name: "bone", count: 1 }]),
    [{ item: "porkchop", before: 2, after: 4, gained: 2 }, { item: "bone", before: 0, after: 1, gained: 1 }]);
  assert.deepEqual(inventoryGains([], [{ name: "porkchop", count: 2 }]), [{ item: "porkchop", before: 0, after: 2, gained: 2 }]);
  assert.throws(() => inventoryGains(before, [{ name: "dirt", count: 2 }, { name: "porkchop", count: 20 }]), /next action lost dirt: 3 -> 2/u);
  assert.throws(() => inventoryGains(before, [{ name: "porkchop", count: 5 }]), /next action lost dirt: 3 -> 0/u);
});

test("the requested fight stages and releases both entities in the current lane", async () => {
  const scenario = await loadScenario("tests/minecraft/scenarios/combat/requested-fight-ranged-a3.yaml");
  for (const [x, z] of [[0, 0], [64, 1536]] as const) for (const rate of [20, 10]) for (const mode of ["normal", "cleanup_stalls", "cleanup_hung", "cleanup_hold", "no_bow", "no_engagement", "no_decision", "engage_before", "engage_at"] as const) {
    const clock = createFakeClock({ mode: "mocked" });
    const h = createFakeBot({ clock, position: new Vec3(x + 0.5, -60, z + 0.5), health: 4, server: { ticksPerSecond: rate } });
    using _timers = clock.install();
    if (mode !== "no_bow") h.entities.spawn({ name: "skeleton", position: new Vec3(x + 20.5, -60, z + 0.5), equipment: [{ name: "bow" }] });
    const commands: string[] = [];
    let observer: ((receipt: SurvivalReceipt) => void) | undefined;
    let complete: ((result: ScenarioCall) => void) | undefined;
    let collectionAge = 0;
    let stoppedAge: number | undefined;
    let cancelledAge: number | undefined;
    const deathListeners = h.bot.listenerCount("death"), messageListeners = h.bot.listenerCount("messagestr");
    const result = (action: string): ScenarioCall => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" } });
    h.bot.chat = command => {
      commands.push(command);
      if (command.startsWith("/tellraw @s ")) {
        if (mode === "cleanup_stalls" && commands.some(line => line.startsWith("/kill @e[tag="))) { stoppedAge = h.bot.time.age; h.server.stop(); return; }
        const message = JSON.parse(command.slice("/tellraw @s ".length));
        const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
        h.server.answer(() => h.bot.emit("messagestr", `${message[0].text}1`, "system", new ChatMessage("reply")));
      }
      if (mode !== "no_decision" && command.startsWith("/tp @e[type=minecraft:skeleton")) observer?.({ source: "hostile_reflex", kind: "decision",
        evidence: { decision: { kind: "handled", by: "combat" }, inputs: { selection: { decision: { kind: "hide" },
          inputs: { contacts: [{ id: 2, ranged: true, relationship: { defend: true } }] } } } } } as unknown as SurvivalReceipt);
    };
    const context = { ...scenarioTestContext({ bot: h.bot, arena: arenaFrame({ x, z }), scenario,
      call: async (action, _input, options) => {
        if (action === "view_status") {
          const threshold = mode === "engage_before" ? 160 : mode === "engage_at" ? 200 : 0;
          return { ...result(action), survival: { request: { action: "collect_mob_drop", requestId: 1 },
            policy: { effective: { combat: DEFAULT_COMBAT_POLICY } },
            response: mode === "no_engagement" || h.bot.time.age - collectionAge < threshold ? null : { capability: "combat" } } } as ScenarioCall;
        }
        collectionAge = h.bot.time.age;
        return await new Promise<ScenarioCall>(resolve => { complete = resolve; options?.signal?.addEventListener("abort", () => {
          cancelledAge = h.bot.time.age;
          // Request-only abort leaves the already admitted 1800-tick healing hold to settle.
          if (mode === "cleanup_hold") void waitServerTicksOrStall({ bot: h.bot }, 1800).then(() => resolve(result(action)));
          else if (mode !== "cleanup_hung") resolve(result(action));
        }, { once: true }); });
      } }), onSurvivalReceipt: (callback: (receipt: SurvivalReceipt) => void) => { observer = callback; return () => { observer = undefined; }; } };
    await assert.rejects(clock.settle(run(context), (scenario.goal.timeout ?? 120) * 1000 * 20 / rate, 1000), error => {
      if (mode !== "cleanup_stalls" && mode !== "cleanup_hung") return ({ normal: /unrelated shooter suppressed by combat/u, no_bow: /shooter bow not observed/u,
        no_engagement: /requested collection never entered combat/u, no_decision: /missing ranged contact/u,
        engage_before: /unrelated shooter suppressed by combat/u, engage_at: /requested collection never entered combat/u,
        cleanup_hold: /unrelated shooter suppressed by combat/u } as const)[mode].test(String(error));
      return error instanceof AggregateError && error.errors.some(item => (mode === "cleanup_stalls" ? /stalled/u : /cancellation did not settle/u).test(String(item))) &&
        error.errors.some(item => /unrelated shooter suppressed by combat/u.test(String(item)));
    });
    assert.equal(!!complete, mode !== "no_bow");
    assert.ok(commands.some(command => command.startsWith(`/summon minecraft:pig ${x + 3.5} -60 ${z + 0.5} `)));
    assert.ok(commands.some(command => command.startsWith(`/summon minecraft:skeleton ${x + 20.5} -60 ${z + 0.5} `)));
    assert.equal(commands.some(command => command.endsWith(` ${x + 10.5} -60 ${z + 0.5}`)), !["no_bow", "no_engagement", "engage_at"].includes(mode));
    assert.equal(observer, undefined);
    assert.equal(h.bot.listenerCount("death"), deathListeners);
    assert.equal(h.bot.listenerCount("messagestr"), messageListeners);
    if (stoppedAge !== undefined) assert.equal(h.bot.time.age, stoppedAge);
    if (mode === "cleanup_hold") assert.ok(h.bot.time.age - cancelledAge! >= 1800);
    const sent = commands.length;
    await clock.advance(61_000, 1000);
    assert.equal(commands.length, sent);
  }
});
