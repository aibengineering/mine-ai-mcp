// P4-26's standalone contract; old flight fixtures remain immutable controls.
// check-reads: tests/minecraft/p426*/scenarios/combat/*.yaml
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { Vec3 } from "vec3";
import { arenaFrame } from "../arena/frame.ts";
import { trialParams, responseEnded, qualifyKnock, qualifyArm, qualifyHold, qualifySecondFlight, trialStatus, type TrialParams, type TrialEvent, type TraceEvent } from "./hurt-no-food-judge.ts";
import { awaitEncounter, run, steadyBody, summonCommand } from "./hurt-no-food.ts";
import { traceFromPhysics } from "./p426-trace-fake.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { policyEditSchema } from "../../../src/survival/policy/contract.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { hungerServer } from "./hunger-server-fixture.test.ts";
/** Receipt-boundary contracts, not claims that old runtime implements the new outcomes. */
function event(ordinal: number, kind: "claim" | "outcome", response: string, outcome: Record<string, unknown> = {}, selection: Record<string, unknown> = {}) {
  return { ordinal, worldAge: ordinal, position: { x: ordinal <= 2 ? 1 : 2, y: -60, z: 0 }, receipt: { kind, source: "hostile_reflex",
    status: { request: { requestId: 4 }, answered: [] } as unknown as TrialEvent["receipt"]["status"],
    evidence: kind === "claim" ? { response } : { outcome: { response, ...outcome }, decision: { selection } } as TrialEvent["receipt"]["evidence"] } };
}
test("hold expiry and acknowledged departure require the matching held interval", () => {
  for (const removal of [false, true]) for (const variant of ["ok", "early", "missing", "open", "far", "wrong_request", "overlap", "remembered", "wrong_stop"]) {
    const threshold = removal ? 100 : 200;
    const claim = event(1, "claim", "hide"), end = event(2, "outcome", "hide", { hide: { kind: "held", recovery: { stop: variant === "wrong_stop" ? "failed" : removal ? "unavailable" : "exhausted" } } });
    end.worldAge = threshold - (variant === "early" ? 1 : 0);
    if (variant === "wrong_request") end.receipt.status.request!.requestId = 5;
    if (variant === "remembered") end.receipt.status.answered.push({ capability: "combat.protective_hold" } as never);
    const events = variant === "overlap" ? [claim, event(1.5, "claim", "evade"), end] : [claim, end];
    const hold = { began: 0, removedAt: removal && variant !== "missing" ? end.worldAge : undefined, broken: variant === "open",
      readings: [{ tick: 0, closed: true, near: variant !== "far" }] };
    const expected = variant === "ok" || (!removal && ["missing", "remembered"].includes(variant));
    assert.equal(qualifyHold(events, { remove_threat_ticks: removal ? 100 : undefined, recovery_timeout_ms: 10000 } as TrialParams, hold), expected ? "green" : "red", `${removal}/${variant}`);
  }
});
test("a second-flight witness is the second flight and the fight after it, chained by cells to an earlier flight", () => {
  const green = new Set(["ok", "drift", "earlier", "after_fight", "earlier_fight", "fought_first"]);
  for (const variant of ["ok", "drift", "reversed", "wrong_request", "wrong_fight_request", "ordinary", "unspent", "third", "endpoint", "overlap", "left_cell", "same_cell", "earlier", "after_fight", "earlier_fight", "fought_first"]) {
    const a = { x: 1, y: -60, z: 0 }, b = { x: 2, y: -60, z: 0 };
    const rows = [event(1, "claim", "evade"), event(2, "outcome", "evade", { finalPosition: a }), event(3, "claim", "evade"),
      event(4, "outcome", "evade", { startPosition: variant === "endpoint" ? b : a, finalPosition: b }, { decision: { kind: "evade", reason: variant === "ordinary" ? "hurt" : "second_flight" } }),
      event(5, "claim", "fight"), event(6, "outcome", "fight", {}, { decision: { kind: "fight" }, inputs: { answered: variant === "unspent" ? ["evade"] : ["evade_second"] } })];
    if (variant === "reversed") [rows[4]!.ordinal, rows[5]!.ordinal] = [6, 5];
    if (variant === "wrong_request") rows[5]!.receipt.status.request!.requestId = 5;
    if (variant === "wrong_fight_request") rows[4]!.receipt.status.request!.requestId = rows[5]!.receipt.status.request!.requestId = 5;
    // A third flight between the second flight and the fight leaves the second flight outside the witness.
    if (variant === "third") rows.splice(4, 0, event(4.2, "claim", "evade"), event(4.4, "outcome", "evade", { finalPosition: { x: 2, y: -60, z: 0 } }, { decision: { kind: "evade", reason: "hurt" } }));
    if (variant === "overlap") rows.splice(3, 0, event(3.5, "claim", "hide"));
    // The bot coasts a tenth of a block between receipts: the same cell is the same endpoint (`responseScope` keys a flight by its cell).
    // A flight in an earlier cell (the bot left it before the next one began) is another scope's row, not part of the witness.
    if (variant === "earlier") rows.unshift(event(-2, "claim", "evade"), event(-1, "outcome", "evade", { finalPosition: { x: 0, y: -60, z: 0 } }, { decision: { kind: "evade", reason: "hurt" } }));
    // Rows after the witness (another encounter's flight in the same tick, a later fight of the same pursuer) do not matter.
    if (variant === "after_fight") rows.push(event(7, "claim", "evade"), event(8, "outcome", "evade", { finalPosition: { x: 5, y: -60, z: 0 } }, { decision: { kind: "evade", reason: "hurt" } }),
      event(9, "claim", "fight"), event(10, "outcome", "fight", {}, { decision: { kind: "fight" } }));
    // A fight that witnessed nothing, then a new pursuer's witnessed one.
    if (variant === "earlier_fight") rows.unshift(event(-4, "claim", "fight"), event(-3, "outcome", "fight", {}, { decision: { kind: "fight" } }));
    // The first flight's cell was fought in; a new pursuer there is met by the second flight at once.
    if (variant === "fought_first") rows.splice(2, 0, event(1.5, "claim", "fight"), event(1.6, "outcome", "fight", {}, { decision: { kind: "fight" } }));
    if (variant === "drift") { rows[2]!.position.x = 1.9; rows[4]!.position.x = 2.9; }
    if (variant === "left_cell") rows[4]!.position.x = 3.1;
    if (variant === "same_cell") { rows[3]!.receipt.evidence = event(4, "outcome", "evade", { startPosition: a, finalPosition: { x: 1.5, y: -60, z: 0 } }, { decision: { kind: "evade", reason: "second_flight" } }).receipt.evidence; rows[4]!.position.x = 1.5; }
    assert.equal(qualifySecondFlight(rows), green.has(variant) ? "green" : "red", variant);
  }
});
test("arm selection belongs to its admission and exact recorded policy", () => {
  for (const variant of ["ok", "policy", "recovery", "request", "overlap"]) {
    const combat = { hide: "never" }, rows = [event(1, "claim", "evade"), event(2, "outcome", "evade", {},
      { inputs: { policy: variant === "policy" ? {} : combat, recoveryAvailable: variant === "recovery" } })];
    if (variant === "request") rows[1]!.receipt.status.request!.requestId = 5;
    if (variant === "overlap") rows.splice(1, 0, event(1.5, "claim", "hide"));
    assert.equal(qualifyArm(rows, combat), variant === "ok" ? "counted" : "not_counted", variant);
  }
});
const input = { mode: "knock", hide_policy: "never", mobs: [{ type: "zombie", at: [2, -60, 0] }],
  target: [48, -60, 0], next_target: [8, -60, 8], successor_ticks: 1100 };
