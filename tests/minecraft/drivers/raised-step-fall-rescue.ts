/** A native TNT fall onto a one-high step; software receipts cannot substitute for physical qualification. */
import { Vec3 } from "vec3";
import { z } from "zod";
import { isDryAir, isSafeSupport, liveBlockReader, observeMineflayerBlock, waterableLanding } from "../../../src/navigation/index.ts";
import { arenaActionInput } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { fallSourceOverlaps, navigateAfterHandBack, observeFall } from "./fall-rescue-observation.ts";
import { waitServerTicks } from "./server-ticks.ts";

export function raisedStepCoordinates({ arena, scenario }: Pick<ScenarioContext, "arena" | "scenario">) {
  const point = arenaPoint(arena);
  const params = z.strictObject({
    step: point, summon: point, respawn: point, observeTicks: z.number().int().positive(),
    destination: z.strictObject({ x: z.number(), y: z.number(), z: z.number(), range: z.literal(0), dig: z.literal(false), scaffold: z.literal(false) }),
  }).parse(scenario.params);
  return { ...params, destination: arenaActionInput(params.destination, arena) };
}

async function runNative(context: ScenarioContext) {
  if (!context.onSurvivalReceipt) throw new Error("Missing survival receipt observer");
  const { bot } = context;
  const { step, summon, respawn, destination, observeTicks } = raisedStepCoordinates(context);
  const target = new Vec3(...step).offset(0, 1, 0), support = bot.blockAt(new Vec3(...step));
  using observation = observeFall(context);
  const { witness } = observation, transport = new AbortController();
  const ended = (reason: string) => transport.abort(new Error(`Native fall transport ended: ${reason}`));
  bot.on("end", ended);
  try {
    const signal = AbortSignal.any([witness.death, transport.signal, ...(context.signal ? [context.signal] : [])]);
    const scoped = { ...context, signal };
    const lowerAt = target.offset(-1, -2, 0), lower = bot.blockAt(lowerAt);
    const open = [target, target.offset(0, 1, 0), target.offset(-1, -1, 0)], clearance = open.map(at => bot.blockAt(at));
    if (!support || !isSafeSupport(observeMineflayerBlock(support)) || !observeMineflayerBlock(support).geometry.fullCube ||
      !lower || !isSafeSupport(observeMineflayerBlock(lower)) || !observeMineflayerBlock(lower).geometry.fullCube ||
      clearance.some(block => !block || !isDryAir(observeMineflayerBlock(block))))
      throw new Error("The native fall requires a loaded one-high full safe step, lower support and clear feet/head.");
    signal.throwIfAborted();
    bot.chat(`/spawnpoint @s ${respawn.join(" ")}`);
    const condition = [`entity @s[nbt={SpawnX:${respawn[0]},SpawnY:${respawn[1]},SpawnZ:${respawn[2]}}]`,
      `block ${step.join(" ")} minecraft:${support.name}`, `block ${lowerAt.toArray().join(" ")} minecraft:${lower.name}`,
      ...open.map(at => `block ${at.toArray().join(" ")} minecraft:air`)].join(" if ");
    const ready = await readResumeObservation(scoped, condition, "raised-ready");
    if (!ready.matched) throw new Error("The native one-high fixture was not confirmed by the server.");
    signal.throwIfAborted();
    bot.chat(`/summon tnt ${summon.join(" ")} {fuse:20}`);
    const handedBack = () => !!(witness.recovered && witness.release) && !witness.water.size;
    const waiting = await waitServerTicks(bot, observeTicks, { signal, until: handedBack });
    signal.throwIfAborted();
    const { blasts, velocities, armed, recovered, release, wet, fallHits, landing } = witness;
    const source = recovered && witness.sources.get(recovered.toString());
    const buckets = bot.inventory.items().filter(item => item.name === "water_bucket").reduce((n, item) => n + item.count, 0);
    const saved = blasts === 1 && velocities > 0 && armed && !fallHits && wet && bot.health > 0 && buckets === 1 &&
      !!recovered && waterableLanding({ blockAt: liveBlockReader(bot) }, recovered) && !!source?.closed && !!release &&
      !!landing?.source?.equals(recovered) && fallSourceOverlaps(landing.position, recovered) &&
      source.opened.seq < landing.seq && landing.seq < source.closed.seq && source.opened.seq < source.closed.seq &&
      source.opened.seq < release.seq && handedBack();
    const next = saved ? await navigateAfterHandBack(scoped, destination) : undefined;
    const protectedHandback = !!(recovered && next?.before.matched && fallSourceOverlaps(next.before.position, recovered));
    const detail = JSON.stringify({ step, target, summon, destination, ready, waiting, blasts, velocities, armed, recovered, release,
      source, landing, protectedHandback, buckets, wet, fallHits, approach: witness.approach, pour: witness.pour, scoop: witness.scoop, drained: witness.drained, next });
    context.log?.(`RAISED_STEP ${detail}`);
    return { status: next?.succeeded && protectedHandback ? "succeeded" as const : "failed" as const, detail };
  } finally { bot.off("end", ended); }
}

/** Keep the canonical scene/host path while its separately frozen capture surrounds the native run. */
export const run: ScenarioRun = async context => {
  context.signal?.throwIfAborted();
  const instrument = process.env.MINE_AI_RAISED_STEP_INSTRUMENT;
  if (process.env.MINE_AI_RAISED_STEP_TERMINAL === "1" && !instrument)
    throw new Error("Raised-step proof requires MINE_AI_RAISED_STEP_INSTRUMENT; supply the frozen instrument.");
  if (!instrument) return runNative(context);
  const module: { captureDirected?: (context: ScenarioContext, native: ScenarioRun) => ReturnType<ScenarioRun> } =
    await import(new URL(instrument, import.meta.url).href);
  if (typeof module.captureDirected !== "function") throw new Error(`Directed instrument must export captureDirected (exports: ${Object.keys(module).join(", ")}).`);
  return await module.captureDirected(context, runNative);
};
