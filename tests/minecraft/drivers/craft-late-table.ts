// A native table craft abandoned right after its table use: the late table is closed and the next crafts work.
import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Recipe } from "prismarine-recipe";
import { SERVER_ANSWER_TICKS, waitForWorldAge } from "../../../src/world/world-age.ts";
import { createMeasureReader } from "../contract/checks/combat-data-measure.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS, waitServerTicks } from "./server-ticks.ts";

type UseSender = { _sendBlockUse(block: Block): void };

const within = (bot: Bot, ticks: number, until: () => boolean) =>
  waitForWorldAge(bot, ticks, { until, wallMs: Number.POSITIVE_INFINITY, stallMs: DRIVER_CLOCK_STOPPED_MS });

/** Cancels a native table craft as its table use leaves; the ticks of world age from that send to the table's window. */
async function abandonAfterUse(bot: Bot, recipe: Recipe, table: Block, atAbort: () => void = () => {}): Promise<number> {
  const sender = bot as unknown as UseSender;
  const send = sender._sendBlockUse;
  const caller = new AbortController();
  let sentAge: number | null = null;
  let openedAfter: number | null = null;
  const onOpen = () => { if (sentAge !== null) openedAfter ??= bot.time.age - sentAge; };
  bot.on("windowOpen", onOpen);
  sender._sendBlockUse = (block) => {
    send.call(bot, block);
    sentAge = bot.time.age;
    caller.abort();
    atAbort();
  };
  try {
    await assert.rejects(bot.craft(recipe, 1, table, { signal: caller.signal }), /Crafting was abandoned/u);
    assert.notEqual(sentAge, null, "the table use was never sent");
    await within(bot, SERVER_ANSWER_TICKS, () => openedAfter !== null);
    assert.ok(openedAfter !== null && openedAfter <= SERVER_ANSWER_TICKS, `the used table's window did not arrive within 40 ticks (${openedAfter})`);
    return openedAfter;
  } finally {
    sender._sendBlockUse = send;
    bot.removeListener("windowOpen", onOpen);
  }
}

export const run: ScenarioRun = async (context) => {
  const { bot } = context;
  const block = (name: string) => {
    const found = bot.findBlock({ matching: bot.registry.blocksByName[name]!.id, maxDistance: 4 });
    assert.ok(found, `no ${name} in reach`);
    return found;
  };
  const recipeFor = (name: string, table: Block | null) => bot.recipesFor(bot.registry.itemsByName[name]!.id, null, 1, table)[0]!;
  const table = block("crafting_table");
  const stairs = recipeFor("spruce_stairs", table);

  const ticks = await abandonAfterUse(bot, stairs, table);
  context.log?.(`late table: windowOpen ${ticks} ticks of world age after the use`);
  await within(bot, SERVER_ANSWER_TICKS, () => bot.currentWindow === null);
  assert.ok(bot.currentWindow === null, "the abandoned craft's late table is still open");

  await bot.craft(recipeFor("oak_planks", null), 1);
  const next = await context.call("craft_item", { items: [{ item_name: "spruce_stairs", count: 4 }] });
  assert.equal(next.result.status, "succeeded", next.summary);

  // Measurements for the fact file, never gates: a measurement that throws is logged as failed.
  const measured = [
    await measurement("table over chest", () => tableOverChest(context, block("chest"), table)),
    await measurement("equip before the late table", () => equipBeforeLateTable(context, table, stairs)),
  ].join("; ");
  context.log?.(measured);
  return { status: "succeeded", detail: `late table after ${ticks} ticks; ${measured}` };
};

const measurement = (name: string, measure: () => Promise<string>) =>
  measure().catch((error: Error) => `${name} measurement failed: ${error.message}`);

/** Does the server close an open chest before it opens a used table? The window packets, in arrival order. */
async function tableOverChest({ bot }: ScenarioContext, chest: Block, table: Block): Promise<string> {
  const chestWindow = await bot.openContainer(chest);
  const packets: string[] = [];
  const onPacket = (data: { windowId?: number }, { name }: { name: string }) => {
    if (name === "open_window" || name === "close_window") packets.push(`${name} ${data.windowId}`);
  };
  bot._client.on("packet", onPacket);
  try {
    await bot.activateBlock(table);
    await within(bot, SERVER_ANSWER_TICKS, () => packets.some((packet) => packet.startsWith("open_window")));
    return `table used with chest window ${chestWindow.id} open: ${packets.join(", ")}`;
  } finally {
    bot._client.removeListener("packet", onPacket);
    if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
  }
}

/** What the server holds after an equip written between an abandoned use and its table: the click it was sent. */
async function equipBeforeLateTable({ bot }: ScenarioContext, table: Block, recipe: Recipe): Promise<string> {
  // An empty main-inventory slot: the crafts' outputs must stay for the goals.
  const slot = bot.inventory.firstEmptySlotRange(bot.inventory.inventoryStart, bot.inventory.hotbarStart);
  assert.ok(slot !== null, "no empty main-inventory slot for the equip measurement");
  const mainSlot = `inventory.${slot - bot.inventory.inventoryStart}`;
  bot.chat(`/item replace entity @s ${mainSlot} with minecraft:stick`);
  await waitServerTicks(bot, SERVER_ANSWER_TICKS, { until: () => bot.inventory.slots[slot]?.name === "stick" });
  const stick = bot.inventory.slots[slot];
  assert.equal(stick?.name, "stick", "no stick reached the main inventory");
  let equip = Promise.resolve("not started");
  const clicks: string[] = [];
  const client = bot._client;
  const write = client.write;
  const watching = function (this: unknown, name: string, data: { windowId?: number; slot?: number }) {
    if (name === "window_click") clicks.push(`window ${data.windowId} slot ${data.slot}${bot.currentWindow ? " with the table open" : ""}`);
    return write.call(this, name, data);
  } as typeof client.write;
  client.write = watching;
  try {
    const ticks = await abandonAfterUse(bot, recipe, table, () => {
      equip = bot.equip(stick!, "hand").then(() => "resolved", (error: Error) => `failed: ${error.message}`);
    });
    const outcome = await equip;
    await waitServerTicks(bot, SERVER_ANSWER_TICKS);
    const [held, stored] = await createMeasureReader({ bot })
      .read(["weapon.mainhand", mainSlot].map((place) => `if items entity @s ${place} minecraft:stick`));
    return `equip at the abort (table after ${ticks} ticks) ${outcome}; clicks [${clicks.join(", ")}]; server stick in hand ${held!.present}, ` +
      `in ${mainSlot} ${stored!.present}; client held ${bot.heldItem?.name ?? "nothing"}; current window ${bot.currentWindow?.id ?? "none"}`;
  } finally {
    if (client.write === watching) client.write = write;
  }
}
