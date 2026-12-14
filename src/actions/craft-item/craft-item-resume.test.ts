// A craft request a reflex splits into attempts: the second crafts only what is left, with no effect doubled.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { craftingBot } from "../../test-support/crafting.js";
import { createFakeClock } from "../../test-support/fake-bot/index.js";
import type { WorldBlock } from "../../world/placement.js";
import type { WorkstationOperations } from "../temporary-workstation.js";
import { beginCraftItem, type CraftItemRequest } from "./index.js";

const navigation = {} as NavigationRuntime;
const freshAttempt = () => ({ signal: new AbortController().signal });

/** Aborts the attempt's signal right after the bot's nth craft call (counted over the whole request). */
function reflexAfterCrafts(bot: ReturnType<typeof craftingBot>["bot"], crafts: readonly number[]) {
  const controllers = crafts.map(() => new AbortController());
  const originalCraft = bot.craft.bind(bot);
  let calls = 0;
  bot.craft = async (...argumentsValue) => {
    await originalCraft(...argumentsValue);
    calls += 1;
    const index = crafts.indexOf(calls);
    if (index >= 0) controllers[index]!.abort(new Error("reflex took the body"));
  };
  return controllers.map((controller) => ({ signal: controller.signal }));
}

const count = (counts: Map<number, number>, bot: ReturnType<typeof craftingBot>["bot"], name: string) =>
  counts.get(bot.registry.itemsByName[name]!.id) ?? 0;

test("an attempt aborted after part of the recipes leaves the next to craft only the rest", async () => {
  // 8 planks are two applications of the recipe: a resume that crafts the request again makes 12.
  const { bot, counts, craftCalls } = craftingBot({ oak_log: 2 });
  const [first] = reflexAfterCrafts(bot, [1]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "oak_planks", count: 8 }] }, () => {});

  await assert.rejects(run(first!), /reflex took the body/);
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.equal(count(counts, bot, "oak_planks"), 8);
  assert.equal(count(counts, bot, "oak_log"), 0);
  assert.deepEqual(craftCalls, ["oak_planks", "oak_planks"]);
  assert.equal(result.craft.items[0]!.gained, 8);
  assert.equal(result.craft.items[0]!.requested, 8);
  assert.equal(result.craft.items[0]!.inventoryBefore, 0);
});

test("an abort between an intermediate and its target reuses the intermediate already carried", async () => {
  const { bot, counts, craftCalls } = craftingBot({ oak_log: 1 });
  const [first] = reflexAfterCrafts(bot, [1]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "stick", count: 4 }] }, () => {});

  await assert.rejects(run(first!), /reflex took the body/);
  assert.deepEqual(craftCalls, ["oak_planks"]);
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(craftCalls, ["oak_planks", "stick"]);
  assert.equal(count(counts, bot, "stick"), 4);
  assert.equal(count(counts, bot, "oak_planks"), 2);
});

test("an abort after the last recipe returns the success on the next call without crafting again", async () => {
  const { bot, counts, craftCalls } = craftingBot({ oak_planks: 2 });
  const [first] = reflexAfterCrafts(bot, [1]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "stick", count: 4 }] }, () => {});

  await assert.rejects(run(first!), /reflex took the body/);
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded");
  assert.deepEqual(craftCalls, ["stick"]);
  assert.equal(count(counts, bot, "stick"), 4);
  assert.equal(result.craft.items[0]!.gained, 4);
  assert.equal((await run(freshAttempt())).status, "succeeded", "and again");
  assert.deepEqual(craftCalls, ["stick"]);
});

test("two reflexes in a row make three attempts and one total", async () => {
  const { bot, counts, craftCalls } = craftingBot({ oak_log: 3 });
  const [first, second] = reflexAfterCrafts(bot, [1, 2]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "oak_planks", count: 12 }] }, () => {});

  await assert.rejects(run(first!), /reflex/);
  await assert.rejects(run(second!), /reflex/);
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(craftCalls, ["oak_planks", "oak_planks", "oak_planks"]);
  assert.equal(count(counts, bot, "oak_planks"), 12);
});

