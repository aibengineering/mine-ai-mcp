/**
 * The client keeps the cursor of a window it closed until the server answers the close (`set_slot` of the closed window's
 * inventory region, `set_cursor_item`), and nothing applies that answer to the cursor. The patch's `closeWindow` records
 * the close of a held cursor (`bot.cursorHeldAtClose`); the next `settlePendingNativeCrafts` waits the server's answer
 * time (40 ticks of world age) and only then clears the client's cursor (r52 T3b). Mineflayer's own `inventory.js`
 * and the fake window server run here. The fake returns no cursor at a client close of window 0, so each row emits the
 * answer itself at the tick it names: an orchestration stand-in, never a server measurement (the real server is
 * `scenarios/craft/craft-player-cancel.yaml` and `craft-cursor-cancel.yaml`).
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { serveWindow } from "../test-support/native-craft-scene.js";
import { newPendingNativeCrafts, settlePendingNativeCrafts } from "./crafting.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS } from "./world-age.js";

const require = createRequire(import.meta.url);
type ItemClass = typeof import("prismarine-item").Item;
/** The fake's first hotbar slot of window 0, where the returned planks land. */
const HOTBAR = 36;

function cursorScene(ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked", startMs: 100_000 });
  const installed = clock.install();
  const harness = createFakeBot({
    clock, server: { ticksPerSecond }, position: new Vec3(1.5, 64, 0.5),
  });
  const { bot } = harness;
  const Item = require("prismarine-item")(bot.registry) as ItemClass;
  const planks = bot.registry.itemsByName.oak_planks!.id;
  // The fake installs Mineflayer's window plugins at the first window call: before the listener counts.
  void bot.closeWindow(bot.inventory);
  const emitters = [bot, bot._client, bot.inventory].map((emitter) => ({ emitter, added: listenersAddedSince(emitter) }));
  const caller = new AbortController();
  const stack = () => new Item(planks, 4, 0);
  /** The server's answer to a close that held planks: the stack lands in a slot, the cursor is empty. Fires `ticks` server ticks from now. */
  const answerAfter = (ticks: number) => {
    let seen = 0;
    const stop = harness.server.onTick(() => {
      if (++seen !== ticks) return;
      stop();
      bot._client.emit("set_slot", { windowId: 0, stateId: 1, slot: HOTBAR, item: Item.toNotch(stack()) });
      bot._client.emit("set_cursor_item", { contents: Item.toNotch(null) });
    });
  };
  const settle = (pending = newPendingNativeCrafts(), signal?: AbortSignal) => settlePendingNativeCrafts(bot, pending, signal);
  /** The listeners and timers a settled or aborted wait leaves: none. */
  const nothingLeft = () => {
    for (const { emitter, added } of emitters) for (const event of emitter.eventNames()) assert.equal(added(String(event)), 0, `${String(event)} listeners differ from the scene's own`);
    assert.equal(getEventListeners(caller.signal, "abort").length, 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  };
  return { ...harness, clock, Item, planks, stack, answerAfter, settle, caller, nothingLeft, hold: (window = bot.inventory) => void (window.selectedItem = stack()), [Symbol.dispose]: () => installed[Symbol.dispose]() };
}
type Scene = ReturnType<typeof cursorScene>;
/** The age a wait ended at and the clock time it took. */
async function timed(scene: Scene, wait: Promise<void>, maxMs = 30_000) {
  const startedAt = scene.clock.now();
  await scene.clock.settle(wait, maxMs);
  return { age: scene.bot.time.age, ms: scene.clock.now() - startedAt };
}
const ticksMs = (ticks: number, ticksPerSecond: number) => (ticks * 1_000) / ticksPerSecond;

for (const ticksPerSecond of [20, 10]) {
  const at = `(${ticksPerSecond} tps)`;

  for (const kind of ["K1 the player window", "K3 a crafting table"]) {
    test(`${kind} closed holding a stack on the cursor records the age and leaves the cursor ${at}`, async () => {
      using scene = cursorScene(ticksPerSecond);
      // The table is the server's open_window (orchestration of the client's window state).
      if (kind.startsWith("K3")) serveWindow(scene, 3);
      const window = scene.bot.currentWindow ?? scene.bot.inventory;
      assert.equal(window.type, kind.startsWith("K3") ? "minecraft:crafting" : "minecraft:inventory");
      scene.hold(window);
      await scene.clock.advance(1_000);
      const age = scene.bot.time.age;
      await scene.bot.closeWindow(window);
      assert.deepEqual(scene.bot.cursorHeldAtClose, { age });
      assert.equal(window.selectedItem?.count, 4, "the close only records: the client's cursor is the server's to clear");
    });
  }

  test(`K2 closing with an empty cursor leaves the record as it was ${at}`, async () => {
    using scene = cursorScene(ticksPerSecond);
    assert.equal(scene.bot.cursorHeldAtClose, null, "null at load");
    await scene.bot.closeWindow(scene.bot.inventory);
    assert.equal(scene.bot.cursorHeldAtClose, null);
    scene.hold();
    await scene.clock.advance(1_000);
    await scene.bot.closeWindow(scene.bot.inventory);
    const recorded = scene.bot.cursorHeldAtClose;
    assert.notEqual(recorded, null);
    scene.bot.inventory.selectedItem = null;
    await scene.clock.advance(1_000);
    await scene.bot.closeWindow(scene.bot.inventory);
    assert.equal(scene.bot.cursorHeldAtClose, recorded, "an empty close neither clears nor renews it");
  });

  // K10 is the second row: an abandoned 2x2 grid beside a record is one wait of 40 ticks, not two, and the flag ends false.
  for (const gridAbandoned of [false, true]) test(`K4 a settle after a close that held planks returns 40 ticks after the close, with the planks counted and the cursor clear, gridAbandoned ${gridAbandoned} ${at}`, async () => {
    using scene = cursorScene(ticksPerSecond);
    scene.hold();
    await scene.bot.closeWindow(scene.bot.inventory);
    const closedAt = scene.bot.cursorHeldAtClose!.age!;
    scene.answerAfter(20);
    const pending = newPendingNativeCrafts();
    pending.gridAbandoned = gridAbandoned;
    const { age, ms } = await timed(scene, scene.settle(pending));
    assert.equal(pending.gridAbandoned, false);
    assert.equal(age, closedAt + SERVER_ANSWER_TICKS, "world age at the return");
    assert.ok(ms >= ticksMs(20, ticksPerSecond), `returned after ${ms} ms, before the answer's tick`);
    assert.equal(scene.bot.inventory.count(scene.planks, null), 4, "the returned planks are counted");
    assert.equal(scene.bot.inventory.selectedItem, null);
    assert.equal(scene.bot.cursorHeldAtClose, null);
    scene.nothingLeft();
  });

  test(`K5 a settle when the answer time has already passed returns with no timer ${at}`, async () => {
    using scene = cursorScene(ticksPerSecond);
    scene.hold();
    await scene.bot.closeWindow(scene.bot.inventory);
    const closedAt = scene.bot.cursorHeldAtClose!.age!;
    await scene.clock.advance(ticksMs(SERVER_ANSWER_TICKS + 20, ticksPerSecond), 50);
    assert.ok(scene.bot.time.age >= closedAt + SERVER_ANSWER_TICKS);
    const { ms } = await timed(scene, scene.settle(), 1);
    assert.equal(ms, 0, "no clock time spent");
    assert.equal(scene.bot.inventory.selectedItem, null);
    assert.equal(scene.bot.cursorHeldAtClose, null);
    scene.nothingLeft();
  });

  test(`K6 with the server stopped the wait ends once after the stopped-clock bound; the cursor is kept ${at}`, async () => {
    using scene = cursorScene(ticksPerSecond);
    scene.hold();
    await scene.bot.closeWindow(scene.bot.inventory);
    scene.server.stop();
    const { ms } = await timed(scene, scene.settle(), 40_000);
    assert.ok(ms >= SERVER_CLOCK_STOPPED_MS, `waited ${ms} ms, under the stopped-clock bound`);
    assert.equal(scene.bot.cursorHeldAtClose, null, "no answer: the record goes");
    assert.equal(scene.bot.inventory.selectedItem?.count, 4, "no answer and no prediction: the cursor stays");
    scene.nothingLeft();
  });

  test(`K7 an abort during the wait rejects at once, keeps the record and leaves no listener or timer ${at}`, async () => {
    using scene = cursorScene(ticksPerSecond);
    scene.hold();
    await scene.bot.closeWindow(scene.bot.inventory);
    const recorded = scene.bot.cursorHeldAtClose;
    const ended = assert.rejects(scene.settle(newPendingNativeCrafts(), scene.caller.signal), /second reflex/);
    await scene.clock.advance(250, 50);
    scene.caller.abort(new Error("second reflex"));
    await ended;
    assert.equal(scene.bot.cursorHeldAtClose, recorded, "the next resume still waits for the answer");
    assert.equal(scene.bot.inventory.selectedItem?.count, 4);
    scene.nothingLeft();
  });

  test(`K8 a second close holding the cursor during the wait is the record of the next wait ${at}`, async () => {
    using scene = cursorScene(ticksPerSecond);
    scene.hold();
    await scene.bot.closeWindow(scene.bot.inventory);
    const first = scene.bot.cursorHeldAtClose!.age!;
    const firstWait = scene.settle();
    await scene.clock.advance(ticksMs(20, ticksPerSecond), 50);
    await scene.bot.closeWindow(scene.bot.inventory);
    const second = scene.bot.cursorHeldAtClose!;
    assert.ok(second.age! > first, "a second close, later");
    assert.equal((await timed(scene, firstWait)).age, first + SERVER_ANSWER_TICKS);
    assert.equal(scene.bot.cursorHeldAtClose, second, "the first wait clears nothing of the second's");
    assert.equal(scene.bot.inventory.selectedItem?.count, 4);
    assert.equal((await timed(scene, scene.settle())).age, second.age! + SERVER_ANSWER_TICKS);
    assert.equal(scene.bot.inventory.selectedItem, null);
    assert.equal(scene.bot.cursorHeldAtClose, null);
    scene.nothingLeft();
  });

  test(`K9 a container current at the end keeps its own cursor; the player window's is the one cleared ${at}`, async () => {
    using scene = cursorScene(ticksPerSecond);
    scene.hold();
    await scene.bot.closeWindow(scene.bot.inventory);
    serveWindow(scene, 3);
    const table = scene.bot.currentWindow!;
    scene.hold(table);
    await timed(scene, scene.settle());
    assert.equal(table.selectedItem?.count, 4, "the successor's own cursor is untouched");
    assert.equal(scene.bot.inventory.selectedItem, null);
    scene.nothingLeft();
  });

  test(`K11 a close before the first time packet waits 40 ticks from the settle, never clears at once ${at}`, async () => {
    using scene = cursorScene(ticksPerSecond);
    scene.hold();
    const clock = Object.getOwnPropertyDescriptor(scene.bot, "time")!;
    Object.defineProperty(scene.bot, "time", { configurable: true, value: { age: null } }); // no time packet heard yet (`time.js` starts at null)
    await scene.bot.closeWindow(scene.bot.inventory);
    Object.defineProperty(scene.bot, "time", clock);
    assert.deepEqual(scene.bot.cursorHeldAtClose, { age: undefined });
    const settleAge = scene.bot.time.age;
    const { age } = await timed(scene, scene.settle());
    assert.equal(age, settleAge + SERVER_ANSWER_TICKS);
    assert.equal(scene.bot.inventory.selectedItem, null);
    scene.nothingLeft();
  });
}
