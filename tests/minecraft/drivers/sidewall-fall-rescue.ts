/** Witness a native fall rescue through its placed and recovered source, survival hand-back, drained water and a dry next move. */
import { Vec3 } from "vec3";
import { z } from "zod";
import { arenaPoint } from "../arena/params.ts";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { navigateAfterHandBack, observeFall } from "./fall-rescue-observation.ts";
import { waitServerTicks } from "./server-ticks.ts";

export function sidewallCoordinates({ arena, scenario }: Pick<ScenarioContext, "arena" | "scenario">) {
  const point = arenaPoint(arena);
  const params = z.object({
    summon: point, wall: point, respawn: point, observeTicks: z.number().int().positive(),
    destination: z.object({ x: z.number(), y: z.number(), z: z.number(), range: z.literal(0), dig: z.literal(false), scaffold: z.literal(false) }),
  }).parse(scenario.params);
  return { ...params, destination: arenaActionInput(params.destination, arena) };
}

export async function run(context: ScenarioContext) {
  if (!context.onSurvivalReceipt) throw new Error("Missing survival receipt observer");
  const { bot } = context;
  const { summon, wall, respawn, destination, observeTicks } = sidewallCoordinates(context);
  const target = new Vec3(wall[0] - 1, wall[1], wall[2]);
  using observation = observeFall(context);
  const { witness } = observation;
  const signal = AbortSignal.any([witness.death, ...(context.signal ? [context.signal] : [])]);
  const scoped = { ...context, signal };
  const blockAt = (point: Vec3) => bot.blockAt(point)?.name;
  const wallBlocks = [0, 1].map(dy => blockAt(new Vec3(wall[0], wall[1] + dy, wall[2])));
  // The wall-free control is this scene with the two obsidian blocks removed.
  if (!["obsidian", "air"].some(staged => wallBlocks.every(name => name === staged)) || blockAt(target.offset(0, -1, 0)) !== "stone" ||
    blockAt(target) !== "air" || blockAt(target.offset(0, 1, 0)) !== "air")
    throw new Error("The native fall requires the staged wall and an open source cell over its dry floor.");
  signal.throwIfAborted();
  bot.chat(`/spawnpoint @s ${respawn.join(" ")}`);
  const ready = await readResumeObservation(scoped,
    `entity @s[nbt={SpawnX:${respawn[0]},SpawnY:${respawn[1]},SpawnZ:${respawn[2]}}] if block ${respawn[0]} ${respawn[1] - 1} ${respawn[2]} minecraft:stone`, "ready");
  if (!ready.matched) throw new Error("Lane-local respawn was not confirmed.");
  signal.throwIfAborted();
  bot.chat(`/summon tnt ${summon.join(" ")} {fuse:20}`);
  // The next move also waits for the rescue's own water to drain. For a few ticks after the scoop it can still flow
  // around the body, and navigation offers no step into flowing water with nothing under it: from a one-block column top
  // that is no route at all (7 of 12 trials at 20 tps, 2026-11-28). The server's tick order decides whether it spread.
  const rescued = () => !!(witness.recovered && witness.release) && !witness.water.size;
  const waiting = await waitServerTicks(bot, observeTicks, { signal, until: () => rescued() || witness.fallHits > 0 });
  signal.throwIfAborted();

  const { blasts, velocities, armed, pour, scoop, recovered, release, drained, wet, fallHits } = witness;
  const source = recovered && witness.sources.get(recovered.toString());
  const fullBuckets = bot.inventory.items().filter(item => item.name === "water_bucket").reduce((count, item) => count + item.count, 0);
  // Result gate (owner, 2026-11-27): alive with the bucket recovered, in whichever cell the rescue used. The two-tick
  // pour into the cell beside the wall is pinned by the replays in src/world/water-landing.test.ts, not by this scene.
  const saved = blasts === 1 && velocities > 0 && armed && !fallHits && wet && fullBuckets === 1 && !!source?.closed && rescued();
  const next = saved ? await navigateAfterHandBack(scoped, destination) : undefined;
  const detail = JSON.stringify({ waiting, wall, wallBlocks, summon, destination, blasts, velocities, armed, pour, scoop,
    recovered, release, drained, waterLeft: [...witness.water], source, wet, fallHits, fullBuckets, approach: witness.approach, next });
  context.log?.(`SIDEWALL ${detail}`);
  return { status: next?.succeeded ? "succeeded" as const : "failed" as const, detail };
}