test("a resume short of materials after earlier crafts is partial, with the plan's own shortfall, nothing crafted twice", async () => {
  const { bot, counts, craftCalls } = craftingBot({ oak_log: 2 });
  const [first] = reflexAfterCrafts(bot, [1]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "oak_planks", count: 8 }] }, () => {});

  await assert.rejects(run(first!), /reflex/);
  counts.set(bot.registry.itemsByName.oak_log!.id, 0);
  const result = await run(freshAttempt());

  assert.equal(result.status, "partial", "the first attempt's planks are a result the model must keep");
  assert.match(result.error, /CRAFT_MATERIALS_MISSING/);
  assert.deepEqual(craftCalls, ["oak_planks"]);
  assert.equal(result.craft.items[0]!.gained, 4, "the first attempt's planks still count");
});

test("the progress read by the runner is taken once, before the first attempt", async () => {
  const { bot } = craftingBot({ oak_log: 2 });
  let observed = 0;
  const [first] = reflexAfterCrafts(bot, [1]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "oak_planks", count: 8 }] }, () => {
    observed += 1;
  });

  await assert.rejects(run(first!), /reflex/);
  await run(freshAttempt());

  assert.equal(observed, 1);
});

/** A temporary table that stands between attempts, with the operations a bot has for it. */
function tableOperations(
  bot: ReturnType<typeof craftingBot>["bot"],
  counts: Map<number, number>,
  calls: string[],
): WorkstationOperations {
  const position = new Vec3(1, 64, 0);
  const table = { name: "crafting_table", position } as WorldBlock;
  const id = bot.registry.itemsByName.crafting_table!.id;
  let standing = false;
  Object.assign(bot, {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt: () => (standing ? table : ({ name: "air", position } as WorldBlock)),
  });
  return {
    place: async (_name, _signal, onPlacementSent) => {
      calls.push("place");
      onPlacementSent?.([position]); // the real placement calls it right before the packet
      standing = true;
      counts.set(id, (counts.get(id) ?? 0) - 1);
      return { kind: "placed", block: table, position };
    },
    moveToOpenGround: async () => false,
    collect: async () => {
      calls.push("collect");
      standing = false;
      counts.set(id, (counts.get(id) ?? 0) + 1);
      return { status: "succeeded" };
    },
  };
}

test("a temporary table placed by an aborted attempt is reused, never placed twice, and recovered once", async () => {
  const { bot, counts, craftCalls } = craftingBot({ crafting_table: 1, oak_log: 1, cobblestone: 3 });
  const calls: string[] = [];
  const operations = tableOperations(bot, counts, calls);
  const [first] = reflexAfterCrafts(bot, [1]);
  const request: CraftItemRequest = { items: [{ itemName: "stone_pickaxe", count: 1 }], temporaryWorkstation: true };
  const run = beginCraftItem(bot, navigation, request, () => {}, undefined, operations);

  await assert.rejects(run(first!), /reflex took the body/);
  assert.deepEqual(calls, ["place"], "an aborted attempt leaves the table standing");
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(calls, ["place", "collect"]);
  assert.equal(result.workstation?.recovered, true);
  assert.equal(count(counts, bot, "stone_pickaxe"), 1);
  assert.equal(count(counts, bot, "crafting_table"), 1, "the table is carried again");
  assert.deepEqual(craftCalls, ["oak_planks", "stick", "stone_pickaxe"]);
});

