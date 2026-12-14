/** Characterizes the sidewall rescue's receipt ordering, gate, next move and cleanup; every game event is a scripted software seam. */
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { arenaFrame } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { run } from "./sidewall-fall-rescue.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

const wall = [8, -60, 0], source = new Vec3(7, -60, 0), destination = { x: 8, y: -60, z: 3, range: 0, dig: false, scaffold: false };
const params = { summon: [-2.77, -19, 0.5], wall, respawn: [1, -60, 4], destination, observeTicks: 120 };

const SUCCEEDED = ["none", "delayed", "early-release", "distance-exact", "distance-above"];
const FAILED = ["busy-outcome", "reserved-outcome", "cancelled-outcome", "unrecovered", "zero-pours", "two-pours", "release-unarmed",
  "no-velocity", "no-bucket", "undrained", "no-receipt", "navigate-fails", "handback-close", "wrong-landing", "ungrounded-handback", "distance-below", "stopped"];
const INTERRUPTED = ["summon", "observation", "handback", "navigate", "destination"].flatMap(phase => [`${phase}-cancel`, `${phase}-death`]);
const THROWN = ["missing-handback", "missing-destination", "cleanup-throws", "cleanup-cancel", ...INTERRUPTED];

/** Only protocol and receipt inputs are scripted; this does not simulate a native fall or navigation. */
function stagedRescue(rate: number, fault: string) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, username: "Actor", position: { x: 7.5, y: -60, z: 0.5 }, server: { ticksPerSecond: rate, startAge: 0 },
    cells: { "8,-60,0": "obsidian", "8,-59,0": "obsidian", "7,-61,0": "stone" }, carried: fault === "no-bucket" ? { bucket: 1 } : { water_bucket: 1 } });
  const { bot, world } = harness, stop = new AbortController(), calls: unknown[] = [];
  const added = listenersAddedSince(bot), clientAdded = listenersAddedSince(bot._client), write = bot._client.write;
  let observer: ((receipt: SurvivalReceipt) => void) | undefined, unsubscribed = 0, probes = 0;
  const interrupt = (phase: string) => {
    if (fault === `${phase}-cancel` || phase === "summon" && fault === "cleanup-cancel") stop.abort(new Error("caller cancelled"));
    else if (fault === `${phase}-death`) bot.emit("death");
    else return false;
    return true;
  };
  const receipt = (kind: string, source_: string, current: string | null, evidence: unknown = null) =>
    observer?.({ kind, source: source_, evidence, status: { owner: { current, reserved: source_ === "recover_footing" && fault === "reserved-outcome" ? "navigate" : null } } } as unknown as SurvivalReceipt);
  const water = (name: "water" | "air") => { world.setCell(source, name); bot._client.emit("block_change", { location: source }); };
  /** The scripted fall: blast, push, claim, pour, landed outcome, scoop, drain, body release, wet footing. */
  const fall = () => {
    bot._client.emit("explosion", {});
    if (fault !== "no-velocity") bot._client.emit("entity_velocity", { entityId: bot.entity.id });
    if (fault === "release-unarmed") receipt("claim", "body", null);
    receipt("claim", "reflex", "recover_footing");
    if (fault === "early-release") receipt("claim", "body", null);
    water("water");
    if (fault !== "no-receipt") receipt("outcome", "recover_footing", fault === "busy-outcome" ? "recover_footing" : null,
      { response: "recover_footing", cancelled: fault === "cancelled-outcome", outcome: { kind: "landed",
        water: { cell: source, waterRecovered: fault !== "unrecovered", pours: fault === "zero-pours" ? 0 : fault === "two-pours" ? 2 : 1 } } });
    if (fault !== "undrained") water("air");
    if (fault !== "release-unarmed") receipt("claim", "body", null);
    Reflect.set(bot.entity, "isInWater", true); bot.entity.onGround = true; bot.emit("physicsTick");
  };
  bot.chat = message => {
    if (message.startsWith("/summon")) {
      if (interrupt("summon")) return;
      if (fault === "stopped") { harness.server.stop(); return; }
      if (fault === "delayed" || fault.startsWith("observation-")) {
        const off = harness.server.onTick(() => { if (harness.server.gameTime === 40) { off(); if (!interrupt("observation")) fall(); } });
      } else fall();
      return;
    }
    if (!message.startsWith("/tellraw")) return;
    const prefix = JSON.parse(message.slice(message.indexOf("{"))).text as string;
    probes++;
    const phase = probes === 2 ? "handback" : probes === 3 ? "destination" : "ready";
    if (fault === `missing-${phase}`) return;
    if (INTERRUPTED.includes(fault) && fault.startsWith(`${phase}-`)) { harness.server.answer(() => interrupt(phase)); return; }
    // ready, handback, destination
    let x = probes === 3 ? (fault === "wrong-landing" ? 6.5 : 8.5) : 7.5, z = probes === 3 ? 3.5 : 0.5;
    if (probes === 2 && fault === "handback-close") { x = 8.5; z = 3.5; }
    if (probes === 2 && fault.startsWith("distance-")) { x = 8.5; z = fault === "distance-below" ? 1.501 : fault === "distance-exact" ? 1.5 : 1.499; }
    bot.emit("messagestr", `${prefix}${probes === 2 && fault === "ungrounded-handback" ? 0 : 1} ${bot.time.age} [${x}d,-60d,${z}d]`, "system", {} as never);
  };
  const scenario = scenarioSchema.parse({ name: "sidewall-fall-rescue", client: { command: "unused" }, goal: { kind: "completion" }, params });
  const context: ScenarioContext = { scenario, bot, arena: arenaFrame({ x: 0, z: 0 }), signal: stop.signal, progress() {}, waitForTicks: async () => {},
    physics: { pause() {}, resume() {} }, client: { setCell: async () => {}, body: () => ({ ...bot.entity.position, onGround: true }), windowsOpened: () => 0 },
    onSurvivalReceipt: next => { observer = next; return () => { observer = undefined; unsubscribed++; if (fault.startsWith("cleanup-")) throw new Error("unsubscribe failed"); }; },
    call: async (action, input) => {
      calls.push([action, input]);
      if (fault.startsWith("navigate-") && fault !== "navigate-fails") await new Promise<void>(resolve => harness.server.answer(() => { interrupt("navigate"); resolve(); }));
      return { action, durationMs: 0, summary: "done", result: fault === "navigate-fails" ? { status: "failed", error: "no route" } : { status: "succeeded" } };
    } };
  const left = () => ({ listeners: ["physicsTick", "death", "messagestr"].map(name => added(name)).concat(
    ["explosion", "entity_velocity", "damage_event", "block_change", "multi_block_change"].map(name => clientAdded(name))),
    receipts: observer, writeRestored: bot._client.write === write, unsubscribed, calls: calls.length });
  return { clock, harness, context, calls, left };
}

