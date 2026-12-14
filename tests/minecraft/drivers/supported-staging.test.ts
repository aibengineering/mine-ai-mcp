// Physical runtime and cancellation controls for supported staging.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import path from "node:path";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createTerminalEvidence } from "../../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { installNativeDigClock } from "../../../src/navigation/index.ts";
import { createMinecraftRuntime } from "../../../src/runtime/minecraft-runtime.ts";
import { columnRevision } from "../../../src/world/column-changes.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { useNativeDigging } from "../../../src/test-support/fake-bot/native-digging.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import * as staging from "./supported-staging.ts";
import * as condition from "./supported-staging-condition.ts";
import * as residualVerification from "./residual-verification.ts";
import { stagingCells, stagingInput } from "./supported-staging-fixture.ts";

test("the physical driver refuses an already-cancelled trial without taking the body", async () => {
  const h = createFakeBot();
  const controller = new AbortController();
  controller.abort(new Error("preflight cancelled"));
  const scenario = scenarioDefinitionSchema.parse({ players: [{ name: "Actor", pos: [12, 64, 0] }], goal: { kind: "completion" } });
  let calls = 0;
  const context = scenarioTestContext({ bot: h.bot, scenario, call: async () => { calls++; throw new Error("unexpected call"); } });
  try {
    await assert.rejects(staging.run({ ...context, signal: controller.signal }), /preflight cancelled/u);
    assert.equal(calls, 0);
  } finally { h.server.stop(); }
});

test("the physical driver preserves a setup failure when observer cleanup also fails", async () => {
  await using artifacts = await mkdtempDisposable("/dev/shm/staging-cleanup-");
  const previous = [process.env.MINE_LABS_ARTIFACTS_DIR, process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST, process.env.MINE_AI_RESIDUAL_INPUT] as const;
  const h = createFakeBot();
  const controller = new AbortController();
  const scenario = scenarioDefinitionSchema.parse({ name: "staging-cleanup",
    params: { column: [12, 61, 0], crystal: [0.5, 64, 20.5], rate: 20,
      staircase: [], loadout: [[0, "end_stone", 1, 0]] }, goal: { kind: "completion" } });
  const context = scenarioTestContext({ bot: h.bot, scenario, call: async () => { throw new Error("unexpected call"); } });
  process.env.MINE_LABS_ARTIFACTS_DIR = artifacts.path;
  stagingInput(artifacts.path, scenario.name!, 20);
  try {
    await assert.rejects(staging.run({ ...context, signal: controller.signal,
      onNavigationEvent: () => () => { throw new Error("cleanup failed"); } }), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(String(error.errors[0]), /Invalid recorded inventory slot 0/u);
      assert.match(String(error.errors[1]), /residual cleanup failed/u);
      return true;
    });
  } finally {
    controller.abort();
    h.server.stop();
    for (const [index, key] of ["MINE_LABS_ARTIFACTS_DIR", "MINE_AI_RESIDUAL_MANIFEST_DIGEST", "MINE_AI_RESIDUAL_INPUT"].entries()) {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    }
  }
});

