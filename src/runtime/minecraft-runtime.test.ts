import assert from "node:assert/strict";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { z } from "zod";
import type { CombatDecision } from "../survival/control/combat/contract.js";

import type { Bot } from "mineflayer";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Vec3 } from "vec3";
import { readRecentEventsResultSchema } from "../actions/read-recent-events/contract.js";
import * as incidentLog from "../bot-data/incident-log.js";
import { memoryIncidentWriter } from "../test-support/incident-writer.js";
import { ExecutionScope } from "../execution/execution-scope.js";
import { CombatExecution, combatExecutionSnapshotSchema } from "../survival/control/combat/execution.js";
import { engagingCombat } from "../test-support/combat.js";
import { PEER_REGION_REFRESH_MS } from "../bot-data/peer-regions.js";
import { ProtectedRegionStore } from "../bot-data/protected-regions.js";
import { persistentBotData } from "../test-support/bot-data.js";
import { type FakeHarness, type Listened, createFakeBot, createFakeClock, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { monotonicNow } from "../utils/index.js";
import { createCombatController } from "../survival/index.js";
import { serverPacedWallMs } from "../world/world-age.js";
import { readProtectedRegions } from "../world/protected-regions.js";
import { readSignClaims } from "../world/claim-provider.js";
import { createMinecraftRuntime } from "./minecraft-runtime.js";
import { DEFAULT_SIGN_SETTINGS } from "./sign-watch.js";
import { captureStderr } from "../test-support/stderr.js";
import { readSqlQuery } from "../bot-data/index.js";
import { unreadEventsPageQuery } from "../actions/read-recent-events/read-recent-events.js";
import { caveReader } from "../world/cave.js";

const { spyOn } = require("bun:test") as {
  spyOn(target: typeof incidentLog, method: "writeIncidentArtifact"): { mockImplementation(implementation: typeof incidentLog.writeIncidentArtifact): { mockRestore(): void } };
  spyOn(target: typeof fs, method: "rm"): { mockImplementation(implementation: typeof fs.rm): { mockRestore(): void } };
};

test("the optional survival receipt observer cannot mutate or interrupt incident recording", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "receipt-combat-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const listeners = new Set<(event: CombatDecision) => void>();
  const received: string[] = [];
  const runtime = await createMinecraftRuntime(runtimeBot(), {
    incidents: { directory },
    botData: { storage: { kind: "temporary" }, identity: { worldId: "receipt-observer", scope: { kind: "bot", botId: "runtime-bot" } } },
    createCombatController: () => ({ ...combatController, onDecision: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } }),
    onSurvivalReceipt: (receipt) => { received.push(receipt.source); receipt.source = "changed"; throw new Error("observer"); },
  });
  try {
    for (const listener of listeners) listener({ kind: "retarget", from: 7, to: 8 });
    assert.deepEqual(received, ["combat"]);
    const capture = await runtime.captureIncident();
    assert.equal(capture.kind, "completed");
    if (capture.kind !== "completed" || capture.reference.artifact.kind !== "written") throw new Error("Missing incident");
    const content = await readFile(capture.reference.artifact.path, "utf8");
    assert.match(content, /"source":"combat"/);
    assert.doesNotMatch(content, /"source":"changed"/);
  } finally { await runtime.close(); }
  assert.equal(listeners.size, 0);
});

