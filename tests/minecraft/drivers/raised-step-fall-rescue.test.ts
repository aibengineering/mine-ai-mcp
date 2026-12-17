/** Driver lifecycle and receipt seams only; native protection is qualified separately on Minecraft. */
import assert from "node:assert/strict";
import test from "node:test";
import { loadScenario, scenarioSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { observeDamageRegistry } from "../../../src/world/damage-registry.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";
import { raisedStepCoordinates, run } from "./raised-step-fall-rescue.ts";

const step = new Vec3(8, -60, 0), source = step.offset(0, 1, 0);
const destination = { x: 11, y: -59, z: 0, range: 0, dig: false, scaffold: false };
const params = { step: step.toArray(), summon: [-2.77, -19, 0.5], respawn: [1, -60, 4], destination, observeTicks: 120 };
const SUCCEEDED = ["protected", "delayed", "barely-alive", "safe-lower"];
const INTERRUPTED = ["ready", "observation", "handback", "navigate", "destination"].flatMap(phase => ["abort", "death", "transport"].map(stop => `${phase}-${stop}`));
const BAD_GEOMETRY = ["no-step", "two-high", "unloaded", "partial", "hazard", "lower-air", "lower-unloaded", "lower-partial", "lower-hazard", "head-obstructed", "approach-obstructed"];
const CASES = [...SUCCEEDED, "late-source", "unrelated-source", "mismatched-receipt", "unsafe-lower", "unconfirmed-lower", "missing-landing", "drifted-handback", "lower-next-fails", "fall-hit", "no-receipt", "undrained", "no-bucket", "two-buckets", "two-blasts",
  "zero-health", ...BAD_GEOMETRY, "wrong-destination", "next-fails", "ready-refused", "query-missing", "stopped", "sink", "cleanup-throws",
  "observation-abort-cleanup", "instrument-missing", "instrument-throws", ...INTERRUPTED];

for (const rate of [20, 10]) test(`raised-step observer boundaries and teardown at ${rate} tps`, async () => {
  for (const fault of CASES) {
    const previousInstrument = process.env.MINE_AI_RAISED_STEP_INSTRUMENT;
    using _environment = { [Symbol.dispose]() {
      if (previousInstrument === undefined) delete process.env.MINE_AI_RAISED_STEP_INSTRUMENT;
      else process.env.MINE_AI_RAISED_STEP_INSTRUMENT = previousInstrument;
    } };
    if (fault === "protected") process.env.MINE_AI_RAISED_STEP_INSTRUMENT = `data:text/javascript;base64,${Buffer.from(
      'export const captureDirected = async (context, next) => { context.log("CAPTURE_ENTRY"); const result = await next(context); context.log("CAPTURE_EXIT"); return result; };').toString("base64")}`;
    else if (fault.startsWith("instrument-")) process.env.MINE_AI_RAISED_STEP_INSTRUMENT = `data:text/javascript;base64,${Buffer.from(
      fault === "instrument-missing" ? "export const missing = true" : 'export const captureDirected = async () => { throw new Error("capture sink failed"); };').toString("base64")}`;
    else delete process.env.MINE_AI_RAISED_STEP_INSTRUMENT;
    const clock = createFakeClock({ mode: "mocked" });
    using _globals = clock.install();
    const harness = createFakeBot({ clock, groundY: null, server: { ticksPerSecond: rate, startAge: 0 }, position: { x: 8.5, y: -59, z: 0.5 },
      health: fault === "zero-health" ? 0 : fault === "barely-alive" ? 1 : 20,
      cells: { "8,-60,0": fault === "unloaded" ? "void" : fault === "no-step" ? "air" : fault === "partial" ? "stone_slab" : fault === "hazard" ? "magma_block" : "obsidian",
        "6,-61,0": "stone", "7,-61,0": fault === "lower-air" ? "air" : fault === "lower-unloaded" ? "void" : fault === "lower-partial" ?
          { name: "stone_slab", properties: { type: "top" } } : fault === "lower-hazard" ? "magma_block" : "stone",
        ...(fault === "two-high" ? { "8,-59,0": "obsidian" } : {}), ...(fault === "head-obstructed" ? { "8,-58,0": "glass" } : {}),
        ...(fault === "approach-obstructed" ? { "7,-60,0": "glass" } : {}) },
      carried: fault === "no-bucket" ? { bucket: 1 } : { water_bucket: fault === "two-buckets" ? 2 : 1 } });
    const { bot } = harness, abort = new AbortController(), queries: string[] = [], capture: string[] = [];
    if (fault === "fall-hit") {
      observeDamageRegistry(bot); bot._client.emit("registry_data", { id: "minecraft:damage_type", entries: [{ key: "minecraft:fall" }] });
    }
    const added = listenersAddedSince(bot), packets = listenersAddedSince(bot._client), write = bot._client.write;
    let receive: ((receipt: SurvivalReceipt) => void) | undefined, removed = 0, calls = 0, probes = 0, settled = 0;
    const interrupt = (phase: string) => {
      if (!fault.startsWith(`${phase}-`)) return false;
      if (fault.includes("-abort")) abort.abort(new Error("caller stopped"));
      else if (fault.endsWith("-death")) bot.emit("death");
      else if (fault.endsWith("-transport")) bot.emit("end", "disconnected");
      else return false;
      return true;
    };
    const receipt = (kind: string, owner: string | null, evidence: unknown = null) =>
      receive?.({ kind, source: kind === "outcome" ? "recover_footing" : "body", evidence,
        status: { owner: { current: owner, reserved: null } } } as unknown as SurvivalReceipt);
    const change = (at: Vec3, block: "air" | "water") => {
      harness.world.setCell(at, block); bot._client.emit("block_change", { location: at });
    };
    const rescue = () => {
          if (interrupt("observation")) return;
          bot._client.emit("explosion", {});
          if (fault === "two-blasts") bot._client.emit("explosion", {});
          bot._client.emit("entity_velocity", { entityId: bot.entity.id });
          receipt("claim", "recover_footing");
          // Retained native s4/s5 lower rescue: source (6,-60,0), feet on its stone floor.
          const lowerRescue = ["safe-lower", "lower-next-fails", "unsafe-lower", "unconfirmed-lower", "unrelated-source", "mismatched-receipt"].includes(fault);
          const used = lowerRescue ? new Vec3(6, -60, 0) : source;
          if (fault === "unsafe-lower") harness.world.setCell(used.offset(0, -1, 0), "magma_block");
          if (fault === "unconfirmed-lower") harness.world.setCell(used.offset(0, 1, 0), "void");
          if (lowerRescue && !["unrelated-source", "mismatched-receipt"].includes(fault)) bot.entity.position = used.offset(0.5, 0, 0.5);
          if (fault !== "late-source") change(used, "water");
          if (fault !== "missing-landing") {
            bot.entity.onGround = true; Reflect.set(bot.entity, "isInWater", true); bot.emit("physicsTick");
          }
          if (fault !== "no-receipt") receipt("outcome", null, { response: "recover_footing", cancelled: false,
            outcome: { kind: "landed", water: { cell: fault === "mismatched-receipt" ? source : used, waterRecovered: true, pours: 1 } } });
          receipt("claim", null);
          if (fault === "late-source") change(used, "water");
          if (fault !== "undrained") change(used, "air");
          if (fault === "fall-hit") bot._client.emit("damage_event", { entityId: bot.entity.id, sourceTypeId: 0 });
    };
    bot.chat = command => {
      if (command.startsWith("/execute")) queries.push(command);
      if (command.startsWith("/summon")) {
        if (fault === "stopped") { harness.server.stop(); return; }
        if (fault === "delayed") {
          const off = harness.server.onTick(() => { if (harness.server.gameTime === 40) { off(); rescue(); } });
        } else harness.server.answer(rescue);
      } else if (command.startsWith("/tellraw")) {
        if (fault === "query-missing") return;
        const prefix = JSON.parse(command.slice(command.indexOf("{"))).text;
        const phase = ++probes === 1 ? "ready" : probes === 2 ? "handback" : "destination";
        if (fault.startsWith(`${phase}-`) && INTERRUPTED.includes(fault)) { harness.server.answer(() => interrupt(phase)); return; }
        const at = probes === 3 && fault !== "wrong-destination" ? new Vec3(11.5, -59, 0.5) :
          fault === "drifted-handback" && probes === 2 ? new Vec3(6.5, -60, 0.5) : bot.entity.position;
        bot.emit("messagestr", `${prefix}${fault === "ready-refused" ? 0 : 1} ${bot.time.age} [${at.x}d,${at.y}d,${at.z}d]`, "system", {} as never);
      }
    };
    const base = scenarioTestContext({ bot, scenario: scenarioSchema.parse({ name: "raised-step-test", client: { command: "unused" },
      goal: { kind: "completion" }, params }), call: async (action, input) => {
      if (fault.startsWith("navigate-")) await new Promise<void>(resolve => harness.server.answer(() => { interrupt("navigate"); resolve(); }));
      assert.equal(action, "navigate");
      assert.deepEqual(input, destination, "lower and raised rescues use the unchanged raised destination");
      calls++; return { action, durationMs: 0, summary: action, result: ["next-fails", "lower-next-fails"].includes(fault) ? { status: "failed", error: "no route" } : { status: "succeeded" } };
    } });
    let error: unknown, result: Awaited<ReturnType<typeof run>> | undefined;
    const pending = run({ ...base, signal: abort.signal, onSurvivalReceipt: observer => {
      receive = observer; return () => { receive = undefined; removed++; if (fault.includes("cleanup")) throw new Error("unsubscribe failed"); };
    }, log: message => { if (message.startsWith("CAPTURE_")) capture.push(message); if (fault === "sink") throw new Error("sink failed"); } }).then(value => { result = value; }, failure => { error = failure; })
      .finally(() => { settled++; });
    await clock.advance(0);
    if (fault === "delayed" || fault === "no-receipt") {
      const endTick = fault === "delayed" ? 40 : 140, endMs = endTick * 1_000 / rate;
      await clock.advance(endMs - 25);
      assert.deepEqual([settled, harness.bot.time.age, clock.now()], [0, endTick - 20, endMs - 25], fault);
      await clock.advance(25);
    }
    if (fault === "stopped") {
      await clock.advance(DRIVER_CLOCK_STOPPED_MS - 25);
      assert.deepEqual([settled, harness.bot.time.age, clock.now()], [0, 0, DRIVER_CLOCK_STOPPED_MS - 25]);
      await clock.advance(25);
    }
    await clock.settle(pending, 2 * DRIVER_CLOCK_STOPPED_MS);
    if (fault === "observation-abort-cleanup") {
      assert.ok(error instanceof SuppressedError); assert.match(String(error.error), /unsubscribe failed/u); assert.match(String(error.suppressed), /caller stopped/u);
    } else if ([...INTERRUPTED, ...BAD_GEOMETRY, "sink", "cleanup-throws", "ready-refused", "query-missing", "instrument-missing", "instrument-throws"].includes(fault))
      assert.match(String(error), fault.endsWith("-abort") ? /caller stopped/u : fault.endsWith("-death") ? /Actor died/u :
        fault.endsWith("-transport") ? /transport ended/u : fault === "sink" ? /sink failed/u : fault === "cleanup-throws" ? /unsubscribe failed/u :
          fault === "query-missing" ? /resume probe raised-ready: moved/u : fault === "instrument-missing" ? /must export captureDirected/u :
            fault === "instrument-throws" ? /capture sink failed/u : /one-high/u, fault);
    else {
      assert.equal(error, undefined, fault);
      assert.equal(result!.status, SUCCEEDED.includes(fault) ? "succeeded" : "failed", `${fault}: ${result!.detail}`);
      if (fault === "protected") {
        assert.deepEqual(capture, ["CAPTURE_ENTRY", "CAPTURE_EXIT"], "configured capture must surround the exact native driver");
        assert.ok(queries[0]!.includes("if block 8 -60 0 minecraft:obsidian if block 7 -61 0 minecraft:stone"));
        assert.ok(queries[0]!.includes("if block 8 -59 0 minecraft:air if block 8 -58 0 minecraft:air if block 7 -60 0 minecraft:air"));
        const detail = JSON.parse(result!.detail!);
        assert.deepEqual(detail.target, { x: 8, y: -59, z: 0 });
        assert.equal(detail.ready.matched && detail.next.before.matched && detail.next.after.matched, true);
      }
      if (fault === "stopped") assert.deepEqual([JSON.parse(result!.detail!).waiting, clock.now(), harness.bot.time.age], ["stalled", DRIVER_CLOCK_STOPPED_MS, 0]);
      if (fault === "delayed" || fault === "no-receipt") assert.deepEqual([JSON.parse(result!.detail!).waiting, clock.now(), harness.bot.time.age],
        [fault === "delayed" ? "until" : "moved", (fault === "delayed" ? 40 : 140) * 1_000 / rate, fault === "delayed" ? 40 : 140]);
    }
    const moved = SUCCEEDED.includes(fault) || ["wrong-destination", "next-fails", "lower-next-fails", "drifted-handback", "sink", "cleanup-throws"].includes(fault) ||
      fault.startsWith("navigate-") || fault.startsWith("destination-");
    assert.equal(calls, moved ? 1 : 0, fault);
    const leftovers = () => ({ removed, receive, write: bot._client.write === write, settled,
      listeners: ["death", "end", "physicsTick", "messagestr"].map(event => added(event)),
      packets: ["explosion", "entity_velocity", "damage_event", "block_change", "multi_block_change"].map(event => packets(event)) });
    const clean = leftovers();
    assert.deepEqual(clean, { removed: fault.startsWith("instrument-") ? 0 : 1, receive: undefined, write: true, settled: 1, listeners: [0, 0, 0, 0], packets: [0, 0, 0, 0, 0] }, fault);
    await clock.advance(DRIVER_CLOCK_STOPPED_MS + 1_000, 1_000);
    assert.deepEqual(leftovers(), clean, fault); assert.equal(clock.pendingGlobalTimers(), 0, fault);
    harness.server.stop();
  }
});

test("directed YAMLs establish their own immutable world rate and differ only by rate/name", async () => {
  const [fast, slow] = await Promise.all([20, 10].map(rate => loadScenario(`tests/minecraft/scenarios/bucket/raised-step-fall-rescue-${rate}.yaml`)));
  assert.deepEqual(fast.tags, ["regression", "exclusive"]);
  assert.equal(fast.client.env.MINE_AI_RAISED_STEP_TERMINAL, undefined);
  assert.equal(fast.client.env.MINE_AI_RAISED_STEP_INSTRUMENT, undefined);
  const normalized = (scene: typeof fast, rate: number) => {
    assert.ok(scene.setup!.includes(`tick rate ${rate}`));
    assert.ok(scene.reset!.includes(`tick rate ${rate}`));
    return { ...scene, name: "same-rate-control", setup: scene.setup!.filter(command => !command.startsWith("tick rate ")),
      reset: scene.reset!.filter(command => !command.startsWith("tick rate ")) };
  };
  assert.deepEqual(normalized(fast, 20), normalized(slow, 10));
  const framed = raisedStepCoordinates({ scenario: fast, arena: arenaFrame({ x: 64, z: 1536 }) });
  assert.deepEqual(framed.step, [72, -60, 1536]); assert.equal(framed.destination.x, 75); assert.equal(framed.destination.z, 1536);
});
