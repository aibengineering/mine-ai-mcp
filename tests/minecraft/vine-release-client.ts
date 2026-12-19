/** Calibration only. Drive the same approach twice and vary the Jump key
 * while leaving the vine. This deliberately bypasses route planning. */
import { runNodeClient } from "mine-labs/client";
import { z } from "zod";
import { installNetherVinePhysics, mineflayerBotSurface } from "../../src/navigation/mineflayer/bot.js";
import { createScenarioBot, prepareScenarioBot, closeScenarioBot } from "./scenario-bot.ts";
import { waitForClientTicks } from "./client-ticks.ts";

await runNodeClient(async session => {
  const { jump, startY } = z.object({ jump: z.boolean(), startY: z.number() }).parse(session.scenario.params);
  const bot = createScenarioBot(session);
  try {
    await prepareScenarioBot(bot, session);
    const detach = installNetherVinePhysics(mineflayerBotSurface(bot));
    try {
      session.prepared();
      await session.start;
      session.signal.throwIfAborted();
      await bot.look(-Math.PI / 2, 0, true);
      let phase: "enter" | "slide" | "push" | "air" | "landed" = "enter";
      let contact = "";
      bot.setControlState("forward", true);
      for (let tick = 1; tick <= 100; tick++) {
        await waitForClientTicks(bot, 1, session.signal);
        const { position: p, velocity: v, onGround } = bot.entity;
        const block = bot.blockAt(p)?.name;
        const inVine = block === "weeping_vines" || block === "weeping_vines_plant";
        const sample = [p.x,p.y,p.z,v.x,v.y,v.z].map(n => n.toFixed(3)).join(" ");
        session.log(`release ${tick} ${phase} ${sample} ${onGround ? "ground" : block} ${bot.health}`);
        if (phase === "enter" && inVine) {
          bot.setControlState("forward", false);
          phase = "slide";
        } else if (phase === "slide" && inVine && !onGround && p.y <= startY) {
          bot.setControlState("forward", true);
          bot.setControlState("jump", jump);
          phase = "push";
        } else if (phase === "push" && !inVine) {
          bot.setControlState("jump", false);
          phase = "air";
        }
        if (phase === "air" && onGround) {
          contact = sample;
          bot.clearControlStates();
          phase = "landed";
          break;
        }
        if (p.y < -47) break;
      }
      bot.clearControlStates();
      await waitForClientTicks(bot, 12, session.signal);
      const p = bot.entity.position;
      const landed = phase === "landed" && bot.entity.onGround && p.x >= 3 && p.x < 7 &&
        Math.abs(p.y + 46) < 0.05 && bot.health === 20;
      session.finish({ status: landed ? "succeeded" : "failed", detail:
        `jump=${jump} phase=${phase} first contact=${contact || "none"} end=${p} health=${bot.health}` });
    } finally {
      bot.clearControlStates();
      detach();
    }
  } catch (error) {
    closeScenarioBot(bot);
    if (!session.signal.aborted) throw error;
  }
});