test("the optional survival receipt observer sees the claim and the durable outcome", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "receipt-hunger-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock, username: "ReceiptBot", food: 6, carried: { cooked_beef: 1 } });
  bot.foodSaturation = 0;
  bot.setMaxListeners(40);
  const seen: string[] = [];
  let observedOutcome!: () => void;
  const outcomeReceipt = new Promise<void>(resolve => { observedOutcome = resolve; });
  const runtime = await createMinecraftRuntime(bot, {
    incidents: { directory },
    botData: { storage: { kind: "temporary" }, identity: { worldId: "receipt-reflex", scope: { kind: "bot", botId: "ReceiptBot" } } },
    onSurvivalReceipt: receipt => {
      if (receipt.source !== "hunger_reflex") return;
      seen.push(receipt.kind);
      if (receipt.kind === "outcome") observedOutcome();
      receipt.status.vitals.health = -999;
      receipt.evidence = { changed: true };
      throw new Error("observer failure");
    },
  });
  try {
    await clock.settle(outcomeReceipt, 5000);
    assert.ok(seen.indexOf("claim") >= 0 && seen.indexOf("outcome") > seen.indexOf("claim"), JSON.stringify(seen));
    const read = runtime.actions.find(action => action.name === "read_recent_events")!;
    const events = readRecentEventsResultSchema.parse((await runtime.run(read, {})).result);
    const outcomes = events.events.filter(event => event.type === "survival_outcome" && event.payload.source === "hunger_reflex");
    assert.equal(outcomes.length, 1);
    const outcome = outcomes[0];
    assert.ok(outcome && outcome.type === "survival_outcome");
    assert.notEqual(outcome.payload.status.vitals.health, -999, "observer mutation cannot reach the durable nested status");
    assert.notDeepEqual(outcome.payload.evidence, { changed: true });
    const capture = await runtime.captureIncident();
    assert.equal(capture.kind, "completed");
    if (capture.kind !== "completed" || capture.reference.artifact.kind !== "written") throw new Error("Missing incident");
    const records = (await readFile(capture.reference.artifact.path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const hunger = records.filter(record => record.kind === "survival_receipt" && record.receipt.source === "hunger_reflex");
    assert.ok(hunger.some(record => record.receipt.kind === "outcome"));
    assert.ok(hunger.some(record => record.receipt.kind === "claim"));
    assert.ok(hunger.every(record => record.receipt.status.vitals.health !== -999));
    assert.ok(hunger.every(record => !record.receipt.evidence.changed));
    assert.equal(runtime.status().busy, false);
    const next = runtime.actions.find(action => action.name === "raw_action")!;
    assert.equal((await clock.settle(runtime.run(next, { operation: "control", state: "jump", ticks: 1 }), 5000)).result.status, "succeeded");
  } finally { await runtime.close(); }
  const afterClose = seen.length;
  await clock.advance(5000);
  assert.equal(seen.length, afterClose, "no receipts arrive after runtime disposal");
});

// check-reads: src/**/*.ts
/** Each runtime bot's count of listeners added since before the runtime attached: the shared fake listens to some events itself. */
const idleListeners = new WeakMap<Bot, (event: string) => number>();

/** Listeners on `event` beyond the idle bot's own: what the runtime attached and has not removed. */
function added(bot: Bot & Listened, event: string): number {
  return idleListeners.get(bot)?.(event) ?? bot.listenerCount(event);
}

const combatController = engagingCombat(runtimeBot(), async (targetId) => ({
  kind: "target_lost" as const,
  targetId,
  attacks: 0,
  stylesUsed: [],
  weaponsUsed: [],
  shieldRaisedSwings: 0,
  projectileGuards: 0,
  explosions: 0,
}));

/**
 * The runtime's bot on the shared fake, `controlStates` recording each jump it sets; `rejectedListener` makes adding a
 * listener for that event throw.
 */
function runtimeBot(controlStates: boolean[] = [], rejectedListener?: string): Bot {
  return runtimeHarness(controlStates, rejectedListener).bot;
}
function runtimeHarness(controlStates: boolean[] = [], rejectedListener?: string): FakeHarness {
  // No column loaded: the frontier observes none.
  const harness = createFakeBot({ username: "RuntimeBot", position: new Vec3(0, 64, 0), loadedColumns: [] });
  const { bot } = harness;
  caveReader(bot);
  bot.setMaxListeners(40); // as the runtime host allows its observers (`runtime-host.ts`)
  const setControlState = bot.setControlState;
  bot.setControlState = (control, state) => {
    if (control === "jump") controlStates.push(state);
    setControlState(control, state);
  };
  idleListeners.set(bot, listenersAddedSince(bot));
  if (rejectedListener) {
    const addListener = bot.on.bind(bot);
    const rejectSelectedListener: typeof bot.on = (eventName, listener) => {
      if (eventName === rejectedListener) throw new Error(`Listener registration failed for ${rejectedListener}.`);
      return addListener(eventName, listener);
    };
    bot.on = rejectSelectedListener;
  }
  bot.chat = (message) => bot.emit("chat", bot.username, message, null, {} as never, null);
  return harness;
}

for (const ending of ["close", "disconnect", "end"] as const) {
  test(`runtime persists the final cave event before DB disposal after ${ending}`, async (t) => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot, world } = createFakeBot({ clock, groundY: 63, cells: { "0,70,0": "stone" } });
    bot.setMaxListeners(40);
    caveReader(bot);
    const added = listenersAddedSince(bot);
    const timers = clock.pendingGlobalTimers();
    const stderr = captureStderr(t);
    // Reopening the real persistent store proves the final event precedes DB disposal.
    const stores = persistentBotData(t);
    const worldId = `cave-close-${ending}`;
    const scope = { kind: "bot", botId: bot.username } as const;
    const runtime = await createMinecraftRuntime(bot, {
      botData: { storage: { kind: "persistent", root: stores.root }, identity: { worldId, scope } },
      createCombatController: () => combatController,
    });
    t.after(() => runtime.close());
    const read = runtime.actions.find(action => action.name === "read_recent_events")!;
    const before = readRecentEventsResultSchema.parse((await runtime.run(read, {})).result);
    assert.deepEqual(before.events.filter(event => event.type.startsWith("cave_")).map(event => event.type), ["cave_entered"]);
    if (ending === "disconnect") runtime.disconnect("test disconnected");
    if (ending === "end") bot.emit("end", "test ended");
    const closing = runtime.close();
    assert.equal(runtime.close(), closing);
    await closing;
    const data = stores.open(worldId, scope);
    const caveEvents = () => readSqlQuery(data, unreadEventsPageQuery.bind({ botId: bot.username, readThroughEventId: 0, limit: 100 }))
      .filter(event => event.type.startsWith("cave_"));
    assert.deepEqual(caveEvents().map(event => event.type), ["cave_entered", "cave_left"]);
    for (const event of ["death", "spawn", "respawn", "forcedMove"]) assert.equal(added(event), 0, event);
    assert.equal(clock.pendingGlobalTimers(), timers);
    world.setCell(new Vec3(0, 70, 0), "air");
    bot.emit("respawn");
    bot.emit("forcedMove");
    bot.emit("spawn");
    await clock.advance(10_000);
    assert.deepEqual(caveEvents().map(event => event.type), ["cave_entered", "cave_left"]);
    assert.equal(clock.pendingGlobalTimers(), timers);
    assert.equal(stderr.some(line => line.includes("cave-watch")), false, "no writes attempted through the closed runtime store");
  });
}

