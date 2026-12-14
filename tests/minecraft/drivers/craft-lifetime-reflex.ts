// The native craft lifetime when the hostile reflex takes the body: resume, request cancel, credit by receipt.
import assert from "node:assert/strict";
import { z } from "zod";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import type { Seams } from "./craft-lifetime-seams.ts";
import {
  ACTION_TICKS, FIGHT_TICKS, KILL_CONTACTS, becomes, carried, contactAlive, craftItem, reflexTakesBody, releaseHeldCall, settle,
  successorCrafts, totalReceipts,
} from "./craft-lifetime-steps.ts";

const gainedSchema = z.object({ craft: z.object({ items: z.array(z.object({ gained: z.number() })) }) });

export async function reflexResume(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  const held = seams.hold();
  const crafting = craftItem(context, "spruce_stairs", 4);
  const reflex = await reflexTakesBody(context, seams, held, crafting);
  assert.equal(reflex.bodyOwner, "hostile_reflex", "the reflex does not hold the body after its claim");
  await releaseHeldCall(bot, seams, held);
  const done = await crafting;
  assert.equal(done.result.status, "succeeded", `resumed craft: ${done.summary}`);
  assert.ok(done.interruptions?.some((line) => line.includes("HOSTILE_CONTACT")), `no recorded HOSTILE_CONTACT: ${JSON.stringify(done.interruptions)}`);
  assert.equal(reflex.callsWhenReleased, 1, "the request crafted while the reflex held the body");
  assert.ok(seams.crafts.length >= 2, "the request never resumed after the fight");
  assert.equal(carried(bot, "spruce_stairs"), 4, "the resumed craft did not end with exactly four stairs");
  return `reflex outcomes ${reflex.outcomes}, native calls ${seams.crafts.length}`;
}

export async function cancelDuringReflex(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  const held = seams.hold();
  // The request's own cancel, as an MCP client sends it: cancel_foreground_action would cancel the reflex that holds the body.
  // (The runner's cancel by request id, `cancelRequest`, is the unit-tested path of plan T3 step 5.)
  const request = new AbortController();
  const crafting = craftItem(context, "spruce_stairs", 4, request.signal);
  const reflex = await reflexTakesBody(context, seams, held, crafting);
  request.abort();
  await releaseHeldCall(bot, seams, held);
  const done = await crafting;
  assert.notEqual(done.result.status, "succeeded", `the cancelled request still finished: ${done.summary}`);
  await becomes(bot, "settled outcome of the claim", () => reflex.outcomes.length > 0, ACTION_TICKS);
  // The fight may take several claims: the body is free once the contact is dead and nobody holds it.
  await becomes(bot, "end of the fight", () => !contactAlive(bot) && reflex.bodyOwner === null, FIGHT_TICKS);
  await settle(bot);
  // Untouched: the reflex ended its fight by killing the contact, never by an abort, and the request did not craft in between.
  assert.equal(reflex.outcomes.at(-1), "fight/target_died", `the reflex's claim did not settle as a won fight: ${reflex.outcomes}`);
  assert.equal(reflex.callsWhenReleased, 1, "the cancelled request crafted while the reflex held the body");
  assert.equal(seams.crafts.length, 1, "the cancelled request resumed and crafted again");
  assert.equal(carried(bot, "spruce_stairs"), 0, "the cancelled request still crafted stairs");
  await successorCrafts(context);
  return "cancel while the reflex held the body: reflex won its fight, no resume, later craft succeeded";
}

/** Eight stairs: the reflex comes after the first application's output was stored; its credit must come from the receipt. */
export async function receiptResume(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  const held = seams.hold({ nth: 2, after: true });
  const crafting = craftItem(context, "spruce_stairs", 8);
  await reflexTakesBody(context, seams, held, crafting);
  assert.deepEqual(seams.crafts.map(({ receipts }) => receipts), [0], "a receipt came before the server round trip");
  seams.trail.push("released");
  await releaseHeldCall(bot, seams, held);
  const done = await crafting;
  assert.equal(done.result.status, "succeeded", `resumed craft: ${done.summary}`);
  // A fight may preempt the resumed attempt again before its take: that call is abandoned with no receipt, so a call count is not asserted.
  assert.equal(seams.crafts[0]!.receipts, 1, "the first application's receipt did not come");
  assert.equal(totalReceipts(seams), 2, `one receipt per stored application: calls ${JSON.stringify(seams.crafts)}`);
  const afterRelease = seams.trail.slice(seams.trail.indexOf("released") + 1);
  assert.ok(afterRelease.indexOf("answer") >= 0 && afterRelease.indexOf("answer") < afterRelease.indexOf("receipt"), `the first receipt came before a server answer after its storage: ${afterRelease}`);
  assert.equal(carried(bot, "spruce_stairs"), 8, "not exactly eight stairs");
  assert.equal(gainedSchema.parse(done.result).craft.items[0]!.gained, 8, "gained is not eight");
  return `receipts ${seams.crafts.map(({ receipts }) => receipts)}; ${await pickupBeforeTake(context, seams)}`;
}

/** The companion: the reflex comes before any take, and stairs picked up meanwhile are no crafted output. */
async function pickupBeforeTake(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  // One contact at a time (two would make the reflex evade), and the first fight may have moved the body from the table.
  bot.chat(KILL_CONTACTS);
  await becomes(bot, "death of the first contact", () => !contactAlive(bot));
  const home = await context.call("navigate", arenaActionInput({ x: 0, y: -59, z: 0 }, context.arena));
  assert.equal(home.result.status, "succeeded", `back to the start cell: ${home.summary}`);
  // Full health keeps the reflex's answer the same fight as before (a wounded body would evade).
  bot.chat("/effect give @s minecraft:instant_health 1 4 true");
  bot.chat("/clear @s spruce_stairs");
  bot.chat("/give @s spruce_planks 12");
  await becomes(bot, "second batch's planks", () => carried(bot, "spruce_planks") === 12 && carried(bot, "spruce_stairs") === 0);
  seams.crafts.splice(0);
  const held = seams.hold();
  const crafting = craftItem(context, "spruce_stairs", 8);
  await reflexTakesBody(context, seams, held, crafting);
  bot.chat("/give @s spruce_stairs 4");
  await becomes(bot, "picked-up stairs", () => carried(bot, "spruce_stairs") === 4);
  await releaseHeldCall(bot, seams, held);
  const done = await crafting;
  assert.equal(done.result.status, "succeeded", `resumed craft after the pickup: ${done.summary}`);
  assert.equal(seams.crafts[0]!.receipts, 0, "the call abandoned before its take gave a receipt");
  assert.equal(totalReceipts(seams), 2, `a pickup counted as crafted output: calls ${JSON.stringify(seams.crafts)}`);
  assert.equal(carried(bot, "spruce_stairs"), 12, "the pickup was credited as crafted: not eight crafted on top of four picked up");
  assert.equal(gainedSchema.parse(done.result).craft.items[0]!.gained, 8, "gained counted the pickup");
  return "pre-result: no receipt, pickup of four not credited, twelve carried";
}