for (const rate of [20, 10]) for (const mode of [
  "normal", "hunger", "capture-nav", "capture-crystal", "capture-reflex", "abort-nav", "abort-crystal", "abort-reflex",
  "timeout-nav", "timeout-crystal", "timeout-reflex", "stock", "death", "footing-stalled",
] as const) {
  test(`the physical driver reaches a settled next crystal action after ${mode} on the real runtime at ${rate} tps`, async () => {
    await using directory = await mkdtempDisposable("/dev/shm/staging-next-");
    const artifacts = { path: path.join(directory.path, "artifacts") }; mkdirSync(artifacts.path);
    const previous = [process.env.MINE_LABS_ARTIFACTS_DIR, process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST, process.env.MINE_AI_RESIDUAL_INPUT] as const;
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const cells = stagingCells(-6, true);
    const h = createFakeBot({ clock, username: "Actor", server: { ticksPerSecond: rate }, dimension: "the_end",
      position: { x: 12.5, y: 64, z: 0.5 }, groundY: null, simulatePhysics: true, cells,
      carried: { end_stone: 9, stone_pickaxe: 1, diamond_sword: 1, cooked_beef: 2 },
      entities: { 42: { name: "end_crystal", position: new Vec3(0.5, 64, 20.5) } } });
    h.bot.setMaxListeners(50);
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    columnRevision(h.bot); // Cave observation shares this bot-lifetime cache (2026-12-03 join).
    const receipts: SurvivalReceipt[] = [], observers = new Set<(receipt: SurvivalReceipt) => void>();
    const botListeners = listenersAddedSince(h.bot), clientListeners = listenersAddedSince(h.bot._client);
    let injected = false;
    let stoppedAt: { age: number; tick: number } | undefined;
    const respawn = mode === "death" ? new Promise<void>(resolve => h.bot.once("spawn", resolve)) : undefined;
    const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" },
      identity: { worldId: "staging-next", scope: { kind: "bot", botId: h.bot.username } } },
      onSurvivalReceipt: receipt => {
        receipts.push(receipt);
        for (const observer of observers) observer(receipt);
        const target = mode.endsWith("-nav") ? "navigate" : mode.endsWith("-crystal") ? "destroy_end_crystal" : null;
        const reflex = mode.endsWith("-reflex") && receipt.source === "hunger_reflex" && receipt.kind === "claim";
        if (!injected && (reflex || (target && receipt.source === "body" && receipt.kind === "claim" && receipt.status.owner.current === target))) {
          injected = true;
          queueMicrotask(() => {
            if (mode.startsWith("timeout-")) setTimeout(() => controller.abort(new Error("host deadline during action")), 50);
            else if (mode.startsWith("abort-")) controller.abort(new Error("trial cancelled during action"));
            else {
              renameSync(`${artifacts.path}/residual.jsonl`, `${artifacts.path}/saved.jsonl`);
              mkdirSync(`${artifacts.path}/residual.jsonl`);
              h.bot.emit("physicsTick");
            }
          });
        }
      } });
    const scene = await loadScenario(`tests/minecraft/scenarios/dragon/supported-staging-${rate}.yaml`);
    const { client: _client, ...definition } = scene;
    scene.client.env.MINE_AI_RAISED_STEP_TERMINAL = "1";
    const scenario = scenarioDefinitionSchema.parse({ ...definition, params: { ...scene.params, loadout: [] } });
    const controller = new AbortController(), calls: ScenarioCall[] = [];
    let requestId = 100;
    // The injected query answer only lets this software control exercise the runtime; native qualification is separate.
    h.bot.chat = message => {
      const id = /resume_probe_Actor_(\w+) /u.exec(message)?.[1];
      if (!id) return;
      const p = h.bot.entity.position;
      h.bot.emit("messagestr", `resume_probe_Actor_${id} 1 ${h.bot.time.age} [${p.x}d,${p.y}d,${p.z}d]`, "system", {} as never);
      if ((mode === "hunger" || mode.endsWith("-reflex")) && id === "staging63") h.combat.setHealth(20, 6);
      if (mode === "footing-stalled" && id === "staging63") {
        h.server.stop(); h.bot.physicsEnabled = false; h.bot.entity.onGround = false;
        stoppedAt = { age: h.bot.time.age, tick: h.server.gameTime };
        injected = true;
      }
      if (id === "footing2" && (mode === "stock" || mode === "death")) {
        injected = true;
        if (mode === "stock") h.inventory.clearAll();
        else h.combat.setHealth(0);
      }
    };
    const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
      // Start this cancellation control away from the now-satisfied target, after preparation validation,
      // so real navigation remains active when its host deadline arrives.
      if (name === "navigate" && mode === "timeout-nav") h.bot.entity.position.set(9.5, 61, 0.5);
      const action = runtime.actions.find(candidate => candidate.name === name);
      assert.ok(action);
      const id = ++requestId;
      const answer = await runtime.run(action, input, controller.signal, id);
      if (mode.startsWith("timeout-") && controller.signal.aborted)
        await new Promise<void>(resolve => setTimeout(resolve, 50)); // A host response can arrive one client tick after cancellation.
      const output = { ...answer, requestId: id, summary: JSON.stringify(answer.result) };
      calls.push(output);
      return output;
    } });
    process.env.MINE_LABS_ARTIFACTS_DIR = artifacts.path;
    stagingInput(artifacts.path, scenario.name!, rate);
    let runtimeClosed = false;
    try {
      let settlements = 0;
      const work = staging.run({ ...context, signal: controller.signal,
        onSurvivalReceipt: observer => { observers.add(observer); return () => { observers.delete(observer); }; } })
        .finally(() => { settlements++; });
      if (mode.startsWith("capture-") || mode.startsWith("abort-") || mode.startsWith("timeout-") ||
        mode === "stock" || mode === "death" || mode === "footing-stalled") {
        await assert.rejects(clock.settle(work, 400_000), mode === "stock" ? /SHORTFALL/u :
          mode === "death" ? /Actor died/u : mode === "footing-stalled" ? /Staging footing did not settle: stalled/u :
          mode.startsWith("timeout-") ? /host deadline/u : mode.startsWith("abort-") ? /trial cancelled/u : /EISDIR/u);
        assert.equal(settlements, 1);
        assert.ok(injected);
        if (mode.startsWith("capture-")) assert.ok(calls.some(call => call.action === "cancel_foreground_action" && call.result.status === "succeeded"),
          "capture failure must cancel the live foreground request");
        const target = mode.endsWith("-nav") ? "navigate" : mode.endsWith("-crystal") ? "destroy_end_crystal" : "collect_block";
        if (mode.endsWith("-reflex")) {
          assert.ok(receipts.some(receipt => receipt.source === "hunger_reflex" && receipt.kind === "outcome"), "the reflex finishes its own handback");
          assert.ok(h.bot.food > 6, "cancelling the objective must not interrupt the meal");
        }
        if (mode === "stock" || mode === "death" || mode === "footing-stalled") {
          assert.deepEqual(calls.map(call => call.action), mode === "footing-stalled" ? ["collect_block"] : ["collect_block", "collect_block"]);
          for (const [index, call] of calls.entries()) assert.ok(condition.confirmsCollection(call.result,
            { x: 12, y: 63 - index, z: 0 }), "the real collection receipt confirms each removed cell even when pickup is partial");
          assert.equal(h.bot.blockAt(new Vec3(12, 63, 0))?.name, "air");
          assert.equal(h.bot.blockAt(new Vec3(12, 62, 0))?.name, mode === "footing-stalled" ? "end_stone" : "air");
          if (mode === "stock") assert.equal(h.bot.inventory.items().length, 0, "stock stays absent for the next action");
          if (respawn) {
            await clock.settle(respawn, 2_000);
            assert.equal(h.bot.health, 20, "the next action follows the shared fake's measured respawn handshake");
          }
          if (stoppedAt) assert.deepEqual({ age: h.bot.time.age, tick: h.server.gameTime }, stoppedAt);
        } else assert.equal(calls.filter(call => call.action === target).at(-1)?.result.status, "cancelled", "the original request must settle");
        if (mode === "stock" || mode === "footing-stalled") {
          assert.equal(observers.size, 0, "runtime capture ends on driver refusal");
          assert.ok(botListeners("physicsTick") > 0, "raw capture outlives the driver until the producer cutoff");
          const producer = createTerminalEvidence({ scenario: scene, runDir: directory.path, signal: controller.signal })!;
          producer.measurementStarted = true;
          const result = { scenario: scene.name!, outcome: "fail" as const, elapsedMs: 0,
            goal: { state: "failed" as const, detail: mode }, goalText: "completion" };
          await producer.cutoff(result); await producer.attempt(() => {}); await producer.finalize(result);
          const rows = readFileSync(`${artifacts.path}/residual.jsonl`, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
          assert.equal(rows.filter(row => row.kind === "runtime-ended").length, 1);
          assert.equal(rows.at(-1).kind, "cutoff", "the producer seals the retained raw capture");
        }
        assert.equal(runtime.status().survival.owner.current, null);
        assert.equal(runtime.status().survival.owner.reserved, null);
        const nextAction = runtime.actions.find(candidate => candidate.name === "navigate");
        assert.ok(nextAction);
        const captureFile = `${artifacts.path}/${mode.startsWith("capture-") ? "saved" : "residual"}.jsonl`;
        const sealed = readFileSync(captureFile, "utf8");
        const nextInput = mode === "stock" || mode === "death" || mode === "footing-stalled" ?
          { x: 10, y: 61, z: 0, range: 0.5, build: false } : { x: 12, y: 62, z: 0, range: 1, build: true };
        let nextSettlements = 0;
        const next = await clock.settle(runtime.run(nextAction, nextInput,
          new AbortController().signal, ++requestId).finally(() => { nextSettlements++; }), 120_000);
        assert.notEqual(next.result.status, "cancelled", "a fresh request must not inherit the previous cancellation");
        assert.equal(nextSettlements, 1);
        if (stoppedAt) {
          assert.ok(next.result.status === "failed", "the next real navigation refuses the still-stopped airborne state");
          assert.ok(next.result.error.includes("[NAVIGATION_STOPPED]"));
          assert.deepEqual({ age: h.bot.time.age, tick: h.server.gameTime }, stoppedAt, "the next action cannot restart the server");
          assert.equal(h.bot.physicsEnabled, false);
        } else if (mode === "stock" || mode === "death") assert.equal(next.result.status, "succeeded", "the next action reaches the loaded pad without replenishment");
        assert.equal(runtime.status().survival.owner.current, null);
        assert.equal(runtime.status().survival.owner.reserved, null);
        const handbacks = receipts.filter(receipt => receipt.source === "body" && receipt.kind === "claim" &&
          receipt.status.request?.requestId === requestId && receipt.status.owner.current === null && receipt.status.owner.reserved === null);
        assert.equal(handbacks.length, 1, "the next request hands the body back exactly once");
        assert.equal(observers.size, 0);
        const count = calls.length;
        await clock.advance(5_000);
        assert.equal(calls.length, count, "no late action response follows cleanup");
        assert.equal(settlements, 1);
        assert.equal(nextSettlements, 1);
        await runtime.close(); runtimeClosed = true; h.server.stop();
        for (const event of ["physicsTick", "blockUpdate", "messagestr", "death", "end"]) assert.equal(botListeners(event), 0, event);
        for (const event of ["packet", "block_change", "multi_block_change", "damage_event", "update_health"])
          assert.equal(clientListeners(event), 0, event);
        await clock.advance(40_000, 1_000);
        assert.equal(readFileSync(captureFile, "utf8"), sealed, "next-action work never appends to the ended capture");
        assert.equal(clock.pendingGlobalTimers(), 0);
        return;
      }
      const result = await clock.settle(work, 400_000);
      assert.ok(calls.some(call => call.action === "destroy_end_crystal"),
        JSON.stringify({ result, calls: calls.map(call => [call.action, call.result.status]) }));
      const crystal = calls.find(call => call.action === "destroy_end_crystal")!;
      const combat: unknown = Reflect.get(crystal.result, "combat");
      assert.ok(combat && typeof combat === "object");
      assert.equal(Reflect.get(combat, "attacks"), 1, "the real action swings at the declared crystal");
      assert.equal(Reflect.get(combat, "outcome"), "shot_missed", "the fake does not model crystal destruction");
      assert.equal(result.status, "failed");
      if (mode === "hunger") {
        const second = calls.filter(call => call.action === "collect_block")[1]!;
        assert.ok(receipts.some(receipt => receipt.source === "hunger_reflex" && receipt.kind === "claim" &&
          receipt.status.request?.requestId === second.requestId));
        assert.ok(receipts.some(receipt => receipt.source === "hunger_reflex" && receipt.kind === "outcome" &&
          receipt.status.request?.requestId === second.requestId));
      }
      const rows = readFileSync(`${artifacts.path}/residual.jsonl`, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
      const snapshot = rows[0].data.snapshot;
      assert.ok(snapshot, "recorder must capture its own initial client snapshot");
      assert.deepEqual(snapshot.cells.map((cell: { name: string | null }) => cell.name),
        ["end_stone", "end_stone", "end_stone", "air", "air"]);
      assert.ok(snapshot.entities.some((entity: { id: number; name: string }) => entity.id === 42 && entity.name === "end_crystal"));
      const validate: unknown = Reflect.get(residualVerification, "verifyInitialSnapshot");
      assert.equal(typeof validate, "function", "the verifier must validate snapshot structure");
      if (typeof validate !== "function") throw new Error("snapshot verifier missing");
      validate(snapshot);
      const broken = structuredClone(snapshot);
      broken.entities[0].id = "forged";
      assert.throws(() => validate(broken), /snapshot/u);
      assert.deepEqual(condition.judge(rows), { condition: true, exercised: true, success: false });
      for (const call of calls.filter(call => call.action === "navigate" || call.action === "destroy_end_crystal")) {
        const releases = receipts.filter(receipt => receipt.source === "body" && receipt.kind === "claim" &&
          receipt.status.request?.requestId === call.requestId && receipt.status.owner.current === null &&
          receipt.status.owner.reserved === null);
        assert.equal(releases.length, 1, `${call.action} releases its own request exactly once`);
      }
      assert.equal(runtime.status().survival.owner.current, null);
      assert.equal(runtime.status().survival.owner.reserved, null);
    } finally {
      controller.abort();
      try { if (!runtimeClosed) await runtime.close(); } finally { h.server.stop(); }
      for (const [index, key] of ["MINE_LABS_ARTIFACTS_DIR", "MINE_AI_RESIDUAL_MANIFEST_DIGEST", "MINE_AI_RESIDUAL_INPUT"].entries()) {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      }
    }
  });
}