test("trial status preserves death and successor evidence in priority order", () => {
  const arrived = { arrived: true, observationError: null, ticks: 1, result: { status: "succeeded" }, observed: null };
  for (const mode of ["knock", "hold", "second_flight"] as const) {
    const judge = (proof: string, died = false, late = false, next: Parameters<typeof trialStatus>[4] = arrived) => trialStatus(mode, proof, { died }, late, next);
    assert.deepEqual(judge("green", true), { status: "failed", proof: "red", cause: "died" });
    assert.deepEqual(judge("green", false, true), { status: "failed", proof: "red", cause: "died" });
    assert.deepEqual(judge("red"), { status: "failed", proof: "red" });
    // A scene of these modes exists to prove its path: a trial that proved nothing is not a pass.
    for (const proof of ["not_exercised", "not_counted"])
      assert.deepEqual(judge(proof), { status: "failed", proof, cause: `the ${mode} scene's proof is ${proof}` });
    assert.deepEqual(judge("green"), { status: "succeeded", proof: "green" });
    assert.deepEqual(judge("green", false, false, { ...arrived, arrived: false, observationError: "query failed" }), { status: "failed", proof: "not_counted", cause: "query failed" });
    assert.deepEqual(judge("green", false, false, { ...arrived, arrived: false, late: true, observationError: "query failed" }),
      { status: "failed", proof: "not_counted", cause: "query failed" });
    for (const next of [null, { ...arrived, arrived: false }, { ...arrived, arrived: false, late: true }]) {
      const verdict = judge("green", false, false, next);
      assert.equal(verdict.status, "failed"); assert.equal(verdict.proof, "red");
      assert.match(verdict.cause!, /^next action did not arrive/);
    }
  }
  // An arm only records its window: the count reads its proof, whatever it is.
  for (const proof of ["counted", "not_counted", "not_exercised"])
    assert.deepEqual(trialStatus("arm", proof, { died: true }, true, null), { status: "succeeded", proof });
});
// Review 2026-12-12 hide F1: a shell scene's verdict is its decision, and the status stays succeeded; a death is named beside the decision so a count of the proofs shows it.
test("a shell scene's result names a death beside its decision, and keeps the verdict rule", () => {
  for (const proof of ["green", "red", "not_counted"]) {
    assert.deepEqual(trialStatus("shell", proof, { died: false }, false, null), { status: "succeeded", proof }, `${proof}: no death, today's result`);
    assert.deepEqual(trialStatus("shell", proof, { died: true }, false, null), { status: "succeeded", proof: `${proof}; died` }, `${proof}: died inside the horizon`);
    assert.deepEqual(trialStatus("shell", proof, { died: false }, true, null), { status: "succeeded", proof: `${proof}; died` }, `${proof}: died after it`);
  }
});
test("captured pending knock belongs to its exact request and takeover interval", () => {
  // t00173, t1b-pilot20: ordered claim 14, pending 31, terminal 38 (2026-11-28).
  const status = { request: { requestId: 4 } } as TrialEvent["receipt"]["status"];
  const events: TrialEvent[] = [
    { ordinal: 14, worldAge: 239, receipt: { source: "hostile_reflex", kind: "claim", evidence: { response: "evade" }, status } },
    { ordinal: 38, worldAge: 259, receipt: { source: "hostile_reflex", kind: "outcome",
      evidence: { outcome: { response: "evade", outcome: "cancelled", error: "External impulse threatens footing" } }, status } },
  ];
  const trace: TraceEvent[] = [{ ordinal: 31, sample: { ordinal: 16, worldAge: 259, monotonicMs: 22146.140273, requestId: 4,
    session: { busy: true, owner: "takeover", activeAction: { action: "hostile_reflex", startedAt: "2026-11-28T15:59:48.238Z" } },
    footing: { phase: "pending", support: { x: 1, y: -49, z: 512 }, impulse: { x: 0.4, y: 0.36075, z: 0 },
      startedAt: 1795881588826, placement: null }, phase: null } }];
  assert.equal(qualifyKnock(events, trace, "evade"), "red");
  assert.equal(qualifyKnock(events, [], "evade"), "not_counted");
  assert.equal(qualifyKnock(events, trace.map(e => ({ ...e, sample: { ...e.sample, footing: null } })), "evade"), "not_exercised");
  assert.equal(qualifyKnock(events, trace.map(e => ({ ...e, sample: { ...e.sample, requestId: 5 } })), "evade"), "not_counted");
  assert.equal(qualifyKnock(events, trace, "hide"), "not_counted");
  const ambiguous = [...trace, { ...trace[0]!, ordinal: 32, sample: { ...trace[0]!.sample,
    session: { ...trace[0]!.sample.session, activeAction: { action: "hostile_reflex", startedAt: "different" } } } }];
  assert.equal(qualifyKnock(events, ambiguous, "evade"), "not_counted");
  const recovered = events.map(e => e.receipt.kind !== "outcome" ? e : { ...e,
    receipt: { ...e.receipt, evidence: { outcome: { response: "evade", outcome: "capability_limit", elapsedTicks: 300, knocks: 1 } } } });
  assert.equal(qualifyKnock(recovered, trace, "evade"), "green");
  assert.equal(qualifyKnock(recovered.map(e => e.receipt.kind !== "outcome" ? e : { ...e,
    receipt: { ...e.receipt, evidence: { outcome: { response: "evade", outcome: "capability_limit", elapsedTicks: 300, knocks: 0 } } } }), trace, "evade"), "red");
});
test("death, abort and throwing cleanup settle the order and retire trial resources", async () => {
  for (const rate of [20, 10]) for (const end of ["death", "abort", "cleanup_error", "no_trace", "busy_trace"]) for (const food of end === "death" ? [1, 3, 4] : [4]) {
    const clock = createFakeClock({ mode: "mocked" });
    const { bot, server } = createFakeBot({ clock, health: 6, food, server: { ticksPerSecond: rate } });
    using _timers = clock.install();
    const controller = new AbortController(), policy = new SurvivalPolicyState(bot, clock.now);
    const baseline = (["death", "messagestr", "blockUpdate"] as const).map(event => bot.listenerCount(event));
    let subscribed = 0, cancelled = 0, sends = 0;
    let finish: (value: ScenarioCall) => void = () => {};
    const result = (action: string): ScenarioCall => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" } });
    bot.chat = command => { sends++; if (command.startsWith("/tellraw @s ")) {
      const message = JSON.parse(command.slice("/tellraw @s ".length));
      const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(bot.version);
      server.answer(() => bot.emit("messagestr", `${message[0].text}1`, "system", new ChatMessage("reply")));
    } };
    const context = { ...scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ params: { ...input, observe_ticks: 20, foreground_ticks: 20 }, players: [{ name: "Actor" }], goal: { kind: "completion", who: "Actor" } }), call: async (action, value) => {
      if (action === "view_status") return { ...result(action), survivalPolicy: policy.snapshot() };
      if (action === "set_survival_policy") { await policy.edit(policyEditSchema.parse(value)); return result(action); }
      if (action === "cancel_foreground_action") { cancelled++; finish(result("navigate")); return result(action); }
      return await new Promise<ScenarioCall>(resolve => { finish = resolve; clock.after(50, () => {
        bot.entity.position.x += 0.25;
        if (end === "death" || end === "cleanup_error") bot.emit("death");
        else if (end === "abort") controller.abort(new Error("trial cancelled"));
      }); });
    } }), signal: controller.signal, onSurvivalReceipt: () => { subscribed++; return () => { subscribed--; if (end === "cleanup_error") throw new Error("cleanup failed"); }; } };
    const originalTrace = globalThis.__p426Trace;
    // The trace seam: a physics-tick listener samples the client every tick (`attachP426Trace`), from before the run to its end;
    // `no_trace` attaches none. Its samples are `busy: true`, so in `busy_trace` the release wait fails by its own message. After the run the hook is restored, so a sample that comes later goes nowhere.
    using _physics = end === "no_trace" ? null : traceFromPhysics(bot);
    const pending = clock.settle(run(context), 250_000, 1000);
    if (end !== "death") await assert.rejects(pending, end === "abort" ? /trial cancelled/ : end === "cleanup_error" ? /cleanup failed/
      : end === "no_trace" ? /P4-26 trace seam absent: run .agent\/scripts\/scenario\/p426-preflight.sh/ : /body ownership did not settle after threat cleanup/);
    else { const completion = await pending; const detail = JSON.parse(completion.detail!); assert.equal(completion.status, "failed");
      assert.equal(detail.proof, "red"); assert.equal(detail.cause, "died"); assert.equal(detail.horizon.died, true); assert.equal(detail.food, food);
      // The shell end is a shell scene's field only: a knock scene's detail keeps its keys as they were (green before: a guard).
      assert.equal("shellEnd" in detail, false); }
    // A `no_trace` run ends before its navigate starts (the seam comes first): there is no foreground action to cancel.
    assert.equal(cancelled, end === "no_trace" ? 0 : 1); assert.equal(subscribed, 0); assert.equal(globalThis.__p426Trace, originalTrace);
    assert.deepEqual((["death", "messagestr", "blockUpdate"] as const).map(event => bot.listenerCount(event)), baseline);
    const settled = sends; await clock.advance(250_000, 1000); assert.equal(sends, settled);
    assert.equal(clock.pendingTimers(), 0); assert.equal(clock.pendingGlobalTimers(), 0);
  }
});
// Every scene of this driver, with its own params and `goal.stillTicks`, as `p426/` and `p426-reach/` declare them. A missing trace
// must be reported inside that bound: a late assert reads as "has not reported completion" (the P4-26 red of 2026-12-06).
for (const rate of [20, 10]) test(`a missing trace seam fails inside every scene's no-progress bound, at ${rate} tps`, async () => {
  const red: string[] = [];
  let scenes = 0;
  for (const folder of ["../p426/scenarios/combat/", "../p426-reach/scenarios/combat/"]) {
    const directory = new URL(folder, import.meta.url);
    for (const file of readdirSync(directory).filter(name => name.endsWith(".yaml"))) {
      const scenario = await loadScenario(new URL(file, directory).pathname);
      const stillTicks = scenario.goal.stillTicks;
      assert.ok(stillTicks !== undefined, `${file} declares no goal.stillTicks`);
      // Only a shell scene's declared stacks reach the fake: the other scenes keep the empty inventory they were measured with.
      const stacks = (scenario.params as { mode?: string }).mode === "shell" ? scenario.players[0]!.inventory ?? [] : [];
      const h = hungerServer(rate, 20, "answers", stacks);
      using _timers = h.clock.install();
      const policy = new SurvivalPolicyState(h.bot, h.clock.now);
      const ok = (action: string): ScenarioCall => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" } });
      let finish: (value: ScenarioCall) => void = () => {};
      // The fake's world age starts at 24 000: the run is measured from its first view_status, after the food drain.
      let started: number | undefined;
      const context = { ...scenarioTestContext({ bot: h.bot, scenario, call: async (action, value) => {
        if (action === "view_status") { started ??= h.bot.time.age; return { ...ok(action), survivalPolicy: policy.snapshot() }; }
        if (action === "set_survival_policy") { await policy.edit(policyEditSchema.parse(value)); return ok(action); }
        if (action === "cancel_foreground_action") { finish(ok("navigate")); return ok(action); }
        // The navigate never ends on its own: the run's own cancel ends it. No trace sample is emitted (`no_trace`).
        return await new Promise<ScenarioCall>(resolve => { finish = resolve; h.clock.after(50, () => { h.bot.entity.position.x += 0.25; }); });
      } }), onSurvivalReceipt: () => () => {} };
      // The settle steps 1 000 ms, so the age moves in 20-tick steps at 20 tps (10 at 10 tps): a figure is a multiple of that step.
      const outcome = await h.clock.settle(run(context), 400_000, 1000).then(() => "resolved", (error: unknown) => String(error));
      const age = h.bot.time.age - (started ?? h.bot.time.age);
      scenes++;
      if (!outcome.includes("P4-26 trace seam absent")) red.push(`${file} at ${rate} tps: ended with ${outcome}`);
      if (!(age < stillTicks)) red.push(`${file} at ${rate} tps: rejected at age ${age}, not below stillTicks ${stillTicks}`);
      // The age is the seam wait (20 server ticks) plus one release acknowledgement per slowness or no_knockback the scene declares
      // (40 server ticks each at 20 tps, 20 at 10 tps, in the fake); the seam failure sends no kill (its defer comes after the seam).
      // Measured 2026-12-06: 20 in seven scenes at both rates, second-flight-zombie 100 at 20 tps and 60 at 10 tps.
      const params = trialParams(arenaFrame({ x: 0, z: 0 })).parse(scenario.params);
      const acknowledgements = (params.slowness !== undefined ? 1 : 0) + (params.no_knockback ? 1 : 0);
      if (age > 20 + 40 * acknowledgements) red.push(`${file} at ${rate} tps: rejected at age ${age}, more than the seam wait and ${acknowledgements} cleanup acknowledgements`);
    }
  }
  // Eight scenes of the arm, hold, knock and second-flight modes, plus the four shell scenes (`shell-*.yaml`).
  assert.equal(scenes, 12);
  assert.deepEqual(red, []);
});

