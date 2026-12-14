// Native table and 2x2 crafts that are cancelled, replaced, abandoned late or timed out on the real server (plan r52 T4).
// Each mode parks the executor's native call at its cursor store, ends the attempt, then lets the old call go on:
// it must write nothing, leave the successor's window alone and leave the next craft working. The reflex modes are in
// craft-lifetime-reflex.ts, the shared waits and checks in craft-lifetime-steps.ts, the test-only seams in craft-lifetime-seams.ts.
import assert from "node:assert/strict";
import type { Block } from "prismarine-block";
import { z } from "zod";
import type { ScenarioCall, ScenarioContext, ScenarioRun } from "../scenario.ts";
import { installSeams, type Seams } from "./craft-lifetime-seams.ts";
import { cancelDuringReflex, receiptResume, reflexResume } from "./craft-lifetime-reflex.ts";
import { listenersAddedSince } from "../../../src/test-support/fake-bot/listener-counts.ts";
import {
  becomes, cancelCraft, craftItem, parkedBefore, releaseHeldCall, settle, successorCrafts, tableIn, waited,
} from "./craft-lifetime-steps.ts";

type Mode = (context: ScenarioContext, seams: Seams) => Promise<string>;

async function cursorCancel(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  const held = seams.hold();
  const crafting = craftItem(context, "spruce_stairs", 4);
  const table = await parkedBefore(held, crafting, "the craft");
  await cancelCraft(context);
  await becomes(bot, "close of the cancelled craft's table", () => bot.currentWindow !== table);
  await releaseHeldCall(bot, seams, held);
  await crafting;
  // No wait here: the server returns the table's planks as its answer to our close, and the successor's request waits
  // for that answer itself (`settlePendingNativeCrafts`, r52 T3b; without it 3 of 29 runs at 20 tps planned at once and ended `[CRAFT_MATERIALS_MISSING]`).
  await successorCrafts(context);
  return "cancelled at the table cursor: no stale click, successor crafted";
}

async function control(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  seams.writes.reset(100);
  await successorCrafts(context);
  await settle(bot);
  assert.equal(bot.currentWindow, null, "the finished craft left its table open");
  assert.deepEqual(seams.crafts.map(({ receipts }) => receipts), [1], "one application must give one receipt");
  return "four stairs, table closed, one receipt";
}

/** A successor opens a chest while the old call is parked; neither the call nor the executor may touch it. */
async function replaced(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  const chest = bot.findBlock({ matching: bot.registry.blocksByName.chest!.id, maxDistance: 4 });
  assert.ok(chest, "no chest in reach");
  for (const unwound of [false, true]) {
    const held = seams.hold();
    const crafting = craftItem(context, "spruce_stairs", 4);
    await parkedBefore(held, crafting, "the craft");
    const successor = await bot.openContainer(chest);
    if (unwound) {
      await cancelCraft(context);
      await crafting;
      assert.equal(bot.currentWindow, successor, "the cancelled executor's unwinding reset the successor's window");
    }
    await releaseHeldCall(bot, seams, held);
    await crafting;
    await settle(bot);
    assert.equal(bot.currentWindow, successor, "the old native call or the executor detached the successor's window");
    assert.equal(seams.writes.count("close_window"), 0, "the old call or its executor closed a window it did not own");
    bot.closeWindow(successor);
    await successorCrafts(context);
  }
  return "chest kept as current window through both release orders, successor crafted twice";
}