for (const rate of [20, 10]) for (const exit of ["cancel", "pending-cancel"] as const) {
  test(`the driver refuses ${exit} before the stale return at ${rate} tps`, async () => {
    await using artifacts = await mkdtempDisposable("/dev/shm/staging-stock-");
    const previous = [process.env.MINE_LABS_ARTIFACTS_DIR, process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST, process.env.MINE_AI_RESIDUAL_INPUT] as const;
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const cells = stagingCells(4, true);
    const h = createFakeBot({ clock, username: "Actor", server: { ticksPerSecond: rate }, dimension: "the_end",
      position: { x: 12.5, y: 64, z: 0.5 }, groundY: null, simulatePhysics: true, cells, carried: { end_stone: 1 } });
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    const added = listenersAddedSince(h.bot), clientAdded = listenersAddedSince(h.bot._client);
    const scene = await loadScenario(`tests/minecraft/scenarios/dragon/supported-staging-${rate}.yaml`);
    const { client: _client, ...definition } = scene;
    const scenario = scenarioDefinitionSchema.parse({ ...definition, params: { ...scene.params, loadout: [] } });
    const controller = new AbortController(), calls: string[] = [];
    let finishPending!: (value: ScenarioCall) => void;
    const pending = new Promise<ScenarioCall>(resolve => { finishPending = resolve; });
    // This injected query answer tests ordering only; it is not native server evidence.
    h.bot.chat = message => {
      const id = /resume_probe_Actor_(\w+) /u.exec(message)?.[1];
      if (!id) return;
      const p = h.bot.entity.position;
      h.bot.emit("messagestr", `resume_probe_Actor_${id} 1 ${h.bot.time.age} [${p.x}d,${p.y}d,${p.z}d]`, "system", {} as never);
      if (id === "footing2") {
        if (exit === "cancel") controller.abort(new Error("trial cancelled"));
      }
    };
    const context = scenarioTestContext({ bot: h.bot, scenario, call: async (action, input) => {
      calls.push(action);
      if (action !== "collect_block") return { action, durationMs: 0, summary: "unexpected", result: { status: "failed", error: "unexpected navigation" } };
      if (exit === "pending-cancel") {
        controller.abort(new Error("trial cancelled while collecting"));
        finishPending({ action: "collect_block", durationMs: 0, summary: "cancelled", result: { status: "cancelled", error: "cancelled" } });
        return pending;
      }
      await h.bot.dig(h.bot.blockAt(new Vec3(Number(input.x), Number(input.y), Number(input.z)))!, "ignore");
      return { action, durationMs: 0, summary: "done", result: { status: "succeeded" } };
    } });
    process.env.MINE_LABS_ARTIFACTS_DIR = artifacts.path;
    stagingInput(artifacts.path, scenario.name!, rate);
    try {
      await assert.rejects(clock.settle(staging.run({ ...context, signal: controller.signal }), 80_000), /trial cancelled/u);
      if (exit === "pending-cancel") {
        assert.deepEqual(calls, ["collect_block"]);
        const before = readFileSync(`${artifacts.path}/residual.jsonl`, "utf8");
        finishPending({ action: "collect_block", durationMs: 0, summary: "late", result: { status: "succeeded" } });
        await Promise.resolve();
        await Promise.resolve();
        await clock.advance(2_000);
        assert.equal(readFileSync(`${artifacts.path}/residual.jsonl`, "utf8"), before, "a late response cannot append to the aborted capture");
        for (const event of ["messagestr", "blockUpdate", "physicsTick", "death", "end"]) assert.equal(added(event), 0, event);
        for (const event of ["packet", "block_change", "multi_block_change", "damage_event", "update_health"])
          assert.equal(clientAdded(event), 0, event);
      } else assert.deepEqual(calls, ["collect_block", "collect_block"]);
    } finally {
      controller.abort();
      h.server.stop();
      for (const [index, key] of ["MINE_LABS_ARTIFACTS_DIR", "MINE_AI_RESIDUAL_MANIFEST_DIGEST", "MINE_AI_RESIDUAL_INPUT"].entries()) {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      }
    }
  });
}
