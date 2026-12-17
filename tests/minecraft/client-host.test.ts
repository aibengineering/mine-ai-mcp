import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getEventListeners } from "node:events";
import * as mineLabs from "mine-labs";
import { parseClientEvent, type ClientCompletion } from "mine-labs/client";
import { CLIENT_BOOTED_MESSAGE } from "./client-boot-marker.ts";
import { createFakeBot, createFakeClock, listenerCounts } from "../../src/test-support/fake-bot/index.ts";
import { arenaFrame, ZERO_ARENA } from "./arena/frame.ts";
import type { NodeClientSession } from "mine-labs/client";
import { columnRevision } from "../../src/world/column-changes.ts";
import { observeResidualTerminal } from "./drivers/residual-terminal.ts";
import { createTerminalEvidence } from "../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { Vec3 } from "vec3";
import { runWithRuntime } from "./client-host.ts";
import { run as arrowDriver } from "./drivers/arrow-reservation.ts";
import { useContainerResultSchema } from "../../src/actions/use-container/contract.ts";
import type { ScenarioRun } from "./scenario.ts";
import { DatabaseSync } from "node:sqlite";
import { BlockHighlighter } from "@aibengineering/minecraft-block-highlighter";
import { runObservedScenario, scenarioFailureDetail } from "./scenario-transport.ts";
import { createMinecraftRuntime, loadBotPlugins, type MinecraftRuntime } from "@aibengineering/mine-ai-mcp";
import { createMovements } from "../../src/navigation/index.ts";

/**
 * The real client host, booted ahead of its trial and handed over (Mine Labs' `clientProvider`), or started the old way.
 * No Minecraft server runs: the host fails or stops before it needs one, or logs the refused connection.
 */
const CLIENT_HOST = join(import.meta.dirname, "client-host.ts");
const MARKER_DRIVER = (marker: string) => `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "loaded");
export async function run() { return { status: "succeeded" }; }
`;

let directory: string;
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), "client-host-test-"));
});
test.after(async () => {
  await rm(directory, { recursive: true, force: true });
});

function clientSpec(driver: string, env: Record<string, string> = {}) {
  return mineLabs.scenarioSchema.parse({
    name: "client-host-fixture",
    client: { command: process.execPath, args: [CLIENT_HOST, driver], env },
    players: [{ name: "Walker" }],
    goal: { kind: "completion", who: "Walker" },
  });
}

