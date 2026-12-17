/**
 * One native craft call owns what it may write, its table and its receipts (Mineflayer patch, `craft-lifetime.js`).
 * No test here answers for a crafting table: the lifetime cases are orchestration (controlled look, round trip and
 * sync; the fake server's chest windows stand for any window), and the native cases stop before a crafting answer.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  ABANDONED, CHEST, HOTBAR, OTHER_CHEST, PAST_OLD_DEADLINES_MS, TABLE, craftScene, failureOf, nativeCraft, serveWindow,
  type CraftScene as Scene, type Lifetime, type Output, type Permit,
} from "../test-support/native-craft-scene.js";

const PLANKS: Output = { id: 36, count: 4 };

/** A lifetime's activate that uses `cell` at once, as `craft.js` does after its look. */
const useBlock = (scene: Scene, cell: typeof TABLE) => async (send: (use: () => void) => void) =>
  send(() => (scene.bot as unknown as { _sendBlockUse(block: unknown): void })._sendBlockUse(scene.bot.blockAt(cell)));

/** Opens a table through the lifetime, as a craft does: the use is sent, then `serveWindow` stands for the server's table. */
function openAsTable(scene: Scene, craft: Lifetime) {
  const opening = craft.openTable(useBlock(scene, TABLE));
  serveWindow(scene, 40);
  return scene.clock.settle(opening, 5_000);
}

/** What can end the wait for a table's window before it arrives. The server is stopped, so no window comes. */
const OPEN_ENDINGS: readonly { name: string; end?: (scene: Scene) => unknown; activate?: () => Promise<void>; failure: RegExp }[] = [
  { name: "the request is cancelled", end: ({ caller }) => caller.abort(new Error("cancelled by the model")), failure: ABANDONED },
  { name: "the connection ends", end: ({ bot }) => bot._client.emit("end", "socketClosed"), failure: ABANDONED },
  { name: "another window closes", end: ({ bot }) => void bot.emit("windowClose", bot.inventory), failure: /A window closed while crafting waited for its table to open/u },
  { name: "the old 20 s answer bound passes with the server stopped", end: ({ clock }) => clock.advance(20_000, 500), failure: /Event windowOpen did not fire within timeout of 20000ms/u },
  { name: "its block use fails", activate: async () => { throw new Error("the look failed"); }, failure: /^the look failed$/u },
];

/** What can end a native table craft while its look at the table is still pending. */
const LOOK_OUTLIVED: readonly { name: string; end: (scene: Scene) => unknown; failure: RegExp }[] = [
  { name: "the request is cancelled", end: ({ caller }) => caller.abort(), failure: ABANDONED },
  { name: "another window closes", end: ({ bot }) => bot.closeWindow(bot.inventory), failure: /A window closed while crafting waited for its table to open; craft again/u },
  { name: "the 20 s answer bound passes", end: ({ clock }) => clock.advance(20_000, 500), failure: /Event windowOpen did not fire within timeout of 20000ms/u },
];

/** Native writes in the unchanged player window whose click waits out a recent dig, each under the lifetime's permit. */
const WAITING_WRITES: readonly { name: string; cursorHeld: boolean; write: (scene: Scene, permit: Permit) => Promise<void> }[] = [
  { name: "putAway", cursorHeld: false, write: ({ native }, permit) => native.putAway(HOTBAR, permit) },
  // The range is one hotbar slot, so storage's own click is the one that waits.
  { name: "cursor storage", cursorHeld: true, write: ({ bot, native }, permit) => native.putSelectedItemRange(HOTBAR + 1, HOTBAR + 2, bot.inventory, null, permit) },
];

/** When a taken result's receipt is emitted: `answered` is the round trip after storage, `cursorHeld` an output not stored. */
const RECEIPTS = [
  { name: "stored and answered", taken: true, answered: true, cursorHeld: false, abandon: false, receipts: 1 },
  { name: "stored and answered after the craft was abandoned", taken: true, answered: true, cursorHeld: false, abandon: true, receipts: 1 },
  { name: "never taken", taken: false, answered: true, cursorHeld: false, abandon: false, receipts: 0 },
  { name: "not answered by the server", taken: true, answered: false, cursorHeld: false, abandon: false, receipts: 0 },
  { name: "still on the active window's cursor", taken: true, answered: true, cursorHeld: true, abandon: true, receipts: 0 },
];