test("preparation refuses food outside 1-4 before starting a trial", async () => {
  for (const food of [0, 5]) {
    const { bot } = createFakeBot({ health: 6, food });
    const scenario = scenarioDefinitionSchema.parse({ params: input, players: [{ name: "Actor" }], goal: { kind: "completion", who: "Actor" } });
    const context = scenarioTestContext({ bot, scenario, call: async () => { throw new Error("trial started"); } });
    await assert.rejects(run(context), new RegExp(`P4-26 requires health 6 and food 1-4 \\(got \\[6, ${food}\\]\\)`));
  }
});
test("strict trial params translate each coordinate once and reject invalid contracts", () => {
  const schema = trialParams(arenaFrame({ x: 64, z: 1536 }));
  const p = schema.parse(input);
  assert.deepEqual([p.target, p.next_target, p.mobs[0]!.at], [[112, -60, 1536], [72, -60, 1544], [66, -60, 1536]]);
  assert.equal(p.observe_ticks, 600);
  for (const changes of [{ extra: true }, { mobs: [] }, { observe_ticks: 0 }, { successor_ticks: 0 },
    { hide_policy: "sometimes" }, { mode: "unknown" }, { next_target: input.target }, { recovery_timeout_ms: -1 }])
    assert.equal(schema.safeParse({ ...input, ...changes }).success, false, JSON.stringify(changes));
  for (const hide_policy of ["never", "when_exposed", "when_recovery_possible"])
    assert.equal(schema.parse({ ...input, hide_policy }).hide_policy, hide_policy);
});
test("a pursuer's speed and damage, the flight clear range and nothing else join the scene's strict params", () => {
  const schema = trialParams(arenaFrame({ x: 0, z: 0 }));
  const mob = { type: "zombie", at: [2, -60, 0], speed: 0.8, attack_damage: 0.5 };
  assert.deepEqual(schema.parse({ ...input, mobs: [mob], evade_clear_range: 36 }).mobs[0], mob);
  assert.deepEqual([1, 2].map(repursuits => schema.parse({ ...input, repursuits }).repursuits), [1, 2]);
  assert.deepEqual([0, 5].map(slowness => schema.parse({ ...input, slowness }).slowness), [0, 5]);
  assert.deepEqual([schema.parse({ ...input, slowness: 3, no_knockback: true }).slowness, schema.parse({ ...input, slowness: 3, no_knockback: true }).no_knockback], [3, true]);
  for (const changes of [{ repursuits: 0 }, { slowness: -1 }, { slowness: 6 }, { slowness: 1.5 }, { no_knockback: "yes" }])
    assert.equal(schema.safeParse({ ...input, ...changes }).success, false, JSON.stringify(changes));
  for (const changes of [{ mobs: [{ ...mob, speed: 0 }] }, { mobs: [{ ...mob, attack_damage: -1 }] }, { mobs: [{ ...mob, extra: 1 }] }, { evade_clear_range: 0 }])
    assert.equal(schema.safeParse({ ...input, ...changes }).success, false, JSON.stringify(changes));
});

