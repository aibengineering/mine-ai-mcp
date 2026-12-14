// Edges of the native craft lifetime that the T4 fixtures left unmeasured, on the real server (plan r52 T4b): an abort between the
// result take and its answer, a full inventory at a cancel, a death at the table, a cancel after the 2x2 take, a reflex
// during a 2x2 craft. Each mode ends with a successor craft. Seams: craft-lifetime-seams.ts (T4) and craft-lifetime-edge-seams.ts.
import assert from "node:assert/strict";
import { z } from "zod";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { installSeams, type Seams } from "./craft-lifetime-seams.ts";
import {
  freeSlots, holdTakeAnswers, recordNativeOutcomes, serverCarries, serverHasDropped, type NativeOutcomes,
} from "./craft-lifetime-edge-seams.ts";
import { observeDeaths } from "./deaths.ts";
import {
  ACTION_TICKS, becomes, cancelCraft, carried, craftItem, parkedBefore, releaseHeldCall, reflexTakesBody, settle, successorCrafts, waited,
} from "./craft-lifetime-steps.ts";

type Mode = (context: ScenarioContext, seams: Seams, natives: NativeOutcomes) => Promise<string>;

// The request's own credit (`gained`) is not read here: a cancelled request's result carries no craft line. The receipt the
// executor hears is counted instead (`CraftCall.receipts`); the cap of the credit by the carried gain is unit-tested (r52 T3).
const SPRUCE_PLANKS = 12;

/**
 * The abandoned native call is rejected, never fulfilled: a fulfilled one went on writing after its attempt ended. Its message is
 * the lifetime's (`Crafting was abandoned`) or the window check's when the store resumes on a closed window, both a refusal to write.
 */
function assertAbandoned(natives: NativeOutcomes, index: number): void {
  const ended = natives.ended[index] ?? "no such native call";
  assert.match(ended, /^rejected: /u, `the native call was not abandoned (${ended})`);
}

/** The take's click is written and its answer parked, then the abort: the abandoned table's take is still confirmed read-only. */
async function receiptClose(context: ScenarioContext, seams: Seams, natives: NativeOutcomes): Promise<string> {
  const { bot } = context;
  const answers = holdTakeAnswers(bot, seams);
  const crafting = craftItem(context, "spruce_stairs", 4);
  const windowId = await parkedBefore({ reached: answers.written }, crafting, "the craft");
  const table = bot.currentWindow;
  assert.equal(table?.id, windowId, "the take was written on a window that is not the current table");
  await cancelCraft(context);
  await becomes(bot, "close of the abandoned table", () => bot.currentWindow !== table);
  const call = seams.crafts.at(-1)!;
  const closes = seams.writes.count("close_window", windowId);
  seams.writes.reset(100);
  answers.release();
  await becomes(bot, "end of the abandoned native call", () => call.done, ACTION_TICKS);
  assertAbandoned(natives, seams.crafts.length - 1);
  assert.equal(closes, 1, `the table was closed ${closes} times, not once`);
  assert.equal(call.receipts, 1, "the take's answer, read after the abandonment, gave no receipt");
  assert.equal(call.atEnd?.clicks, 0, `the abandoned call wrote window clicks after the take: ${call.atEnd?.detail}`);
  await crafting;
  await settle(bot);
  const stairs = await serverCarries(bot, "spruce_stairs");
  assert.equal(stairs, 4, "the taken output is not carried at the server");
  await successorCrafts(context);
  return `abort after the take click: one receipt (${call.receipts}), ${stairs} stairs at the server, successor crafted`;
}

/** The output is on the cursor and no slot is free: the server drops it at the close. Where it went and the receipt are measured, not assumed. */
async function closeFull(context: ScenarioContext, seams: Seams, natives: NativeOutcomes): Promise<string> {
  const { bot } = context;
  const held = seams.hold({ nth: 2 });
  const crafting = craftItem(context, "spruce_stairs", 4);
  const table = await parkedBefore(held, crafting, "the craft");
  assert.equal(table.selectedItem?.name, "spruce_stairs", "the second cursor store is not the output's");
  const free = freeSlots(table);
  // One command fills every free slot (a burst of commands is kicked as spam).
  if (free > 0) bot.chat(`/give @s minecraft:cobblestone ${free * 64}`);
  await becomes(bot, "every slot filled", () => freeSlots(table) === 0, ACTION_TICKS);
  const first = await cancelCraft(context);
  await becomes(bot, "close of the cancelled craft's table", () => bot.currentWindow !== table);
  assert.equal(seams.writes.count("close_window", table.id), 1, "the table was not closed exactly once");
  await releaseHeldCall(bot, seams, held);
  await crafting;
  assertAbandoned(natives, seams.crafts.length - 1);
  const receipts = seams.crafts.at(-1)!.receipts;
  await settle(bot);
  const inInventory = await serverCarries(bot, "spruce_stairs");
  const onGround = await serverHasDropped(bot, "spruce_stairs");
  assert.ok(inInventory === 4 || onGround, `the taken output is neither carried (${inInventory}) nor lying dropped at the server`);
  // Setup: the filler goes and the dropped output with it, so the successor's count is its own.
  bot.chat("/clear @s minecraft:cobblestone");
  bot.chat("/kill @e[type=minecraft:item,distance=..6]");
  await becomes(bot, "filler cleared", () => carried(bot, "cobblestone") === 0, ACTION_TICKS);
  await successorCrafts(context);
  return `free slots ${free}: output at the server ${inInventory} in inventory, dropped ${onGround}; receipts ${receipts}; cancel ${first.result.status}; successor crafted`;
}

