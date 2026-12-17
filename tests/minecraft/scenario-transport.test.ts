/** Transport observation and stop ownership, independent of a driver's eventual completion. */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import type { ClientCompletion, NodeClientSession } from "mine-labs/client";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../src/test-support/fake-bot/index.ts";
import { observeScenarioTransport, runObservedScenario, scenarioFailureDetail } from "./scenario-transport.ts";
import { runWithRuntime } from "./client-host.ts";
import { prepareScenarioBot } from "./scenario-bot.ts";
import { arenaFrame, ZERO_ARENA } from "./arena/frame.ts";
import { loadBotPlugins } from "@aibengineering/mine-ai-mcp";

/** Mine Labs stop resolves start/arranged after abort (mine-labs/src/client/node.ts stop). */
function fixture(rate = 20) {
  const clock = createFakeClock({ mode: "mocked" }), h = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  h.bot.setMaxListeners(40);
  const controller = new AbortController(), events: string[] = [], completions: ClientCompletion[] = [];
  const start = Promise.withResolvers<void>();
  const session: NodeClientSession = { host: "localhost", port: 1, version: "1.21.4", username: "Actor", env: {},
    scenario: scenarioDefinitionSchema.parse({ players: [{ name: "Actor" }], goal: { kind: "completion" } }),
    arranged: Promise.resolve(), start: start.promise, signal: controller.signal,
    ready() {}, prepared() {}, progress() {}, log() {}, chat() {},
    finish: completion => completions.push(completion), transportFailure: reason => events.push(reason) };
  const stop = () => { controller.abort(new Error("owned stop")); start.resolve(); h.server.stop(); };
  return { ...h, clock, controller, events, completions, session, start, stop };
}

for (const rate of [20, 10]) {
  test(`transport reports pending preparation/start/driver before owned stop at ${rate} tps`, async () => {
    for (const phase of ["preparation", "start", "driver"] as const) {
      const f = fixture(rate);
      using _timers = f.clock.install();
      loadBotPlugins(f.bot); await f.clock.advance(1); // Dispatch the tool plugin's zero-delay pathfinder installation before the baseline.
      const added = listenersAddedSince(f.bot), abortBefore = getEventListeners(f.session.signal, "abort").length;
      const endBefore = f.bot.rawListeners("end");
      let joined = false, closed = 0;
      const entered = Promise.withResolvers<void>();
      if (phase === "driver") f.start.resolve();
      f.session.prepared = () => { if (phase === "start") entered.resolve(); };
      const pending = runObservedScenario(f.bot, f.session, async transport => {
        try {
          if (phase === "preparation") {
            const preparing = prepareScenarioBot(f.bot, f.session); entered.resolve(); await preparing;
            return { status: "succeeded" };
          }
          return await runWithRuntime({ run: async context => {
            entered.resolve();
            await new Promise<void>(resolve => context.signal!.addEventListener("abort", () => resolve(), { once: true }));
            context.signal!.throwIfAborted();
            return { status: "succeeded" };
          } }, f.bot, f.session, arenaFrame(ZERO_ARENA), transport);
        } finally { joined = true; }
      }, () => { closed++; f.bot.emit("end", "intentional close"); });
      try {
        await entered.promise;
        f.bot.emit("end", "pending connection lost");
        assert.deepEqual(f.events, ["Minecraft connection ended: pending connection lost"]);
        assert.equal(joined, false, "evidence does not wait for or abandon the pending work");
        assert.equal(f.completions.length, 0);
      } finally { f.stop(); await pending; }
      assert.equal(joined, true); assert.equal(closed, 1);
      assert.deepEqual(f.bot.rawListeners("end").filter(listener => !endBefore.includes(listener)), []);
      for (const event of ["spawn", "health", "physicsTick"] as const) assert.equal(added(event), 0, event);
      assert.equal(getEventListeners(f.session.signal, "abort").length, abortBefore);
      // prepareScenarioBot's existing AbortSignal.timeout expires without restarting any work.
      await f.clock.advance(120_000);
      assert.equal(f.clock.pendingGlobalTimers(), 0); assert.equal(f.events.length, 1); assert.equal(f.completions.length, 0);
    }
  });
}