test("temporary incident folders are removed after close without affecting another runtime", async () => {
  const options = {
    botData: { storage: { kind: "temporary" as const }, identity: { worldId: "incident-ownership", scope: { kind: "bot" as const, botId: "runtime-bot" } } },
    createCombatController: () => combatController,
  };
  const first = await createMinecraftRuntime(runtimeBot(), options);
  const second = await createMinecraftRuntime(runtimeBot(), options);
  let firstDirectory = "";
  let secondDirectory = "";
  let releasePending!: () => void;
  let releaseFinal!: () => void;
  const pendingGate = new Promise<void>((resolve) => { releasePending = resolve; });
  const finalGate = new Promise<void>((resolve) => { releaseFinal = resolve; });
  let pendingEntered!: () => void;
  let finalEntered!: () => void;
  const pendingStarted = new Promise<void>((resolve) => { pendingEntered = resolve; });
  const finalStarted = new Promise<void>((resolve) => { finalEntered = resolve; });
  const originalWrite = incidentLog.writeIncidentArtifact;
  let finalWritten = false;
  let writeSpy: { mockRestore(): void } | undefined;
  try {
    const firstCapture = await first.captureIncident();
    const secondCapture = await second.captureIncident();
    assert.ok(firstCapture.kind === "completed" && firstCapture.reference.artifact.kind === "written");
    assert.ok(secondCapture.kind === "completed" && secondCapture.reference.artifact.kind === "written");
    firstDirectory = path.dirname(firstCapture.reference.artifact.path);
    secondDirectory = path.dirname(secondCapture.reference.artifact.path);
    assert.notEqual(firstDirectory, secondDirectory);
    writeSpy = spyOn(incidentLog, "writeIncidentArtifact").mockImplementation(async (...args) => {
      if (args[0] === firstDirectory && args[1] === "operator") { pendingEntered(); await pendingGate; }
      if (args[0] === firstDirectory && args[1] === "runtime_closed") { finalEntered(); await finalGate; }
      const result = await originalWrite(...args);
      if (args[0] === firstDirectory && args[1] === "runtime_closed") finalWritten = result.artifact.kind === "written";
      return result;
    });
    const pending = first.captureIncident();
    await pendingStarted;
    let settled = false;
    const closing = first.close();
    assert.equal(first.close(), closing);
    void closing.then(() => { settled = true; });
    await access(firstDirectory);
    assert.equal(settled, false);
    releasePending();
    const pendingResult = await pending;
    assert.ok(pendingResult.kind === "completed" && pendingResult.reference.artifact.kind === "written");
    await finalStarted;
    await access(firstDirectory);
    assert.equal(settled, false);
    releaseFinal();
    await closing;
    assert.equal(finalWritten, true);
    await assert.rejects(access(firstDirectory), { code: "ENOENT" });
    await access(secondDirectory);
    const nextCapture = await second.captureIncident();
    assert.ok(nextCapture.kind === "completed" && nextCapture.reference.artifact.kind === "written");
    const query = second.actions.find((action) => action.name === "query_bot_data");
    assert.ok(query);
    assert.equal((await second.run(query, { sql: "SELECT 1" })).result.status, "succeeded");
    const next = await createMinecraftRuntime(runtimeBot(), options);
    try {
      const captured = await next.captureIncident();
      assert.ok(captured.kind === "completed" && captured.reference.artifact.kind === "written");
      const nextQuery = next.actions.find((action) => action.name === "query_bot_data");
      assert.ok(nextQuery);
      assert.equal((await next.run(nextQuery, { sql: "SELECT 1" })).result.status, "succeeded");
    } finally {
      await next.close();
    }
  } finally {
    releasePending();
    releaseFinal();
    await first.close();
    await second.close();
    writeSpy?.mockRestore();
    if (firstDirectory) await rm(firstDirectory, { recursive: true, force: true });
    if (secondDirectory) await rm(secondDirectory, { recursive: true, force: true });
  }
});

