/**
 * The table that opens after its craft stopped waiting for it (Mineflayer patch, `craft-late-table.js`), through the
 * public `bot.craft`. Orchestration only: `serveWindow` stands for the server's window and answers no click and no craft;
 * the real server's proof is scenario `craft/craft-late-table.yaml`.
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { ABANDONED, CHEST, TABLE, craftScene, failureOf, serveWindow, type CraftScene } from "../test-support/native-craft-scene.js";

const CLOSED_WHILE_WAITING = /A window closed while crafting waited for its table to open; craft again/u;
const CHEST_MENU = "minecraft:generic_9x3";

/** The craft scene plus the signal of every craft a case started. */
type Scene = CraftScene & { readonly callSignals: AbortSignal[] };

/** A native `oak_planks` craft on the table (a 2x2 recipe given a table uses it), under a signal of its own. */
function startCraft(scene: Scene) {
  const caller = new AbortController();
  scene.callSignals.push(caller.signal);
  const recipe = scene.bot.recipesFor(scene.bot.registry.itemsByName.oak_planks!.id, null, 1, null)[0]!;
  const call = { caller, ended: "still waiting", failure: failureOf(scene.native.craft(recipe, 1, scene.bot.blockAt(TABLE), { signal: caller.signal })) };
  void call.failure.then((message) => (call.ended = message));
  return call;
}
const uses = (scene: Scene) => scene.sent.filter((packet) => packet === "block_place").length;
const closes = (scene: Scene) => scene.sent.filter((packet) => packet.startsWith("close_window"));
/** The late table `id` was closed, once, and nothing else was. */
const assertClosed = (scene: Scene, id: number) => assert.deepEqual([closes(scene), scene.bot.currentWindow], [[`close_window ${id}`], null]);
/** The late table `id` was left open and current. */
const assertLeftOpen = (scene: Scene, id: number) => assert.deepEqual([closes(scene), scene.bot.currentWindow?.id], [[], id]);
const serverCloses = (scene: Scene) => assert.doesNotThrow(() => void scene.bot._client.emit("close_window", { windowId: 0 }));

/** Every look waits for its release, in call order. */
function heldLooks(scene: Scene): (() => void)[] {
  const releases: (() => void)[] = [];
  scene.bot.lookAt = () => new Promise<void>((resolve) => releases.push(resolve));
  return releases;
}

/** A craft cancelled after its table use, the `nth` of the scene, was sent. */
async function abandonedAfterUse(scene: Scene, nth = 1) {
  const call = startCraft(scene);
  await scene.clock.advance(0);
  assert.equal(uses(scene), nth, "the table use was not sent");
  call.caller.abort();
  assert.match(await scene.clock.settle(call.failure, 100), ABANDONED);
}

/** A is abandoned after its use, B still looks at the table when A's table (40) arrives. */
async function oldTableWhileSuccessorLooks(scene: Scene) {
  const looks = heldLooks(scene);
  const old = startCraft(scene);
  looks[0]!();
  await scene.clock.advance(0);
  old.caller.abort();
  await old.failure;
  const next = startCraft(scene);
  serveWindow(scene, 40);
  await scene.clock.advance(0);
  assert.deepEqual([closes(scene), next.ended], [["close_window 40"], "still waiting"]);
  return { next, releaseNextLook: looks[1]! };
}

/** Runs the server until the age the client holds moved `ticks` past its value now. */
async function ageMoves(scene: Scene, ticks: number) {
  const from = scene.bot.time.age;
  while (scene.bot.time.age < from + ticks) await scene.clock.advance(100);
}

type Case = readonly [name: string, run: (scene: Scene) => Promise<void>];

const rawPlacement = ({ bot }: Scene) => bot._client.write("block_place", { location: TABLE, direction: 1, hand: 0, cursorX: 0.5, cursorY: 0.5, cursorZ: 0.5 });

