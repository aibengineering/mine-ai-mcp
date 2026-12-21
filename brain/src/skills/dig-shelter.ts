// The model-callable shelter skill supplies objective, memory and liveness context to the shelter flow.
import type { Step } from "../actions.ts";
import { BEDTIME_START_TICK, DUSK_FROM_TICK } from "../agent/situations.ts";
import type { BotRuntime } from "../runtime-client.ts";
import { digShelterFlow } from "../shelter/dig-in.ts";
import type { SkillContext, SkillResult } from "../skills.ts";

/** Whether it is a night to shelter from: the game's night, or the evening before it. */
export async function shelterNight(runtime: Pick<BotRuntime, "status">): Promise<boolean> {
  const clock = (await runtime.status()).clock;
  // The runtime reports a phase only in the overworld (view-status.ts:75): no phase, no evening there (2026-11-16, F19).
  const evening = clock?.phase != null && clock.timeOfDay !== undefined && clock.timeOfDay >= DUSK_FROM_TICK && clock.timeOfDay < BEDTIME_START_TICK;
  return clock?.phase === "night" || evening;
}

/** Dig in when asked, protecting the objective's materials and remembering the finished hole. */
export async function digShelter(context: SkillContext, step: Extract<Step, { skill: "dig_shelter" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  return digShelterFlow({
    runtime: context.runtime,
    body: context.body,
    signal: context.signal,
    areas: context.areas ?? [],
    needed: context.needed?.(snapshot),
    owed: context.owed,
    alive: context.alive,
    dayCame: async () => !(await shelterNight(context.runtime)),
    onHole: context.rememberShelter,
  }, step, context.shelterExitRequested, context.shelterBegunByDay);
}