test("construction rollback removes the owned incident folder", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "incident-rollback-"));
  const previous = process.env.TMPDIR;
  const bot = runtimeBot();
  const slots = bot.inventory.listenerCount("updateSlot");
  process.env.TMPDIR = root;
  try {
    await assert.rejects(createMinecraftRuntime(bot, {
      botData: { storage: { kind: "temporary" }, identity: { worldId: "rollback", scope: { kind: "bot", botId: "bot" } } },
      createCombatController: () => ({ ...combatController, onDecision: () => { throw new Error("registration failed"); } }),
    }), /registration failed/);
    assert.deepEqual(await readdir(path.join(root, "mine-ai-incidents")), []);
    for (const event of ["end", "physicsTick", "chat", "death"]) assert.equal(added(bot, event), 0, event);
    assert.equal(bot.inventory.listenerCount("updateSlot"), slots);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("caller and persistent incident artifacts survive close", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "incident-retained-"));
  try {
    for (const persistent of [false, true]) {
      const runtime = await createMinecraftRuntime(runtimeBot(), {
        incidents: persistent ? undefined : { directory: path.join(root, "explicit") },
        botData: { storage: persistent ? { kind: "persistent", root } : { kind: "temporary" }, identity: { worldId: "retained", scope: { kind: "bot", botId: "bot" } } },
        createCombatController: () => combatController,
      });
      const capture = await runtime.captureIncident();
      assert.ok(capture.kind === "completed" && capture.reference.artifact.kind === "written");
      await runtime.close();
      assert.ok((await readFile(capture.reference.artifact.path)).length > 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failed artifacts, disposal errors and removal errors settle independently", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "incident-removal-"));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  try {
    for (const [disposalFails, removalFails] of [[true, false], [false, true], [true, true]]) {
      const bot = runtimeBot();
      let registrations = 0;
      let disposals = 0;
      const runtime = await createMinecraftRuntime(bot, {
        incidents: { retention: { days: 5, maxBytes: 0 } },
        botData: { storage: { kind: "temporary" }, identity: { worldId: "failure", scope: { kind: "bot", botId: "bot" } } },
        createCombatController: () => ({ ...combatController, onDecision: () => {
          const registration = ++registrations;
          return () => { disposals++; if (disposalFails && registration === 1) throw new Error("disposal failed"); };
        } }),
      });
      let removal: { mockRestore(): void } | undefined;
      try {
        // The real writer reports an artifact failure when the configured budget is zero.
        const capture = await runtime.captureIncident();
        assert.ok(capture.kind === "completed" && capture.reference.artifact.kind === "failed");
        const parent = path.join(root, "mine-ai-incidents");
        const directory = path.join(parent, (await readdir(parent))[0]!);
        const originalRemove = fs.rm;
        let removals = 0;
        removal = spyOn(fs, "rm").mockImplementation(async (...args) => {
          if (args[0] === directory) { removals++; if (removalFails) throw new Error("removal failed"); }
          return originalRemove(...args);
        });
        const closing = runtime.close();
        assert.equal(runtime.close(), closing);
        if (disposalFails) await assert.rejects(closing, /disposal failed/); else await closing;
        assert.equal(disposals, registrations);
        assert.equal(removals, 1);
        if (removalFails) await access(directory); else await assert.rejects(access(directory), { code: "ENOENT" });
        for (const event of ["end", "physicsTick", "chat", "death"]) assert.equal(added(bot, event), 0, event);
        removal.mockRestore();
        removal = undefined;
        await rm(directory, { recursive: true, force: true });
      } finally {
        removal?.mockRestore();
        await runtime.close().catch(() => {});
      }
    }
  } finally {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("completed combat decisions are retained without a physics sample and unsubscribe on close", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "combat-decision-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const listeners = new Set<(event: CombatDecision) => void>();
  const runtime = await createMinecraftRuntime(runtimeBot(), {
    incidents: { directory },
    botData: {
      storage: { kind: "temporary" },
      identity: { worldId: "decision-test", scope: { kind: "bot", botId: "runtime-bot" } },
    },
    createCombatController: () => ({
      ...combatController,
      onDecision: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    }),
  });
  try {
    for (const listener of listeners) {
      listener({
        kind: "roof_prepared",
        targetId: 7,
        cell: new Vec3(0, 64, 0),
        stopped: "Roof occupied by the target",
      });
      listener({ kind: "retarget", from: 7, to: 8 });
    }
    await runtime.captureIncident();
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const records = (await readFile(path.join(directory, files[0]!), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      records.filter((record) => record.kind === "combat_decision").map((record) => record.event.kind),
      ["roof_prepared", "retarget"],
    );
    using trace = new ExecutionScope({ bot: "RuntimeBot", operation: "combat", targetId: 7 });
    const execution = new CombatExecution(trace);
    const start = monotonicNow();
    execution.progress.observe(20, start);
    for (const state of ["started", "waiting", "ended"] as const) {
      if (state === "waiting") execution.progress.observe(20, start + 15_000);
      for (const listener of listeners)
        listener({
          kind: "engagement",
          state,
          targetId: 7,
          targetDistance: 6,
          execution: execution.snapshot(0),
          outcome: state === "ended" ? "died" : null,
          observation: null,
        });
    }
    const read = runtime.actions.find((action) => action.name === "read_recent_events")!;
    const history = readRecentEventsResultSchema.parse((await runtime.run(read, {})).result);
    const engagement = z.object({
      kind: z.literal("engagement"),
      state: z.string(),
      execution: combatExecutionSnapshotSchema,
    });
    assert.equal(history.events.length, 0, "internal combat decisions must not become notifications");
    const capture = await runtime.captureIncident();
    assert.equal(capture.kind, "completed");
    if (capture.kind !== "completed" || capture.reference.artifact.kind !== "written") throw new Error("Missing incident");
    const saved = (await readFile(capture.reference.artifact.path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const engagements = saved.flatMap((record) => {
      if (record.kind !== "combat_decision") return [];
      const parsed = engagement.safeParse(record.event);
      return parsed.success ? [parsed.data] : [];
    });
    assert.deepEqual(
      engagements.map((event) => event.state),
      ["started", "waiting", "ended"],
    );
    assert.equal(new Set(engagements.map((event) => event.execution.progress.engagementId)).size, 1);
    assert.ok(engagements.every((event) => typeof event.execution.progress.inactiveMs === "number"));
    await runtime.flushIncidents();
  } finally {
    await runtime.close();
  }
  assert.equal(listeners.size, 0);
});

test("Mineflayer end captures the foreground request and still fails a nonsettling call", async (t) => {
  const bot = runtimeBot();
  const directory = await mkdtemp(path.join(os.tmpdir(), "incident-runtime-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = await createMinecraftRuntime(bot, {
    incidents: { directory },
    botData: {
      storage: { kind: "temporary" },
      identity: { worldId: "disconnect-test", scope: { kind: "bot", botId: "runtime-bot" } },
    },
    createCombatController: () => combatController,
  });
  try {
    const query = runtime.actions.find((action) => action.name === "query_bot_data");
    assert.ok(query);
    assert.equal(query.begin, undefined);
    const requestId = runtime.recordActionRequest({
      actionName: query.name,
      rationale: "Prove disconnect correlation",
      requestedAt: new Date().toISOString(),
      request: {},
    });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const pending = runtime.run(
      {
        ...query,
        execution: { kind: "task" },
        execute: async () => {
          enter();
          return new Promise<never>(() => {});
        },
      },
      { sql: "SELECT 1" },
      undefined,
      requestId,
    );
    await entered;
    // An information call can overlap the foreground request without owning its incident.
    const informationId = runtime.recordActionRequest({
      actionName: query.name,
      rationale: "Observe during work",
      requestedAt: new Date().toISOString(),
      request: {},
    });
    assert.equal((await runtime.run(query, { sql: "SELECT 1" }, undefined, informationId)).result.status, "succeeded");
    assert.deepEqual(runtime.readRequestIncidents(informationId), []);
    bot.emit("physicsTick");
    bot.emit("end", "socketClosed");
    const output = await pending;
    assert.equal(output.result.status, "failed");
    assert.match(output.result.error ?? "", /MINECRAFT_DISCONNECTED.*socketClosed/);
    await runtime.flushIncidents();
    const incidents = runtime.readRequestIncidents(requestId);
    assert.equal(incidents[0]?.requestId, requestId);
    assert.equal(incidents[0]?.trigger, "disconnect");
    assert.equal(incidents[0]?.artifact.kind, "written");
    if (incidents[0]?.artifact.kind === "written") {
      assert.match(await readFile(incidents[0].artifact.path, "utf8"), /"kind":"physics"/);
    }
    assert.equal(runtime.status().busy, false);
    assert.equal((await runtime.run(query, { sql: "SELECT 1" })).result.status, "failed");
  } finally {
    await runtime.close();
  }
  assert.equal(added(bot, "end"), 0);
});

test("an artifact write failure remains evidence and does not turn successful gameplay into failure", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "incident-runtime-write-test-"));
  const occupied = path.join(directory, "occupied");
  await writeFile(occupied, "not a directory");
  const { bot, combat: scene } = runtimeHarness();
  const runtime = await createMinecraftRuntime(bot, {
    incidents: { directory: occupied },
    createCombatController: () => combatController,
    botData: {
      storage: { kind: "temporary" },
      identity: { worldId: "write-failure", scope: { kind: "bot", botId: "RuntimeBot" } },
    },
  });
  t.after(async () => {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });
  const query = runtime.actions.find((action) => action.name === "query_bot_data");
  assert.ok(query);
  assert.equal(query.begin, undefined);
  const requestId = runtime.recordActionRequest({
    actionName: query.name,
    rationale: "Check persistence failure",
    requestedAt: new Date().toISOString(),
    request: {},
  });
  const output = await runtime.run(
    {
      ...query,
      execution: { kind: "task" },
      execute: async (request, context) => {
        scene.hurtBot(2, null);
        return query.execute(request, context);
      },
    },
    { sql: "SELECT 1" },
    undefined,
    requestId,
  );
  assert.equal(output.result.status, "succeeded");
  await runtime.flushIncidents();
  const incidents = runtime.readRequestIncidents(requestId);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0]?.artifact.kind, "failed");
  const reader = runtime.actions.find((action) => action.name === "read_recent_events");
  assert.ok(reader);
  const page = readRecentEventsResultSchema.parse((await runtime.run(reader, {})).result);
  assert.equal(page.events.length, 0, "ownership bookkeeping is not a notification");
  assert.equal(runtime.status().incidents.writeFailures, 1);
});