for (const ticksPerSecond of [20, 10]) {
  const at = `(${ticksPerSecond} tps)`;

  for (const row of OPEN_ENDINGS) {
    test(`waiting for the table ends once when ${row.name}, and leaves no listener ${at}`, async () => {
      using scene = craftScene(ticksPerSecond);
      const craft = scene.lifetime();
      scene.server.stop();
      const age = scene.bot.time.age;
      const waiting = failureOf(craft.openTable(row.activate ?? (async () => {})));
      await row.end?.(scene);
      assert.match(await scene.clock.settle(waiting, 100), row.failure);
      assert.equal(scene.bot.time.age, age);
      craft.dispose();
      await scene.nothingLeft();
    });
  }

  test(`abandoned after its block use, the late window is nobody's: the next craft ends at once and a later window opens ${at}`, async () => {
    using scene = craftScene(ticksPerSecond);
    const craft = scene.lifetime();
    const waiting = failureOf(craft.openTable(useBlock(scene, CHEST)));
    await scene.clock.advance(0);
    scene.caller.abort();
    assert.match(await scene.clock.settle(waiting, 100), ABANDONED);
    await scene.clock.advance(1_000);
    craft.dispose();
    const late = scene.bot.currentWindow!;
    assert.deepEqual([late === null, craft.table, scene.sent], [false, null, ["block_place"]]);
    const planks = scene.bot.recipesAll(scene.bot.registry.itemsByName.oak_planks!.id, null, null)[0]!;
    assert.equal(await scene.clock.settle(failureOf(scene.native.craft(planks, 1, undefined)), 100), "Error: Inventory window is no longer active");
    // `executeCraftPlan` closes the current window before its first craft.
    void scene.bot.closeWindow(late);
    const successor = await scene.open(OTHER_CHEST);
    assert.deepEqual([scene.bot.currentWindow === successor, scene.sent], [true, ["block_place", `close_window ${late.id}`, "block_place"]]);
    await scene.nothingLeft();
  });

  test(`abandoning closes the craft's own table at once, and cleanup does not close it again ${at}`, async () => {
    using scene = craftScene(ticksPerSecond);
    const craft = scene.lifetime();
    const table = await openAsTable(scene, craft);
    assert.equal(craft.table, table);
    scene.sent.length = 0;
    scene.caller.abort();
    assert.deepEqual(scene.sent, [`close_window ${table.id}`]);
    craft.dispose();
    craft.dispose();
    assert.deepEqual(scene.sent, [`close_window ${table.id}`]);
    assert.throws(() => craft.write(scene.bot.inventory, () => assert.fail("wrote after abandonment")), ABANDONED);
    await scene.nothingLeft();
  });

  test(`a table another window replaced is not closed, and takes no click ${at}`, async () => {
    using scene = craftScene(ticksPerSecond);
    const craft = scene.lifetime();
    const table = await openAsTable(scene, craft);
    const successor = await scene.open(OTHER_CHEST);
    scene.sent.length = 0;
    assert.throws(() => craft.write(table, () => assert.fail("wrote on the successor")), /^Error: Inventory window is no longer active$/u);
    scene.caller.abort();
    craft.dispose();
    assert.deepEqual([scene.sent, scene.bot.currentWindow === successor], [[], true]);
    await scene.nothingLeft();
  });

  for (const row of WAITING_WRITES) {
    test(`${row.name} in the unchanged player window writes nothing once abandoned during its dig wait ${at}`, async () => {
      using scene = craftScene(ticksPerSecond);
      if (row.cursorHeld) await scene.clock.settle(scene.bot.clickWindow(HOTBAR, 0, 0), 5_000);
      const craft = scene.lifetime();
      scene.sent.length = 0;
      Object.assign(scene.bot, { lastDigTime: new Date() });
      const writing = failureOf(craft.write(scene.bot.inventory, (permit) => row.write(scene, permit)));
      scene.caller.abort();
      assert.match(await scene.clock.settle(writing, 5_000), ABANDONED);
      assert.deepEqual(scene.sent, []);
      craft.dispose();
      await scene.nothingLeft();
    });
  }

  test(`a cleanup that throws still releases everything once ${at}`, async () => {
    using scene = craftScene(ticksPerSecond);
    const craft = scene.lifetime();
    await openAsTable(scene, craft);
    let closes = 0;
    scene.bot.closeWindow = () => { closes += 1; throw new Error("the socket is gone"); };
    scene.caller.abort();
    craft.dispose();
    assert.deepEqual([closes, craft.abandoned, craft.table], [1, true, null]);
    await scene.nothingLeft();
  });

  test(`an unanswered round trip switches off only its own craft's round trips ${at}`, async () => {
    using scene = craftScene(ticksPerSecond);
    const trips: { resolve: (matches: string[]) => void; reject: (error: Error) => void }[] = [];
    scene.bot.tabComplete = () => new Promise((resolve, reject) => trips.push({ resolve, reject }));
    const old = scene.lifetime();
    const oldTrip = old.roundTrip();
    const next = scene.lifetime();
    trips[0]!.reject(new Error("Event tab_complete did not fire within timeout of 2000ms"));
    assert.equal(await oldTrip, false);
    assert.equal(await old.roundTrip(), false);
    const nextTrip = next.roundTrip();
    assert.equal(trips.length, 2, "the next craft still asks the server");
    trips[1]!.resolve([]);
    assert.equal(await nextTrip, true);
    old.dispose();
    next.dispose();
    await scene.nothingLeft();
  });

  for (const row of RECEIPTS) {
    test(`a result ${row.name} is credited ${row.receipts} time(s) ${at}`, async () => {
      using scene = craftScene(ticksPerSecond);
      scene.bot.tabComplete = async () => { if (!row.answered) throw new Error("unanswered"); return []; };
      if (row.cursorHeld) await scene.clock.settle(scene.bot.clickWindow(HOTBAR, 0, 0), 5_000);
      const craft = scene.lifetime();
      if (row.taken) craft.taken(PLANKS);
      scene.sent.length = 0;
      if (row.abandon) scene.caller.abort();
      await craft.confirmStored(scene.bot.inventory);
      await craft.confirmStored(scene.bot.inventory);
      craft.dispose();
      assert.deepEqual([scene.receipts, scene.sent], [Array(row.receipts).fill(PLANKS), []]);
      await scene.nothingLeft();
    });
  }

  test(`without round trips the table's final full sync confirms the receipt, then the table closes once ${at}`, async () => {
    using scene = craftScene(ticksPerSecond);
    scene.bot.tabComplete = async () => { throw new Error("unanswered"); };
    const craft = scene.lifetime();
    const table = await openAsTable(scene, craft);
    craft.taken(PLANKS);
    await craft.confirmStored(table);
    assert.deepEqual(scene.receipts, []);
    // Stopgap: the fake rejects the sync's no-op drag click. Waits for a contract check of its full `window_items` answer.
    Object.assign(scene.bot, { _syncWindow: async () => {} });
    scene.sent.length = 0;
    await craft.finish();
    craft.dispose();
    assert.deepEqual([scene.receipts, scene.sent, craft.table], [[PLANKS], [`close_window ${table.id}`], null]);
    await scene.nothingLeft();
  });

  test(`abandoned during the table's final full sync, the wait ends and nothing is credited ${at}`, async () => {
    using scene = craftScene(ticksPerSecond);
    const craft = scene.lifetime();
    const table = await openAsTable(scene, craft);
    craft.taken(PLANKS);
    // The sync's answer never comes: only the signal the lifetime hands it can end the wait before its 20 s bound.
    scene.server.stop();
    scene.sent.length = 0;
    const finishing = failureOf(craft.finish());
    scene.caller.abort();
    assert.match(await scene.clock.settle(finishing, 100), ABANDONED);
    craft.dispose();
    assert.deepEqual([scene.receipts, scene.sent], [[], ["window_click", `close_window ${table.id}`]]);
    await scene.nothingLeft();
  });

  for (const stop of ["before it starts", "during its first click's dig wait"]) {
    test(`a native 2x2 craft abandoned ${stop} writes no click ${at}`, async () => {
      using scene = craftScene(ticksPerSecond);
      if (stop === "before it starts") scene.caller.abort();
      Object.assign(scene.bot, { lastDigTime: new Date() });
      const crafting = nativeCraft(scene, "oak_planks", null);
      scene.caller.abort();
      const failure = await scene.clock.settle(crafting, PAST_OLD_DEADLINES_MS, 500);
      assert.deepEqual(scene.sent, []);
      assert.match(failure, ABANDONED);
      await scene.nothingLeft();
    });
  }

  for (const row of LOOK_OUTLIVED) {
    test(`a native table craft that ends because ${row.name} while it looks never uses the table afterwards ${at}`, async () => {
      using scene = craftScene(ticksPerSecond);
      let releaseLook = () => {};
      scene.bot.lookAt = () => new Promise<void>((resolve) => { releaseLook = resolve; });
      let failure = "still waiting";
      void nativeCraft(scene, "oak_stairs", TABLE).then((message) => (failure = message));
      await row.end(scene);
      await scene.clock.advance(100);
      const endedBeforeTheLook = failure;
      scene.sent.length = 0;
      releaseLook();
      await scene.clock.advance(100);
      assert.deepEqual(scene.sent, []);
      assert.match(endedBeforeTheLook, row.failure);
      await scene.nothingLeft();
    });
  }
}
