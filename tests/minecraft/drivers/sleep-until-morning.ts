import type { ClientCompletion } from "mine-labs/client";
import { isBedSleepTime } from "../../../src/world/daylight.ts";
import type { ScenarioContext } from "../scenario.ts";

/** One sleep in a night the server does not skip: the action answers only once the night is over and she is up. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const startAge = bot.time.age;
  const output = await context.call("sleep", {});
  const sleep = (output.result as { sleep?: { asleep?: boolean; morning?: boolean } }).sleep;
  const read = `status=${output.result.status} morning=${String(sleep?.morning)} asleep=${String(sleep?.asleep)} sleeping=${bot.isSleeping} timeOfDay=${bot.time.timeOfDay} after ${bot.time.age - startAge} server ticks`;
  context.log?.(read);
  const morning = output.result.status === "succeeded" && sleep?.morning === true && sleep.asleep === false && !bot.isSleeping && !isBedSleepTime(bot.time.timeOfDay);
  return { status: morning ? "succeeded" : "failed", detail: `${read}; ${output.summary}` };
}
