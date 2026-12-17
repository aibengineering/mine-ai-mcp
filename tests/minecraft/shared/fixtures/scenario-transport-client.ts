// Real Mine Labs client and scenario host exercised against the shared fake bot.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { runNodeClient } from "mine-labs/client";
import { createFakeBot, createFakeClock } from "../../../../src/test-support/fake-bot/index.ts";
import { arenaFrame, ZERO_ARENA } from "../../arena/frame.ts";
import { clientBootedLine } from "../../client-boot-marker.ts";
import { runWithRuntime } from "../../client-host.ts";
import { runObservedScenario } from "../../scenario-transport.ts";
import { run as arrow } from "../../drivers/arrow-reservation.ts";
import { loadBotPlugins } from "@aibengineering/mine-ai-mcp";

process.stdout.write(clientBootedLine());
test("scenario transport client", async () => await runNodeClient(async session => {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, server: { ticksPerSecond: Number(session.env.TEST_RATE ?? process.env.TEST_RATE ?? 20) } });
  harness.bot.setMaxListeners(40);
  const mode = session.env.TEST_MODE ?? process.env.TEST_MODE;
  loadBotPlugins(harness.bot);
  const age = harness.server.gameTime;
  await clock.advance(2_000);
  session.log(`fake server advanced ${harness.server.gameTime - age} ticks`);
  const events = ["end", "spawn", "health", "physicsTick"] as const;
  const baseline = events.map(event => harness.bot.rawListeners(event));
  const abortListeners = getEventListeners(session.signal, "abort").length;
  let timers: Disposable | undefined;
  session.start = session.start.then(() => { timers = clock.install(); });
  if (mode === "post-finish") {
    const finish = session.finish.bind(session);
    session.finish = completion => { finish(completion); harness.bot.emit("end", "after success"); };
  }
  session.ready();
  await session.arranged;
  session.signal.throwIfAborted();
  try {
    await runObservedScenario(harness.bot, session, transport => runWithRuntime({ run: async context => {
      if (mode === "disconnect") harness.bot.emit("end", "I/O loss");
      if (mode === "cancel") {
        session.log("waiting for cancellation");
        await new Promise<void>(resolve => context.signal!.addEventListener("abort", () => resolve(), { once: true }));
        context.signal!.throwIfAborted();
      }
      if (mode === "recover" || mode === "post-finish") {
        assert.equal((await context.call("view_status", {})).result.status, "succeeded");
        return { status: "succeeded" };
      }
      return await arrow(context);
    } }, harness.bot, session, arenaFrame(ZERO_ARENA), transport), () => {
      harness.server.stop();
      harness.bot.emit("end", "deliberate close");
    });
  } finally { harness.server.stop(); }
  for (const [index, event] of events.entries()) {
    assert.deepEqual(harness.bot.rawListeners(event).filter(listener => !baseline[index]!.includes(listener)), [], event);
  }
  assert.equal(getEventListeners(session.signal, "abort").length, abortListeners);
  harness.bot.emit("end", "late duplicate");
  session.log("teardown baseline");
  await clock.advance(120_000);
  assert.equal(clock.pendingTimers(), 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
  session.log("teardown complete");
  timers?.[Symbol.dispose]();
}));