test("planks picked up between attempts are not counted as crafted: the resume crafts the rest itself", async () => {
  // 8 planks = two applications; the first made 4, the rescue then picked up 4 from the ground (carried 8 = the target).
  const { bot, counts, craftCalls } = craftingBot({ oak_log: 2 });
  const [first] = reflexAfterCrafts(bot, [1]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "oak_planks", count: 8 }] }, () => {});

  await assert.rejects(run(first!), /reflex took the body/);
  const planksId = bot.registry.itemsByName.oak_planks!.id;
  counts.set(planksId, (counts.get(planksId) ?? 0) + 4);
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(craftCalls, ["oak_planks", "oak_planks"], "the second application is made");
  assert.equal(count(counts, bot, "oak_planks"), 12);
  assert.equal(count(counts, bot, "oak_log"), 0);
});

test("an abort right after a craft call resolved still credits that craft to the request", async () => {
  const { bot, counts, craftCalls } = craftingBot({ oak_log: 2 });
  const [first, second] = reflexAfterCrafts(bot, [1, 2]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "oak_planks", count: 8 }] }, () => {});

  await assert.rejects(run(first!), /reflex/);
  await assert.rejects(run(second!), /reflex/);
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded");
  assert.deepEqual(craftCalls, ["oak_planks", "oak_planks"], "no third application");
  assert.equal(count(counts, bot, "oak_planks"), 8);
});

test("sticks picked up between attempts are not gained: gained is what the request crafted", async () => {
  // 8 sticks = two applications; the first made 4, then 4 lay on the ground and were picked up (carried 8 = the target).
  const { bot, counts, craftCalls } = craftingBot({ oak_planks: 4 });
  const [first] = reflexAfterCrafts(bot, [1]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "stick", count: 8 }] }, () => {});

  await assert.rejects(run(first!), /reflex took the body/);
  const stickId = bot.registry.itemsByName.stick!.id;
  counts.set(stickId, (counts.get(stickId) ?? 0) + 4);
  const result = await run(freshAttempt());

  assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
  assert.deepEqual(craftCalls, ["stick", "stick"]);
  assert.equal(count(counts, bot, "stick"), 12);
  assert.equal(result.craft.items[0]!.gained, 8, "the picked-up sticks are not the request's work");
});

test("a death between attempts (inventory emptied) ends failed with nothing gained", async () => {
  const { bot, counts, craftCalls } = craftingBot({ oak_log: 2 });
  const [first] = reflexAfterCrafts(bot, [1]);
  const run = beginCraftItem(bot, navigation, { items: [{ itemName: "oak_planks", count: 8 }] }, () => {});

  await assert.rejects(run(first!), /reflex took the body/);
  counts.clear();
  const result = await run(freshAttempt());

  assert.equal(result.status, "failed", "the planks crafted before the death are gone: nothing is left to keep");
  assert.deepEqual(craftCalls, ["oak_planks"]);
  assert.equal(result.craft.items[0]!.gained, 0);
});

test("two craft requests on two bots keep their own credit", async () => {
  const a = craftingBot({ oak_log: 2 });
  const b = craftingBot({ oak_log: 2 });
  const [firstA] = reflexAfterCrafts(a.bot, [1]);
  const [firstB] = reflexAfterCrafts(b.bot, [1]);
  const runA = beginCraftItem(a.bot, navigation, { items: [{ itemName: "oak_planks", count: 8 }] }, () => {});
  const runB = beginCraftItem(b.bot, navigation, { items: [{ itemName: "oak_planks", count: 8 }] }, () => {});

  await assert.rejects(runA(firstA!), /reflex took the body/);
  await assert.rejects(runB(firstB!), /reflex took the body/);
  b.counts.set(b.bot.registry.itemsByName.oak_log!.id, 0);
  const resultA = await runA(freshAttempt());
  const resultB = await runB(freshAttempt());

  assert.equal(resultA.status, "succeeded", resultA.status === "succeeded" ? "" : resultA.error);
  assert.equal(resultA.craft.items[0]!.gained, 8);
  assert.equal(resultB.status, "partial", "bot B's own planks are kept as partial, whatever bot A did");
  assert.equal(resultB.craft.items[0]!.gained, 4);
  assert.deepEqual(a.craftCalls, ["oak_planks", "oak_planks"]);
  assert.deepEqual(b.craftCalls, ["oak_planks"]);
});

