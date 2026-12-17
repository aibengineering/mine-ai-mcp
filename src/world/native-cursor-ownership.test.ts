/**
 * An inventory operation Mineflayer holds a window for writes nothing once that window is no longer the one its clicks
 * go to (`patches/mineflayer@...patch`, `inventory.js` `clickInWindow`). Before the guard, `putSelectedItemRange` read the
 * old window's cursor and clicked `bot.currentWindow || bot.inventory`: a craft cancelled at its storage step spins in
 * microtasks (reproduced 2026-11-29; the inferred, not captured, cause of two r52 heartbeat freezes). Mineflayer's own
 * `inventory.js` and the fake window server run here; the replacement window is a second chest the fake server opens.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { stackText } from "../test-support/fake-bot/item-variants.js";

type Window = Awaited<ReturnType<ReturnType<typeof createFakeBot>["bot"]["openContainer"]>>;

const NO_LONGER_ACTIVE = /^Inventory window is no longer active$/;
const CHEST = new Vec3(3, 64, 0);
const OTHER_CHEST = new Vec3(3, 64, 1);
const CELLS = { "3,64,0": "chest", "3,64,1": "chest" } as const;
/** A `generic_9x3` window: 27 chest slots, 27 main slots, then the hotbar. Clicks from 36 up wait out a recent dig. */
const PLAYER_START = 27;
const HOTBAR_START = 54;
/** The test's own brake: past this many writes the old code is spinning, and the write throws so the case ends in an assertion. */
const SPIN_BRAKE = 100;
/** Longer than every wait an operation here can leave: `putAway`'s 20 s event wait, a click's 5 s answer bound. */
const PAST_OLD_DEADLINES_MS = 25_000;

type SceneOptions = { readonly carried?: Record<string, number>; readonly slots?: Record<number, { name: string; count: number }>; readonly chest?: Record<string, number> };

/** 63 dirt in the first hotbar slot (window slot `HOTBAR_START`), one short of a full stack. */
const HOTBAR_DIRT = { 36: { name: "dirt", count: 63 } };
/** A bot between two real chests, on an installed mocked clock, with the first chest's window open. */
async function chestScene(ticksPerSecond: number, options: SceneOptions = {}) {
  const clock = createFakeClock({ mode: "mocked", startMs: 100_000 });
  const installed = clock.install();
  try {
    const harness = createFakeBot({
      clock,
      server: { ticksPerSecond },
      position: new Vec3(1.5, 64, 0.5),
      cells: CELLS,
      carried: options.carried ?? (options.slots === undefined ? { oak_log: 2 } : {}),
      slots: options.slots,
      containers: { "3,64,0": options.chest ?? {}, "3,64,1": { dirt: 5 } },
    });
    const open = (cell: Vec3) => clock.settle(harness.bot.openContainer(harness.bot.blockAt(cell)!), 5_000);
    const window = await open(CHEST);
    return { ...harness, window, open, [Symbol.dispose]: () => installed[Symbol.dispose]() };
  } catch (error) {
    installed[Symbol.dispose]();
    throw error;
  }
}

type Scene = Awaited<ReturnType<typeof chestScene>>;

/** Pick the first player stack of the scene's window onto its cursor, as native storage finds it after a craft's grid clicks. */
async function holdCarried({ bot, clock, window }: Scene): Promise<void> {
  const carried = window.slots.findIndex((item, slot) => slot >= window.inventoryStart && item !== null);
  assert.ok(carried >= 0, "the scene carries a stack");
  await clock.settle(bot.clickWindow(carried, 0, 0), 5_000);
  await clock.advance(500);
}

/** Every `window_click` written from now on, as `windowId/slot`; the brake throws past `SPIN_BRAKE`. */
function watchClicks({ bot }: Scene): string[] {
  const clicks: string[] = [];
  const write = bot._client.write.bind(bot._client);
  bot._client.write = (name: string, data: unknown) => {
    if (name === "window_click") {
      const { windowId, slot } = data as { windowId: number; slot: number };
      clicks.push(`${windowId}/${slot}`);
      if (clicks.length > SPIN_BRAKE) throw new Error(`the test stopped a spin after ${SPIN_BRAKE} clicks`);
    }
    return write(name, data);
  };
  return clicks;
}

