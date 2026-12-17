// Exercise the real fixture through its action receipts and recorded server commands.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test, { type TestContext } from "node:test";
import { loadScenario } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { createViewStatusAction } from "../../../src/actions/view-status/view-status.ts";
import { temporaryBotData } from "../../../src/test-support/bot-data.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { arenaFrame, type ArenaOffset } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";
import { run } from "./hovering-blaze-contact.ts";

const yaml = await loadScenario(new URL("../scenarios/combat/hovering-blaze-contact.yaml", import.meta.url).pathname);
const OWN = "00000000-0000-4000-8000-000000000007", FOREIGN = "00000000-0000-4000-8000-000000000008";
type Ending = "ok" | "partial" | "absent" | "ambiguous" | "no-uuid" | "baseline-only" | "baseline" | "baseline-id-only" | "baseline-uuid-only" | "baseline-id-own" | "baseline-uuid-own" | "foreign-death" |
  "gone" | "appearance-death" | "appearance-gone" | "early" | "early-failure" | "refused" | "rejected" | "settled" | "wrong-owner" | "wrong-survival-owner" | "missing-owner" | "status-throws" |
  "status-failed" | "idle-active" | "idle-missing" | "idle-malformed" | "idle-reserved" | "idle-failed" | "idle-dead" | "failed-hunt" |
  "abort-appearance" | "abort-hold" | "abort-descent" | "abort-result" | "stop-appearance" | "stop-hold" | "stop-descent" | "stop-result";

/** A valid hunt result; the zero-rod partial is a real permitted outcome. */
function huntResult(ending: Ending) {
  const status = ending === "partial" ? "partial" : ending === "failed-hunt" || ending === "early-failure" ? "failed" : "succeeded";
  return { status, ...(status === "succeeded" ? {} : { error: ending === "early-failure" ? "early hunt refusal" : "no rod" }),
    hunt: { mob: "blaze", drop: "blaze_rod", requested: 1, gained: status === "succeeded" ? 1 : 0,
      inventoryBefore: 0, inventoryAfter: status === "succeeded" ? 1 : 0, targetsEngaged: 1, retargets: 0,
      targetChanges: [], targetDeathsObserved: 1, attacks: 1, combatStyles: ["shielded_melee"], projectileGuards: 0,
      otherDropsCollected: 0, targets: [], drops: [] }, termination: "observation_exhausted",
    handoff: { kind: "safe", observedAt: 0, basis: "clear", position: { x: 0, y: -60, z: 0 } } };
}

/** Produce the real view-status shape and the independently controlled survival envelope. */
function callsOf(t: TestContext, bot: ReturnType<typeof createFakeBot>["bot"], ending: Ending,
  pending: Promise<ScenarioCall>, receipt: () => ScenarioCall, state: { requested: boolean; admitted: boolean; statusCalls: number }): ScenarioContext["call"] {
  const policy = new SurvivalPolicyState(bot).snapshot();
  const status = createViewStatusAction(bot, temporaryBotData({ botId: "Probe", closeAfter: t }), () => state.statusCalls === 1
    ? { owner: "foreground" as const, activeAction: { action: ending === "wrong-owner" ? "navigate" : "collect_mob_drop", startedAt: "2026-11-27T00:00:00.000Z" } }
    : ending === "idle-active" ? { owner: "foreground" as const, activeAction: { action: "navigate", startedAt: "2026-11-27T00:00:00.000Z" } }
      : { owner: "idle" as const, activeAction: null });
  return async (action, input) => {
    if (action === "collect_mob_drop") {
      state.requested = true; assert.equal(input.observe_for_ms, 10_000);
      if (ending === "rejected") throw new Error("hunt rejected");
      if (ending === "refused") return { action, durationMs: 0, summary: "busy", result: { status: "failed", error: "busy" } } as ScenarioCall;
      return ending === "settled" ? receipt() : pending;
    }
    state.statusCalls++;
    if (ending === "status-throws") throw new Error("status unavailable");
    const result = await status.execute({}, {}), first = state.statusCalls === 1;
    const survival = { summary: "safe", request: null, owner: { current: first ? ending === "wrong-survival-owner" ? "other" : "collect_mob_drop" : null,
      reserved: !first && ending === "idle-reserved" ? "other" : null, connected: true, transfer: null },
      dangers: [], response: null, decisions: [], budgets: [], answered: [], observations: { missing: [], stale: [] }, policy,
      vitals: { health: !first && ending === "idle-dead" ? 0 : 20, food: 20, air: null, inWater: false },
      runtime: { liveness: "observed_in_process", observedAt: 0, physicsObservedAt: null } };
    if (first) state.admitted = !["wrong-owner", "wrong-survival-owner", "missing-owner", "status-failed", "refused", "rejected", "settled"].includes(ending);
    return { action, durationMs: 0, summary: "status", result: ending === "status-failed" || (!first && ending === "idle-failed")
      ? { status: "failed", error: "status refused" } : result,
      survival: (first && ending === "missing-owner") || (!first && ending === "idle-missing") ? undefined
        : !first && ending === "idle-malformed" ? { owner: {} } : survival } as ScenarioCall;
  };
}