/** Packets that may have given the server another window: after one, the late table is not closed. */
const OTHER_USES: readonly (readonly [string, (scene: Scene) => void])[] = [
  ["a use of another block", ({ bot }) => (bot as unknown as { _sendBlockUse(block: unknown): void })._sendBlockUse(bot.blockAt(new Vec3(1, 64, 1)))],
  ["an entity interaction", ({ bot }) => bot._client.write("use_entity", { target: 1, mouse: 0, sneaking: false, hand: 0 })],
  ["an entity interaction at a point", ({ bot }) => bot._client.write("use_entity", { target: 1, mouse: 2, sneaking: false, hand: 0, x: 0, y: 1, z: 0 })],
  ["a raw block placement", rawPlacement],
];

const CASES: readonly Case[] = [
  ["R1 a craft abandoned while its table use is still being written closes that table too", async (scene) => {
    const sender = scene.bot as unknown as { _sendBlockUse(block: unknown): void };
    const send = sender._sendBlockUse;
    let call: ReturnType<typeof startCraft>;
    sender._sendBlockUse = (block) => { send.call(sender, block); call.caller.abort(); };
    call = startCraft(scene);
    assert.match(await scene.clock.settle(call.failure, 100), ABANDONED);
    serveWindow(scene, 40);
    assertClosed(scene, 40);
  }],
  ["R2 a table that arrived but was not yet taken when the craft was abandoned is closed", async (scene) => {
    const call = startCraft(scene);
    scene.bot.once("windowOpen", () => call.caller.abort());
    await scene.clock.advance(0);
    serveWindow(scene, 40);
    assert.match(await scene.clock.settle(call.failure, 100), ABANDONED);
    assertClosed(scene, 40);
  }],
  ["R3 a chest that arrives during the look is not taken, and its close right before the table still closes the table", async (scene) => {
    const looks = heldLooks(scene);
    const call = startCraft(scene);
    serveWindow(scene, 30, CHEST_MENU);
    looks[0]!();
    await scene.clock.advance(0);
    assert.equal(uses(scene), 1, "the table use was not sent");
    serveWindow(scene, 40);
    assert.match(await scene.clock.settle(call.failure, 100), CLOSED_WHILE_WAITING);
    assertClosed(scene, 40);
  }],
  ["R4 the next craft, still looking, ignores the old table and its close, then takes its own", async (scene) => {
    const { next, releaseNextLook } = await oldTableWhileSuccessorLooks(scene);
    releaseNextLook();
    await scene.clock.advance(0);
    scene.bot.once("windowOpen", () => next.caller.abort());
    serveWindow(scene, 41);
    assert.match(await scene.clock.settle(next.failure, 100), ABANDONED);
    assert.deepEqual(scene.sent, ["block_place", "close_window 40", "block_place", "close_window 41"]);
  }],
  ["R5 an attack after the use does not keep the late table open", async (scene) => {
    await abandonedAfterUse(scene);
    scene.bot._client.write("use_entity", { target: 1, mouse: 1, sneaking: false });
    serveWindow(scene, 40);
    assertClosed(scene, 40);
  }],
  ["R6 a window that is no crafting table does not answer the use", async (scene) => {
    await abandonedAfterUse(scene);
    serveWindow(scene, 30, CHEST_MENU);
    assert.deepEqual(closes(scene), []);
    serveWindow(scene, 40);
    assertClosed(scene, 40);
  }],
  ["R7 two abandoned uses are answered in order: only the second table is closed", async (scene) => {
    await abandonedAfterUse(scene, 1);
    await abandonedAfterUse(scene, 2);
    serveWindow(scene, 40);
    assert.deepEqual(closes(scene), []);
    serveWindow(scene, 41);
    assertClosed(scene, 41);
  }],
  ...["throws", "rejects"].map((how): Case => [`R8 a late close that ${how} is tried once and nothing leaves the packet's handler`, async (scene) => {
    await abandonedAfterUse(scene);
    let attempts = 0;
    const gone = new Error("the socket is gone");
    scene.bot.closeWindow = () => { attempts += 1; if (how === "throws") throw gone; return Promise.reject(gone) as never; };
    assert.doesNotThrow(() => serveWindow(scene, 40));
    assert.equal(attempts, 1);
  }]),
  ...OTHER_USES.map(([what, use]): Case => [`C1 after ${what}, the late table is left open`, async (scene) => {
    await abandonedAfterUse(scene);
    use(scene);
    serveWindow(scene, 40);
    assertLeftOpen(scene, 40);
  }]),
  ["C3 a connection that ends during the wait leaves nothing watching", async (scene) => {
    const call = startCraft(scene);
    await scene.clock.advance(0);
    scene.bot._client.emit("end", "socketClosed");
    assert.match(await call.failure, ABANDONED);
    scene.noListenerAdded();
    serveWindow(scene, 40);
    assertLeftOpen(scene, 40);
  }],
  ["C4 a connection that ends ends the watch at once", async (scene) => {
    await abandonedAfterUse(scene);
    scene.bot._client.emit("end", "socketClosed");
    scene.noListenerAdded();
    serveWindow(scene, 40);
    assertLeftOpen(scene, 40);
  }],
  ["C5 a table within 40 ticks of the use is closed", async (scene) => {
    await abandonedAfterUse(scene);
    await ageMoves(scene, 20);
    serveWindow(scene, 40);
    assertClosed(scene, 40);
  }],
  ["C5 the watch ends once the world age moved 40 ticks past the use", async (scene) => {
    await abandonedAfterUse(scene);
    await ageMoves(scene, 40);
    scene.noListenerAdded();
    serveWindow(scene, 40);
    assertLeftOpen(scene, 40);
  }],
  ["C6 with the server stopped for under 20 s the table is still closed, and its stall timer is cleared", async (scene) => {
    await abandonedAfterUse(scene);
    scene.server.stop();
    await scene.clock.advance(19_900, 500);
    const timers = scene.clock.pendingGlobalTimers();
    serveWindow(scene, 40);
    assertClosed(scene, 40);
    assert.equal(scene.clock.pendingGlobalTimers(), timers - 1, "the watch's stall timer stayed armed");
  }],
  ["C6 with the server stopped the watch ends after 20 s of a still world age", async (scene) => {
    await abandonedAfterUse(scene);
    const age = scene.bot.time.age;
    scene.server.stop();
    await scene.clock.advance(20_000, 500);
    assert.equal(scene.bot.time.age, age);
    scene.noListenerAdded();
    serveWindow(scene, 40);
    assertLeftOpen(scene, 40);
  }],
  ["C7 a close with no window open, after the use, ends the wait once", async (scene) => {
    const call = startCraft(scene);
    await scene.clock.advance(0);
    serverCloses(scene);
    assert.match(await scene.clock.settle(call.failure, 100), CLOSED_WHILE_WAITING);
    assert.deepEqual(scene.sent, ["block_place"]);
  }],
  ["C8 after the old table's close was ignored, another close still ends the next craft's wait", async (scene) => {
    const { next, releaseNextLook } = await oldTableWhileSuccessorLooks(scene);
    serverCloses(scene);
    assert.match(await scene.clock.settle(next.failure, 100), CLOSED_WHILE_WAITING);
    releaseNextLook();
    await scene.clock.advance(0);
    assert.deepEqual(scene.sent, ["block_place", "close_window 40"]);
  }],
  ["C9 a late table another listener already closed is not closed again", async (scene) => {
    const closeIt = (window: NonNullable<Scene["bot"]["currentWindow"]>) => void scene.bot.closeWindow(window);
    scene.bot.on("windowOpen", closeIt);
    await abandonedAfterUse(scene);
    serveWindow(scene, 40);
    scene.bot.removeListener("windowOpen", closeIt);
    assertClosed(scene, 40);
  }],
  ["C10 uses are counted under a write wrapper added after the plugin and removed during the watch", async (scene) => {
    const write = scene.bot._client.write;
    scene.bot._client.write = (name: string, data: unknown) => write(name, data);
    await abandonedAfterUse(scene);
    scene.bot._client.write = write;
    rawPlacement(scene);
    serveWindow(scene, 40);
    assertLeftOpen(scene, 40);
  }],
  ["C11 a next craft that had sent its use takes the old table, and stops at the window that replaces it", async (scene) => {
    await abandonedAfterUse(scene);
    const next = startCraft(scene);
    await scene.clock.advance(0);
    serveWindow(scene, 40);
    serveWindow(scene, 41);
    assert.equal(await scene.clock.settle(next.failure, 100), "Error: Inventory window is no longer active");
    assertLeftOpen(scene, 41);
    void scene.bot.closeWindow(scene.bot.currentWindow!);
    assert.equal(scene.bot.currentWindow, null);
  }],
  ["C12 a window that is no crafting table, after the use, is not taken and gets no click", async (scene) => {
    const call = startCraft(scene);
    await scene.clock.advance(0);
    serveWindow(scene, 30, CHEST_MENU);
    assert.equal(await scene.clock.settle(call.failure, 25_000), "Error: Event windowOpen did not fire within timeout of 20000ms");
    assert.deepEqual([scene.sent, scene.bot.currentWindow?.id], [["block_place"], 30]);
    // Left open, as planned: the next close frees it.
    void scene.bot.closeWindow(scene.bot.currentWindow!);
    assert.equal(scene.bot.currentWindow, null);
  }],
  ["C13 behind a use never answered, the younger watch leaves its own table open", async (scene) => {
    await abandonedAfterUse(scene, 1);
    await abandonedAfterUse(scene, 2);
    serveWindow(scene, 41);
    assertLeftOpen(scene, 41);
  }],
  ["C14 a watch ended by its bound does not hold up the next one", async (scene) => {
    await abandonedAfterUse(scene, 1);
    await ageMoves(scene, 40);
    await abandonedAfterUse(scene, 2);
    serveWindow(scene, 41);
    assertClosed(scene, 41);
  }],
  ["C15 a container open started during a watch gets the closed table, and its own chest opens after it failed", async (scene) => {
    await abandonedAfterUse(scene);
    const looks = heldLooks(scene);
    const opening = failureOf(scene.bot.openContainer(scene.bot.blockAt(CHEST)!));
    serveWindow(scene, 40);
    assert.match(await scene.clock.settle(opening, 100), /Non-container window used as a container/u);
    assertClosed(scene, 40);
    looks[0]!();
    await scene.clock.advance(1_000);
    const chest = scene.bot.currentWindow!;
    assert.deepEqual([String(chest.type), scene.sent.filter((packet) => packet === "block_place").length], [CHEST_MENU, 2]);
    void scene.bot.closeWindow(chest);
    assert.equal(scene.bot.currentWindow, null);
  }],
];

