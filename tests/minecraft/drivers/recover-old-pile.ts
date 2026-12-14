// Recover actual death drops after a wall-time delay in an unloaded chunk, then leave the site.
import assert from "node:assert/strict";
import { z } from "zod";
import { sleepMs } from "../../../src/utils/wall-timers.ts";
import { pickUpItemsResultSchema } from "../../../src/actions/pick-up-items/contract.ts";
import { createMeasureReader, waitForCommandReply } from "../contract/checks/combat-data-measure.ts";
import type { ScenarioContext } from "../scenario.ts";
import { observeDeaths } from "./deaths.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** The unload distance comes from the real server; this trial needs its own server. */
export const requiresServerViewDistance = true;

/** Exclusive trials keep their own rate, so verify it instead of trusting the submit flag. */
async function assertTargetRate(context: ScenarioContext, rate: number) {
  let actual: number | undefined;
  const listener = (message: string) => {
    const match = /^Target tick rate: ([\d.]+) per second/u.exec(message);
    if (match) actual = Number(match[1]);
  };
  context.bot.on("messagestr", listener);
  try {
    context.signal?.throwIfAborted();
    context.bot.chat("/tick query");
    await waitForCommandReply(context.bot, () => actual !== undefined, { observedTicks: 40, stallMs: 30_000, signal: context.signal });
    assert.equal(actual, rate, "the server must run at the trial's stated tick rate");
    context.log?.(`old pile target rate ${actual} tps`);
  } finally { context.bot.off("messagestr", listener); }
}

/** Check the death column on the server, rather than assuming a distant respawn unloaded it. */
async function assertDeathColumnUnloaded(context: ScenarioContext, site: { x: number; y: number; z: number }) {
  const [loaded] = await createMeasureReader({ bot: context.bot }).read([
    `if loaded ${Math.floor(site.x)} ${Math.floor(site.y)} ${Math.floor(site.z)}`,
  ], context.signal);
  assert.equal(loaded!.present, false, "the death item's column must be unloaded");
}

export async function run(context: ScenarioContext) {
  const { rate } = z.strictObject({ rate: z.number().int().positive() }).parse(context.scenario.params);
  const { bot } = context;
  const site = bot.entity.position.clone();
  const viewDistance = (bot.game as typeof bot.game & { serverViewDistance?: number }).serverViewDistance;
  assert.ok(viewDistance !== undefined && Number.isInteger(viewDistance), "server did not send its view distance");
  await assertTargetRate(context, rate);
  const respawnX = Math.floor(site.x + (viewDistance + 3) * 16);
  const seen = observeDeaths(bot);
  try {
    context.signal?.throwIfAborted();
    bot.chat("/forceload remove all");
    bot.chat(`/spawnpoint @s ${respawnX} ${Math.floor(site.y)} ${Math.floor(site.z)}`);
    bot.chat("/kill @s");
    const respawned = await waitServerTicks(bot, 200, { signal: context.signal,
      until: () => seen.respawns.length === 1 && bot.health > 0 && bot.entity.onGround && bot.entity.position.x >= respawnX });
    assert.equal(respawned, "until", `distant respawn not observed: ${respawned}`);
    assert.equal(seen.deaths.length, 1);
    await assertDeathColumnUnloaded(context, site);
    context.progress("death chunk confirmed unloaded after respawn");
    // wall bound: deliberately reproduce the former five-minute wall-time refusal, not server progress (T3).
    await sleepMs(330_000, context.signal);
    await assertDeathColumnUnloaded(context, site);
    const recovered = await context.call("pick_up_items", { recover_death_items: true }, { signal: context.signal });
    assert.equal(recovered.result.status, "succeeded", recovered.summary);
    const result = pickUpItemsResultSchema.parse(recovered.result);
    assert.deepEqual(result.pickup.gainedByItem, { stone: 64 });
    assert.ok(result.pickup.recovery!.wallAgeMs >= 330_000);
    const target = { x: Math.floor(site.x) + 10, y: Math.floor(site.y), z: Math.floor(site.z), range: 0, dig: false, scaffold: false };
    const next = await context.call("navigate", target, { signal: context.signal });
    assert.equal(next.result.status, "succeeded", next.summary);
    const confirmed = await readResumeObservation(context,
      `entity @s[x=${target.x},y=${target.y},z=${target.z},dx=0,dy=1,dz=0]`, "old_pile_next_move", 200);
    assert.equal(confirmed.matched, true, "the next move must be confirmed on the server");
    return { status: "succeeded" as const, detail: `recovered stone x64 after ${result.pickup.recovery!.wallAgeMs} wall ms; next move confirmed` };
  } finally { seen.dispose(); }
}
