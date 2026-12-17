// Live ownership sensing yields ordinary impulses while preserving urgent bucket takeover.
import assert from "node:assert/strict";
import test from "node:test";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { ReflexDriver } from "../control/driver.js";
import { attachFootingReflex } from "./footing.js";

for (const owned of [true, false]) for (const bucketNeeded of [true, false]) {
  test(`footing sense reads the live owner getter (${owned}), retaining bucket takeover (${bucketNeeded})`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot } = createFakeBot({ clock });
    const runner = new ActionRunner({ clock });
    await using driver = new ReflexDriver(bot, runner, { now: clock.now });
    let needed = true;
    let recoveries = 0;
    await using _reflex = attachFootingReflex(driver, { activeEngagement: () => null }, {
      get needed() { return needed; }, bucketNeeded,
      async recover() { needed = false; recoveries++; return "landed"; },
    }, () => {}, undefined, () => owned);
    await clock.advance(100);
    assert.equal(recoveries, !owned || bucketNeeded ? 1 : 0);
    assert.equal(runner.status().owner, "idle");
  });
}