test("the runtime's sign watch reads a claim sign it passes, with the settings it was given, and hands it to keep-off", async () => {
  const half = (value: string) => ({ name: "oak_door", properties: { facing: "north", half: value, open: false, hinge: "left", powered: false } });
  // A door in the open with Tom's sign beside it: an area of the claim radius around the sign.
  const harness = createFakeBot({ username: "RuntimeBot", position: new Vec3(5, 1, -5), groundY: 0, cells: { "0,1,0": half("lower"), "0,2,0": half("upper"), "1,1,-1": "oak_sign" } });
  const { bot, world, clock } = harness;
  bot.setMaxListeners(40);
  const sign = bot.blockAt(new Vec3(1, 1, -1))!;
  sign.setSignText("Tom\n\n\n", "\n\n\n");
  world.setCell(new Vec3(1, 1, -1), { name: "oak_sign", properties: {}, entity: sign.entity! });
  const runtime = await createMinecraftRuntime(bot, {
    botData: { storage: { kind: "temporary" }, identity: { worldId: "runtime-test", scope: { kind: "bot", botId: "runtime-bot" } } },
    signs: { ...DEFAULT_SIGN_SETTINGS, claim: { ...DEFAULT_SIGN_SETTINGS.claim, radius: 2 } },
  });
  try {
    assert.deepEqual(readSignClaims(bot)?.others("overworld"), [], "nothing read before the first body tick");
    await clock.advance(50);
    assert.deepEqual(readSignClaims(bot)?.others("overworld").map(({ owner, kind, min, max }) => ({ owner, kind, min, max })),
      [{ owner: "Tom", kind: "area", min: { x: -1, y: -1, z: -3 }, max: { x: 3, y: 3, z: 1 } }]);
  } finally {
    await runtime[Symbol.asyncDispose]();
  }
});

test("the Minecraft runtime owns frontier attachment and its action catalog", async () => {
  const controlStates: boolean[] = [];
  const bot = runtimeBot(controlStates);
  const runtime = await createMinecraftRuntime(bot, {
    botData: {
      storage: { kind: "temporary" },
      identity: {
        worldId: "runtime-test",
        scope: { kind: "bot", botId: "runtime-bot" },
      },
    },
    createCombatController: () => combatController,
  });

  assert.equal(added(bot, "chunkColumnLoad"), 3, "the frontier owns two, the sign watch one");
  assert.equal(added(bot, "chunkColumnUnload"), 1);
  assert.equal(added(bot, "blockUpdate"), 3, "world observation, fire sensing and the driver's cleanup retry each own one listener");
  assert.equal(
    added(bot, "physicsTick"),
    9,
    "the runtime owns shared perception, bow timing, footing, one reflex loop, idle water, Nether vine physics, End gaze and action progress; survival observation and swing readiness ride the shared body tick (onBodyTick), which also ticks while seated",
  );
  assert.equal(added(bot, "chat"), 1);
  assert.equal(added(bot, "whisper"), 1);
  assert.equal(
    added(bot, "death"),
    14,
    "eight owners, the server-seat watch, the vehicle watch and the ghost-block watch (they forget their seat or spot at a death too), the cave watch (it forgets its cave at a death), the body-tick pacer the reflex loop ticks through and the foe marks' death clear",
  );
  assert.deepEqual(
    runtime.actions.map((action) => action.name),
    [
      "set_survival_policy",
      "fight_player",
      "call_off_fight",
      "destroy_end_crystal",
      "attack_dragon_perch",
      "shoot_dragon",
      "build_structure",
      "tend_crops",
      "cancel_foreground_action",
      "collect_block",
      "craft_item",
      "drop_item",
      "barter",
      "eat_food",
      "equip",
      "explore_frontier",
      "collect_mob_drop",
      "activate_portal",
      "locate_stronghold",
      "enter_nether_portal",
      "enter_end_portal",
      "navigate",
      "note_save",
      "note_read",
      "note_delete",
      "memory_save",
      "memory_forget",
      "protect_region",
      "unprotect_region",
      "place_block",
      "place_sign",
      "prepare_dragon_perch",
      "pick_up_items",
      "raw_action",
      "query_bot_data",
      "read_recent_events",
      "read_signs",
      "view_protected_regions",
      "send_message",
      "sleep",
      "smelt_item",
      "use_bucket",
      "use_container",
      "view_blocks",
      "view_crafting_requirements",
      "view_item_family",
      "view_smelting_recipes",
      "view_block_drops",
      "view_frontier",
      "view_status",
    ],
  );
  const { survivalPolicy, survival, ...runtimeStatus } = runtime.status();
  assert.deepEqual(survivalPolicy.overrides, []);
  assert.deepEqual(survival.policy, survivalPolicy);
  assert.deepEqual(runtimeStatus, {
    foreground: { active: null, awaitingResult: null, storageError: null },
    combat: null,
    busy: false,
    activeAction: null,
    owner: "idle",
    frontier: { observedChunks: 0, pendingChunks: 0, error: null, legacyLeft: 0, legacyImportError: null },
    incidents: {
      samples: 0,
      recordingMs: 0,
      maxRecordingMs: 0,
      retainedBytes: 0,
      pendingCaptures: 0,
      coalescedCaptures: 0,
      writeFailures: 0,
      lastWriteError: null,
      physicsSamples: 0,
      observationMs: 0,
      maxObservationMs: 0,
    },
    botData: { persistence: "temporary", scope: "bot", file: null, diagnostics: runtime.status().botData.diagnostics },
  });
  assert.deepEqual(runtime.notificationSummary(), { unreadCount: 0 });

  const queryAction = runtime.actions.find((action) => action.name === "query_bot_data");
  assert.ok(queryAction);
  const catalog = await runtime.run(queryAction, {
    sql: "SELECT action_name, query_id FROM knowledge.action_queries ORDER BY action_name, query_id",
  });
  assert.deepEqual(catalog.result, {
    status: "succeeded",
    query: {
      columns: ["action_name", "query_id"],
      rows: [
        ["explore_frontier", "frontier-nearest"],
        ["note_read", "latest-bot-notes"],
        ["read_recent_events", "event-read-cursor"],
        ["read_recent_events", "remaining-events-count"],
        ["read_recent_events", "unread-events-page"],
        ["view_block_drops", "nearest-explored-biome"],
        ["view_frontier", "frontier-chunk-exists"],
        ["view_frontier", "frontier-map-bounds"],
        ["view_frontier", "frontier-map-window"],
        ["view_frontier", "frontier-nearest"],
      ],
      returnedRows: 10,
      truncated: false,
    },
  });

  bot.emit("chat", "Alex", "Hello RuntimeBot", null, {} as never, null);
  assert.deepEqual(runtime.notificationSummary(), {
    unreadCount: 1,
    recentPreview: ["Alex: Hello RuntimeBot"],
    hint: "Use read_recent_events to read and advance through recent events.",
  });

  const sendMessageAction = runtime.actions.find((action) => action.name === "send_message");
  assert.ok(sendMessageAction);
  const sent = await runtime.run(sendMessageAction, { message: "Hello Alex" });
  assert.deepEqual(sent.result, { status: "succeeded", message: "Hello Alex" });
  assert.deepEqual(runtime.notificationSummary(), {
    unreadCount: 1,
    recentPreview: ["Alex: Hello RuntimeBot"],
    hint: "Use read_recent_events to read and advance through recent events.",
  });

  Object.assign(bot.entity, { isInWater: true, onGround: false });
  bot.emit("physicsTick");
  assert.deepEqual(controlStates, [true]);

  const close = runtime.close();
  assert.equal(runtime.close(), close);
  assert.equal(runtime[Symbol.asyncDispose](), close);
  await close;
  assert.equal(added(bot, "chunkColumnLoad"), 0);
  assert.equal(added(bot, "chunkColumnUnload"), 0);
  assert.equal(added(bot, "blockUpdate"), 0);
  assert.equal(added(bot, "physicsTick"), 0);
  assert.equal(added(bot, "chat"), 0);
  assert.equal(added(bot, "whisper"), 0);
  assert.equal(added(bot, "death"), 0);
  assert.deepEqual(controlStates, [true, false]);
});