async function rescue(rate: number, fault: string) {
  const { clock, harness, context, calls, left } = stagedRescue(rate, fault);
  using _timers = clock.install();
  let outcome: Awaited<ReturnType<typeof run>> | undefined, refusal: unknown, settlements = 0;
  const running = run(context).then(value => { outcome = value; }, error => { refusal = error; }).finally(() => { settlements++; });
  await clock.advance(0);
  if (fault === "delayed") {
    await clock.advance(40_000 / rate - 50);
    assert.deepEqual([settlements, harness.bot.time.age, clock.now()], [0, 20, 40_000 / rate - 50], "still awaiting the tick-40 receipt");
  }
  if (fault === "stopped") {
    await clock.advance(DRIVER_CLOCK_STOPPED_MS - 50);
    assert.deepEqual([settlements, harness.bot.time.age, clock.now()], [0, 0, DRIVER_CLOCK_STOPPED_MS - 50]);
  }
  await clock.settle(running, 60_000);
  const detail = outcome && JSON.parse(outcome.detail!);
  if (fault === "delayed") assert.deepEqual([detail.waiting, harness.bot.time.age, clock.now()], ["until", 40, 40_000 / rate]);
  if (fault === "stopped") assert.deepEqual([detail.waiting, harness.bot.time.age, clock.now()], ["stalled", 0, DRIVER_CLOCK_STOPPED_MS]);
  const ended = left();
  assert.deepEqual(ended, { listeners: [0, 0, 0, 0, 0, 0, 0, 0], receipts: undefined, writeRestored: true, unsubscribed: 1, calls: calls.length }, fault);
  await clock.advance(DRIVER_CLOCK_STOPPED_MS + 10_000, 1_000);
  assert.deepEqual(left(), ended, `${fault}: late observation must not resurrect the driver`);
  assert.equal(settlements, 1); assert.equal(clock.pendingGlobalTimers(), 0);
  harness.server.stop();
  return { outcome, refusal, calls, detail };
}

for (const rate of [20, 10]) test(`the sidewall gate, its next move and its cleanup at ${rate} tps`, async () => {
  for (const fault of [...SUCCEEDED, ...FAILED, ...THROWN]) {
    const { outcome, refusal, calls, detail } = await rescue(rate, fault);
    if (THROWN.includes(fault)) {
      if (fault === "cleanup-cancel") {
        assert.ok(refusal instanceof SuppressedError); assert.match(String(refusal.error), /unsubscribe failed/u); assert.match(String(refusal.suppressed), /caller cancelled/u);
      } else assert.match(String(refusal), fault.startsWith("cleanup-") ? /unsubscribe failed/u : fault.startsWith("missing-") ? /resume probe .*: moved/u :
        fault.endsWith("-cancel") ? /caller cancelled/u : /Actor died during the native fall rescue/u);
      const moved = fault.startsWith("navigate-") || fault.startsWith("destination-") || fault === "missing-destination" || fault === "cleanup-throws";
      assert.deepEqual(calls, moved ? [["navigate", destination]] : [], fault);
      continue;
    }
    assert.equal(refusal, undefined, `${fault}: ${String(refusal)}`);
    assert.equal(outcome!.status, SUCCEEDED.includes(fault) ? "succeeded" : "failed", fault);
    const moved = SUCCEEDED.includes(fault) || fault === "navigate-fails" || fault === "wrong-landing";
    assert.deepEqual(calls, moved ? [["navigate", destination]] : [], fault);
    assert.equal(detail.next === undefined, !moved && !["handback-close", "distance-below", "ungrounded-handback"].includes(fault), fault);
    const noRecovery = ["busy-outcome", "reserved-outcome", "cancelled-outcome", "unrecovered", "zero-pours", "two-pours", "no-receipt", "stopped"].includes(fault);
    assert.equal(detail.recovered === undefined, noRecovery, fault);
    assert.equal(detail.release === undefined, fault === "release-unarmed" || fault === "stopped", fault);
    if (fault === "early-release") assert.ok(detail.release.seq < detail.source.opened.seq);
    if (fault === "none") assert.ok(detail.release.seq > detail.source.closed.seq);
  }
});