/** The scene with a look that ends at once: the fake's head turn takes clock time, which no case here is about. */
function lateTableScene(ticksPerSecond: number): Scene {
  const scene = Object.assign(craftScene(ticksPerSecond), { callSignals: [] as AbortSignal[] });
  scene.bot.lookAt = async () => {};
  return scene;
}

/** No craft left a listener on its caller's signal, on the bot, its client or its inventory, nor sends anything later. */
async function nothingLeftOfAnyCraft(scene: Scene) {
  for (const signal of scene.callSignals) assert.equal(getEventListeners(signal, "abort").length, 0, "an abort listener was left on a craft's signal");
  await scene.nothingLeft();
}

for (const ticksPerSecond of [20, 10]) {
  for (const [name, run] of CASES) {
    test(`${name} (${ticksPerSecond} tps)`, async () => {
      using scene = lateTableScene(ticksPerSecond);
      await run(scene);
      await nothingLeftOfAnyCraft(scene);
    });
  }
}

// 1 tps (a time packet each 20 s): over 20 s pass inside the 40 ticks, which no server at 10 tps or more does.
test("C6 each advance of a very slow server's age restarts the stopped-clock bound", async () => {
  using scene = lateTableScene(1);
  await scene.clock.advance(5_000, 500);
  await abandonedAfterUse(scene);
  await ageMoves(scene, 20);
  await scene.clock.advance(10_000, 500);
  serveWindow(scene, 40);
  assertClosed(scene, 40);
  await nothingLeftOfAnyCraft(scene);
});
