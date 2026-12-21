import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import mineflayer from "mineflayer";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { SqlBotData } from "../bot-data/index.js";
import { plugin as toolPlugin } from "mineflayer-tool";
import { createFakeBot, createFakeClock, type FakeBotOptions } from "../test-support/fake-bot/index.js";
import { emitFakeTags } from "../test-support/fake-bot/fake-bot-tags.js";
import { Vec3 } from "vec3";
import { placedLightsOf } from "../world/placed-lights.js";
import { serverTagsOf } from "../world/server-tags.js";
import { readSignClaims } from "../world/claim-provider.js";
import { sleepMs } from "../utils/wall-timers.js";
import { parseHostOptions } from "./config.js";
import { attachBotWatchers, kickReason, startRuntimeHost } from "./runtime-host.js";
import { readOpenSections } from "../diagnostics/freeze-watch-check.js";
import { activeFreezeViews, freezeClockMs, startFreezeWatch } from "../diagnostics/freeze-watch.js";

const source = { kind: "unavailable", reason: "Host lifecycle test" } as const;

/** Real time the tool plugin gets to load its pathfinder (it does so in a 0 ms timer of its own, `mineflayer-tool/lib/index.js` line 8). */
const PATHFINDER_LOAD_REAL_MS = 5_000;

/** The tool plugin loads the pathfinder, and so its `physicsTick` listener, in a timer: wait for the pathfinder itself, not for a guess of how long the timer takes (a loaded event loop ran it after the host's whole failed start: 0 listeners seen, 2 reds in 40 runs). */
async function pathfinderLoaded(bot: object): Promise<void> {
  const loaded = () => Reflect.get(bot, "pathfinder") != null;
  const deadline = performance.now() + PATHFINDER_LOAD_REAL_MS;
  // real wait: the tool plugin's own 0 ms real timer (the comment of PATHFINDER_LOAD_REAL_MS)
  while (!loaded() && performance.now() < deadline) await sleepMs(1);
  assert.ok(loaded(),`the tool plugin did not load the pathfinder within ${PATHFINDER_LOAD_REAL_MS} ms of real time`);
}

test("a bot's watchers include the placed-light list: a torch placed after the chunk was sent is listed", () => {
  const harness = createFakeBot({ groundY: -61, position: new Vec3(0.5, -60, 0.5) });
  attachBotWatchers(harness.bot);
  harness.world.setCell(new Vec3(4, -60, 0), "torch");
  assert.deepEqual(placedLightsOf(harness.bot).map(({ x, y, z, emit }) => [x, y, z, emit]), [[4, -60, 0, 14]]);
});

test("a bot's watchers put its listeners under sync sections: a listener reads its own section open", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "runtime-host-sections-"));
  const watch = startFreezeWatch({ dir, botName: "Test", stallMs: 60_000 });
  try {
    const { bot } = createFakeBot();
    attachBotWatchers(bot);
    let seen: string[] = [];
    function probe() {
      seen = readOpenSections(activeFreezeViews()!, freezeClockMs()).map((section) => section.name);
    }
    bot.on("physicsTick", probe);
    const index = bot.rawListeners("physicsTick").indexOf(probe);
    bot.emit("physicsTick");
    assert.deepEqual(seen, [`bot physicsTick #${index} probe`]);
  } finally {
    watch[Symbol.dispose]();
    await rm(dir, { recursive: true, force: true });
  }
});

/** The `physicsTick` listeners the tool plugin and the pathfinder it loads a tick later keep on a bot for good: a plugin cannot be unloaded, so a real bot keeps them after the host is gone. */
const TOOL_PLUGIN_PHYSICS_LISTENERS = await (async () => {
  const { bot } = createFakeBot();
  bot.loadPlugin(toolPlugin);
  await pathfinderLoaded(bot);
  return bot.listenerCount("physicsTick");
})();

test("a kick reason that is a text component is logged whole, a plain one as it is", () => {
  assert.equal(kickReason("Server closed"), "Server closed");
  assert.equal(
    kickReason({ type: "compound", value: { translate: { type: "string", value: "multiplayer.disconnect.flying" } } }),
    '{"type":"compound","value":{"translate":{"type":"string","value":"multiplayer.disconnect.flying"}}}',
  );
});

async function configuration(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "host-lifetime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { ...parseHostOptions(["--data-root", directory]), listenPort: 0 };
}