/** Launch the host on `driver`: `spawnEnv` at spawn, `launchEnv` as the scenario's client.env at the launch (init.env when ahead). */
function launch(driver: string, options: { ahead: boolean; artifacts?: string; spawnEnv?: Record<string, string>; launchEnv?: Record<string, string> }) {
  const logs: string[] = [];
  const completions: ClientCompletion[] = [];
  const { client } = clientSpec(driver, options.spawnEnv);
  const ahead = options.ahead ? mineLabs.spawnClientAhead(client) : undefined;
  const { client: launchClient, ...definition } = clientSpec(driver, options.launchEnv);
  const process_ = mineLabs.launchScenarioClient({
    client: launchClient, scenario: definition, host: "127.0.0.1", port: 1, username: "Walker", version: "1.21.4", artifactsDirectory: options.artifacts ?? join(directory, "artifacts"),
    clientProvider: ahead && (() => ahead), log: (message) => logs.push(message), onChat: () => {}, onCompletion: (completion) => completions.push(completion),
  });
  process_.ready.catch(() => undefined);
  return { client: process_, ahead, logs, completions };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function writeDriver(name: string, source: string): Promise<string> {
  const file = join(directory, name);
  await writeFile(file, source);
  return file;
}

test("a driver import that fails reaches the trial as a failed completion once init arrives, booted ahead or not", { timeout: 60_000 }, async () => {
  const driver = await writeDriver("broken-driver.ts", `import "./does-not-exist.ts";\nexport async function run() { return { status: "succeeded" }; }\n`);
  for (const ahead of [false, true]) {
    const root = join(directory, `broken-import-${ahead}`), artifacts = join(root, "artifacts"); mkdirSync(artifacts, { recursive: true });
    const { client, completions } = launch(driver, { ahead, artifacts, spawnEnv: { MINE_AI_RAISED_STEP_TERMINAL: "1" }, launchEnv: { MINE_AI_RAISED_STEP_TERMINAL: "1" } });
    await until(() => completions.length > 0, `the completion (ahead ${ahead})`);
    assert.equal(completions[0]!.status, "failed");
    assert.match(completions[0]!.detail ?? "", /does-not-exist/u, `ahead ${ahead}`);
    const rejection = JSON.parse(readFileSync(join(artifacts, "trial-terminal-rejected.json"), "utf8"));
    assert.match(rejection.error, /does-not-exist/u); assert.equal(rejection.runDir, root); assert.equal(rejection.scenario, "client-host-fixture");
    await client.stop("test complete");
  }
});

test("a lane value in init.env wins over the one the host was spawned with, and the spawn value still serves a client without init.env", { timeout: 60_000 }, async () => {
  const driver = await writeDriver("arena-driver.ts", MARKER_DRIVER(join(directory, "arena-driver-loaded")));
  const lane = JSON.stringify({ x: 3, z: 4 });

  // Booted with a bad value, handed the lane's value in init.env: the host gets past the arena and reaches the absent server and fails there.
  const good = launch(driver, { ahead: true, spawnEnv: { MINE_AI_ARENA: "not json" }, launchEnv: { MINE_AI_ARENA: lane } });
  await until(() => good.completions.length > 0, "the refused connection");
  assert.match(good.completions[0]!.detail ?? "", /ECONNREFUSED/u, "the failure is the missing server, not the arena");
  await good.client.stop("test complete");

  // The old way: the env is the process's own, init has no env, and a bad value still fails the client as it always did.
  const old = launch(driver, { ahead: false, spawnEnv: { MINE_AI_ARENA: "not json" }, launchEnv: { MINE_AI_ARENA: "not json" } });
  await until(() => old.completions.length > 0, "the arena failure of the old path");
  assert.match(old.completions[0]!.detail ?? "", /JSON|Unexpected|parse/iu);
  await old.client.stop("test complete");
});

// limit: 4.92 s for the original whole file; real child startup gets 60 s to detect a hung child under load.
test("a host booted ahead loads its driver, says so once, and still waits for init", { timeout: 60_000 }, async () => {
  const marker = join(directory, "booted-driver-loaded");
  const driver = await writeDriver("booted-driver.ts", MARKER_DRIVER(marker));
  const ahead = mineLabs.spawnClientAhead(clientSpec(driver).client);
  try {
    await until(() => ahead.recentOutput().some(({ line }) => line.includes(CLIENT_BOOTED_MESSAGE)), "the booted line");
    assert.equal(existsSync(marker), true, "the driver is loaded before the boot signal and before init");
    assert.equal(ahead.child.exitCode, null, "the host waits for init after it said it booted");
    const lines = ahead.recentOutput().filter(({ line }) => line.includes(CLIENT_BOOTED_MESSAGE));
    assert.equal(lines.length, 1);
    assert.deepEqual(parseClientEvent(lines[0]!.line), { type: "log", message: CLIENT_BOOTED_MESSAGE }, "a log event the protocol accepts: Mine Labs logs it and goes on");
  } finally {
    ahead.child.kill();
  }
});

test("driver loader preserves the optional runtime hook and old drivers", async () => {
  const { loadDriver } = await import("./client-host.ts");
  const old = await loadDriver("tests/minecraft/drivers/single-action.ts");
  assert.equal(typeof old.run, "function");
  assert.equal(old.scenarioRuntimeOptions, undefined);
  const driver = await loadDriver("tests/minecraft/risk-curve/driver.ts");
  assert.equal(typeof driver.scenarioRuntimeOptions, "function");
});

test("runtime is disposed on driver failure and abort", async () => {
  for (const exit of ["failure", "abort"] as const) {
  const { runWithRuntime } = await import("./client-host.ts");
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock });
  bot.setMaxListeners(40);
  columnRevision(bot);
  const before = listenerCounts(bot);
  const inventoryBefore = listenerCounts(bot.inventory);
  const clientBefore = listenerCounts(bot._client);
  const timersBefore = clock.pendingGlobalTimers();
  const controller = new AbortController();
  const { client: _client, ...scenario } = clientSpec("unused");
  const session: NodeClientSession = {
    host: "127.0.0.1", port: 1, username: "Walker", version: "1.21.4", scenario,
    env: {}, arranged: Promise.resolve(), start: Promise.resolve(), signal: controller.signal,
    ready() {}, prepared() {}, log() {}, progress() {}, chat() {}, finish() {},
  };
  const run = async () => {
    if (exit === "abort") controller.abort(new Error("cancelled"));
    throw new Error("driver failure");
  };
  if (exit === "abort") await assert.rejects(runWithRuntime({ run }, bot, session, arenaFrame(ZERO_ARENA)), /cancelled/);
  else assert.equal((await runWithRuntime({ run }, bot, session, arenaFrame(ZERO_ARENA))).status, "failed");
  assert.deepEqual(listenerCounts(bot), { ...before, windowOpen: (before.windowOpen ?? 0) + 1 });
  assert.deepEqual(listenerCounts(bot.inventory), inventoryBefore);
  assert.deepEqual(listenerCounts(bot._client), clientBefore);
  assert.equal(clock.pendingGlobalTimers(), timersBefore);
  await clock.advance(60_000);
  assert.equal(clock.pendingGlobalTimers(), timersBefore);
  }
});

