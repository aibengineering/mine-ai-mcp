// The scene of the native craft lifetime tests: a fake bot with native crafting, its sent packets and what a craft may leave.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createRequire } from "node:module";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "./fake-bot/index.js";

const require = createRequire(import.meta.url);
type FakeBot = ReturnType<typeof createFakeBot>["bot"];
export type Window = FakeBot["inventory"];
export type Permit = { readonly window: Window; readonly assertMayWrite: () => void };
export type Output = { readonly id: number; readonly count: number };
export interface Lifetime {
  readonly abandoned: boolean; readonly table: Window | null;
  write<T>(window: Window, invoke: (permit: Permit) => T): T;
  openTable(activate: (send: (use: () => void) => void) => Promise<void>): Promise<Window>;
  roundTrip(): Promise<boolean>;
  taken(output: Output): void;
  confirmStored(window: Window): Promise<void>;
  finish(): Promise<void>; dispose(): void;
}
export type LifetimeOptions = { signal?: AbortSignal; onCrafted?: (output: Output) => void };
type LifetimeModule = { createCraftLifetime: (bot: FakeBot, options?: LifetimeOptions) => Lifetime };
/** Native calls with the private arguments the patch adds. */
export type NativeCalls = {
  craft(recipe: unknown, count: number, table: unknown, options?: LifetimeOptions): Promise<void>;
  putSelectedItemRange(start: number, end: number, window: Window, slot: null, permit?: Permit): Promise<void>;
  putAway(slot: number, permit?: Permit): Promise<void>;
};

export const ABANDONED = /Crafting was abandoned \(cancelled or disconnected\): it sends no more inventory clicks/u;
export const CHEST = new Vec3(3, 64, 0);
export const OTHER_CHEST = new Vec3(3, 64, 1);
export const TABLE = new Vec3(3, 64, -1);
/** The first hotbar slot of the player window: a click there waits out a recent dig for 500 ms. */
export const HOTBAR = 36;
/** Longer than every wait a case can leave behind: the window-open and `putAway` waits are 20 s. */
export const PAST_OLD_DEADLINES_MS = 25_000;

/** A bot between two chests and a crafting table, with two logs in the hotbar, native crafting and an installed clock. */
export function craftScene(ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked", startMs: 100_000 });
  const installed = clock.install();
  const harness = createFakeBot({
    clock, server: { ticksPerSecond }, position: new Vec3(1.5, 64, 0.5),
    cells: { "3,64,0": "chest", "3,64,1": "chest", "3,64,-1": "crafting_table" },
    slots: { [HOTBAR]: { name: "oak_log", count: 2 } },
    containers: { "3,64,0": {}, "3,64,1": { dirt: 5 } },
  });
  const { bot } = harness;
  // The fake installs Mineflayer's window plugins and watches the player window at the first window call: before the listener counts.
  void bot.closeWindow(bot.inventory);
  bot.loadPlugin(require("mineflayer/lib/plugins/craft.js"));
  const sent: string[] = [];
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name: string, data: unknown) => {
    if (name === "window_click" || name === "block_place") sent.push(name);
    if (name === "close_window") sent.push(`close_window ${(data as { windowId: number }).windowId}`);
    return write(name, data);
  };
  const open = (cell: Vec3) => clock.settle(bot.openContainer(bot.blockAt(cell)!), 5_000) as unknown as Promise<Window>;
  const caller = new AbortController();
  const receipts: Output[] = [];
  /** A craft call's lifetime, under the scene's caller signal and receipt list. */
  const lifetime = () => (require("mineflayer/lib/plugins/craft-lifetime.js") as LifetimeModule)
    .createCraftLifetime(bot, { signal: caller.signal, onCrafted: (output) => void receipts.push(output) });
  const emitters = [bot, bot._client, bot.inventory].map((emitter) => ({ emitter, added: listenersAddedSince(emitter) }));
  /** The bot, its client and its inventory hold the listeners they held before any craft, now. */
  const noListenerAdded = () => {
    for (const { emitter, added } of emitters) for (const event of emitter.eventNames()) assert.equal(added(String(event)), 0, `${String(event)} listeners differ from the scene's own`);
  };
  /** No listener of an ended craft stays, and nothing more is sent once the clock is past every old deadline. */
  const nothingLeft = async () => {
    const written = sent.length;
    await clock.advance(PAST_OLD_DEADLINES_MS, 500);
    assert.equal(sent.length, written, "a packet was sent after the craft had ended");
    noListenerAdded();
    assert.equal(getEventListeners(caller.signal, "abort").length, 0, "an abort listener was left on the caller's signal");
  };
  return { ...harness, native: bot as unknown as NativeCalls, sent, open, caller, receipts, lifetime, noListenerAdded, nothingLeft, [Symbol.dispose]: () => installed[Symbol.dispose]() };
}
export type CraftScene = ReturnType<typeof craftScene>;

/** A player's main slots and hotbar, in the player window and, in this order, at the end of every other window. */
const PLAYER_MAIN_START = 9;
const PLAYER_SLOT_COUNT = 36;

type NotchItems = { toNotch(item: unknown): unknown };
type WindowKinds = { windows: Record<string, { type: unknown }>; createWindow(id: number, type: string, title: string): { slots: unknown[]; inventoryStart: number } };

/**
 * Orchestration stand-in, not a measured server answer: the fake server opens no window for a crafting table, so a case
 * serves one. `open_window` then `window_items` (the order of contract check `chest-open-take-close`), after a
 * `close_window` for a window still open (measured for a chest, then a table: facts `native-craft-window-ownership.md`;
 * a table, then a table, unverified). It answers no click and no craft: scenario `craft/craft-late-table.yaml` is the
 * real server's proof. Synchronous: nothing runs between its packets.
 */
export function serveWindow({ bot }: Pick<CraftScene, "bot">, windowId: number, menu = "minecraft:crafting"): void {
  const kinds = (require("prismarine-windows") as (registry: FakeBot["registry"]) => WindowKinds)(bot.registry);
  const items = (require("prismarine-item") as (registry: FakeBot["registry"]) => NotchItems)(bot.registry);
  const window = kinds.createWindow(windowId, menu, "");
  for (let index = 0; index < PLAYER_SLOT_COUNT; index += 1) window.slots[window.inventoryStart + index] = bot.inventory.slots[PLAYER_MAIN_START + index] ?? null;
  if (bot.currentWindow) bot._client.emit("close_window", { windowId: bot.currentWindow.id });
  const title = { type: "compound", value: { translate: { type: "string", value: "container.crafting" } } };
  bot._client.emit("open_window", { windowId, inventoryType: kinds.windows[menu]!.type, windowTitle: title });
  bot._client.emit("window_items", { windowId, stateId: 1, items: window.slots.map((item) => items.toNotch(item)), carriedItem: items.toNotch(null) });
}

/** How a native craft call ends, as text: its error message, or `resolved`. */
export const failureOf = (operation: Promise<unknown>) => operation.then(() => "resolved", (error: Error) => String(error.message ?? error));
/** One native craft of `name` under the scene's caller signal, on `table` or in the player window. */
export const nativeCraft = ({ bot, native, caller }: CraftScene, name: string, table: Vec3 | null) =>
  failureOf(native.craft(bot.recipesAll(bot.registry.itemsByName[name]!.id, null, table !== null)[0]!, 1, table === null ? undefined : bot.blockAt(table), { signal: caller.signal }));
