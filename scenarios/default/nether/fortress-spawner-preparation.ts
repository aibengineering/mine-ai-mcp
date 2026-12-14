// Collection-only native spawner resume, before the existing tagged-mob release.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { MineAiScenarioContext } from "../../src/scenario-client.ts";
import { observeFortressBody } from "./fortress-body-readiness.ts";
import { releaseThreats } from "./fortress-common.ts";

/** Block/storage declaration owned by this trial's disposable server, never a shared lane. */
export const fortressPreparationSpawnerSchema = z.strictObject({
  position: z.tuple([z.number().int(), z.number().int(), z.number().int()]),
  storage: z.string().regex(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/u),
});

/** T22m measured private predicates produce only this exact token, never a command echo. */
export function acceptSpawnerPreparationAnswer(text: string, expectedToken: string): boolean {
  return text === expectedToken;
}

type PreparationContext = Pick<MineAiScenarioContext, "bot" | "signal" | "scenario">;
type Spawner = z.output<typeof fortressPreparationSpawnerSchema>;
type Lifetime = ReturnType<typeof observeFortressBody>;
// T22m measured its predicates with this existing server-age budget and stopped-age backstop.
const PREPARATION_QUERY_TICKS = 120;

/** Share the exact native-state comparison sends with pre-snapshot declarations. */
export function fortressSpawnerCommands(spawner: Spawner, phase: "paused" | "resumed", token: string) {
  const storage = `storage ${spawner.storage}`, block = spawner.position.join(" ");
  const ignored = phase === "paused" ? "RequiredPlayerRange" : "Delay";
  const range = phase === "paused" ? ` if data block ${block} {RequiredPlayerRange:0s}` : "";
  return [
    `/data modify ${storage} expected set from ${storage} original`,
    `/data modify ${storage} observed set from block ${block}`,
    `/data remove ${storage} expected.${ignored}`,
    `/data remove ${storage} observed.${ignored}`,
    `/execute store success score #fortress_changed ml_query run data modify ${storage} expected set from ${storage} observed`,
    `/execute if block ${block} minecraft:spawner if data ${storage} original.RequiredPlayerRange${range} if score #fortress_changed ml_query matches 0 run tellraw @s ${JSON.stringify(token)}`,
  ] as const;
}

/** Compare full copied NBT: paused excludes range only; resumed excludes Delay only (T22m). */
async function witnessSpawner(context: PreparationContext, spawner: Spawner, body: Lifetime, phase: "paused" | "resumed") {
  const send = (command: string) => { body.assertAlive(); context.bot.chat(command); };
  // Preserve token allocation after the five prerequisites, as in the original sender.
  for (const command of fortressSpawnerCommands(spawner, phase, "").slice(0, -1)) send(command);
  const token = `fortress_spawner_${randomUUID()}`;
  let answered = false;
  const hear = (text: string) => { if (acceptSpawnerPreparationAnswer(text, token)) answered = true; };
  context.bot.on("messagestr", hear);
  try {
    send(fortressSpawnerCommands(spawner, phase, token)[5]);
    await body.wait(PREPARATION_QUERY_TICKS, () => answered);
  } finally { context.bot.off("messagestr", hear); }
}

/** Freeze the actual range restoration before acquisition without sending it. */
export function fortressResumeCommand(spawner: Spawner) {
  return `/data modify block ${spawner.position.join(" ")} RequiredPlayerRange set from storage ${spawner.storage} original.RequiredPlayerRange`;
}

/** Restore the saved native activation range once, then await unchanged tagged-AI release. */
export async function releaseFortressPreparation(context: PreparationContext): Promise<void> {
  const params = context.scenario.params as { preparationSpawner?: unknown };
  const spawner = fortressPreparationSpawnerSchema.parse(params.preparationSpawner);
  const body = observeFortressBody(context.bot, context.signal, () => {});
  try {
    await witnessSpawner(context, spawner, body, "paused");
    body.assertAlive();
    context.bot.chat(fortressResumeCommand(spawner));
    await witnessSpawner(context, spawner, body, "resumed");
    body.assertAlive();
    await releaseThreats({ bot: context.bot, signal: body.signal });
    body.assertAlive();
  } finally { body.close(); }
}
