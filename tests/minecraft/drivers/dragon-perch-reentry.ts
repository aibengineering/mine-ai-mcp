// Reproduce the retained staircase on the actual action; the flight pin is fixture-only.
import { Vec3 } from "vec3";
import { z } from "zod";
import { dragonPhase, observedDragonLandingCenter } from "../../../src/world/end-fight.ts";
import { waitForServerPaced } from "../../../src/world/server-paced.ts";
import { endCombatActionResultSchema } from "../../../src/actions/end-combat-result.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Ask the server for a private positive answer, with a stopped-clock bound. */
async function confirm(context: ScenarioContext, condition: string, label: string, signal?: AbortSignal): Promise<boolean> {
  const text = `perch_reentry_${label}`;
  let seen = false;
  const onMessage = (message: string, kind: string) => { if (kind === "system" && message === text) seen = true; };
  context.bot.on("messagestr", onMessage);
  try {
    context.bot.chat(`/execute ${condition} run tellraw @s {"text":"${text}"}`);
    return await waitForServerPaced(context.bot, 60, { signal, until: () => seen }) === "until";
  } finally { context.bot.off("messagestr", onMessage); }
}

/** Run the native preparation and, after releasing the phase pin, the native next action. */
export async function run(context: ScenarioContext) {
  const { bot, signal } = context;
  const point = arenaPoint(context.arena);
  const params = z.strictObject({ outer: point, lower: point, notch: point, fountain: point,
    tag: z.string().regex(/^[a-z0-9_]+$/u) }).parse(context.scenario.params);
  const outer = new Vec3(...params.outer), lower = new Vec3(...params.lower);
  const notch = new Vec3(...params.notch), fountain = new Vec3(...params.fountain);
  const crystals = () => Object.values(bot.entities).filter(e => e.isValid && e.name === "end_crystal");
  if (await waitForServerPaced(bot, 400, { signal, until: () => crystals().length === 10 }) !== "until")
    return { status: "failed" as const, detail: "Expected ten native crystals before fixture arrangement" };
  bot.chat("/execute in minecraft:the_end run kill @e[type=minecraft:end_crystal]");
  if (await waitForServerPaced(bot, 100, { signal, until: () => crystals().length === 0 }) !== "until")
    return { status: "failed" as const, detail: "Zero crystals were not observed" };
  const dragon = () => Object.values(bot.entities).find(e => e.isValid && e.name === "ender_dragon");
  if (await waitForServerPaced(bot, 400, { signal, until: () => !!dragon() && !!observedDragonLandingCenter(bot) }) !== "until")
    return { status: "failed" as const, detail: "Dragon or fountain not loaded" };
  const selected = dragon()!;
  const center = observedDragonLandingCenter(bot)!;
  const feet = bot.entity.position;
  const nearestIsNotch = feet.x > center.x && feet.x - center.x > Math.abs(feet.z - center.z);
  const cells = [outer.offset(0, -1, 0), outer, outer.offset(0, 1, 0)];
  const names = cells.map(cell => bot.blockAt(cell)?.name);
  context.log?.(`perch fixture geometry ${JSON.stringify({ center, notch, outer, lower, cells: names, nearestIsNotch })}`);
  if (!center.equals(fountain) || !nearestIsNotch || names.some(name => name !== "air"))
    return { status: "failed" as const, detail: "Saved fountain, retained site or unsupported outer cells differ" };
  const selector = `@e[type=minecraft:ender_dragon,tag=${params.tag}]`;
  let pinned = false;
  let lowerRun: string | undefined;
  let lowerArrived = false;
  const unsubscribe = context.onNavigationEvent?.((event, owner) => {
    if (owner?.current !== "prepare_dragon_perch") return;
    if (event.kind === "route_committed" && event.plan.end.x === lower.x && event.plan.end.y === lower.y && event.plan.end.z === lower.z)
      lowerRun = event.runId;
    if (event.kind === "goal_arrived" && event.runId === lowerRun && event.result === "completed") lowerArrived = true;
  });
  let primary: unknown;
  try {
    pinned = true;
    bot.chat(`/tag ${selected.uuid} add ${params.tag}`);
    await waitServerTicks(bot, 40, { signal });
    if (!await confirm(context, `if entity ${selector.replace(/\]$/u, ",nbt={DragonPhase:0}]")}`, "armed", signal) || dragonPhase(bot, selected) !== 0)
      throw new Error("Fixture dragon phase pin was not acknowledged");
    const preparation = await context.call("prepare_dragon_perch", { entity_id: selected.id });
    const parsed = endCombatActionResultSchema.safeParse(preparation.result);
    if (!parsed.success || parsed.data.status !== "succeeded" || parsed.data.combat.outcome !== "perch_ready")
      throw new Error(`Preparation did not reach perch_ready: ${preparation.summary}`);
    let support = await confirm(context, `if block ${outer.offset(0, -1, 0).toArray().join(" ")} minecraft:end_stone`, "support", signal);
    if (!support) {
      await waitServerTicks(bot, 40, { signal });
      support = await confirm(context, `if block ${outer.offset(0, -1, 0).toArray().join(" ")} minecraft:end_stone`, "support_recheck", signal);
    }
    if (!lowerArrived || !support) throw new Error(`Missing lower entry or reconstructed support: ${JSON.stringify({ lowerArrived, support })}`);
    bot.chat(`/tag ${selector} remove ${params.tag}`);
    if (!await confirm(context, `unless entity ${selector}`, "released", signal)) throw new Error("Fixture phase pin release was not acknowledged");
    pinned = false;
    const attack = await context.call("attack_dragon_perch", { entity_id: selected.id });
    return { status: "succeeded" as const, detail: `lower entry, reconstructed support, perch_ready; released-pin next action: ${attack.summary}` };
  } catch (error) { primary = error; throw error; }
  finally {
    unsubscribe?.();
    if (pinned) {
      try {
        bot.chat(`/tag ${selector} remove ${params.tag}`);
        if (!await confirm(context, `unless entity ${selector}`, "cleanup")) throw new Error("Fixture phase pin cleanup was not acknowledged");
      } catch (error) {
        if (primary !== undefined) context.log?.(`Fixture cleanup failed: ${String(error)}`);
        else throw error;
      }
    }
  }
}
