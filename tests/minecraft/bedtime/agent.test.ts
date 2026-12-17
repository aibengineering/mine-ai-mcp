// The bedtime scene adapter connects the real Agent through the real MCP runtime.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { getEventListeners } from "node:events";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createFakeBot, createFakeClock, listenerCounts } from "../../../src/test-support/fake-bot/index.ts";
import { reaches } from "../../../brain/src/agent/situation-fixtures.test.ts";
import { newWork } from "../../../brain/src/agent/work.ts";
import { columnRevision } from "../../../src/world/column-changes.ts";
import type { Bot } from "mineflayer";
import { createBedtimeAgent } from "./agent.ts";
import { useBucketInputSchema } from "../../../src/actions/use-bucket/contract.ts";
function artifacts(t: TestContext): string {
  const directory = mkdtempSync("/dev/shm/bedtime-agent-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function audit(bot: Bot) {
  columnRevision(bot);
  const beforeBot = listenerCounts(bot), beforeClient = listenerCounts(bot._client);
  return () => { assert.deepEqual(listenerCounts(bot), beforeBot); assert.deepEqual(listenerCounts(bot._client), beforeClient); };
}
for (const mode of ["held", "timeout", "complete"] as const) test(`closes after ${mode} planner work`, async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock, username: "Bedtime" }); bot.setMaxListeners(40);
  const checkListeners = audit(bot), controller = new AbortController();
  const timers = clock.pendingGlobalTimers();
  const quit = t.mock.method(bot, "quit", bot.quit.bind(bot));
  const scene = await createBedtimeAgent(bot, artifacts(t), controller.signal, { goal: "live well" });
  const runtimeClose = t.mock.method(scene.minecraft, "close", scene.minecraft.close.bind(scene.minecraft));
  const clientClose = t.mock.method(Client.prototype, "close", Client.prototype.close);
  const serverClose = t.mock.method(McpServer.prototype, "close", McpServer.prototype.close);
  if (mode !== "complete") scene.hold("planner");
  scene.planner.reply({ objective: "rest" }); scene.action.reply({ done: "rested" });
  const running = scene.start();
  try {
    await reaches(clock, () => scene.planner.requests.length > 0);
    if (mode === "complete") await reaches(clock, () => scene.events.some(e => e.kind === "objective" && e.event === "finished"));
    if (mode === "timeout") { setTimeout(() => controller.abort(), 100); await clock.advance(100); assert.ok(controller.signal.aborted); }
  } finally {
    await scene.close();
  }
  await running;
  checkListeners(); assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const calls = scene.calls.length;
  await clock.advance(30_000);
  checkListeners(); assert.equal(scene.calls.length, calls); assert.equal(quit.mock.callCount(), 1);
  assert.ok(clock.pendingGlobalTimers() <= timers);
  assert.equal(runtimeClose.mock.callCount(), 1); assert.equal(clientClose.mock.callCount(), 1); assert.equal(serverClose.mock.callCount(), 1);
});
test("the shared column cache does not grow on a second runtime for the same bot", async (t) => {
  const { bot } = createFakeBot({ username: "Bedtime" }); bot.setMaxListeners(40);
  const beforeBot = listenerCounts(bot), beforeClient = listenerCounts(bot._client);
  const directory = artifacts(t), first = await createBedtimeAgent(bot, directory);
  assert.equal((await first.runtime.status()).health, bot.health);
  assert.deepEqual(await first.runtime.toolEnum("use_bucket", "liquid"), useBucketInputSchema.shape.liquid.unwrap().options);
  await first.close();
  const afterBot = listenerCounts(bot), afterClient = listenerCounts(bot._client);
  // Column revisions last for the bot; player-events releases respawn knowledge at runtime close (2026-12-03).
  for (const [event, count] of Object.entries(beforeBot)) assert.ok((afterBot[event] ?? 0) >= count, event);
  for (const [event, count] of Object.entries(beforeClient)) assert.ok((afterClient[event] ?? 0) >= count, event);
  const second = await createBedtimeAgent(bot, directory);
  await second.runtime.status(); await second.close();
  assert.deepEqual(listenerCounts(bot), afterBot); assert.deepEqual(listenerCounts(bot._client), afterClient);
});
const setupFailures = [
  { name: "partial protocol setup failure still disposes the runtime", quitFails: false, rejection: /protocol setup failed/ },
  { name: "partial setup preserves its primary error together with cleanup failure", quitFails: true, rejection: (error: unknown) =>
    error instanceof AggregateError && String(error.errors[0]).includes("protocol setup failed") &&
    error.errors[1] instanceof AggregateError && String(error.errors[1].errors[0]).includes("quit failed") },
];
for (const { name, quitFails, rejection } of setupFailures) test(name, async (t) => {
  const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
  const { bot } = createFakeBot({ clock, username: "Bedtime" }); bot.setMaxListeners(40);
  const checkListeners = audit(bot);
  const timers = clock.pendingGlobalTimers(), controller = new AbortController();
  const client = t.mock.method(Client.prototype, "close", Client.prototype.close), server = t.mock.method(McpServer.prototype, "close", McpServer.prototype.close);
  t.mock.method(InMemoryTransport, "createLinkedPair", () => { throw new Error("protocol setup failed"); });
  const quit = t.mock.method(bot, "quit", quitFails ? () => { throw new Error("quit failed"); } : bot.quit.bind(bot));
  await assert.rejects(createBedtimeAgent(bot, artifacts(t), controller.signal), rejection);
  await clock.advance(30_000); checkListeners(); assert.ok(clock.pendingGlobalTimers() <= timers); assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(client.mock.callCount(), 1); assert.equal(server.mock.callCount(), 1); assert.equal(quit.mock.callCount(), 1);
});
test("a cleanup failure is retained after other resources are disposed", async (t) => {
  const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
  const { bot } = createFakeBot({ clock, username: "Bedtime" }); bot.setMaxListeners(40);
  const checkListeners = audit(bot);
  const timers = clock.pendingGlobalTimers(), controller = new AbortController();
  const scene = await createBedtimeAgent(bot, artifacts(t), controller.signal);
  const runtimeClose = t.mock.method(scene.minecraft, "close", scene.minecraft.close.bind(scene.minecraft)), client = t.mock.method(Client.prototype, "close", Client.prototype.close);
  const original = McpServer.prototype.close;
  const broken = t.mock.method(McpServer.prototype, "close", async function (this: McpServer) { await original.call(this); throw new Error("server close failed"); });
  const quit = t.mock.method(bot, "quit", bot.quit.bind(bot));
  try {
    await assert.rejects(scene.close(), (error: unknown) => error instanceof AggregateError && error.errors.some((item) => String(item).includes("server close failed")));
    checkListeners();
    await assert.rejects(scene.close(), AggregateError);
    assert.equal(broken.mock.callCount(), 1);
    assert.equal(quit.mock.callCount(), 1);
    await clock.advance(30_000); checkListeners(); assert.ok(clock.pendingGlobalTimers() <= timers); assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(runtimeClose.mock.callCount(), 1); assert.equal(client.mock.callCount(), 1);
  } finally { broken.mock.restore(); quit.mock.restore(); }
});
for (const rate of [20, 10] as const) for (const stopped of [false, true]) test(`abort releases both decisions at ${rate} tps${stopped ? " with stopped world" : ""}`, async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, username: "Bedtime", server: { timeOfDay: 11_900, ticksPerSecond: rate } }); bot.setMaxListeners(40);
  const checkListeners = audit(bot), timers = clock.pendingGlobalTimers();
  const scene = await createBedtimeAgent(bot, artifacts(t));
  const runtimeClose = t.mock.method(scene.minecraft, "close", scene.minecraft.close.bind(scene.minecraft)), client = t.mock.method(Client.prototype, "close", Client.prototype.close), mcp = t.mock.method(McpServer.prototype, "close", McpServer.prototype.close), quit = t.mock.method(bot, "quit", bot.quit.bind(bot));
  scene.agent["stack"].push(newWork({ text: "wait", requester: "Player", purpose: null }));
  let completed = 0;
  const complete = scene.action.complete.bind(scene.action);
  scene.action.complete = async (...args) => { try { return await complete(...args); } finally { completed++; } };
  scene.hold(); scene.hold();
  scene.action.reply({ done: "finished" }, { done: "carry on" });
  const running = scene.start();
  try {
    await reaches(clock, () => scene.action.requests.length === 1);
    server.setDayTime(12_100); server.resendTime();
    await reaches(clock, () => scene.action.requests.length === 2);
    assert.ok(scene.events.some((event) => event.kind === "situation" && event.event === "raised"));
    const age = server.age;
    if (stopped) server.stop();
    await clock.advance(2_000);
    assert.equal(server.age, stopped ? age : age + 2 * rate);
  } finally { await scene.close(); }
  await running;
  assert.equal(completed, 2);
  const calls = scene.calls.length;
  checkListeners();
  await clock.advance(30_000);
  assert.equal(scene.action.requests.length, 2);
  assert.equal(scene.calls.length, calls); checkListeners(); assert.ok(clock.pendingGlobalTimers() <= timers);
  assert.equal(runtimeClose.mock.callCount(), 1); assert.equal(client.mock.callCount(), 1); assert.equal(mcp.mock.callCount(), 1); assert.equal(quit.mock.callCount(), 1);
});