test("a resume whose temporary table is gone after earlier crafts is partial, with the table's own refusal", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { bot, counts, craftCalls } = craftingBot({ crafting_table: 1, oak_log: 2, cobblestone: 3 }, false, [], { clock });
  const calls: string[] = [];
  const operations = tableOperations(bot, counts, calls);
  const [first] = reflexAfterCrafts(bot, [1]);
  const request: CraftItemRequest = {
    items: [{ itemName: "oak_planks", count: 4 }, { itemName: "stone_pickaxe", count: 1 }],
    temporaryWorkstation: true,
  };
  const run = beginCraftItem(bot, navigation, request, () => {}, undefined, operations);

  await assert.rejects(run(first!), /reflex took the body/);
  assert.deepEqual(craftCalls, ["oak_planks"]);
  // The table was broken and the carried one lost while the reflex held the body.
  Object.assign(bot, { blockAt: () => ({ name: "air", position: new Vec3(1, 64, 0) }) as WorldBlock });
  counts.set(bot.registry.itemsByName.crafting_table!.id, 0);
  // "The server answered": "gone" is its answer once the clock moved the world age 40 ticks (2 s) past the send.
  const result = await clock.settle(run(freshAttempt()), 2_000);

  assert.equal(result.status, "partial", "the planks made before are a result");
  assert.match(result.error, /WORKSTATION_NOT_CARRIED/);
  assert.equal(result.craft.items[0]!.gained, 4);
  assert.equal(result.craft.items[1]!.gained, 0);
});

test("a resume whose station cannot make its table after earlier crafts is partial", async () => {
  // The request: 4 planks and a pickaxe. The first attempt makes the planks; the logs then vanish and 1 plank is
  // left over, so the pickaxe alone is plannable but the table it needs as well (4 + 2 planks) is not.
  const { bot, counts, craftCalls } = craftingBot({ oak_log: 3, cobblestone: 3 });
  const [first] = reflexAfterCrafts(bot, [1]);
  const request: CraftItemRequest = {
    items: [{ itemName: "oak_planks", count: 4 }, { itemName: "stone_pickaxe", count: 1 }],
  };
  const run = beginCraftItem(bot, navigation, request, () => {});

  await assert.rejects(run(first!), /reflex took the body/);
  assert.deepEqual(craftCalls, ["oak_planks"]);
  counts.set(bot.registry.itemsByName.oak_log!.id, 0);
  counts.set(bot.registry.itemsByName.oak_planks!.id, 5);
  const result = await run(freshAttempt());

  assert.equal(result.status, "partial");
  assert.equal(result.craft.items[0]!.gained, 4);
});

// A native craft call the executor abandoned (Mineflayer patch craft-lifetime.js) is a controlled promise: orchestration of the resume, no Minecraft answer.
type Bot = ReturnType<typeof craftingBot>["bot"];
type NativeOptions = { readonly onCrafted?: (output: { readonly id: number; readonly count: number }) => void };

/** The first native craft call starts `onCall`'s server effect and hangs until `abandoned()`; the later calls are the fixture's own. */
function holdFirstNativeCraft(bot: Bot, onCall: () => void) {
  const original = bot.craft.bind(bot);
  let options: NativeOptions | undefined;
  let reject = (_error: Error) => {};
  let held = false;
  let started = () => {};
  const hasStarted = new Promise<void>((resolve) => (started = resolve));
  Object.assign(bot, {
    craft: (recipe: Parameters<Bot["craft"]>[0], applications: number, table: Parameters<Bot["craft"]>[2], given?: NativeOptions) => {
      if (held) return original(recipe, applications, table);
      held = true;
      options = given;
      onCall();
      return new Promise<void>((_resolve, fail) => ((reject = fail), started()));
    },
  });
  return {
    hasStarted,
    receipt: (output: { readonly id: number; readonly count: number }) => options?.onCrafted?.(output),
    abandoned: () => reject(new Error("Crafting was abandoned (cancelled or disconnected): it sends no more inventory clicks")),
  };
}

