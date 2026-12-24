/** A real descent would slide past the tip before we could query it.
 * Read each loaded column from the same observer and evaluate the exact
 * movement the planner would offer with feet at the tip. No bot teleport.
 */
import { runNodeClient } from "mine-labs/client";
import { Vec3 } from "vec3";
import { z } from "zod";
import { MineflayerWorldView } from "../../src/navigation/mineflayer/world.js";
import { createMovementCatalogue } from "../../src/navigation/movements/catalogue.js";
import { createMovementPolicy } from "../../src/navigation/movements/policy.js";
import { createMineflayerMovementPolicy } from "../../src/navigation/mineflayer/movement-policy.js";
import { planningStart, WELL_FED } from "../../src/test-support/navigation.js";
import { createScenarioBot, prepareScenarioBot, closeScenarioBot } from "./scenario-bot.ts";

const params = z.object({
  tips: z.array(z.object({ x: z.number().int(), floor: z.string(), allow: z.boolean() })).min(1),
});

await runNodeClient(async (session) => {
  const { tips } = params.parse(session.scenario.params);
  const bot = createScenarioBot(session);
  try {
    await prepareScenarioBot(bot, session);
    session.prepared();
    await session.start;
    session.signal.throwIfAborted();
    const world = new MineflayerWorldView(bot);
    try {
      const catalogue = createMovementCatalogue();
      const production = createMineflayerMovementPolicy(bot, { allowDigging: false, scaffolding: false });
      const bare = createMovementPolicy();
      const results = tips.map(({ x, floor, allow }) => {
        const blocks = [-44, -45, -46].map(y => bot.blockAt(new Vec3(x, y, 0))?.name);
        if (blocks[0] !== "weeping_vines" || blocks[1] !== "air" || blocks[2] !== floor) {
          return { ok: false, detail: `x=${x} unexpected column ${JSON.stringify(blocks)}` };
        }
        const offersExit = (policy: typeof production) => catalogue.generate(
          planningStart({ x, y: -44, z: 0 }),
          { world, policy, player: WELL_FED },
          { submergedAtEyes: false, onGround: false, aquaAffinity: false, effects: {} },
        ).toArray().some(({ step }) =>
          step.to.x === x && step.to.y === -45 && step.to.z === 0
        );
        const offered = offersExit(production);
        return { ok: offered === allow, detail: `${floor} production=${offered} bare=${offersExit(bare)} expected=${allow}` };
      });
      const detail = results.map(result => result.detail).join("; ");
      session.log(detail);
      session.finish({ status: results.every(result => result.ok) ? "succeeded" : "failed", detail });
    } finally {
      world.close();
    }
  } catch (error) {
    closeScenarioBot(bot);
    if (!session.signal.aborted) throw error;
  }
});