test("runtime creation settles every acquired attachment before rejecting", async () => {
  const bot = runtimeBot([], "physicsTick");
  const slotListeners = bot.inventory.listenerCount("updateSlot");

  await assert.rejects(
    createMinecraftRuntime(bot, {
      botData: {
        storage: { kind: "temporary" },
        identity: {
          worldId: "runtime-startup-failure-test",
          scope: { kind: "bot", botId: "runtime-bot" },
        },
      },
    }),
    /Listener registration failed for physicsTick/,
  );

  for (const eventName of [
    "chunkColumnLoad",
    "chunkColumnUnload",
    "blockUpdate",
    "physicsTick",
    "chat",
    "whisper",
    "death",
    "spawn",
  ] as const) {
    assert.equal(added(bot, eventName), 0, eventName);
  }
  assert.equal(bot.inventory.listenerCount("updateSlot"), slotListeners);
});

test("death cancels the foreground action, records one event, and permits work after respawn", async (t) => {
  const bot = runtimeBot();
  const runtime = await createMinecraftRuntime(bot, {
    botData: {
      storage: { kind: "temporary" },
      identity: {
        worldId: "death-runtime-test",
        scope: { kind: "bot", botId: "RuntimeBot" },
      },
    },
    createCombatController: () => combatController,
  });
  t.after(() => runtime.close());

  const rawAction = runtime.actions.find((action) => action.name === "raw_action");
  const readEventsAction = runtime.actions.find((action) => action.name === "read_recent_events");
  assert.ok(rawAction);
  assert.ok(readEventsAction);

  // Holding jump blocks here: the fixture emits no physics ticks.
  const running = runtime.run(rawAction, { operation: "control", state: "jump", ticks: 40 });
  assert.equal(runtime.status().busy, true);
  Object.assign(bot.entity.position, { x: 12.5, y: 64, z: -3.25 });
  bot.emit("death");

  assert.deepEqual((await running).result, {
    kind: "runtime_failure",
    status: "cancelled",
    error: "RuntimeBot died.",
  });
  assert.equal(runtime.status().busy, false);

  const events = await runtime.run(readEventsAction, {});
  const eventPage = readRecentEventsResultSchema.parse(events.result);
  assert.equal(eventPage.status, "succeeded");
  assert.equal(eventPage.events.filter((event) => event.type === "player_death").length, 1);
  const { context, ...deathPayload } = (eventPage.events.find((event) => event.type === "player_death")?.payload ?? {}) as { context?: unknown };
  assert.deepEqual(deathPayload, {
    dimension: "overworld",
    position: { x: 12.5, y: 64, z: -3.25 },
    cause: null,
    worldAge: 24_000,
  });
  assert.equal(typeof context, "object", "the death carries the state it happened in");

  const resumed = runtime.run(rawAction, { operation: "control", state: "jump", ticks: 1 });
  assert.equal(runtime.status().activeAction?.action, "raw_action");
  assert.equal((await settleWithPhysics(bot, resumed)).result.status, "succeeded");
});

/** Emit physics ticks until the run settles: the runtime fixture has no physics loop of its own. */
async function settleWithPhysics<Output>(bot: Bot, running: Promise<Output>): Promise<Output> {
  let settled = false;
  void running.finally(() => { settled = true; });
  while (!settled) {
    bot.emit("physicsTick");
    await new Promise((resolve) => setImmediate(resolve));
  }
  return running;
}

test("send_message runs beside the foreground action without refusing or cancelling it", async (t) => {
  const bot = runtimeBot();
  const sent: string[] = [];
  bot.chat = (message) => {
    sent.push(message);
    bot.emit("chat", bot.username, message, null, {} as never, null);
  };
  const runtime = await createMinecraftRuntime(bot, {
    botData: {
      storage: { kind: "temporary" },
      identity: { worldId: "concurrent-chat-test", scope: { kind: "bot", botId: "RuntimeBot" } },
    },
    createCombatController: () => combatController,
  });
  t.after(() => runtime.close());
  const rawAction = runtime.actions.find((action) => action.name === "raw_action");
  const sendMessageAction = runtime.actions.find((action) => action.name === "send_message");
  assert.ok(rawAction);
  assert.ok(sendMessageAction);

  const working = runtime.run(rawAction, { operation: "control", state: "jump", ticks: 3 });
  assert.equal(runtime.status().activeAction?.action, "raw_action");

  const chat = await runtime.run(sendMessageAction, { message: "Still working on it" });
  assert.deepEqual(chat.result, { status: "succeeded", message: "Still working on it" });
  assert.deepEqual(sent, ["Still working on it"]);
  assert.equal(runtime.status().activeAction?.action, "raw_action", "chat must not take or release the body");

  assert.equal((await settleWithPhysics(bot, working)).result.status, "succeeded");
});