/** A hotbar click now waits 500 ms before it is written (`inventory.js` `DIG_CLICK_TIMEOUT`). */
const digJustFinished = ({ bot }: Scene) => void Object.assign(bot, { lastDigTime: new Date() });

/** The next click written is followed by a finished dig, so the click after it waits. */
function digRightAfterTheNextClick(scene: Scene): void {
  const write = scene.bot._client.write.bind(scene.bot._client);
  let dug = false;
  scene.bot._client.write = (name: string, data: unknown) => {
    write(name, data);
    if (name !== "window_click" || dug) return;
    dug = true;
    digJustFinished(scene);
  };
}

/** What `operation` rejected with, or null when it resolved. */
const failureOf = (operation: Promise<unknown>) => operation.then(() => null, (error: Error) => error);

/**
 * Arms the leftover check before an operation: the returned check requires no listener beyond the ones there before, both
 * now (a 20 s wait removes its own at its deadline, which would hide a leak) and after the clock ran past every old
 * deadline, with no further click and no timer left.
 */
function armLeftoverCheck({ bot, clock }: Scene, windows: readonly Window[], clicks: readonly string[]): () => Promise<void> {
  const emitters = [bot, bot._client, bot.inventory, ...windows];
  const added = emitters.map((emitter) => ({ events: () => emitter.eventNames(), added: listenersAddedSince(emitter) }));
  const timersBefore = clock.pendingGlobalTimers();
  const noListenerLeft = (when: string) => {
    for (const emitter of added) {
      for (const event of emitter.events()) assert.ok(emitter.added(String(event)) <= 0, `a ${String(event)} listener was left ${when}`);
    }
  };
  return async () => {
    const written = clicks.length;
    await clock.advance(0);
    noListenerLeft("when the operation ended");
    await clock.advance(PAST_OLD_DEADLINES_MS, 500);
    assert.equal(clicks.length, written, "no click after the operation ended");
    noListenerLeft("after the old deadlines");
    assert.ok(clock.pendingGlobalTimers() <= timersBefore, `timers left: ${clock.pendingGlobalTimers()}, before ${timersBefore}`);
  };
}

/** Native storage of the old window's cursor into its player slots, as a craft's leftover storage calls it. */
const storeCursor = ({ bot, window }: Scene) => bot.putSelectedItemRange(window.inventoryStart, window.inventoryEnd, window, null);

/** A window that is already lost when an operation on it begins. */
interface LostWindow {
  readonly name: string;
  /** Loses the scene's window; returns the window that replaced it, if one did. */
  readonly lose: (scene: Scene) => Promise<Window | void>;
  readonly holding: boolean;
  /** Defaults to `storeCursor`. */
  readonly operate?: (scene: Scene) => Promise<unknown>;
}

const closeByOwnHandle = ({ window, clock }: Scene) => (window.close(), clock.advance(500));

const LOST_WINDOWS: readonly LostWindow[] = [
  { name: "storage of a cursor whose window the player closed by the inventory's id", holding: true, lose: async ({ bot }) => void (await bot.closeWindow(bot.inventory)) },
  { name: "storage with an empty cursor into a window that is gone", holding: false, lose: closeByOwnHandle },
  { name: "storage after the server closed the window", holding: true, lose: ({ windows, clock }) => (windows.closeOpenWindow(), clock.advance(500)) },
  { name: "storage for a window another chest replaced before it began", holding: true, lose: ({ open }) => open(OTHER_CHEST) },
  { name: "a deposit through a closed window", holding: false, lose: closeByOwnHandle, operate: ({ bot, window, clock }) => clock.settle(window.deposit(bot.registry.itemsByName.oak_log!.id, null, 2), 5_000) },
];

/** An operation whose window a second chest replaces while one of its hotbar clicks waits out a recent dig. */
interface ReplacedWhileWaiting {
  readonly name: string;
  readonly scene: SceneOptions;
  readonly prepare?: (scene: Scene) => Promise<void>;
  /** Starts the operation so that one of its clicks is left waiting. */
  readonly begin: (scene: Scene) => Promise<unknown>;
  /** The slots of the old window it clicked before the replacement. */
  readonly clickedBefore: readonly number[];
  readonly after?: (scene: Scene, successor: Window) => Promise<void>;
}