function connectedBot(t: TestContext, slots: FakeBotOptions["slots"] = {}) {
  const { bot, clock } = createFakeBot({
    clock: createFakeClock({ mode: "mocked" }),
    slots,
    // No chunk column is loaded: the frontier observes none.
    loadedColumns: [],
  });
  t.mock.method(mineflayer, "createBot", () => {
    queueMicrotask(() => {
      bot._client.emit("login", { worldState: { hashedSeed: 1n } });
      bot.emit("spawn");
    });
    return bot;
  });
  return { bot, clock };
}

/** A route answering over a real socket gets this much real time (the fake server's own echo comes in the first clock step). */
const ROUTE_ANSWER_REAL_MS = 5_000;

/** The HTTP exchange runs on real sockets and the server's echo on the fake clock: move the clock 100 ms, give the sockets a real turn, until the answer is in. */
async function answeredWhileClockMoves<T>(clock: { advance(ms: number): Promise<void> }, pending: Promise<T>): Promise<T> {
  let settled = false;
  void pending.then(() => void (settled = true), () => void (settled = true));
  const deadline = performance.now() + ROUTE_ANSWER_REAL_MS;
  while (!settled && performance.now() < deadline) {
    await clock.advance(100);
    await nextTurn();
  }
  assert.ok(settled, `the route did not answer within ${ROUTE_ANSWER_REAL_MS} ms of real time`);
  return pending;
}

function failures(error: unknown): unknown[] {
  return error instanceof SuppressedError ? [...failures(error.suppressed), ...failures(error.error)] : [error];
}

test("a plugin startup failure still quits the newly created bot", async (t) => {
  const options = await configuration(t);
  const { bot } = connectedBot(t);
  const pluginFailure = new Error("Plugin loading failed");
  // Force the real plugin-loading boundary to fail before any spawn waiter exists.
  bot.loadPlugin = () => {
    throw pluginFailure;
  };
  const quit = t.mock.method(bot, "quit");
  await assert.rejects(startRuntimeHost(source, options), (error) => error === pluginFailure);
  assert.equal(quit.mock.callCount(), 1);
  assert.equal(bot._client.listenerCount("registry_data"), 0);
});

/** A 0 ms timer set while the host starts runs this late: how a loaded event loop runs the tool plugin's pathfinder timer after the host's whole failed start. Measured 2026-11-17 (worker hf2-w7, probe not kept): with 0 ms timers held 400 ms the assert below read 0 listeners 6 of 6 times, the text of the loaded reds; held 100 ms it still passed 1 run in 3, as the test itself lasts about 150 ms. */
const LATE_ZERO_MS_TIMER_MS = 400;

test("failed HTTP binding releases the runtime and bot and retains combined cleanup failures", async (t) => {
  const options = await configuration(t);
  const { bot } = connectedBot(t);
  // The tool plugin loads its pathfinder in a 0 ms timer: holding it back makes the start fail before the pathfinder
  // (and its physicsTick listener) exists, the order a loaded event loop produces.
  const realSetTimeout = globalThis.setTimeout;
  // Assigned, not `t.mock.method` (measured in the same probe: the mocked global timer did not delay the plugin's call).
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...rest: unknown[]) =>
    realSetTimeout(callback, ms === 0 ? LATE_ZERO_MS_TIMER_MS : ms, ...rest)) as typeof setTimeout;
  t.after(() => void (globalThis.setTimeout = realSetTimeout));
  await using occupied = createServer();
  await once(occupied.listen(0, "127.0.0.1"), "listening");
  const address = occupied.address();
  assert.ok(address && typeof address === "object");
  const runtimeFailure = new Error("Runtime disposal failed");
  const quitFailure = new Error("Bot quit failed");
  const closeDatabase = SqlBotData.prototype.close;
  const releases: string[] = [];
  t.mock.method(SqlBotData.prototype, "close", function (this: SqlBotData) {
    closeDatabase.call(this);
    releases.push("database");
    throw runtimeFailure;
  });
  t.mock.method(bot, "quit", () => {
    releases.push("bot");
    assert.equal(
      EventEmitter.prototype.listenerCount.call(bot, "path_update"),
      0,
      "The highlighter releases before bot.quit.",
    );
    bot.emit("end", "Host test closed");
    throw quitFailure;
  });
  await assert.rejects(startRuntimeHost(source, { ...options, listenPort: address.port }), (error) => {
    const causes = failures(error);
    assert.ok(causes.some((cause) => cause instanceof Error && "code" in cause && cause.code === "EADDRINUSE"));
    assert.ok(causes.includes(runtimeFailure));
    assert.ok(causes.includes(quitFailure));
    return true;
  });
  assert.deepEqual(releases, ["database", "bot"]);
  await pathfinderLoaded(bot);
  assert.equal(bot.listenerCount("physicsTick"), TOOL_PLUGIN_PHYSICS_LISTENERS, "only the tool plugin's own listener is left");
  assert.equal(bot.listenerCount("error"), 0);
});

