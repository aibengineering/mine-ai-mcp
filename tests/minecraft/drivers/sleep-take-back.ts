import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";

/**
 * One sleep in a night the server does not skip, then what the take-back did with the bed `sleep` placed: `taken`,
 * `kept_region` (a region protected first, over the bed), or `none` (no take-back answer: the bed stays, or a day sleep).
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = z.strictObject({
    protect: z.strictObject({ corner_a: arenaCell(context.arena), corner_b: arenaCell(context.arena), label: z.string() }).optional(),
    expectTakeBack: z.enum(["taken", "kept_region", "none"]),
  }).parse(context.scenario.params);
  if (params.protect) {
    const region = await context.call("protect_region", {
      corner_a: params.protect.corner_a, corner_b: params.protect.corner_b, label: params.protect.label,
      reason: "The take-back scene keeps the bed inside this region.",
    });
    if (region.result.status !== "succeeded") return { status: "failed", detail: region.summary };
  }
  const { bot } = context;
  const startAge = bot.time.age;
  const output = await context.call("sleep", {});
  const sleep = (output.result as { sleep?: { observation?: string; bedTakeBack?: { outcome: string } } }).sleep;
  const outcome = sleep?.bedTakeBack?.outcome ?? "none";
  const read = `status=${output.result.status} outcome=${outcome} observation=${JSON.stringify(sleep?.observation)} after ${bot.time.age - startAge} server ticks`;
  context.log?.(read);
  const passed = output.result.status === "succeeded" && outcome === params.expectTakeBack;
  return { status: passed ? "succeeded" : "failed", detail: `${read}; ${output.summary}` };
}