/** After the refused storage: the old window object still shows its cursor, and the next operation works on the successor. */
async function withdrawFromSuccessor({ bot, clock, window, windows }: Scene, successor: Window): Promise<void> {
  assert.deepEqual([stackText(window.selectedItem), bot.currentWindow === successor], ["dirt x2", true]);
  const dirt = bot.registry.itemsByName.dirt!.id;
  // Counted as a gain: where the replaced window's cursor stack went is not measured for a replacement.
  const before = successor.count(dirt, null);
  await clock.settle(successor.withdraw(dirt, null, 5), 5_000);
  await clock.advance(500);
  assert.deepEqual([successor.selectedItem, windows.containerStacks("3,64,1"), successor.count(dirt, null) - before], [null, [], 5]);
  successor.close();
  await clock.advance(500);
  assert.equal(bot.inventory.count(dirt, null), before + 5);
}

const REPLACED_WHILE_WAITING: readonly ReplacedWhileWaiting[] = [
  {
    // 63 dirt in the hotbar take 1 of the 3 on the cursor; the rest goes to a second click, which waits.
    name: "storage between its two clicks",
    scene: { slots: HOTBAR_DIRT, chest: { dirt: 3 } },
    prepare: async ({ bot, clock }) => {
      await clock.settle(bot.clickWindow(0, 0, 0), 5_000);
      await clock.advance(500);
    },
    begin: (scene) => {
      digRightAfterTheNextClick(scene);
      return scene.bot.putSelectedItemRange(HOTBAR_START, HOTBAR_START + 9, scene.window, null);
    },
    clickedBefore: [HOTBAR_START],
    after: withdrawFromSuccessor,
  },
  {
    name: "a withdraw between the source and destination clicks",
    scene: { carried: {}, chest: { cobblestone: 4 } },
    begin: (scene) => {
      digJustFinished(scene);
      return scene.bot.transfer({ window: scene.window, itemType: scene.bot.registry.itemsByName.cobblestone!.id, metadata: null, count: 4, sourceStart: 0, sourceEnd: PLAYER_START, destStart: HOTBAR_START, destEnd: HOTBAR_START + 9 });
    },
    clickedBefore: [0],
  },
  {
    name: "putAway before its shift click",
    scene: { slots: HOTBAR_DIRT },
    begin: (scene) => {
      digJustFinished(scene);
      return scene.bot.putAway(HOTBAR_START);
    },
    clickedBefore: [],
  },
];