/**
 * A server that answers each acknowledged query with `answer(query)`; every chat line is kept in order. Stopgap until the fake runs
 * status effects and attributes: the reply digit is the test's choice. The query forms are measured by the scene itself, which
 * throws "slowness unconfirmed" or "knockback ... unconfirmed" in a run where the real server answers 0 (80 runs of 2026-12-06).
 */
function acknowledgingServer(answer: (query: string) => 0 | 1, ticksPerSecond = 20) {
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, health: 6, food: 4, server: { ticksPerSecond } });
  const commands: string[] = [];
  let query = "";
  h.bot.chat = command => {
    commands.push(command);
    if (command.startsWith("/execute store")) query = command;
    if (command.startsWith("/tellraw @s ")) {
      const message = JSON.parse(command.slice("/tellraw @s ".length));
      const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
      const reply = answer(query);
      h.server.answer(() => h.bot.emit("messagestr", `${message[0].text}${reply}`, "system", new ChatMessage("reply")));
    }
  };
  return { ...h, clock, commands };
}
const given = (commands: readonly string[]) => commands.filter(c => /^\/(effect|attribute)/u.test(c));
const trialContext = (bot: Parameters<typeof scenarioTestContext>[0]["bot"], signal?: AbortSignal) => ({ ...scenarioTestContext({ bot,
  scenario: scenarioDefinitionSchema.parse({ params: {}, players: [{ name: "Actor" }], goal: { kind: "completion", who: "Actor" } }), call: async () => { throw new Error("unused"); } }), signal });
