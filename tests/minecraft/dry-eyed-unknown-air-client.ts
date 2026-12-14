// Standalone native navigation deliberately omits the optional air-history tracker.
import assert from "node:assert/strict";
import mineflayer from "mineflayer";
import { runNodeClient } from "mine-labs/client";
import { BOT_PHYSICS_OPTIONS } from "../../src/bot-capabilities.js";
import { createNavigationRuntime, createMovements, exactBlockGoal } from "../../src/navigation/index.js";
import { airSupplyTicks } from "../../src/world/air-supply.js";
import { botEyesInWater, hasQualifiedEyeWaterSample } from "../../src/world/eyes-in-water.js";
import { watchServerTags } from "../../src/world/server-tags.js";
import { prepareScenarioBot, closeScenarioBot } from "./scenario-bot.js";
import { clientBootedLine } from "./client-boot-marker.js";

process.stdout.write(clientBootedLine());
await runNodeClient(async session => {
  const bot = mineflayer.createBot({ host: session.host, port: session.port, username: session.username,
    version: session.version, auth: "offline", ...BOT_PHYSICS_OPTIONS, physicsEnabled: false });
  // Raw own metadata remains authoritative; no packet, bot method or server answer is modified.
  watchServerTags(bot);
  bot.on("error", error => session.log(`bot error: ${error.message}`));
  bot.on("messagestr", message => session.chat(message));
  session.signal.addEventListener("abort", () => closeScenarioBot(bot), { once: true });
  try {
    await prepareScenarioBot(bot, session);
    session.prepared();
    await session.start;
    session.signal.throwIfAborted();
    assert.equal(bot.entity.onGround, true);
    assert.equal(Reflect.get(bot.entity, "isInWater"), true);
    assert.equal(hasQualifiedEyeWaterSample(bot), true);
    assert.equal(botEyesInWater(bot), false);
    assert.equal(airSupplyTicks(bot), null);
    {
      await using nav = createNavigationRuntime(bot);
      const startAge = bot.time.age;
      let firstSearchAge: number | null = null;
      const unsubscribe = nav.onEvent(event => {
        if (event.kind === "search_started" && firstSearchAge === null) firstSearchAge = bot.time.age;
      });
      try {
        session.log(JSON.stringify({ kind: "dry_air_entry", invocation: 1, startAge,
          air: airSupplyTicks(bot), dryEyes: !botEyesInWater(bot), position: bot.entity.position }));
        const result = await nav.navigate({ movements: createMovements(bot),
          goal: exactBlockGoal({ x: 3, y: -60, z: 0 }), signal: session.signal });
        session.log(JSON.stringify({ kind: "dry_air_outcome", invocation: 1, startAge,
          firstSearchAge, delta: firstSearchAge === null ? null : firstSearchAge - startAge,
          air: airSupplyTicks(bot), result: result.status, position: bot.entity.position }));
        assert.equal(result.status, "completed");
        // The delayed search measured 100–117 age ticks in six native trials (2026-11-26 end-death trace).
        assert.ok(firstSearchAge !== null && firstSearchAge >= startAge && firstSearchAge - startAge < 100,
          "dry-eyed navigation must start before the optional air window");
        assert.equal(airSupplyTicks(bot), null);
        unsubscribe(); // A later call can never supply the first call's missing event.
        const next = await nav.navigate({ movements: createMovements(bot),
          goal: exactBlockGoal({ x: 5, y: -60, z: 0 }), signal: session.signal });
        assert.equal(next.status, "completed");
        session.log(JSON.stringify({ kind: "dry_air_next_outcome", invocation: 2, result: next.status, position: bot.entity.position }));
      } finally { unsubscribe(); }
    }
    session.finish({ status: "succeeded" });
  } catch (error) {
    session.log(String(error));
    session.finish({ status: "failed", detail: String(error) });
  }
});