for (const ticksPerSecond of [20, 10]) {
  /**
   * A 2x2 craft the first attempt took its logs into, abandoned by a reflex. `answer.apply` is what the server does
   * `answer.afterTicks` of ITS ticks after the resume starts (the executor's close of window 0 sent the grid back).
   */
  async function abandonedGridCraft(
    count: number,
    logs: number,
    answer?: { afterTicks: number; apply: (scene: { counts: Map<number, number>; bot: Bot; native: ReturnType<typeof holdFirstNativeCraft> }) => void },
  ) {
    const clock = createFakeClock({ mode: "mocked" });
    const installed = clock.install();
    const { bot, counts, craftCalls, harness } = craftingBot({ oak_log: logs }, false, [], { clock, server: { ticksPerSecond } });
    const logId = bot.registry.itemsByName.oak_log!.id;
    const native = holdFirstNativeCraft(bot, () => counts.set(logId, logs - 1)); // the grid holds one log
    const run = beginCraftItem(bot, navigation, { items: [{ itemName: "oak_planks", count }] }, () => {});
    const first = new AbortController();
    const running = run({ signal: first.signal });
    await native.hasStarted;
    first.abort(new Error("reflex took the body"));
    await assert.rejects(running, /reflex took the body/);
    native.abandoned();
    const second = new AbortController();
    const resumed = run({ signal: second.signal });
    let ticks = 0;
    const stopAnswer = harness.server.onTick(() => ++ticks === answer?.afterTicks && answer.apply({ counts, bot, native }));
    return { clock, counts, craftCalls, harness, resumed, second, bot, [Symbol.dispose]: () => (stopAnswer(), installed[Symbol.dispose]()) };
  }

  test(`a resume after an abandoned 2x2 craft waits for the returned log before it plans (${ticksPerSecond} tps)`, async () => {
    using scene = await abandonedGridCraft(4, 1, { afterTicks: 20, apply: ({ counts, bot }) => counts.set(bot.registry.itemsByName.oak_log!.id, 1) });
    // The log is back at tick 20; the wait is 40 ticks: at tick 35 nothing is planned yet (the second time packet is not in).
    await scene.clock.advance((35 * 1_000) / ticksPerSecond, 50);
    assert.deepEqual(scene.craftCalls, [], "not planned before the server's answer window passed");
    const result = await scene.clock.settle(scene.resumed, 6_000);
    assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
    assert.deepEqual(scene.craftCalls, ["oak_planks"]);
  });

  test(`a receipt the abandoned call proves while the resume waits is credited before the resume plans (${ticksPerSecond} tps)`, async () => {
    // 8 planks are two applications: the abandoned first one is the server's, its receipt comes ten ticks into the resume.
    using scene = await abandonedGridCraft(8, 2, {
      afterTicks: 10,
      apply: ({ counts, bot, native }) => {
        counts.set(bot.registry.itemsByName.oak_planks!.id, 4);
        native.receipt({ id: bot.registry.itemsByName.oak_planks!.id, count: 4 });
        native.abandoned(); // its cleanup then rejects
      },
    });
    const result = await scene.clock.settle(scene.resumed, 8_000);
    assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
    assert.deepEqual(scene.craftCalls, ["oak_planks"], "one more application, not two");
    assert.equal(result.craft.items[0]!.gained, 8);
  });

  test(`a second abort during that wait ends the attempt at once with no timer left (${ticksPerSecond} tps)`, async () => {
    using scene = await abandonedGridCraft(4, 1);
    const ended = assert.rejects(scene.resumed, /second reflex/);
    await scene.clock.advance(250, 50);
    scene.second.abort(new Error("second reflex"));
    await ended;
    assert.equal(scene.clock.pendingGlobalTimers(), 0);
  });

  test(`with the server stopped the wait ends once after the clock-stopped bound and the attempt ends by its own bounds (${ticksPerSecond} tps)`, async () => {
    using scene = await abandonedGridCraft(4, 1);
    scene.harness.server.stop();
    const startedAt = scene.clock.now();
    const result = await scene.clock.settle(scene.resumed, 30_000);
    assert.equal(result.status, "failed", "the log was never returned: the client's counts are what is planned from");
    assert.match(result.error, /CRAFT_MATERIALS_MISSING/);
    assert.ok(scene.clock.now() - startedAt >= 20_000, "the wait held for the stopped-clock bound");
    assert.equal(scene.clock.pendingGlobalTimers(), 0);
  });

  /**
   * A window closed holding `held` (what the patch's `closeWindow` records, set here: `craftingBot` stubs the close), the
   * server's answer `answerAfterTicks` of ITS ticks later (an orchestration stand-in: the real server is
   * `craft-cursor-cancel.yaml` and `craft-player-cancel.yaml`), then a fresh request for `item`.
   */
  async function requestAfterHoldingClose(held: string, item: string, carried: Readonly<Record<string, number>>, answer: (scene: { counts: Map<number, number>; bot: Bot }) => void) {
    const clock = createFakeClock({ mode: "mocked" });
    const installed = clock.install();
    const { bot, counts, craftCalls, harness } = craftingBot(carried, false, [], { clock, server: { ticksPerSecond } });
    const heldId = bot.registry.itemsByName[held]!.id;
    const Item = (createRequire(import.meta.url)("prismarine-item") as (registry: Bot["registry"]) => typeof import("prismarine-item").Item)(bot.registry);
    bot.inventory.selectedItem = new Item(heldId, 4, 0);
    const closedAt = bot.time.age;
    bot.cursorHeldAtClose = { age: closedAt };
    const cursorAtCraft: unknown[] = [];
    const original = bot.craft.bind(bot);
    bot.craft = async (...argumentsValue) => {
      cursorAtCraft.push(bot.inventory.selectedItem);
      await original(...argumentsValue);
    };
    let ticks = 0;
    const stopAnswer = harness.server.onTick(() => ++ticks === 20 && answer({ counts, bot }));
    const result = beginCraftItem(bot, navigation, { items: [{ itemName: item, count: 4 }] }, () => {})(freshAttempt());
    return { clock, closedAt, craftCalls, cursorAtCraft, result, bot, [Symbol.dispose]: () => (stopAnswer(), installed[Symbol.dispose]()) };
  }

  test(`a fresh request inside the 40 ticks after a close that held planks waits for them and plans with them (${ticksPerSecond} tps)`, async () => {
    // Old: it planned at once, found no planks (the cursor's are in no count) and ended CRAFT_MATERIALS_MISSING in milliseconds.
    using scene = await requestAfterHoldingClose("oak_planks", "stick", {}, ({ counts, bot }) => counts.set(bot.registry.itemsByName.oak_planks!.id, 4));
    const result = await scene.clock.settle(scene.result, 6_000);
    assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
    assert.deepEqual(scene.craftCalls, ["stick"]);
    assert.ok(scene.bot.time.age >= scene.closedAt + 40, "planned only once the server's answer time had passed");
  });

  test(`a 2x2 request after a close that held a log finds an empty cursor at its first native craft (${ticksPerSecond} tps)`, async () => {
    // Old: the craft found the stale log on the cursor, skipped its pickup and clicked the grid with an empty server cursor.
    using scene = await requestAfterHoldingClose("oak_log", "oak_planks", { oak_log: 1 }, () => {});
    const result = await scene.clock.settle(scene.result, 6_000);
    assert.equal(result.status, "succeeded", result.status === "succeeded" ? "" : result.error);
    assert.deepEqual(scene.cursorAtCraft, [null]);
  });
}