/** Only the server's measured spawn, death and removal controls stand in for packets. */
function fixture(t: TestContext, rate: number, offset: ArenaOffset, ending: Ending, distance = 0, geometry?: { vertical?: number; tracking?: number }) {
  const clock = createFakeClock({ mode: "mocked" }), arena = arenaFrame(offset);
  const point = (x: number, y: number, z: number) => new Vec3(...arena.world([x, y, z]));
  const harness = createFakeBot({ clock, position: point(0.5, -60, 0.5), groundY: -61, server: { ticksPerSecond: rate, startAge: 1000 } });
  const { bot, entities, combat } = harness, controller = new AbortController(), added = listenersAddedSince(bot);
  const packets = listenersAddedSince(bot._client), commands: string[] = [], afterEnd: string[] = [];
  const state = { requested: false, admitted: false, statusCalls: 0 };
  let ended = false, stoppedAge: number | undefined, stoppedMs = 0, resolveHunt!: (value: ScenarioCall) => void, signalStopped!: () => void;
  let spawnAt: { age: number; ms: number } | undefined, releaseAt: { age: number; ms: number } | undefined;
  const stopped = new Promise<void>(resolve => { signalStopped = resolve; });
  const pending = new Promise<ScenarioCall>(resolve => { resolveHunt = resolve; });
  const receipt = () => ({ action: "collect_mob_drop", durationMs: 0, summary: "hunt", result: huntResult(ending) }) as ScenarioCall;
  if (ending.startsWith("baseline")) entities.spawn({ id: 9, name: "blaze", position: point(1.5, -55, 0.5), uuid: FOREIGN });
  else entities.spawn({ id: 8, name: "blaze", position: point(1.5, -55, 512.5), uuid: FOREIGN });
  let recorderError: unknown;
  const stop = (stage: string) => {
    if (ending === `abort-${stage}`) controller.abort(new Error(`cancel ${stage}`));
    if (ending === `stop-${stage}`) { stoppedAge = bot.time.age; stoppedMs = clock.now(); harness.server.stop(); signalStopped(); }
  };
  bot.chat = command => {
    commands.push(command);
    if (ended) { afterEnd.push(command); return; }
    if (command.startsWith("/summon")) {
      spawnAt = { age: bot.time.age, ms: clock.now() };
      try {
        assert.ok(state.requested && state.admitted, "probe summoned before hunt admission");
        assert.ok(command.startsWith(`/summon minecraft:blaze ${offset.x + 1.5} -55 ${offset.z + 0.5} `), "translated summon coordinates");
      } catch (error) { recorderError = error; }
      if (ending.startsWith("baseline-id-") || ending.startsWith("baseline-uuid-")) {
        entities.remove(9);
        entities.spawn({ id: ending.startsWith("baseline-id-") ? 9 : 10, name: "blaze", position: point(1.5, -55, 0.5), uuid: ending.startsWith("baseline-id-") ? "00000000-0000-4000-8000-000000000009" : FOREIGN });
      }
      if (!["absent", "baseline-only", "baseline-id-only", "baseline-uuid-only", "abort-appearance", "stop-appearance"].includes(ending)) {
        entities.spawn({ id: 7, name: "blaze", position: point(1.5 + distance, geometry?.tracking === undefined ? -55 : -50, 0.5), uuid: ending === "no-uuid" ? "" : OWN });
        if (ending === "ambiguous") entities.spawn({ id: 10, name: "blaze", position: point(1.5, -55, 0.5), uuid: "00000000-0000-4000-8000-000000000010" });
        if (ending === "appearance-death" || ending === "appearance-gone") {
          ended = true;
          if (ending === "appearance-death") combat.kill(7); else entities.remove(7);
          clock.after(6_000, () => resolveHunt(receipt()));
        }
      }
      stop("appearance");
      if (geometry) clock.after(50, () => {
        const x = geometry.tracking === undefined ? 0.5 : 1.5 + geometry.tracking * 0.96;
        harness.server.sendPosition(point(x, geometry.tracking !== undefined ? -50 - geometry.tracking * 0.28 : geometry.vertical === undefined ? -60 : -55 - geometry.vertical, 0.5));
      });
      if (ending === "abort-hold" || ending === "stop-hold") clock.after(50, () => stop("hold"));
      if (ending === "early" || ending === "early-failure") clock.after(50, () => resolveHunt(receipt()));
    }
    if (command.startsWith("/data merge")) releaseAt = { age: bot.time.age, ms: clock.now() };
    if (command.startsWith("/tp")) {
      if (ending === "abort-descent" || ending === "stop-descent") { stop("descent"); return; }
      if (ending === "foreign-death") { combat.kill(8); clock.after(100, () => resolveHunt(receipt())); return; }
      if (!bot.entities[7]) { resolveHunt(receipt()); return; }
      ended = true;
      if (ending === "gone") entities.remove(7); else combat.kill(7);
      if (ending === "abort-result" || ending === "stop-result") { stop("result"); return; }
      // Keep the real call pending past one descent wait at 10 tps, so a second selector would be observable.
      clock.after(6_000, () => resolveHunt(receipt()));
    }
  };
  const context = { ...scenarioTestContext({ bot, scenario: yaml, arena, call: callsOf(t, bot, ending, pending, receipt, state) }), signal: controller.signal };
  const checkClean = () => {
    for (const event of ["entitySpawn", "entityDead", "entityGone", "time"]) assert.equal(added(event), 0, event);
    assert.equal(packets("entity_status"), 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  };
  const clean = async () => { checkClean(); await clock.advance(31_000, 1_000); checkClean(); };
  return { clock, context, commands, afterEnd, clean, error: () => recorderError, stoppedAge: () => stoppedAge, stoppedMs: () => stoppedMs,
    stopped, spawnAt: () => spawnAt, releaseAt: () => releaseAt, bot };
}

for (const rate of [20, 10]) for (const offset of [{ x: 0, z: 0 }, { x: 64, z: 1536 }]) {
  test(`own probe and safe partial at ${rate} tps, ${JSON.stringify(offset)}`, async t => {
    for (const ending of ["ok", "partial", "baseline", "baseline-id-own", "baseline-uuid-own"] as const) {
      const f = fixture(t, rate, offset, ending); using _timers = f.clock.install();
      const result = await f.clock.settle(run(f.context), 50_000);
      if (f.error()) throw f.error();
      assert.equal(result.status, "succeeded", result.detail ?? "missing detail");
      const detail = JSON.parse(result.detail!); assert.equal(detail.probeUuid, OWN); assert.equal(detail.ownDeath, true); assert.equal(detail.idle, true);
      assert.equal(detail.heldTicks, 80); const start = f.spawnAt()!, release = f.releaseAt()!;
      assert.equal(release.age - start.age, 80, "hold uses server ticks");
      assert.ok(release.ms - start.ms >= 60_000 / rate && release.ms - start.ms <= 81_000 / rate, "hold follows server time");
      assert.ok(f.commands[0]?.startsWith(`/summon minecraft:blaze ${offset.x + 1.5} -55 ${offset.z + 0.5} `));
      assert.ok(f.commands.includes(`/tp ${OWN} ${offset.x + 1.5} -56 ${offset.z + 0.5}`));
      assert.ok(f.commands.includes(`/data merge entity ${OWN} {NoGravity:0b}`));
      assert.deepEqual(f.afterEnd, [], "no command after own probe ended"); await f.clean();
    }
  });
  for (const ending of ["absent", "ambiguous", "no-uuid", "baseline-only", "baseline-id-only", "baseline-uuid-only", "foreign-death", "gone", "appearance-death", "appearance-gone", "early", "early-failure", "refused", "rejected", "settled",
    "wrong-owner", "wrong-survival-owner", "missing-owner", "status-throws", "status-failed", "idle-active", "idle-missing", "idle-malformed", "idle-reserved", "idle-failed", "idle-dead", "failed-hunt"] as const) {
    test(`reject ${ending} at ${rate} tps, ${JSON.stringify(offset)}`, async t => {
      const f = fixture(t, rate, offset, ending); using _timers = f.clock.install();
      const result = await f.clock.settle(run(f.context), 50_000);
      if (f.error()) throw f.error();
      assert.equal(result.status, "failed", ending === "foreign-death" ? "own probe death required" : ending.startsWith("idle-") ? "unobserved handoff cannot complete" : ending === "baseline-only" ? "pre-existing entity cannot become the probe" : ending);
      if (ending === "appearance-death") assert.equal(JSON.parse(result.detail!).ownDeath, true, "death before binding is retained");
      if (ending === "early-failure") assert.match(result.detail!, /early hunt refusal/, "early hunt failure retained");
      if (["baseline-only", "baseline-id-only", "baseline-uuid-only", "absent", "ambiguous", "no-uuid"].includes(ending)) assert.ok(!f.commands.some(c => c.startsWith("/tp") || c.startsWith("/data merge")), ending.startsWith("baseline") ? "pre-existing entity cannot become the probe" : ending);
      assert.ok(!f.commands.some(c => c.includes("@e[tag=hovering_probe")), "descent selector can select a foreign probe");
      assert.deepEqual(f.afterEnd, [], "no command after own probe ended"); await f.clean();
    });
  }
  for (const [kind, value, accepted] of [["vertical", 2.999, false], ["vertical", 3, false], ["vertical", 3.001, true],
    ["tracking", 31.999, true], ["tracking", 32, false], ["tracking", 32.001, false]] as const) {
    test(`${kind} release boundary ${value} at ${rate} tps, ${JSON.stringify(offset)}`, async t => {
      const f = fixture(t, rate, offset, "ok", 0, { [kind]: value }); using _timers = f.clock.install();
      const result = await f.clock.settle(run(f.context), 50_000);
      assert.equal(result.status === "succeeded", accepted, `${kind} ${value}`); await f.clean();
    });
  }
  for (const [distance, accepted] of [[7.999, true], [8, false], [8.001, false]] as const) {
    test(`appearance distance ${distance} at ${rate} tps, ${JSON.stringify(offset)}`, async t => {
      const f = fixture(t, rate, offset, "ok", distance); using _timers = f.clock.install();
      const result = await f.clock.settle(run(f.context), 50_000);
      assert.equal(result.status === "succeeded", accepted, `appearance cutoff ${distance}`); await f.clean();
    });
  }
  for (const stage of ["appearance", "hold", "descent", "result"] as const) for (const exit of ["abort", "stop"] as const) {
    test(`${exit} during ${stage} at ${rate} tps, ${JSON.stringify(offset)}`, async t => {
      const f = fixture(t, rate, offset, `${exit}-${stage}`); using _timers = f.clock.install(); let settlements = 0;
      const work = run(f.context).finally(() => { settlements++; });
      if (exit === "abort") await assert.rejects(f.clock.settle(work, 50_000), /cancel/);
      else {
        await f.clock.settle(f.stopped, 15_000);
        await f.clock.advance(DRIVER_CLOCK_STOPPED_MS - 200, 100);
        assert.equal(settlements, 0, `${stage} must remain pending before its stalled-clock deadline`);
        assert.equal(f.bot.time.age, f.stoppedAge());
        const answer = await f.clock.settle(work, 1_000);
        assert.equal(answer.status, "failed"); const detail = JSON.parse(answer.detail!);
        assert.equal(detail.stage, stage === "appearance" ? "appearance" : "release");
        assert.equal(detail.status, stage === "appearance" ? "no_probe" : stage === "hold" ? "held" : stage === "descent" ? "descent" : "pending");
        assert.equal(detail.clock, "stalled");
        assert.ok(f.clock.now() - f.stoppedMs() >= DRIVER_CLOCK_STOPPED_MS - 100);
        assert.equal(f.bot.time.age, f.stoppedAge());
      }
      assert.equal(settlements, 1); await f.clean(); assert.equal(settlements, 1);
    });
  }
}