test(
  "host disposal drains MCP streams before HTTP, runtime and bot, and concurrent close shares completion",
  { timeout: 10_000 },
  async (t) => {
    const options = await configuration(t);
    const { bot } = connectedBot(t);
    const signals = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    await using host = await startRuntimeHost(source, options);
    await pathfinderLoaded(bot);
    assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], signals);
    const address = host.server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}`;
    const initialize = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "lifetime-test", version: "1" },
        },
      }),
    });
    assert.equal(initialize.status, 200);
    await initialize.text();
    const sessionId = initialize.headers.get("mcp-session-id");
    assert.ok(sessionId);
    const stream = await fetch(`${url}/mcp`, {
      headers: { accept: "text/event-stream", "mcp-session-id": sessionId },
    });
    assert.equal(stream.status, 200);
    const streamClosed = stream.text();
    const closeDatabase = SqlBotData.prototype.close;
    const releases: string[] = [];
    t.mock.method(SqlBotData.prototype, "close", function (this: SqlBotData) {
      assert.equal(host.server.listening, false);
      closeDatabase.call(this);
      releases.push("database");
    });
    t.mock.method(bot, "quit", () => {
      releases.push("bot");
      assert.equal(bot.listenerCount("physicsTick"), TOOL_PLUGIN_PHYSICS_LISTENERS, "only the tool plugin's own listener is left");
      bot.emit("end", "Host test closed");
    });
    bot.emit("end", "Connection lost during test");
    assert.equal((await fetch(`${url}/health`)).status, 503);
    assert.equal(host.server.listening, true, "Disconnect keeps HTTP available to report failures.");
    const closed = host.close();
    assert.equal(host.close(), closed);
    await closed;
    await streamClosed;
    assert.deepEqual(releases, ["database", "bot"]);
  },
);

test("the host listens for the server's tags packet on the bot it creates", async (t) => {
  const options = await configuration(t);
  const { bot } = connectedBot(t);
  await using _host = await startRuntimeHost(source, options);
  assert.equal(serverTagsOf(bot), null);
  // A real server never sends an empty packet: one group with one measured tag (`fake-bot-tags.ts`).
  emitFakeTags(bot, [{ tagType: "minecraft:item", tags: [{ tagName: "minecraft:swords", entries: [bot.registry.itemsByName.diamond_sword!.id] }] }]);
  assert.notEqual(serverTagsOf(bot), null);
});

test("sign flags reach the runtime: a host with --claim-radius 2 claims a 5-wide area around a sign by a lone door", async (t) => {
  const options = { ...(await configuration(t)), signs: parseHostOptions(["--claim-radius", "2"]).signs };
  const half = (value: string) => ({ name: "oak_door", properties: { facing: "north", half: value, open: false, hinge: "left", powered: false } });
  const { bot, world, clock } = createFakeBot({ position: new Vec3(5, 1, -5), groundY: 0, cells: { "0,1,0": half("lower"), "0,2,0": half("upper"), "1,1,-1": "oak_sign" } });
  const sign = bot.blockAt(new Vec3(1, 1, -1))!;
  sign.setSignText("Tom\n\n\n", "\n\n\n");
  world.setCell(new Vec3(1, 1, -1), { name: "oak_sign", properties: {}, entity: sign.entity! });
  t.mock.method(mineflayer, "createBot", () => {
    queueMicrotask(() => {
      bot._client.emit("login", { worldState: { hashedSeed: 1n } });
      bot.emit("spawn");
    });
    return bot;
  });
  await using _host = await startRuntimeHost(source, options);
  await clock.advance(50);
  const claim = readSignClaims(bot)?.others("overworld")[0];
  assert.deepEqual([claim?.min, claim?.max], [{ x: -1, y: -1, z: -3 }, { x: 3, y: 3, z: 1 }]);
});

test("health publishes the bot's own slots and the calls an observer cannot otherwise see", async (t) => {
  const options = await configuration(t);
  connectedBot(t, { 36: { name: "cobblestone", count: 12 }, 5: { name: "iron_helmet", count: 1 } });
  await using host = await startRuntimeHost(source, options);
  const address = host.server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;

  const health = await (await fetch(`${url}/health`)).json();
  // A Minecraft client is sent only another player's six equipment slots, so
  // the worn helmet and the carried stack can come only from this endpoint.
  assert.deepEqual(health.minecraft.inventory, [
    // A worn stack is a prismarine Item, as the real window holds: its maximum is the 1.21.4 data's
    // (`prismarine-item` index.js:41, 50-51) and a new helmet has used none. No contract check covers armour yet.
    { slot: 5, location: "head", name: "iron_helmet", count: 1, held: false, durability: { remaining: 165, maximum: 165 }, families: ["helmet"] },
    { slot: 36, location: "hotbar", name: "cobblestone", count: 12, held: true, durability: null, families: [] },
  ]);
  assert.deepEqual(health.minecraft.recentCalls, []);
});

test("a host hands out a fresh MCP server per link session that answers a tool call, and keeps its link counters", async (t) => {
  const options = await configuration(t);
  connectedBot(t);
  await using host = await startRuntimeHost(source, options);
  assert.deepEqual(host.links, { open: 0, pushed: 0 });
  const first = host.createMcpSession();
  const second = host.createMcpSession();
  assert.notEqual(first, second);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await first.connect(serverSide);
  const client = new Client({ name: "link-session-test", version: "1.0.0" });
  await client.connect(clientSide);
  // Not `listTools`: the 43 tools' 3.5 MB list takes 7.4 s of this thread (measured 2026-11-19, WSL, load 3 on 8 CPUs).
  const status = await client.callTool({ name: "view_status", arguments: { rationale: "A link session answers a call" } });
  assert.notEqual(status.isError, true);
  assert.match(JSON.stringify(status.content), /TestBot|position/iu);
  await client.close();
});

test("a host with --chat-command-prefix serves the command lines it heard and whispers through send_message; one without has no such routes", async (t) => {
  const withPrefix = { ...(await configuration(t)), chatCommandPrefix: "!" };
  const { bot, clock } = connectedBot(t);
  await using host = await startRuntimeHost(source, withPrefix);
  const address = host.server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const control = { "x-mine-ai-control": "1" };
  host.server.keepAliveTimeout = 0;
  using _timers = clock.install();

  bot.emit("chat", "Tom", "!bots", null, {} as never, null);
  const heard = await (await fetch(`${url}/chat-commands?after=0`, { headers: control })).json();
  assert.deepEqual(heard.commands.map(({ username, channel, message }: Record<string, string>) => [username, channel, message]), [["Tom", "chat", "!bots"]]);

  // Nobody named Tom is online: send_message's own refusal comes back as the route's error, so the whisper went through it.
  const whisper = await fetch(`${url}/chat-commands/whisper`, {
    method: "POST",
    headers: { ...control, "content-type": "application/json" },
    body: JSON.stringify({ to: "Tom", message: "hi" }),
  });
  assert.equal(whisper.status, 502);
  assert.match((await whisper.json()).error, /PLAYER_NOT_ONLINE/u);

  // Tom is online: the fake bot's own whisper answers as the 1.21.4 server does (`fake-bot-chat.ts`, contract check
  // `whisper-echo`), a server tick after the command, so the clock is moved on until the route answers.
  bot.players.Tom = { username: "Tom" } as never;
  const delivered = fetch(`${url}/chat-commands/whisper`, {
    method: "POST",
    headers: { ...control, "content-type": "application/json" },
    body: JSON.stringify({ to: "tom", message: "Brea is playing." }),
  });
  const answer = await answeredWhileClockMoves(clock, delivered);
  assert.deepEqual([answer.status, await answer.json()], [200, { ok: true }]);
  assert.equal(clock.pendingGlobalTimers(), 0);
  t.mock.method(bot, "on", () => { throw new Error("observer failed"); });
  const failed = await answeredWhileClockMoves(clock, fetch(`${url}/chat-commands/whisper`, {
    method: "POST",
    headers: { ...control, "content-type": "application/json" },
    body: JSON.stringify({ to: "Tom", message: "hi" }),
  }));
  assert.equal(failed.status, 500);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a host without --chat-command-prefix answers 404 on the command routes", async (t) => {
  const options = await configuration(t);
  connectedBot(t);
  await using host = await startRuntimeHost(source, options);
  const address = host.server.address();
  assert.ok(address && typeof address === "object");

  const answer = await fetch(`http://127.0.0.1:${address.port}/chat-commands`, { headers: { "x-mine-ai-control": "1" } });
  assert.equal(answer.status, 404);
});