/** The native call itself, cancelled by its own signal: after its look, and as its table's window arrives. */
async function delayedOpen(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  const table = tableIn(bot);
  const recipe = bot.recipesFor(bot.registry.itemsByName.spruce_stairs!.id, null, 1, table)[0]!;
  const abandoned = /Crafting was abandoned/u;

  const afterLook = seams.holdAfterLook(table);
  const first = new AbortController();
  const native = bot.craft(recipe, 1, table, { signal: first.signal });
  await parkedBefore(afterLook, native, "the native craft");
  first.abort();
  await assert.rejects(native, abandoned);
  // The successor is parked at its own cursor store, so its table is open and current when the old look goes on.
  const successorHold = seams.hold();
  const successor = craftItem(context, "spruce_stairs", 4);
  const successorTable = await parkedBefore(successorHold, successor, "the successor craft");
  seams.writes.reset(100);
  afterLook.release();
  await afterLook.ended;
  await settle(bot);
  assert.equal(bot.currentWindow, successorTable, "the old call's late look replaced the successor's table");
  assert.equal(seams.writes.count("close_window"), 0, "the old call closed a window after its end, with the successor's table open");
  successorHold.release();
  assert.equal((await successor).result.status, "succeeded", "successor craft after the held look");
  assert.equal(seams.writes.count("block_place"), 0, "the abandoned call sent its table use after its end");

  // The window opens while the call is awaiting it: the abort comes from a listener registered after the call's own.
  const second = new AbortController();
  const sender = bot as unknown as { _sendBlockUse(block: Block): void };
  const send = sender._sendBlockUse;
  sender._sendBlockUse = (block) => {
    send.call(bot, block);
    bot.once("windowOpen", () => second.abort());
  };
  try {
    await assert.rejects(bot.craft(recipe, 1, table, { signal: second.signal }), abandoned);
  } finally {
    sender._sendBlockUse = send;
  }
  seams.writes.reset(100);
  await becomes(bot, "close of the late table", () => bot.currentWindow === null);
  await settle(bot);
  assert.equal(seams.writes.count("window_click"), 0, "the call abandoned as its table opened wrote a click");
  await successorCrafts(context);
  return "abandoned after the look and as the window opened: no use, no click, table closed, successor crafted twice";
}

async function playerCancel(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  const held = seams.hold({ player: true });
  const crafting = craftItem(context, "oak_planks", 4);
  const window = await parkedBefore(held, crafting, "the 2x2 craft");
  assert.equal(window, bot.inventory, "the 2x2 craft's cursor is not on the player window");
  await cancelCraft(context);
  await crafting;
  await releaseHeldCall(bot, seams, held);
  await successorCrafts(context, "oak_planks", 4);
  return "2x2 craft cancelled at its cursor: no stale click, successor crafted";
}

/** The server's answer to the result slot never reaches the client: the call ends at its own 5 s bound. */
async function nativeTimeout(context: ScenarioContext, seams: Seams): Promise<string> {
  const { bot } = context;
  const client = bot._client;
  const emit = client.emit;
  let tableId = -1;
  const clientAdded = listenersAddedSince(client);
  const botAdded = listenersAddedSince(bot);
  const onOpen = (window: { id: number }) => { tableId = window.id; seams.writes.reset(); };
  bot.on("windowOpen", onOpen);
  client.emit = function (this: unknown, name: string, ...args: unknown[]) {
    const data = args[0] as { windowId?: number; slot?: number } | undefined;
    if (name === "set_slot" && data?.windowId === tableId && data.slot === 0) return false;
    return (emit as (...rest: unknown[]) => boolean).call(this, name, ...args);
  } as typeof client.emit;
  let failed: ScenarioCall;
  try {
    failed = await craftItem(context, "spruce_stairs", 4);
  } finally {
    client.emit = emit;
    bot.removeListener("windowOpen", onOpen);
  }
  assert.notEqual(failed.result.status, "succeeded", "the craft finished with no result slot");
  assert.match(failed.summary, /did not update crafting result/u);
  assert.equal(bot.currentWindow, null, "the timed-out craft left a window open");
  assert.equal(seams.writes.count("close_window", tableId), 1, "the table was not closed exactly once");
  assert.equal(seams.writes.count("close_window") - seams.writes.count("close_window", tableId) - seams.writes.count("close_window", 0), 0, "a window the call did not own was closed");
  await successorCrafts(context);
  // Nothing left: the take observer's listeners and timer are gone with the settled call (T6).
  assert.deepEqual([clientAdded("set_slot"), clientAdded("end"), botAdded("windowClose"), botAdded("windowOpen")], [0, 0, 0, 0], "the timed-out craft left a listener behind");
  return `timed out once on table ${tableId}, successor crafted`;
}

const MODES: Record<string, Mode> = {
  "cursor-cancel": cursorCancel, control, replaced, "delayed-open": delayedOpen, "player-cancel": playerCancel,
  "reflex-resume": reflexResume, "receipt-resume": receiptResume, "cancel-during-reflex": cancelDuringReflex, "native-timeout": nativeTimeout,
};
const paramsSchema = z.strictObject({ mode: z.enum(Object.keys(MODES) as [string, ...string[]]) });

export const run: ScenarioRun = async (context) => {
  const { mode } = paramsSchema.parse(context.scenario.params);
  const seams = installSeams(context.bot);
  try {
    const detail = await MODES[mode]!(context, seams);
    context.log?.(`${mode}: ${detail}`);
    return { status: "succeeded", detail };
  } finally {
    context.log?.(`waits (ticks of world age): ${waited.splice(0).join("; ")}`);
    seams.dispose();
  }
};
