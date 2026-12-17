// Server waits and acknowledged commands shared by every driver and contract subject (not owned by one collection).
import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import { SERVER_ANSWER_TICKS, waitForWorldAge } from "../../../src/world/world-age.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

export type ClockContext = { readonly bot: Bot; readonly signal?: AbortSignal };

/** Await the actual server clock. */
export async function waitServerTicksOrStall(context: ClockContext, ticks: number, until?: () => boolean): Promise<string> {
  const result = await waitForWorldAge(context.bot, ticks, { wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS, signal: context.signal, until });
  assert.notEqual(result, "stalled", "server clock stalled");
  return result;
}

let commandOrdinal = 0;
/** A command requires an acknowledged server reply. */
export async function acknowledgedCommand(context: ClockContext, commands: readonly string[], query = "if entity @s"): Promise<boolean> {
  context.signal?.throwIfAborted();
  const prefix = `ack:${++commandOrdinal}:`;
  const key = `v_${context.bot.username}`;
  let answer: string | undefined;
  const onMessage = (text: string) => { if (text.startsWith(prefix)) answer = text.slice(prefix.length); };
  context.bot.on("messagestr", onMessage);
  try {
    for (const command of commands) context.bot.chat(`/${command}`);
    context.bot.chat(`/execute store success storage mine_ai:driver ${key} int 1 ${query}`);
    context.bot.chat(`/tellraw @s ${JSON.stringify([{ text: prefix }, { nbt: key, storage: "mine_ai:driver" }])}`);
    assert.equal(await waitServerTicksOrStall(context, SERVER_ANSWER_TICKS, () => answer !== undefined), "until", "command reply missing");
    assert.match(answer!, /^[01]$/u, "malformed command reply");
    return answer === "1";
  } finally { context.bot.off("messagestr", onMessage); }
}