test("adds unrestricted JavaScript execution only to an explicitly debug-enabled runtime", async () => {
  const runtime = await createMinecraftRuntime(runtimeBot(), {
    botData: {
      storage: { kind: "temporary" },
      identity: {
        worldId: "debug-runtime-test",
        scope: { kind: "bot", botId: "debug-runtime-bot" },
      },
    },
    debugExecuteJavaScript: true,
    createCombatController: () => combatController,
  });

  assert.deepEqual(
    runtime.actions.slice(-2).map((action) => action.name),
    ["debug_set_pathfinder_telemetry", "debug_execute_javascript"],
  );
  await runtime.close();
});

test("recent calls are published with their own arguments and rationale, then their outcome", async (t) => {
  const runtime = await createMinecraftRuntime(runtimeBot(), {
    createCombatController: () => combatController,
    botData: {
      storage: { kind: "temporary" },
      identity: { worldId: "latest-call", scope: { kind: "bot", botId: "RuntimeBot" } },
    },
  });
  t.after(() => runtime.close());
  assert.deepEqual(runtime.recentCalls(), []);
  const requestId = runtime.recordActionRequest({
    actionName: "navigate",
    rationale: "Walk to the village",
    requestedAt: "2026-09-08T12:00:00.000Z",
    request: { x: 10, y: 64, z: -3, rationale: "Walk to the village", response_format: "markdown" },
  });
  assert.deepEqual(runtime.recentCalls(), [{
    requestId,
    action: "navigate",
    arguments: { x: 10, y: 64, z: -3 },
    rationale: "Walk to the village",
    requestedAt: "2026-09-08T12:00:00.000Z",
    status: null,
    respondedAt: null,
    durationMs: null,
  }]);
  runtime.recordActionResponse({
    requestId,
    respondedAt: "2026-09-08T12:00:05.000Z",
    durationMs: 5000,
    status: "succeeded",
    response: {},
  });
  assert.equal(runtime.recentCalls()[0]?.status, "succeeded");
  assert.equal(runtime.recentCalls()[0]?.durationMs, 5000);
});

test("recent calls keep the newest first and stay bounded", async (t) => {
  const runtime = await createMinecraftRuntime(runtimeBot(), {
    createCombatController: () => combatController,
    botData: {
      storage: { kind: "temporary" },
      identity: { worldId: "recent-calls", scope: { kind: "bot", botId: "RuntimeBot" } },
    },
  });
  t.after(() => runtime.close());
  for (let call = 0; call < 12; call++) {
    runtime.recordActionRequest({
      actionName: `navigate_${call}`,
      rationale: "Keep walking",
      requestedAt: "2026-09-08T12:00:00.000Z",
      request: { rationale: "Keep walking" },
    });
  }
  const calls = runtime.recentCalls();
  assert.equal(calls.length, 8);
  assert.deepEqual(
    calls.map((call) => call.action),
    ["navigate_11", "navigate_10", "navigate_9", "navigate_8", "navigate_7", "navigate_6", "navigate_5", "navigate_4"],
  );
});

test("with a chat command prefix the runtime keeps command lines in its ring and out of read_recent_events", async (t) => {
  const botData = { storage: { kind: "temporary" }, identity: { worldId: "chat-commands", scope: { kind: "bot", botId: "RuntimeBot" } } } as const;
  const harness = runtimeHarness();
  const runtime = await createMinecraftRuntime(harness.bot, { createCombatController: () => combatController, botData, chatCommandPrefix: "!" });
  t.after(() => runtime.close());
  harness.bot.emit("chat", "Tom", "!bots", null, {} as never, null);
  harness.bot.emit("chat", "Tom", "hello", null, {} as never, null);

  assert.deepEqual(runtime.chatCommands?.after(undefined).commands.map(({ message }) => message), ["!bots"]);
  const read = runtime.actions.find((action) => action.name === "read_recent_events")!;
  const history = readRecentEventsResultSchema.parse((await runtime.run(read, {})).result);
  assert.deepEqual(history.events.map(({ summary }) => summary), ["Tom: hello"]);
});

const tomsPlace = (x: number) => ({
  dimension: "overworld", min: { x, y: 63, z: 0 }, max: { x: x + 5, y: 70, z: 5 },
  owner: "Tom", label: `Tom's ${x}`, reason: "test", createdBy: "Tom",
});

/** A runtime bot on `clock` (installed by the test), over a persistent root where bot "Tom" already holds one region. */
async function runtimeBesideTom(t: test.TestContext, clock: ReturnType<typeof createFakeClock>, storage: "persistent" | "temporary") {
  // The runtime's own timers read the globals the test's clock installed.
  const files = persistentBotData(t);
  const tom = new ProtectedRegionStore(files.open("peer-runtime", { kind: "bot", botId: "Tom" }), "Tom");
  tom.protect(tomsPlace(200));
  const { bot } = createFakeBot({ username: "RuntimeBot", position: new Vec3(0, 64, 0), loadedColumns: [], clock });
  bot.setMaxListeners(40);
  const runtime = await createMinecraftRuntime(bot, {
    botData: {
      storage: storage === "persistent" ? { kind: "persistent", root: files.root } : { kind: "temporary" },
      identity: { worldId: "peer-runtime", scope: { kind: "bot", botId: "RuntimeBot" } },
    },
    createCombatController: () => combatController,
  });
  return { bot, runtime, tom };
}

