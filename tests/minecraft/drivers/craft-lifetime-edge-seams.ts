// Test-only seams of the edge fixtures (plan r52 T4b): hold the server's answers to the result take, record how each native
// call ended, and read where items went by the server's own command answers. Each restores what it wrapped at the seams' dispose.
import type { Bot } from "mineflayer";
import { waitServerTicks } from "./server-ticks.ts";
import { SETTLE_TICKS } from "./craft-lifetime-steps.ts";
import type { Seams } from "./craft-lifetime-seams.ts";

type Window = NonNullable<Bot["currentWindow"]>;
const HELD_ANSWERS = new Set(["set_slot", "window_items", "set_cursor_item"]);

/** The server's answers to the table's result-take click, parked after the click was written. `written` carries the table's window id. */
export interface TakeAnswers {
  written: Promise<number>;
  /** Hand the parked answers to the client, in the order they came. */
  release(): void;
}

/**
 * Parks every slot and cursor answer from the moment the table's result slot (slot 0 of a non-player window) is clicked
 * until `release`: the abort then lands between the take's write and its answer, with no race against the server.
 * A transport seam like craft-lifetime-seams.ts's: the server's answers are real, only their arrival is ordered.
 */
export function holdTakeAnswers(bot: Bot, seams: Seams): TakeAnswers {
  const client = bot._client;
  const { write, emit } = client;
  let holding = false;
  // One take only: after `release` the successor's take answers pass (a seam that parked them would end that craft at its 5 s bound).
  let spent = false;
  const parked: unknown[][] = [];
  let written!: (windowId: number) => void;
  const takeWritten = new Promise<number>((resolve) => { written = resolve; });
  client.write = function (this: unknown, name: string, data: { windowId?: number; slot?: number }) {
    const result = write.call(this, name, data);
    if (!holding && !spent && name === "window_click" && data.slot === 0 && data.windowId !== 0 && data.windowId !== undefined) {
      holding = true;
      written(data.windowId);
    }
    return result;
  } as typeof client.write;
  client.emit = function (this: unknown, name: string, ...args: unknown[]) {
    if (holding && HELD_ANSWERS.has(name)) { parked.push([name, ...args]); return true; }
    return (emit as (...rest: unknown[]) => boolean).call(this, name, ...args);
  } as typeof client.emit;
  const release = () => {
    holding = false;
    spent = true;
    for (const [name, ...args] of parked.splice(0)) (emit as (...rest: unknown[]) => boolean).call(client, name, ...args);
  };
  seams.defer(() => {
    release();
    if (client.write !== write) client.write = write;
    if (client.emit !== emit) client.emit = emit;
  });
  return { written: takeWritten, release };
}

/** How one native `bot.craft` call ended: it returned, or threw this message. */
export interface NativeOutcomes {
  /** One entry per native call, in order: `fulfilled`, `rejected: <message>` or `running`. */
  readonly ended: string[];
}

/** Wraps `bot.craft` (over the seams' own wrapper) to record the outcome of each call. */
export function recordNativeOutcomes(bot: Bot, seams: Seams): NativeOutcomes {
  const ended: string[] = [];
  const craft = bot.craft;
  bot.craft = ((...args: Parameters<Bot["craft"]>) => {
    const at = ended.push("running") - 1;
    const crafting = craft.apply(bot, args);
    crafting.then(() => { ended[at] = "fulfilled"; }, (error: unknown) => { ended[at] = `rejected: ${String(error)}`; });
    return crafting;
  }) as Bot["craft"];
  seams.defer(() => { bot.craft = craft; });
  return { ended };
}

/** The empty slots of the window's inventory part (the 27 main and 9 hotbar slots). */
export function freeSlots(window: Window): number {
  let free = 0;
  for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot += 1) if (!window.slots[slot]) free += 1;
  return free;
}

const COUNT_OBJECTIVE = "craftedge";

/**
 * The count of an item the server holds for this player: `clear ... 0` counts and removes nothing, its result is stored in
 * the actor's own score and told back privately (command feedback is off on the bench). The answer comes after every packet we
 * sent before it. Needs an op actor.
 */
export async function serverCarries(bot: Bot, item: string): Promise<number> {
  let count: number | null = null;
  const onMessage = (message: string) => {
    const found = /^craft-edge-count:(\d+)$/u.exec(message);
    if (found) count = Number(found[1]);
  };
  bot.on("messagestr", onMessage);
  try {
    bot.chat(`/scoreboard objectives add ${COUNT_OBJECTIVE} dummy`);
    bot.chat(`/execute store result score @s ${COUNT_OBJECTIVE} run clear @s minecraft:${item} 0`);
    bot.chat(`/tellraw @s [{"text":"craft-edge-count:"},{"score":{"name":"@s","objective":"${COUNT_OBJECTIVE}"}}]`);
    const seen = await waitServerTicks(bot, SETTLE_TICKS, { until: () => count !== null });
    if (count === null) throw new Error(`the server did not answer a count of ${item} (${seen})`);
    return count;
  } finally {
    bot.off("messagestr", onMessage);
  }
}

/** Whether an item entity of that kind lies within six blocks (this lane's: lanes are 512 apart), by a private witness. */
export async function serverHasDropped(bot: Bot, item: string): Promise<boolean> {
  let answer: boolean | null = null;
  const onMessage = (message: string) => {
    if (message === "craft-edge-dropped") answer = true;
    if (message === "craft-edge-not-dropped") answer = false;
  };
  const selector = `@e[type=minecraft:item,distance=..6,nbt={Item:{id:"minecraft:${item}"}}]`;
  bot.on("messagestr", onMessage);
  try {
    bot.chat(`/execute if entity ${selector} run tellraw @s {"text":"craft-edge-dropped"}`);
    bot.chat(`/execute unless entity ${selector} run tellraw @s {"text":"craft-edge-not-dropped"}`);
    const seen = await waitServerTicks(bot, SETTLE_TICKS, { until: () => answer !== null });
    if (answer === null) throw new Error(`the server did not answer whether ${item} lies dropped (${seen})`);
    return answer;
  } finally {
    bot.off("messagestr", onMessage);
  }
}