test("successful finish stays observed until stop, which suppresses deliberate close", async () => {
  for (const rate of [20, 10]) for (const loseBeforeStop of [true, false]) {
    const f = fixture(rate), finished = Promise.withResolvers<void>();
    using _timers = f.clock.install();
    f.start.resolve();
    const added = listenersAddedSince(f.bot), before = getEventListeners(f.session.signal, "abort").length;
    const timers = f.clock.pendingGlobalTimers(); let closes = 0;
    f.session.finish = completion => { f.completions.push(completion); finished.resolve(); };
    const run = runObservedScenario(f.bot, f.session, transport => runWithRuntime({ run: async context => {
      assert.equal((await context.call("view_status", {})).result.status, "succeeded");
      return { status: "succeeded" };
    } }, f.bot, f.session, arenaFrame(ZERO_ARENA), transport), () => { closes++; f.bot.emit("end", "deliberate close"); });
    await finished.promise;
    if (loseBeforeStop) f.bot.emit("end", "after success");
    f.stop(); await run;
    f.bot.emit("end", "late duplicate");
    assert.equal(f.completions.length, 1); assert.equal(f.completions[0]!.status, "succeeded");
    assert.deepEqual(f.events, loseBeforeStop ? ["Minecraft connection ended: after success"] : []);
    assert.equal(added("end"), 0); assert.equal(getEventListeners(f.session.signal, "abort").length, before);
    assert.equal(f.clock.pendingGlobalTimers(), timers); assert.equal(closes, 1);
    const events = [...f.events], completions = [...f.completions];
    await f.clock.advance(120_000);
    assert.equal(f.clock.pendingGlobalTimers(), timers); assert.equal(closes, 1);
    assert.deepEqual(f.events, events); assert.deepEqual(f.completions, completions);
  }
});

test("observer keeps the first reason and cleanup causes, and is inert after disposal or pre-abort", () => {
  for (const aborted of [false, true]) {
    const f = fixture(), added = listenersAddedSince(f.bot), end = f.bot.end;
    if (aborted) f.stop();
    const observer = observeScenarioTransport(f.bot, f.session);
    if (aborted) assert.equal(f.bot.end, end, "a pre-aborted observer leaves bot.end alone");
    observer.note("Minecraft connection ended: first reason"); f.bot.emit("end", "duplicate");
    const cleanup = new SuppressedError(new AggregateError([new Error("overlay cleanup"), new Error("runtime cleanup")], "disposal"), new Error("original driver"));
    const completion = observer.finish({ status: "succeeded", detail: scenarioFailureDetail(cleanup) });
    assert.deepEqual(observer.finish(completion), completion, "wrapping the common completion twice is idempotent");
    assert.equal(completion.status, aborted ? "succeeded" : "failed");
    for (const text of ["original driver", "runtime cleanup", "overlay cleanup"]) assert.ok(completion.detail!.includes(text));
    if (!aborted) assert.match(completion.detail!, /^Minecraft connection ended: first reason/u);
    observer.dispose(); observer.dispose(); observer.note("late"); f.bot.emit("end", "late");
    assert.equal(f.bot.end, end, "disposal gives bot.end back");
    assert.deepEqual(f.events, aborted ? [] : ["Minecraft connection ended: first reason"]);
    assert.equal(added("end"), 0); assert.equal(getEventListeners(f.session.signal, "abort").length, 0); f.stop();
  }
});

test("a close the client asked for is no transport loss, with and without the host's runtime", async () => {
  for (const rate of [20, 10]) for (const withRuntime of [true, false]) {
    const f = fixture(rate), finished = Promise.withResolvers<void>(), ends: string[] = [];
    using _timers = f.clock.install();
    f.start.resolve();
    f.session.finish = completion => { f.completions.push(completion); finished.resolve(); };
    const added = listenersAddedSince(f.bot), seen = (reason: string) => { ends.push(reason); };
    f.bot.on("end", seen);
    const quit = async (): Promise<ClientCompletion> => { f.bot.quit(); return { status: "succeeded" }; };
    const run = runObservedScenario(f.bot, f.session, transport => withRuntime
      ? runWithRuntime({ run: quit }, f.bot, f.session, arenaFrame(ZERO_ARENA), transport) : quit(), () => {});
    await finished.promise;
    f.stop(); await run;
    f.bot.off("end", seen);
    assert.deepEqual(ends, ["disconnect.quitting"]);
    assert.deepEqual(f.events, []);
    assert.equal(f.completions[0]!.status, "succeeded", f.completions[0]!.detail ?? "");
    assert.equal(added("end"), 0);
  }
});

test("a loss before the close, another reason after it, and an end by the protocol client stay losses", () => {
  const first = fixture(), observer = observeScenarioTransport(first.bot, first.session);
  first.bot.emit("end", "lost first"); first.bot.quit();
  assert.deepEqual(first.events, ["Minecraft connection ended: lost first"]);
  observer.dispose(); first.stop();
  const second = fixture(), other = observeScenarioTransport(second.bot, second.session);
  second.bot._client.end("keepAliveError");
  assert.deepEqual(second.events, ["Minecraft connection ended: keepAliveError"]);
  other.dispose(); second.stop();
  const third = fixture(), last = observeScenarioTransport(third.bot, third.session);
  third.bot.quit(); last.note("keepAliveError");
  assert.deepEqual(third.events, ["Minecraft connection ended: keepAliveError"]);
  last.dispose(); third.stop();
});

test("a close asked without a reason is no loss either", () => {
  const f = fixture(), observer = observeScenarioTransport(f.bot, f.session);
  f.bot.end();
  assert.deepEqual(f.events, []);
  observer.dispose(); f.stop();
});