test("timed driver failure rejects only without a usable participant at both rates", async () => {
  const { runWithRuntime } = await import("./client-host.ts");
  for (const rate of [20, 10]) for (const state of ["absent", "live", "returned", "publication", "accepted", "malformed", "foreign", "probe-publication"] as const) {
    const root = await mkdtemp("/dev/shm/timed-host-"), artifacts = join(root, "artifacts"); mkdirSync(artifacts);
    const clock = createFakeClock({ mode: "mocked" }), h = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    h.bot.setMaxListeners(40);
    const abort = new AbortController(), { client: _client, ...scenario } = clientSpec("unused");
    const session: NodeClientSession = { host: "localhost", port: 1, version: "1.21.4", username: "Walker", scenario,
      env: { MINE_AI_RAISED_STEP_TERMINAL: "1", MINE_LABS_ARTIFACTS_DIR: artifacts }, signal: abort.signal,
      start: Promise.resolve(), arranged: Promise.resolve(), ready() {}, prepared() {}, log() {}, progress() {}, chat() {}, finish() {} };
    const producer = createTerminalEvidence({ scenario: mineLabs.scenarioSchema.parse({ ...scenario, client: { command: "unused", env: session.env } }),
      runDir: root, signal: abort.signal })!; producer.measurementStarted = true;
    const consumer = ["live", "accepted"].includes(state) ? observeResidualTerminal({ artifacts, scenario: scenario.name!, signal: abort.signal,
      seal: () => ({ digest: "a".repeat(64), lastAdmissibleFrame: 0, lastAdmissiblePacket: 0, lastAdmissibleEpoch: 0 }), flush() {}, fail() {} }) : undefined;
    const native = { scenario: scenario.name!, outcome: "fail" as const, elapsedMs: 0, goal: { state: "failed" as const, detail: "product failed" }, goalText: "completion" };
    try {
      if (state === "publication" || state === "probe-publication") mkdirSync(join(artifacts, "trial-terminal-rejected.json"));
      if (["malformed", "foreign", "probe-publication"].includes(state)) writeFileSync(join(artifacts, "trial-terminal-participant.json"), state === "foreign" ? JSON.stringify({ version: 1, runDir: "/foreign", scenario: scenario.name }) : "{");
      if (state === "accepted") { await producer.cutoff(native); await consumer!.acknowledged; consumer!.close(); }
      let answer: ClientCompletion;
      { using _timers = clock.install(); answer = await runWithRuntime({ run: async () => {
        if (state === "returned") return { status: "failed", detail: "returned failure" };
        throw new Error("original timed failure");
      } }, h.bot, session, arenaFrame(ZERO_ARENA)); }
      assert.equal(answer.status, "failed");
      if (state === "returned") assert.equal(existsSync(join(artifacts, "trial-terminal-rejected.json")), false);
      else if (state === "publication" || state === "probe-publication") {
        assert.match(answer.detail!, /original timed failure.*publication failed/u);
        if (state === "probe-publication") assert.match(answer.detail!, /ownership probe failed.*JSON.*publication failed/iu);
      }
      else {
        if (state !== "accepted") await producer.cutoff(native);
        if (["absent", "malformed", "foreign"].includes(state)) {
          await assert.rejects(producer.finalize(native), /original timed failure/u);
          assert.match(JSON.parse(readFileSync(join(artifacts, "trial-terminal-rejected.json"), "utf8")).error, /original timed failure/u);
          if (state !== "absent") assert.match(answer.detail!, /ownership probe failed/u);
        } else { await consumer!.acknowledged; await producer.finalize(native); assert.equal(existsSync(join(artifacts, "trial-terminal-rejected.json")), false); }
      }
      assert.equal(abort.signal.aborted, false);
    } finally { consumer?.close(); abort.abort(); h.server.stop(); await rm(root, { recursive: true, force: true }); }
  }
});