for (const ticksPerSecond of [20, 10]) {
  const at = `(${ticksPerSecond} tps)`;

  for (const row of LOST_WINDOWS) {
    test(`${row.name} is refused and writes no click ${at}`, async () => {
      using scene = await chestScene(ticksPerSecond);
      const { bot, window } = scene;
      if (row.holding) await holdCarried(scene);
      const successor = await row.lose(scene);
      const clicks = watchClicks(scene);
      const nothingLeft = armLeftoverCheck(scene, successor ? [window, successor] : [window], clicks);
      const failure = await failureOf((row.operate ?? storeCursor)(scene));
      assert.equal(clicks.length, 0, "the operation wrote a click for a window it no longer owns");
      assert.match(failure?.message ?? "resolved", NO_LONGER_ACTIVE);
      if (row.holding) assert.equal(stackText(window.selectedItem), "oak_log x2", "the old window's cursor is untouched");
      if (successor) assert.deepEqual([bot.currentWindow === successor, stackText(successor.slots[0])], [true, "dirt x5"]);
      await nothingLeft();
    });
  }

  for (const row of REPLACED_WHILE_WAITING) {
    test(`${row.name}, replaced by another chest while the click waits, writes nothing on the successor ${at}`, async () => {
      using scene = await chestScene(ticksPerSecond, row.scene);
      const { window, open, clock } = scene;
      await row.prepare?.(scene);
      const clicks = watchClicks(scene);
      const nothingLeft = armLeftoverCheck(scene, [window], clicks);
      const operation = failureOf(row.begin(scene));
      const successor = await open(OTHER_CHEST);
      const clickedBefore = row.clickedBefore.map((slot) => `${window.id}/${slot}`);
      assert.deepEqual(clicks, clickedBefore, "the replacement arrived while the next click was waiting");
      const failure = await clock.settle(operation, PAST_OLD_DEADLINES_MS, 500);
      assert.deepEqual(clicks, clickedBefore, "the old operation wrote on the successor");
      assert.match(failure?.message ?? "resolved", NO_LONGER_ACTIVE);
      assert.equal(stackText(successor.slots[0]), "dirt x5");
      await nothingLeft();
      await row.after?.(scene, successor);
    });
  }

  test(`putAway in the open chest shift-clicks the stack across and leaves no slot listener ${at}`, async () => {
    using scene = await chestScene(ticksPerSecond, { slots: HOTBAR_DIRT });
    const { bot, window, clock, windows } = scene;
    const clicks = watchClicks(scene);
    const nothingLeft = armLeftoverCheck(scene, [window], clicks);
    await clock.settle(bot.putAway(HOTBAR_START), 5_000);
    await clock.advance(500);
    assert.deepEqual(windows.containerStacks("3,64,0"), [{ slot: 0, name: "dirt", count: 63 }]);
    await nothingLeft();
  });

  test(`storage onto the open player window puts the cursor into a free slot ${at}`, async () => {
    using scene = await chestScene(ticksPerSecond);
    const { bot, clock } = scene;
    await closeByOwnHandle(scene);
    const carried = bot.inventory.slots.findIndex((item) => item !== null);
    await clock.settle(bot.clickWindow(carried, 0, 0), 5_000);
    await clock.settle(bot.putSelectedItemRange(bot.inventory.inventoryStart, bot.inventory.inventoryEnd, bot.inventory, null), 5_000);
    await clock.advance(500);
    assert.equal(bot.inventory.selectedItem, null);
    assert.equal(bot.inventory.count(bot.registry.itemsByName.oak_log!.id, null), 2);
  });

  test(`storage in the open chest joins a partial stack, then uses an empty slot ${at}`, async () => {
    using scene = await chestScene(ticksPerSecond, { carried: { oak_log: 5 }, chest: { oak_log: 62 } });
    const { bot, window, clock, windows } = scene;
    await holdCarried(scene);
    await clock.settle(bot.putSelectedItemRange(0, PLAYER_START, window, null), 5_000);
    await clock.advance(500);
    assert.equal(window.selectedItem, null);
    assert.deepEqual(windows.containerStacks("3,64,0"), [{ slot: 0, name: "oak_log", count: 64 }, { slot: 1, name: "oak_log", count: 3 }]);
  });

  test(`storage with no room drops what is left, after the fallback slot when one is named ${at}`, async () => {
    using scene = await chestScene(ticksPerSecond, { carried: { oak_log: 2 }, chest: { dirt: 1 } });
    const { bot, window, clock, windows } = scene;
    await holdCarried(scene);
    const clicks = watchClicks(scene);
    // Range 0..1 holds only the dirt: no join, no empty slot. The fallback slot 5 is empty, so it takes the whole cursor.
    await clock.settle(bot.putSelectedItemRange(0, 1, window, 5), 5_000);
    await clock.advance(500);
    assert.deepEqual([clicks, window.selectedItem, stackText(window.slots[5])], [[`${window.id}/5`], null, "oak_log x2"]);
    assert.deepEqual(windows.containerStacks("3,64,0"), [{ slot: 0, name: "dirt", count: 1 }, { slot: 5, name: "oak_log", count: 2 }]);
    await clock.settle(bot.clickWindow(5, 0, 0), 5_000);
    await clock.advance(500);
    clicks.length = 0;
    await clock.settle(bot.putSelectedItemRange(0, 1, window, null), 5_000);
    await clock.advance(500);
    assert.deepEqual([clicks, window.selectedItem], [[`${window.id}/-999`], null]);
    assert.deepEqual(windows.containerStacks("3,64,0"), [{ slot: 0, name: "dirt", count: 1 }]);
  });
}
