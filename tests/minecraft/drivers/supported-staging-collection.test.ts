// Preparation, collection and foreground cancellation controls for supported staging.
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { installNativeDigClock } from "../../../src/navigation/index.ts";
import { createMinecraftRuntime } from "../../../src/runtime/minecraft-runtime.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { useNativeDigging } from "../../../src/test-support/fake-bot/native-digging.ts";
import { carriedCount } from "../../../src/world/inventory-count.ts";
import { returnToStaging } from "../../../scenarios/src/dragon-first-entry.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import * as staging from "./supported-staging.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

for (const rate of [20, 10]) {
  test(`the first-entry seam uses observed footing and settles real navigation at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end", groundY: null,
      simulatePhysics: true, position: { x: 12.5, y: 62, z: 0.5 }, cells: { "12,61,0": "end_stone" } });
    h.bot.setMaxListeners(50);
    const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" },
      identity: { worldId: "staging-seam", scope: { kind: "bot", botId: h.bot.username } } } });
    try {
      const navigate = runtime.actions.find(action => action.name === "navigate");
      assert.ok(navigate);
      let output: Awaited<ReturnType<typeof runtime.run>> | undefined;
      const requests: unknown[] = [];
      await clock.settle(returnToStaging(async (name, input) => {
        assert.equal(name, "navigate");
        requests.push(input);
        output = await runtime.run(navigate, input);
        return output;
      }, new Vec3(12, 64, 0), h.bot), 120_000);
      assert.deepEqual(requests, [{ x: 12, y: 62, z: 0, range: 1, build: true }]);
      assert.ok(output, "the real navigation action settled");
      assert.equal(output.result.status, "succeeded");
      assert.equal(carriedCount(h.bot, "end_stone"), 0);
      assert.equal(runtime.status().survival.owner.current, null);
      assert.equal(runtime.status().survival.owner.reserved, null);
    } finally {
      try { await runtime.close(); } finally { h.server.stop(); }
    }
  });
}

for (const rate of [20, 10]) {
  test(`preparation uses actual collection and navigation from the recorded column at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const cells: Record<string, string> = {};
    for (let x = 7; x <= 17; x++) for (let z = -5; z <= 5; z++) cells[`${x},60,${z}`] = "end_stone";
    for (let y = 61; y <= 63; y++) cells[`12,${y},0`] = "end_stone";
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end", groundY: null,
      simulatePhysics: true, position: { x: 12.5, y: 64, z: 0.5 }, cells, carried: { stone_pickaxe: 1 } });
    h.bot.setMaxListeners(50);
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" },
      identity: { worldId: "staging-collection", scope: { kind: "bot", botId: h.bot.username } } } });
    const controller = new AbortController();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
      const action = runtime.actions.find(candidate => candidate.name === name);
      assert.ok(action);
      const answer = await runtime.run(action, input, controller.signal);
      return { ...answer, summary: JSON.stringify(answer.result) };
    } });
    try {
      const work = staging.prepareStaging({ ...context, signal: controller.signal }, [12, 61, 0],
        async () => ({ matched: true, position: h.bot.entity.position.clone() }));
      assert.deepEqual(await clock.settle(work, 120_000), new Vec3(12, 64, 0));
      assert.equal(h.bot.entity.position.floored().y, 62);
      assert.equal(runtime.status().survival.owner.current, null);
      assert.equal(runtime.status().survival.owner.reserved, null);
    } finally {
      controller.abort();
      try { await runtime.close(); } finally { h.server.stop(); }
    }
  });

  test(`cancelling an unanswered collection releases its watcher at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      cells: { "12,63,0": "end_stone" } });
    const added = listenersAddedSince(h.bot._client), controller = new AbortController();
    const response = Promise.withResolvers<ScenarioCall>();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    const context = scenarioTestContext({ bot: h.bot, scenario, call: () => response.promise });
    let settled = false;
    const pending = staging.collectStagingCell({ ...context, signal: controller.signal }, new Vec3(12, 63, 0),
      async () => ({ matched: true })).then(() => null, error => error).finally(() => { settled = true; });
    try {
      controller.abort(new Error("cancelled while pending"));
      await clock.advance(50);
      assert.equal(settled, false, "the host-owned collection must be joined before returning");
      response.reject(new Error("action stopped after abort"));
      const error: unknown = await clock.settle(pending, 2_000);
      assert.ok(error instanceof Error);
      assert.match(error.message, /cancelled while pending/u);
      for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(added(event), 0);
      await clock.advance(40_000, 1_000);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally {
      response.resolve({ action: "collect_block", durationMs: 0, summary: "late", result: { status: "succeeded" } });
      h.server.stop();
    }
  });

  for (const hostAbort of [false, true]) test(`settled request joins while a reflex owns the body at ${rate} tps, host abort ${hostAbort}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      cells: { "12,63,0": "end_stone" } });
    h.bot.setMaxListeners(50);
    const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" },
      identity: { worldId: "staging-owner-settle", scope: { kind: "bot", botId: h.bot.username } } } });
    const local = new AbortController(), host = new AbortController(), response = Promise.withResolvers<ScenarioCall>();
    const observers = new Set<(receipt: SurvivalReceipt) => void>();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    let cancellations = 0, settlements = 0;
    const context = { ...scenarioTestContext({ bot: h.bot, scenario, call: name => {
      if (name === "cancel_foreground_action") cancellations++;
      return response.promise;
    } }), signal: host.signal, onSurvivalReceipt: (observer: (receipt: SurvivalReceipt) => void) => {
      observers.add(observer); return () => { observers.delete(observer); };
    } };
    const status = runtime.status().survival;
    const emitOwner = (current: string | null) => {
      const receipt: SurvivalReceipt = { source: "body", kind: "claim", evidence: null,
        status: { ...status, owner: { ...status.owner, current } } };
      for (const observer of observers) observer(receipt);
    };
    const pending = staging.collectStagingCell({ ...context, signal: local.signal }, new Vec3(12, 63, 0),
      async () => ({ matched: true }), context).then(() => null, error => error).finally(() => { settlements++; });
    const reason = new Error("capture failed");
    try {
      emitOwner("hunger_reflex");
      local.abort(reason);
      await clock.advance(0);
      if (hostAbort) host.abort(new Error("host deadline"));
      response.resolve({ action: "collect_block", durationMs: 0, summary: "stopped", result: { status: "cancelled", error: "cancelled" } });
      assert.equal(await clock.settle(pending, 1_000), reason);
      assert.equal(settlements, 1);
      assert.equal(cancellations, 0, "a completed request does not interrupt the reflex");
      assert.equal(observers.size, 0);
    } finally {
      emitOwner(null);
      local.abort(); host.abort();
      await clock.advance(0);
      try { await runtime.close(); } finally { h.server.stop(); }
    }
  });

  test(`a failed foreground cancellation preserves the capture error at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      cells: { "12,63,0": "end_stone" } });
    const local = new AbortController(), response = Promise.withResolvers<ScenarioCall>();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    const context = scenarioTestContext({ bot: h.bot, scenario, call: name => {
      if (name !== "cancel_foreground_action") return response.promise;
      response.resolve({ action: "collect_block", durationMs: 0, summary: "stopped", result: { status: "cancelled", error: "cancelled" } });
      return Promise.resolve({ action: name, durationMs: 0, summary: "cancel refused", result: { status: "failed", error: "cancel refused" } });
    } });
    const reason = new Error("capture failed");
    const pending = staging.collectStagingCell({ ...context, signal: local.signal }, new Vec3(12, 63, 0),
      async () => ({ matched: true }), context);
    try {
      local.abort(reason);
      await clock.settle(assert.rejects(pending, error => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors[0], reason);
        assert.match(String(error.errors[1]), /Foreground cancellation failed: cancel refused/u);
        return true;
      }), 1_000);
    } finally { local.abort(); h.server.stop(); }
  });

  test(`foreground observer cleanup cannot mask the capture error at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      cells: { "12,63,0": "end_stone" } });
    const local = new AbortController(), response = Promise.withResolvers<ScenarioCall>();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    const context = { ...scenarioTestContext({ bot: h.bot, scenario, call: name => {
      if (name !== "cancel_foreground_action") return response.promise;
      response.resolve({ action: "collect_block", durationMs: 0, summary: "stopped", result: { status: "cancelled", error: "cancelled" } });
      return Promise.resolve({ action: name, durationMs: 0, summary: "cancelled", result: { status: "succeeded" } });
    } }), onSurvivalReceipt: () => () => { throw new Error("unsubscribe failed"); } };
    const reason = new Error("capture failed");
    const pending = staging.collectStagingCell({ ...context, signal: local.signal }, new Vec3(12, 63, 0),
      async () => ({ matched: true }), context);
    try {
      local.abort(reason);
      await clock.settle(assert.rejects(pending, error => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors[0], reason);
        assert.match(String(error.errors[1]), /unsubscribe failed/u);
        return true;
      }), 1_000);
    } finally { local.abort(); h.server.stop(); }
  });

  test(`preparation requests both real dig operations in order and checks each settled footing at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      position: { x: 12.5, y: 64, z: 0.5 }, groundY: null, simulatePhysics: true,
      cells: { "12,61,0": "end_stone", "12,62,0": "end_stone", "12,63,0": "end_stone" } });
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    try {
      const controller = new AbortController(), order: string[] = [], settling: number[] = [];
      let removalTick = 0;
      const scenario = scenarioDefinitionSchema.parse({ players: [{ name: "Actor", pos: [12, 64, 0] }], goal: { kind: "completion" } });
      const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
        assert.equal(name, "collect_block");
        order.push(`dig${input.y}`);
        const target = new Vec3(Number(input.x), Number(input.y), Number(input.z));
        await h.bot.dig(h.bot.blockAt(target)!, "ignore");
        removalTick = h.server.gameTime;
        return { action: name, durationMs: 0, summary: "done", result: { status: "succeeded" } };
      } });
      const start = h.server.gameTime;
      const work = staging.prepareStaging({ ...context, signal: controller.signal }, [12, 61, 0], async (_query, id) => {
        order.push(id);
        if (id === "footing1" || id === "footing2") settling.push(h.server.gameTime - removalTick);
        return { matched: true, tick: h.bot.time.age, position: h.bot.entity.position.clone() };
      });
      assert.deepEqual(await clock.settle(work, 70_000), new Vec3(12, 64, 0));
      assert.deepEqual(order, ["footing0", "dig63", "staging63", "footing1", "dig62", "staging62", "footing2"]);
      assert.ok(h.server.gameTime - start >= 600);
      assert.equal(settling.length, 2);
      assert.ok(settling.every(ticks => ticks * 3 <= 40), JSON.stringify(settling));
    } finally { h.server.stop(); }
  });

  for (const mode of ["ticks", "stalled"] as const) test(`the ${mode} boundary bounds the post-removal footing wait at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end", groundY: null,
      simulatePhysics: true, position: { x: 12.5, y: 64, z: 0.5 },
      cells: { "12,61,0": "end_stone", "12,62,0": "end_stone", "12,63,0": "end_stone" } });
    useNativeDigging(h); installNativeDigClock(h.bot);
    const controller = new AbortController(), stopped = Promise.withResolvers<void>();
    const added = listenersAddedSince(h.bot), clientAdded = listenersAddedSince(h.bot._client);
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    let calls = 0, finished = false;
    const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
      calls++;
      await h.bot.dig(h.bot.blockAt(new Vec3(Number(input.x), Number(input.y), Number(input.z)))!, "ignore");
      return { action: name, durationMs: 0, summary: "done", result: { status: "succeeded" } };
    } });
    const pending = staging.prepareStaging({ ...context, signal: controller.signal }, [12, 61, 0], async (_query, id) => {
      if (id === "staging63") {
        if (mode === "stalled") h.server.stop();
        h.bot.physicsEnabled = false; h.bot.entity.onGround = false; stopped.resolve();
      }
      return { matched: true, position: h.bot.entity.position.clone() };
    }).then(() => null, error => error).finally(() => { finished = true; });
    try {
      await clock.settle(stopped.promise, 70_000);
      const age = h.bot.time.age;
      if (mode === "stalled") {
        await clock.advance(DRIVER_CLOCK_STOPPED_MS - 50);
        assert.equal(h.bot.time.age, age);
      } else {
        while (h.bot.time.age < age + 40) await clock.advance(1_000 / rate);
        assert.equal(h.bot.time.age, age + 40);
      }
      assert.equal(finished, false);
      const error: unknown = await clock.settle(pending, mode === "stalled" ? 100 : 10_000);
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp(`Staging footing did not settle: ${mode === "ticks" ? "moved" : "stalled"}`, "u"));
      if (mode === "ticks") assert.equal(h.bot.time.age, age + 60);
      assert.equal(calls, 1, "the second removal is never started on stalled footing");
      for (const event of ["physicsTick", "time", "messagestr"]) assert.equal(added(event), 0, event);
      for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(clientAdded(event), 0, event);
    } finally { controller.abort(); h.server.stop(); }
  });

  test(`collection waits for the native removal before a correlated query at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      position: { x: 11.5, y: 64, z: 0.5 }, cells: { "12,63,0": "end_stone" } });
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    try {
      const added = listenersAddedSince(h.bot._client);
      const target = new Vec3(12, 63, 0), controller = new AbortController();
      const scenario = scenarioDefinitionSchema.parse({ players: [{ name: "Actor", pos: [12, 64, 0] }], goal: { kind: "completion" } });
      const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
        assert.equal(name, "collect_block");
        assert.deepEqual(input, { block_name: "end_stone", x: 12, y: 63, z: 0 });
        await h.bot.dig(h.bot.blockAt(target)!, "ignore");
        return { action: name, durationMs: 0, summary: "done", result: { status: "succeeded" } };
      } });
      const queried: string[] = [];
      const work = staging.collectStagingCell({ ...context, signal: controller.signal }, target, async (query, id) => {
        assert.equal(h.bot.blockAt(target)?.name, "air");
        queried.push(`${id}: ${query}`);
        return { matched: true, tick: h.bot.time.age, position: h.bot.entity.position };
      });
      // Hand-mining end stone is 300 server ticks, plus the native answer allowance.
      await clock.settle(work, 35_000);
      assert.deepEqual(queried, ["staging63: block 12 63 0 minecraft:air"]);
      for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(added(event), 0);
      await clock.advance(40_000, 1_000);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally { h.server.stop(); }
  });
}

for (const rate of [20, 10]) {
  for (const exit of ["refusal", "abort", "stopped clock", "query mismatch"] as const) {
    test(`collection rejects ${exit} and cleans its watcher at ${rate} tps`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
        position: { x: 11.5, y: 64, z: 0.5 }, cells: { "12,63,0": "end_stone" } });
      useNativeDigging(h);
      installNativeDigClock(h.bot);
      try {
        const added = listenersAddedSince(h.bot._client), controller = new AbortController();
        const target = new Vec3(12, 63, 0);
        const scenario = scenarioDefinitionSchema.parse({ players: [{ name: "Actor", pos: [12, 64, 0] }], goal: { kind: "completion" } });
        const context = scenarioTestContext({ bot: h.bot, scenario, call: async name => {
          if (exit === "abort") controller.abort(new Error("cancelled"));
          if (exit === "query mismatch") await h.bot.dig(h.bot.blockAt(target)!, "ignore");
          return { action: name, durationMs: 0, summary: "refused",
            result: exit === "refusal" ? { status: "failed", error: "refused" } : { status: "succeeded" } };
        } });
        if (exit === "stopped clock") h.server.stop();
        let probes = 0;
        const outcome = staging.collectStagingCell({ ...context, signal: controller.signal }, target, async () => {
          probes++;
          return { matched: false };
        }).then(() => null, error => error);
        const error: unknown = await clock.settle(outcome, 45_000);
        assert.ok(error instanceof Error);
        assert.match(error.message, exit === "abort" ? /cancelled/ : exit === "refusal" ? /collection failed/ :
          exit === "stopped clock" ? /unconfirmed: stalled/ : /did not confirm/);
        assert.equal(probes, exit === "query mismatch" ? 1 : 0);
        for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(added(event), 0);
        await clock.advance(40_000, 1_000);
        assert.equal(clock.pendingGlobalTimers(), 0);
      } finally { h.server.stop(); }
    });
  }
}