const SET = ["/attribute @s minecraft:knockback_resistance base set 1", "/effect give @s minecraft:slowness infinite 3 true"];
const CLEAR = ["/attribute @s minecraft:knockback_resistance base set 0", "/effect clear @s minecraft:slowness"];
for (const rate of [20, 10]) {
  test(`a steady body is slowed and rooted, then released once, at ${rate} tps`, async () => {
    const h = acknowledgingServer(() => 1, rate);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const steady = await h.clock.settle(steadyBody(trialContext(h.bot), { slowness: 3, no_knockback: true }), 60_000, 50);
    assert.deepEqual(given(h.commands), SET);
    await h.clock.settle(steady.release(), 60_000, 50);
    await h.clock.settle(steady.release(), 60_000, 50);
    assert.deepEqual(given(h.commands).slice(2), CLEAR);
    assert.equal(added("messagestr"), 0);
  });
  test(`a cancelled trial still releases the steady body, at ${rate} tps`, async () => {
    const h = acknowledgingServer(() => 1, rate);
    using _timers = h.clock.install();
    const abort = new AbortController();
    const steady = await h.clock.settle(steadyBody(trialContext(h.bot, abort.signal), { slowness: 3, no_knockback: true }), 60_000, 50);
    abort.abort(new Error("trial cancelled"));
    await h.clock.settle(steady.release(), 60_000, 50);
    assert.deepEqual(given(h.commands).slice(2), CLEAR);
  });
  test(`a release the server never answers ends in a bounded stall and tries both clears, at ${rate} tps`, async () => {
    const h = acknowledgingServer(() => 1, rate);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const steady = await h.clock.settle(steadyBody(trialContext(h.bot), { slowness: 3, no_knockback: true }), 60_000, 50);
    h.server.stop();
    await assert.rejects(h.clock.settle(steady.release(), 120_000, 50), /server clock stalled/);
    assert.deepEqual(given(h.commands).slice(2), CLEAR);
    assert.equal(added("messagestr"), 0);
  });
}
test("a knockback release the server does not confirm still clears the slowness, and says so", async () => {
  const h = acknowledgingServer(query => query.includes("base:0.0d") ? 0 : 1);
  using _timers = h.clock.install();
  const steady = await h.clock.settle(steadyBody(trialContext(h.bot), { slowness: 3, no_knockback: true }), 60_000, 50);
  await assert.rejects(h.clock.settle(steady.release(), 60_000, 50), /knockback release unconfirmed/);
  assert.deepEqual(given(h.commands).slice(2), CLEAR);
});
test("a steady body with nothing declared sends nothing", async () => {
  const h = acknowledgingServer(() => 1);
  using _timers = h.clock.install();
  await h.clock.settle((await steadyBody(trialContext(h.bot), {})).release(), 60_000, 50);
  assert.deepEqual(h.commands, []);
});
test("a steady body the server does not confirm fails loudly and releases what it set", async () => {
  for (const [unconfirmed, message] of [["amplifier", /slowness unconfirmed/], ["base:1.0d", /knockback resistance unconfirmed/]] as const) {
    const h = acknowledgingServer(query => query.includes(unconfirmed) ? 0 : 1);
    using _timers = h.clock.install();
    await assert.rejects(h.clock.settle(steadyBody(trialContext(h.bot), { slowness: 3, no_knockback: true }), 60_000, 50), message);
    assert.deepEqual(given(h.commands), unconfirmed === "amplifier" ? [...SET, ...CLEAR] : [SET[0], ...CLEAR], unconfirmed);
  }
});
test("a pursuer's summon carries only the attributes its scene declares", () => {
  const at: [number, number, number] = [2, -60, 0];
  assert.equal(summonCommand({ type: "zombie", at }, "t"), '/summon minecraft:zombie 2 -60 0 {PersistenceRequired:1b,Tags:["t"]}');
  assert.equal(summonCommand({ type: "zombie", at, speed: 0.8, attack_damage: 0.5 }, "t"),
    '/summon minecraft:zombie 2 -60 0 {PersistenceRequired:1b,Tags:["t"],attributes:[{id:"minecraft:movement_speed",base:0.8},{id:"minecraft:attack_damage",base:0.5}]}');
  assert.match(summonCommand({ type: "skeleton", at }, "t"), /HandItems:\[\{id:"minecraft:bow",count:1\},\{\}\]\}$/u);
});
/** An encounter at `rate` tps whose receipts arrive at the given server ticks; `at(tick, fn)` runs on the fake clock. */
function encounterAt(rate: number) {
  const h = acknowledgingServer(() => 1, rate);
  const events: TrialEvent[] = [];
  const state = { died: false, ended: false };
  const at = (tick: number, run: () => void) => h.clock.after(tick * 1000 / rate, run);
  const fight = (ordinal: number) => events.push(event(ordinal, "claim", "fight"), event(ordinal + 0.5, "outcome", "fight", {}, { decision: { kind: "fight" } }));
  const witness = () => events.push(event(1, "claim", "evade"), event(2, "outcome", "evade", { finalPosition: { x: 1, y: -60, z: 0 } }), event(3, "claim", "evade"),
    event(4, "outcome", "evade", { startPosition: { x: 1, y: -60, z: 0 }, finalPosition: { x: 2, y: -60, z: 0 } }, { decision: { kind: "evade", reason: "second_flight" } }),
    event(5, "claim", "fight"), event(6, "outcome", "fight", {}, { decision: { kind: "fight" }, inputs: { answered: ["evade_second"] } }));
  const summons = () => h.commands.filter(c => c.startsWith("/summon"));
  const settle = (p: Partial<TrialParams> & Pick<TrialParams, "mode">, window = 400) => h.clock.settle(awaitEncounter(
    scenarioTestContext({ bot: h.bot, call: async () => { throw new Error("unused"); },
      scenario: scenarioDefinitionSchema.parse({ params: {}, players: [{ name: "Actor" }], goal: { kind: "completion", who: "Actor" } }) }),
    { mobs: [{ type: "zombie", at: [-3.5, -60, 0.5] }], ...p } as TrialParams,
    { until: h.server.gameTime + window, events, died: () => state.died, ended: () => state.ended, origin: h.bot.entity.position.clone(), tag: "t" }), 120_000, 50);
  return { ...h, events, state, at, fight, witness, summons, settle };
}
for (const rate of [20, 10]) {
  test(`a fight that witnessed nothing is followed by one new pursuer each, at most repursuits, at ${rate} tps`, async () => {
    const e = encounterAt(rate);
    using _timers = e.clock.install();
    const added = listenersAddedSince(e.bot);
    for (const [i, tick] of [40, 80, 120, 160].entries()) e.at(tick, () => e.fight(10 * (i + 1)));
    await e.settle({ mode: "second_flight", repursuits: 2 });
    assert.equal(e.summons().length, 2);
    assert.ok(e.summons().every(c => c.startsWith("/summon minecraft:zombie ") && c.includes('Tags:["t"]')));
    assert.equal(e.events.filter(x => x.receipt.kind === "outcome").length, 3, "the third fight ends the encounter, no fourth is waited for");
    assert.equal(added("messagestr"), 0);
  });
  test(`a witnessed fight, a death, no fight and a scene without repursuits send no pursuer, at ${rate} tps`, async () => {
    const witnessed = encounterAt(rate);
    {
      using _timers = witnessed.clock.install();
      witnessed.at(40, () => witnessed.witness());
      await witnessed.settle({ mode: "second_flight", repursuits: 2 });
      assert.deepEqual(witnessed.summons(), []);
    }
    const died = encounterAt(rate);
    {
      using _timers = died.clock.install();
      died.at(40, () => { died.fight(10); died.state.died = true; });
      await died.settle({ mode: "second_flight", repursuits: 2 });
      assert.deepEqual(died.summons(), []);
    }
    const quiet = encounterAt(rate);
    {
      using _timers = quiet.clock.install();
      const start = quiet.server.gameTime;
      await quiet.settle({ mode: "second_flight", repursuits: 2 }, 100);
      assert.deepEqual([quiet.summons(), quiet.server.gameTime >= start + 100], [[], true]);
    }
    const single = encounterAt(rate);
    using _timers = single.clock.install();
    single.at(40, () => single.fight(10));
    await single.settle({ mode: "second_flight" });
    assert.deepEqual(single.summons(), []);
  });
}
test("a new pursuer appears at the declared offset from where the bot is now", async () => {
  const e = encounterAt(20);
  using _timers = e.clock.install();
  const origin = e.bot.entity.position.clone();
  e.at(30, () => { e.bot.entity.position.x += 5; });
  e.at(40, () => e.fight(10));
  e.at(60, () => e.fight(20));
  await e.settle({ mode: "second_flight", repursuits: 1 });
  const expected = e.bot.entity.position.plus(new Vec3(-3.5, -60, 0.5).minus(origin)).toArray().map(v => Number(v.toFixed(2)));
  assert.deepEqual(e.summons().map(c => c.split(" ").slice(2, 5).map(Number)), [expected]);
});
test("response budget accepts 300 and refuses missing, invalid or late tick evidence", () => {
  for (const outcome of ["safe_separation", "capability_limit"])
    for (const [elapsedTicks, expected] of [[0, true], [300, true], [301, false], [-1, false], [null, false],
      [undefined, false], [Infinity, false], ["300", false]] as const)
      assert.equal(responseEnded({ response: "evade", outcome, elapsedTicks }), expected, `${outcome}/${elapsedTicks}`);
  for (const outcome of ["hidden", "capability_limit"])
    assert.equal(responseEnded({ response: "hide", outcome }), true);
  assert.equal(responseEnded({ response: "hide", outcome: "cancelled" }), false);
  assert.equal(responseEnded({ response: "fight", outcome: "hidden" }), false);
});