/** The actor dies holding the cursor of its table: nothing is written after the death, no receipt is heard for an output the server does not carry. */
async function deathCursor(context: ScenarioContext, seams: Seams, natives: NativeOutcomes): Promise<string> {
  const { bot } = context;
  const seen = observeDeaths(bot);
  try {
    const held = seams.hold();
    const crafting = craftItem(context, "spruce_stairs", 4);
    await parkedBefore(held, crafting, "the craft");
    bot.chat("/kill @s");
    await becomes(bot, "death of the actor", () => seen.deaths.length === 1, ACTION_TICKS);
    const done = await crafting;
    assert.equal(done.result.status, "cancelled", `the craft killed mid-way read ${done.result.status}: ${done.summary}`);
    await releaseHeldCall(bot, seams, held);
    assertAbandoned(natives, seams.crafts.length - 1);
    const receipts = seams.crafts.at(-1)!.receipts;
    await becomes(bot, "respawn of the actor", () => seen.respawns.length === 1, ACTION_TICKS);
    // Each receipt stands for four stairs the server must carry (keepInventory is off: after the death it carries none).
    const stairs = await serverCarries(bot, "spruce_stairs");
    assert.ok(receipts * 4 <= stairs, `${receipts} receipts for ${stairs} stairs carried at the server after the death`);
    bot.chat(`/give @s minecraft:spruce_planks ${SPRUCE_PLANKS}`);
    await becomes(bot, "re-given planks", () => carried(bot, "spruce_planks") === SPRUCE_PLANKS);
    await successorCrafts(context);
    return `death at the cursor: no click after it, receipts ${receipts}, ${stairs} stairs carried, craft after the respawn succeeded`;
  } finally {
    seen.dispose();
  }
}

/** A 2x2 craft cancelled with its output on the cursor: the close of window 0 gives the output back at the server. */
async function playerCancelTaken(context: ScenarioContext, seams: Seams, natives: NativeOutcomes): Promise<string> {
  const { bot } = context;
  const held = seams.hold({ player: true, nth: 2 });
  const crafting = craftItem(context, "oak_planks", 4);
  const window = await parkedBefore(held, crafting, "the 2x2 craft");
  assert.equal(window.selectedItem?.name, "oak_planks", "the second cursor store is not the output's");
  await cancelCraft(context);
  await crafting;
  const returned = await serverCarries(bot, "oak_planks");
  await releaseHeldCall(bot, seams, held);
  assertAbandoned(natives, seams.crafts.length - 1);
  assert.equal(returned, 4, "the output of the cancelled 2x2 craft was not returned to the server's inventory");
  await successorCrafts(context, "oak_planks", 4);
  return `2x2 cancelled after its take: ${returned} planks at the server after the close, successor crafted`;
}

/** The reflex claims the body while a 2x2 craft holds its input in the grid and on the cursor: the resume plans with it back. */
async function resume2x2(context: ScenarioContext, seams: Seams, natives: NativeOutcomes): Promise<string> {
  const { bot } = context;
  const held = seams.hold({ player: true });
  const crafting = craftItem(context, "oak_planks", 8);
  // The window as the call parks: both logs are out of the inventory, one in the grid (slots 1-4) and one on the cursor.
  const parkedWith = held.reached.then((window) => ({
    cursor: window.selectedItem?.count ?? 0,
    grid: window.slots.slice(1, 5).reduce((sum, item) => sum + (item?.count ?? 0), 0),
  }));
  const reflex = await reflexTakesBody(context, seams, held, crafting);
  assert.deepEqual(await parkedWith, { cursor: 1, grid: 1 }, "the logs were not in the grid and on the cursor when the call parked");
  assert.equal(reflex.bodyOwner, "hostile_reflex", "the reflex does not hold the body after its claim");
  await releaseHeldCall(bot, seams, held);
  assertAbandoned(natives, 0);
  const done = await crafting;
  assert.equal(done.result.status, "succeeded", `resumed 2x2 craft: ${done.summary}`);
  assert.ok(done.interruptions?.some((line) => line.includes("HOSTILE_CONTACT")), `no recorded HOSTILE_CONTACT: ${JSON.stringify(done.interruptions)}`);
  // The request waited for the fight: it made no native call until the reflex let go of the body (then the claim's one parked call).
  assert.equal(reflex.callsWhenReleased, 1, "the request crafted while the reflex held the body");
  await settle(bot);
  assert.equal(await serverCarries(bot, "oak_planks"), 8, "the resumed 2x2 craft did not end with exactly eight planks at the server");
  assert.equal(await serverCarries(bot, "oak_log"), 0, "a log was left over at the server");
  return `reflex outcomes ${reflex.outcomes}, native calls ${seams.crafts.length}`;
}

const MODES: Record<string, Mode> = {
  "receipt-close": receiptClose, "close-full": closeFull, "death-cursor": deathCursor, "player-cancel-taken": playerCancelTaken, "resume-2x2": resume2x2,
};
const paramsSchema = z.strictObject({ mode: z.enum(Object.keys(MODES) as [string, ...string[]]) });

export const run: ScenarioRun = async (context) => {
  const { mode } = paramsSchema.parse(context.scenario.params);
  const seams = installSeams(context.bot);
  const natives = recordNativeOutcomes(context.bot, seams);
  try {
    const detail = await MODES[mode]!(context, seams, natives);
    context.log?.(`${mode}: ${detail}`);
    return { status: "succeeded", detail };
  } finally {
    context.log?.(`waits (ticks of world age): ${waited.splice(0).join("; ")}`);
    seams.dispose();
  }
};