/** Real runtime and shared fake: only the connection's end is injected (runtime/death-mid-action-items.test.ts). */
function transportRig(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, position: new Vec3(0.5, 64, 0.5), simulatePhysics: true,
    cells: { "1,64,1": "chest" }, containers: { "1,64,1": {} },
    slots: { 9: { name: "cobblestone", count: 10 }, 36: { name: "bow" } } });
  h.bot.setMaxListeners(40);
  const controller = new AbortController(), logs: string[] = [], events: string[] = [], completions: ClientCompletion[] = [];
  const { client: _client, ...definition } = clientSpec("unused");
  const session: NodeClientSession = { host: "localhost", port: 1, version: "1.21.4", username: "Walker",
    scenario: { ...definition, params: { action: "view_status", input: {} } }, env: {}, signal: controller.signal,
    arranged: Promise.resolve(), start: Promise.resolve(), ready() {}, prepared() {}, progress() {}, chat() {}, finish: completion => completions.push(completion),
    log: message => logs.push(message), transportFailure: reason => events.push(reason) };
  return { ...h, clock, controller, logs, events, completions, session };
}

/** Install the real lazy plugins before distinguishing their listeners from the host's. */
async function transportBaseline(f: ReturnType<typeof transportRig>) {
  loadBotPlugins(f.bot); createMovements(f.bot); columnRevision(f.bot);
  const window = await f.clock.settle(f.bot.openContainer(f.bot.blockAt(new Vec3(1, 64, 1))!), 1_000);
  const closed = Promise.withResolvers<void>(), stop = f.server.onPacket("close_window", () => closed.resolve());
  try { window.close(); await f.clock.settle(closed.promise, 1_000); }
  finally { stop(); }
  const windows = { opened: 0 }, opened = () => { windows.opened++; };
  f.bot.on("windowOpen", opened);
  const emitters: { eventNames(): (string | symbol)[]; rawListeners(event: string | symbol): Function[] }[] = [f.bot, f.bot.inventory, f.bot._client];
  return {
    emitters: emitters.map(emitter => ({ emitter,
      events: new Map(emitter.eventNames().map(event => [event, emitter.rawListeners(event)])) })),
    abort: getEventListeners(f.session.signal, "abort"), timers: f.clock.pendingGlobalTimers(),
    windows, stop: () => f.bot.off("windowOpen", opened),
  };
}

/** Check local disposal before fixture abort, then prove no callbacks or actions restart after old deadlines. */
async function assertTransportClean(f: ReturnType<typeof transportRig>, baseline: Awaited<ReturnType<typeof transportBaseline>>) {
  baseline.stop();
  for (const { emitter, events } of baseline.emitters) for (const event of emitter.eventNames()) {
    const added = emitter.rawListeners(event).filter(listener => !events.get(event)?.some(original => original === listener));
    // scenarioContextOf's pre-existing windowOpen observer lasts with the bot (client-host.test.ts's original disposal test).
    assert.equal(added.length, emitter === f.bot && event === "windowOpen" ? 1 : 0, String(event));
  }
  assert.deepEqual(getEventListeners(f.session.signal, "abort"), baseline.abort);
  // Mineflayer's _syncWindow uses onceWithCleanup(timeout: 20000), whose already-settled sleep is not cleared.
  assert.ok(f.clock.pendingGlobalTimers() <= baseline.timers + baseline.windows.opened);
  f.server.stop();
  const settled = { events: [...f.events], logs: [...f.logs], completions: [...f.completions] };
  await f.clock.advance(120_000);
  assert.equal(f.clock.pendingGlobalTimers(), 0);
  assert.deepEqual({ events: f.events, logs: f.logs, completions: f.completions }, settled);
}

