// A runtime releases its real controller's policy subscription, including failed construction.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, createFakeClock } from "../test-support/fake-bot/index.js";
import { SurvivalPolicyState } from "../survival/state/survival-policy.js";
import { createCombatController } from "../survival/control/combat/controller.js";
import { createMinecraftRuntime } from "./minecraft-runtime.js";

for (const failedOpen of [false, true]) test(`controller policy observation releases after ${failedOpen ? "failed open" : "repeated close"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock, simulatePhysics: false });
  const original = SurvivalPolicyState.prototype.onChange;
  const live = new Set<() => void>();
  let registrations = 0, releases = 0;
  SurvivalPolicyState.prototype.onChange = function (listener) {
    const unsubscribe = original.call(this, listener);
    registrations++;
    const release = () => {
      if (live.delete(release)) { releases++; unsubscribe(); }
    };
    live.add(release);
    return release;
  };
  let runtime: Awaited<ReturnType<typeof createMinecraftRuntime>> | undefined;
  try {
    const opening = createMinecraftRuntime(bot, {
      botData: { storage: { kind: "temporary" }, identity: { worldId: "policy-close", scope: { kind: "bot", botId: bot.username } } },
      ...(failedOpen ? { createCombatController: (...args: Parameters<typeof createCombatController>) => {
        const real = createCombatController(...args);
        return { ...real, onDecision: () => { throw new Error("planted later runtime-open failure"); } };
      } } : {}),
    });
    if (failedOpen) await assert.rejects(opening, /planted later runtime-open failure/);
    else {
      runtime = await opening;
      assert.ok(live.size > 0, "real policy callback is registered while the runtime is open");
      const closing = runtime.close();
      assert.equal(runtime.close(), closing);
      await closing;
      await runtime.close();
    }
    assert.ok(registrations > 0, "exercise the actual controller's policy registration");
    assert.equal(live.size, 0, "actual policy subscription must be removed by runtime disposal");
    assert.equal(releases, registrations, "release each actual subscription once");
    await clock.advance(40_000);
    assert.equal(live.size, 0);
  } finally {
    await runtime?.close();
    for (const release of live) release();
    SurvivalPolicyState.prototype.onChange = original;
  }
});