test("a declared drain target is a food from 1 through 4", () => {
  const schema = trialParams(arenaFrame({ x: 0, z: 0 }));
  const params = { mode: "arm", hide_policy: "never", mobs: [{ type: "zombie", at: [2, -60, 0] }], target: [48, -60, 0],
    next_target: [8, -60, 8], successor_ticks: 680 };
  for (const [drain_food, accepted] of [[0, false], [1, true], [4, true], [5, false], [1.5, false]] as const)
    assert.equal(schema.safeParse({ ...params, drain_food }).success, accepted, String(drain_food));
});

test("a trial declaring a drain drains a full body before its precondition", async () => {
  const h = hungerServer(20, 20);
  using _timers = h.clock.install();
  const params = { mode: "arm", hide_policy: "never", mobs: [{ type: "zombie", at: [2, -60, 0] }], target: [48, -60, 0],
    next_target: [8, -60, 8], successor_ticks: 680, drain_food: 4 };
  const scenario = scenarioDefinitionSchema.parse({ params, players: [{ name: "Actor" }], goal: { kind: "completion", who: "Actor" } });
  const context = scenarioTestContext({ bot: h.bot, scenario, call: async () => { throw new Error("trial started"); } });
  await assert.rejects(h.clock.settle(run(context), 60_000, 50), /trial started/);
});

// Mine Labs' declared food is polled from the harness and accepts any value at or below it, zero included.
test("every scene of this driver drains in the driver and declares no harness food", async () => {
  let scenes = 0;
  for (const folder of ["../p426/scenarios/combat/", "../p426-reach/scenarios/combat/"]) {
    const directory = new URL(folder, import.meta.url);
    for (const file of readdirSync(directory).filter(name => name.endsWith(".yaml"))) {
      const scenario = await loadScenario(new URL(file, directory).pathname);
      assert.deepEqual([scenario.players[0]!.food, (scenario.params as { drain_food?: number }).drain_food], [undefined, 4], file);
      scenes++;
    }
  }
  assert.equal(scenes, 12);
});