for (const rate of [20, 10]) {
  test(`host keeps first and between-call disconnects ahead of the real arrow schema at ${rate} tps`, async () => {
    for (const phase of ["first", "between", "caught"] as const) {
      const f = transportRig(rate);
      using _timers = f.clock.install();
      const baseline = await transportBaseline(f);
      const run: ScenarioRun = async context => {
        if (phase === "between") await context.call("view_status", {});
        f.bot.emit("end", "host test connection lost");
        f.bot.emit("end", "second reason must not replace the first");
        try { return await arrowDriver(context); }
        catch (error) { if (phase !== "caught") throw error; return { status: "succeeded", detail: "driver swallowed guard" }; }
      };
      try {
        const answer = await f.clock.settle(runWithRuntime({ run }, f.bot, f.session, arenaFrame(ZERO_ARENA)), 60_000);
        assert.equal(answer.status, "failed");
        assert.match(answer.detail!, /Minecraft connection ended: host test connection lost/u);
        assert.doesNotMatch(answer.detail!, /ZodError|expected object|second reason/u);
        assert.deepEqual(f.events, ["Minecraft connection ended: host test connection lost"]);
        assert.equal(f.logs.filter(line => line.startsWith("view_status {")).length, phase === "between" ? 1 : 0);
        await assertTransportClean(f, baseline);
      } finally { f.controller.abort(); f.server.stop(); }
    }
  });

  test(`host records in-flight container output but never delivers it to a schema at ${rate} tps`, async () => {
    const f = transportRig(rate);
    using _timers = f.clock.install();
    const baseline = await transportBaseline(f);
    let clicks = 0, delivered = false;
    const root = await mkdtemp("/dev/shm/in-flight-host-");
    const oldEvidence = process.env.MINE_AI_SCENARIO_EVIDENCE, oldArtifacts = process.env.MINE_LABS_ARTIFACTS_DIR;
    process.env.MINE_AI_SCENARIO_EVIDENCE = "1";
    process.env.MINE_LABS_ARTIFACTS_DIR = root;
    f.windows.onClickReceived(() => { if (++clicks === 1) f.bot.emit("end", "container connection lost"); });
    const run: ScenarioRun = async context => {
      const output = await context.call("use_container", { operation: "deposit", x: 1, y: 64, z: 1,
        items: [{ item_name: "cobblestone", count: 3 }] });
      delivered = true;
      useContainerResultSchema.parse(output.result);
      await context.call("view_status", {});
      return { status: "succeeded" };
    };
    try {
      const answer = await f.clock.settle(runWithRuntime({ run }, f.bot, f.session, arenaFrame(ZERO_ARENA)), 60_000);
      assert.ok(clicks >= 1, "the real action reached the server seam (cursor rescue may also click)");
      assert.equal(delivered, false, "post-call guard prevents the unguarded sibling parse");
      assert.equal(answer.status, "failed");
      assert.match(answer.detail!, /Minecraft connection ended: container connection lost.*use_container/u);
      assert.equal(f.logs.filter(line => /^use_container \w+ in/u.test(line)).length, 1);
      const file = readdirSync(root, { recursive: true }).find(file => String(file).endsWith("bot-data.sqlite"));
      assert.ok(file, "the actual runtime persisted its evidence");
      using db = new DatabaseSync(join(root, String(file)), { readOnly: true });
      const responses = db.prepare("SELECT response_json FROM action_responses").all() as { response_json: string }[];
      assert.equal(responses.length, 1);
      assert.match(responses[0]!.response_json, /use_container.*container connection lost/u);
      assert.equal(f.logs.some(line => line.startsWith("view_status {")), false);
      assert.deepEqual(f.events, ["Minecraft connection ended: container connection lost"]);
      await assertTransportClean(f, baseline); assert.equal(delivered, false);
    } finally {
      if (oldEvidence === undefined) delete process.env.MINE_AI_SCENARIO_EVIDENCE; else process.env.MINE_AI_SCENARIO_EVIDENCE = oldEvidence;
      if (oldArtifacts === undefined) delete process.env.MINE_LABS_ARTIFACTS_DIR; else process.env.MINE_LABS_ARTIFACTS_DIR = oldArtifacts;
      f.controller.abort(); f.server.stop(); await rm(root, { recursive: true, force: true });
    }
  });

  test(`host preserves ordinary refusal/cancellation and operator abort at ${rate} tps`, async () => {
    for (const exit of ["refusal", "request-cancel", "operator-abort"] as const) {
      const f = transportRig(rate);
      using _timers = f.clock.install();
      const baseline = await transportBaseline(f);
      const run: ScenarioRun = async context => {
        const request = new AbortController();
        if (exit === "request-cancel") f.windows.onClickReceived(() => request.abort(new Error("request cancelled")));
        if (exit === "operator-abort") f.windows.onClickReceived(() => f.controller.abort(new Error("operator cancelled")));
        const output = await context.call("use_container", { operation: "deposit", x: exit === "refusal" ? 5 : 1, y: 64, z: 1,
          items: [{ item_name: "cobblestone", count: 3 }] }, { signal: request.signal });
        assert.equal(output.result.status, exit === "refusal" ? "failed" : "cancelled");
        assert.equal((await context.call("view_status", {})).result.status, "succeeded", "the next action remains usable");
        return { status: "succeeded" };
      };
      try {
        const pending = runWithRuntime({ run }, f.bot, f.session, arenaFrame(ZERO_ARENA));
        if (exit === "operator-abort") await assert.rejects(f.clock.settle(pending, 60_000), /operator cancelled/u);
        else { const answer = await f.clock.settle(pending, 60_000); assert.equal(answer.status, "succeeded", JSON.stringify(answer)); }
        assert.deepEqual(f.events, []);
        await assertTransportClean(f, baseline);
      } finally { f.controller.abort(); f.server.stop(); }
    }
  });

  test(`runtime and overlay disposal faults keep transport evidence at ${rate} tps`, async t => {
    for (const ended of [true, false]) for (const aborted of [true, false]) for (const owner of [true, false]) {
      const f = transportRig(rate);
      using _timers = f.clock.install();
      const probe = await createMinecraftRuntime(f.bot, { botData: { storage: { kind: "temporary" }, identity: { worldId: "probe", scope: { kind: "bot", botId: "Actor" } } } });
      const prototype = Object.getPrototypeOf(probe) as MinecraftRuntime, dispose = prototype[Symbol.asyncDispose];
      await probe.close();
      const baseline = await transportBaseline(f);
      let runtimeFaults = 0, overlayStops = 0, closes = 0;
      const remover = t.mock.method(prototype, Symbol.asyncDispose, async function(this: MinecraftRuntime) {
        await dispose.call(this); runtimeFaults++; throw new Error("runtime disposer failed");
      });
      // Exercise the real overlay lifetime without opening a network listener.
      const start = t.mock.method(BlockHighlighter.prototype, "startServer", async () => undefined);
      const stop = t.mock.method(BlockHighlighter.prototype, "stopServer", async () => { overlayStops++; throw new Error("overlay disposer failed"); });
      f.session.scenario = { ...f.session.scenario, spectator: { mods: [], systemProperties: { "blockhighlighter.serverPortOffset": "1" } } };
      try {
        const driver = { run: async () => {
          if (ended) f.bot.emit("end", "disposal connection lost");
          if (aborted) { f.controller.abort(new Error("operator cancelled")); f.session.signal.throwIfAborted(); }
          return { status: "succeeded" as const };
        } };
        const pending = owner ? runObservedScenario(f.bot, f.session,
          transport => runWithRuntime(driver, f.bot, f.session, arenaFrame(ZERO_ARENA), transport),
          () => { closes++; f.bot.emit("end", "deliberate close"); }) : runWithRuntime(driver, f.bot, f.session, arenaFrame(ZERO_ARENA));
        let detail = "";
        if (owner && aborted) { await f.clock.settle<ClientCompletion | void>(pending, 60_000); detail = f.logs.join("; "); }
        else await assert.rejects(f.clock.settle<ClientCompletion | void>(pending, 60_000), error => { detail = scenarioFailureDetail(error); return true; });
        if (aborted) detail += `; ${f.logs.join("; ")}`;
        for (const text of ["runtime disposer failed", "overlay disposer failed"]) assert.ok(detail.includes(text), detail);
        if (ended) assert.ok(detail.includes("Minecraft connection ended: disposal connection lost"), detail);
        if (aborted) {
          assert.match(String(f.session.signal.reason), /operator cancelled/u);
          if (!owner) assert.ok(detail.includes("operator cancelled"), detail);
        }
        assert.deepEqual(f.events, ended ? ["Minecraft connection ended: disposal connection lost"] : []);
        assert.equal(f.completions.length, 0); assert.equal(closes, owner ? 1 : 0);
        await assertTransportClean(f, baseline);
        assert.equal(overlayStops, 1); assert.equal(runtimeFaults, 1); assert.equal(closes, owner ? 1 : 0);
      } finally { remover.mock.restore(); start.mock.restore(); stop.mock.restore(); f.controller.abort(); f.server.stop(); }
    }
  });
}