test("the provider returns own and peer regions as one array, the same array until a change", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, runtime, tom } = await runtimeBesideTom(t, clock, "persistent");
  try {
    const first = readProtectedRegions(bot);
    assert.deepEqual(first.map((region) => [region.heldBy, region.peer]), [["Tom", true]]);
    assert.equal(readProtectedRegions(bot), first, "the guards read it per priced break: no new array per read");

    const protect = runtime.actions.find((action) => action.name === "protect_region")!;
    await runtime.run(protect, { corner_a: { x: 0, y: 63, z: 0 }, corner_b: { x: 3, y: 66, z: 3 }, label: "mine", reason: "test" });
    const withOwn = readProtectedRegions(bot);
    assert.deepEqual(withOwn.map((region) => [region.heldBy, region.peer]), [["RuntimeBot", false], ["Tom", true]], "own regions first, at once");
    assert.equal(readProtectedRegions(bot), withOwn);

    tom.protect(tomsPlace(300));
    assert.equal(readProtectedRegions(bot), withOwn, "a peer's new region waits for the next refresh");
    await clock.advance(PEER_REGION_REFRESH_MS + 100);
    const refreshed = readProtectedRegions(bot);
    assert.deepEqual(refreshed.map((region) => region.label), ["mine", "Tom's 200", "Tom's 300"]);
    assert.equal(readProtectedRegions(bot), refreshed);
    await clock.advance(PEER_REGION_REFRESH_MS);
    assert.equal(readProtectedRegions(bot), refreshed, "nothing changed, so the same array");
  } finally {
    await runtime.close(); // before the clock is restored: closing clears the mocked interval
  }
});

/** The intervals of the refresh's period armed and cleared through the global timers (the fake clock's own count misses them). */
function watchRefreshInterval() {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const armed: unknown[] = [];
  const cleared: unknown[] = [];
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const handle = realSet(...args);
    if (args[1] === PEER_REGION_REFRESH_MS) armed.push(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
    cleared.push(handle);
    realClear(handle);
  }) as typeof clearInterval;
  return {
    armed,
    cleared,
    [Symbol.dispose]() {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    },
  };
}

test("close disposes the refresh", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using intervals = watchRefreshInterval();
  const { runtime } = await runtimeBesideTom(t, clock, "persistent");
  assert.ok(intervals.armed.length > 0, "the refresh runs while the runtime is open");
  assert.equal(intervals.cleared.length, 0, "nothing is cleared while it is open");
  await runtime.close();
  for (const handle of intervals.armed) assert.ok(intervals.cleared.includes(handle), "closing clears every interval of that period");
});

test("temporary storage has no peers and no refresh", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  using intervals = watchRefreshInterval();
  const persistent = await runtimeBesideTom(t, clock, "persistent");
  const persistentIntervals = intervals.armed.length;
  await persistent.runtime.close();
  const { bot, runtime } = await runtimeBesideTom(t, clock, "temporary");
  try {
    assert.deepEqual(readProtectedRegions(bot), []);
    assert.equal(intervals.armed.length - persistentIntervals, persistentIntervals - 1, "the refresh is the one interval a temporary runtime lacks");
  } finally {
    await runtime.close();
  }
});

for (const rate of [20, 10, "stopped"] as const)
  test(`closing the runtime during a dragon evade resolves (${rate})`, async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "close-evade-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    // An in-memory writer: the close's incident save touches no disk, so the settle bounds only promises (test-writing T2, T3).
    const { write, calls } = memoryIncidentWriter();
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const harness = createFakeBot({
      clock,
      username: "CloseBot",
      position: new Vec3(0, 64, 0),
      server: { ticksPerSecond: rate === 10 ? 10 : 20 },
    });
    const { bot } = harness;
    bot.setMaxListeners(40);
    harness.entities.spawn({
      id: 99,
      name: "area_effect_cloud",
      position: bot.entity.position.clone(),
      metadata: { 8: 5, 10: { type: "dragon_breath" } },
    });
    let navigateCalls = 0;
    let notifyNavigation!: () => void;
    const navigating = new Promise<void>((resolve) => { notifyNavigation = resolve; });
    let notifyStopEntered!: () => void;
    const stopEntered = new Promise<void>((resolve) => { notifyStopEntered = resolve; });
    const stops: boolean[] = [];
    // The route's release outlasts the disposal chain, as live (t01524: the engagement ended 9 ms after the close).
    const navigate = ({ signal }: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        navigateCalls++;
        signal!.addEventListener("abort", () => void stopEntered.then(() => reject(signal!.reason)), { once: true });
        notifyNavigation();
      });
    let notifyClaim!: () => void;
    const claimed = new Promise<void>((resolve) => { notifyClaim = resolve; });
    let receiptsAfterClose = 0;
    let closed = false;
    const added = listenersAddedSince(bot);
    const runtime = await createMinecraftRuntime(bot, {
      incidents: { directory, write },
      botData: { storage: { kind: "temporary" }, identity: { worldId: "close-during-evade", scope: { kind: "bot", botId: "CloseBot" } } },
      createCombatController: (controllerBot, navigation, ...rest) => {
        const real = createCombatController(
          controllerBot,
          new Proxy(navigation, { get: (target, key) => (key === "navigate" ? navigate : Reflect.get(target, key)) }),
          ...rest,
        );
        return {
          ...real,
          stop: (reason) => {
            stops.push(real.activeEngagement() !== null);
            notifyStopEntered();
            return real.stop(reason);
          },
        };
      },
      onSurvivalReceipt: (receipt) => {
        if (closed) receiptsAfterClose++;
        if (receipt.source === "dragon_reflex" && receipt.kind === "claim") notifyClaim();
      },
    });
    await clock.settle(claimed, 5000);
    await clock.settle(navigating, 5000);
    if (rate === "stopped") {
      harness.server.stop();
      await clock.advance(5000);
    }
    const closing = runtime.close();
    assert.equal(runtime.close(), closing);
    await assert.doesNotReject(closing);
    assert.equal(calls.at(-1)?.trigger, "runtime_closed", "the close saved its incident through the injected writer");
    assert.deepEqual(await readdir(directory), [], "no incident file touched the disk");
    closed = true;
    assert.deepEqual(stops, [true], "the hostile reflex stopped the engagement once, with the evade live");
    // Past the dragon reflex's ceiling (`dragon.ts`, 2 400 ticks): by the world age when it moves, by its wall backstop when the server is stopped.
    await clock.advance(rate === "stopped" ? serverPacedWallMs(2_400) + 1000 : (2_400 / rate) * 1000 + 1000);
    assert.equal(receiptsAfterClose, 0, "no receipt after the close");
    assert.equal(navigateCalls, 1);
    for (const event of ["physicsTick", "end", "chat", "death"]) assert.equal(added(event), 0, event);
  });
