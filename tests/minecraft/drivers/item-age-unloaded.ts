// Measure an item's lifetime in loaded and unloaded chunks on the trial server.
import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import { z } from "zod";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import { createMeasureReader, waitForCommandReply } from "../contract/checks/combat-data-measure.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

const params = z.strictObject({ rate: z.number().int().positive() });
const TAG = "item_age_trial";
/** This measurement needs the view distance sent by a real trial server. */
export const requiresServerViewDistance = true;

/** Read the server's own command reply, with a stopped-server bound. */
async function reply(bot: Bot, command: string, match: RegExp, ticks: number, signal?: AbortSignal): Promise<string> {
  let answer: string | undefined;
  const listener = (message: string) => { if (match.test(message)) answer = message; };
  bot.on("messagestr", listener);
  try {
    signal?.throwIfAborted();
    bot.chat(command);
    await waitForCommandReply(bot, () => answer !== undefined, { observedTicks: ticks, stallMs: 120_000, signal });
    return answer!;
  } finally { bot.off("messagestr", listener); }
}

/** Advance the trial server and wait for its completion report before inspecting anything. */
async function sprint(bot: Bot, ticks: number, signal?: AbortSignal): Promise<string> {
  return reply(bot, `/tick sprint ${ticks}`, /^\[Server: Sprint completed with /u, ticks + SERVER_ANSWER_TICKS * 2, signal);
}

/** Count the tagged item on the server, not just in the client's entity cache. */
async function itemCount(bot: Bot, signal?: AbortSignal): Promise<number> {
  const [reading] = await createMeasureReader({ bot }).read([`if entity @e[type=minecraft:item,tag=${TAG}]`], signal);
  return reading!.raw;
}

/** Summon one non-collectable item next to the actor and verify its server-side presence. */
async function drop(bot: Bot, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  bot.chat(`/summon minecraft:item ~4 ~ ~ {Tags:["${TAG}"],PickupDelay:32767s,Item:{id:"minecraft:stone",count:1}}`);
  assert.equal(await itemCount(bot, signal), 1, "the dropped item was not created");
}

/** The actor walks beyond the server view distance and then returns to the site. */
async function walk(context: ScenarioContext, x: number, z: number): Promise<void> {
  context.signal?.throwIfAborted();
  const output = await context.call("navigate", { x, y: -60, z, range: 1 }, { signal: context.signal });
  assert.equal(output.result.status, "succeeded", output.summary);
}

export async function run(context: ScenarioContext) {
  const { bot } = context;
  const logMessage = (message: string) => context.log?.(`server message: ${message}`);
  const { rate } = params.parse(context.scenario.params);
  const origin = bot.entity.position.clone();
  const viewDistance = (bot.game as typeof bot.game & { serverViewDistance?: number }).serverViewDistance;
  assert.ok(viewDistance !== undefined && Number.isInteger(viewDistance), "server did not send its view distance");
  const distance = (viewDistance + 3) * 16;
  const evidence: string[] = [];
  bot.on("messagestr", logMessage);
  try {
    const rateReply = await reply(bot, "/tick query", /^Target tick rate: /u, SERVER_ANSWER_TICKS, context.signal);
    evidence.push(rateReply);
    assert.match(rateReply, new RegExp(`^Target tick rate: ${rate}(?:\\.0+)? per second`, "u"));
    context.signal?.throwIfAborted();
    bot.chat("/forceload remove all");
    const [players] = await createMeasureReader({ bot }).read(["if entity @a"], context.signal);
    assert.equal(players!.raw, 1, "another player may keep the item's chunk loaded");
    await drop(bot, context.signal);
    evidence.push(await sprint(bot, 5900, context.signal));
    assert.equal(await itemCount(bot, context.signal), 1, "loaded item absent after 5900 ticks");
    evidence.push(await sprint(bot, 200, context.signal));
    assert.equal(await itemCount(bot, context.signal), 0, "loaded item present after 6100 ticks");
    await drop(bot, context.signal);
    await walk(context, Math.floor(origin.x + distance), Math.floor(origin.z));
    assert.ok(bot.entity.position.x - origin.x > (viewDistance + 2) * 16);
    const [loaded] = await createMeasureReader({ bot }).read([`if loaded ${Math.floor(origin.x + 4)} -60 ${Math.floor(origin.z)}`], context.signal);
    assert.equal(loaded!.present, false, "the item's chunk remained loaded");
    evidence.push(await sprint(bot, 6100, context.signal));
    await walk(context, Math.floor(origin.x), Math.floor(origin.z));
    assert.equal(await waitServerTicks(bot, SERVER_ANSWER_TICKS, { signal: context.signal }), "moved");
    assert.ok(bot.blockAt(origin.offset(4, -1, 0)), "the item site's column did not load");
    const unloaded = await itemCount(bot, context.signal);
    evidence.push(`unloaded item ${unloaded === 1 ? "present" : "gone"}; view distance ${viewDistance}; walk ${distance} blocks`);
    return { status: "succeeded" as const, detail: evidence.join("; ") };
  } finally {
    try { await reply(bot, "/tick rate 20", /^Set the target tick rate to 20(?:\.0+)? per second/u, SERVER_ANSWER_TICKS); }
    finally { bot.off("messagestr", logMessage); }
  }
}
