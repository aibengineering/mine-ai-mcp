import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { COLLECT_STALL_TICKS, collectBlockInputSchema, collectBlockResultSchema, formatCollectBlockResult, outcomes, parseCollectBlockRequest } from "./index.js";
import { beginCollectBlock, breakBudget, collectBlock, collectionChance, inventoryStop, pursuedInventoryStop, reportToolLoss, settle } from "./collect-block.js";
import { createMovements, type NavigateOptions, type NavigationRuntime } from "../../navigation/index.js";
import { harvestToolsOf } from "../../world/block-kind.js";
import type { MineResult } from "../../navigation/processes/mining/mine-process.js";
import { blockDropsData, ordinaryDrops, sourcesOf } from "../../world/block-drops.js";
import { blockMatchesSelector } from "./collection-facts.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { CarriedCounts } from "../../test-support/carried-counts.js";
import { type FakeHarness, createFakeBot, createFakeClock, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { liveBlockReader, observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { mine } from "../../navigation/processes/mining/mine-process.js";
import { watch } from "../../test-support/pending.js";
import { scanTargets } from "../../navigation/processes/mining/target-weighing.js";
import { caveReader } from "../../world/cave.js";
import { armourPoints } from "../../world/armour-points.js";
import { scanMineTargets } from "../../navigation/processes/mining/mine-target-scan.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";

/** Rewrite how many of `name` the harness's window carries, as the server's slot updates would. */
function carry(harness: FakeHarness, name: string, total: number): void {
  new CarriedCounts(harness.inventory, harness.bot.registry).set(harness.bot.registry.itemsByName[name]!.id, total);
}

test("a drop is counted as itself and its chance sets the budget", async () => {
  const harness = createFakeBot({ carried: { iron_shovel: 1 } });
  const chance = blockDropsData(harness.bot.version)!.blocks.gravel!.find((drop) => drop.item === "flint" && drop.tool === undefined)!.chance;
  const perform: MineRun = async (_bot, request) => {
    assert.equal(request.maximumBreaks, breakBudget(2, chance));
    assert.equal(request.collects("flint"), true);
    assert.equal(request.collects("gravel"), false);
    carry(harness, "gravel", 5);
    assert.equal(request.observedInventoryGain?.(), 0, "gravel is reported, not counted as flint");
    assert.equal(request.isSatisfied(), false);
    carry(harness, "flint", 1);
    assert.equal(request.isSatisfied(), false);
    carry(harness, "gravel", 9);
    assert.equal(request.observedInventoryGain?.(), 1);
    carry(harness, "flint", 2);
    assert.equal(request.isSatisfied(), true);
    return { status: "satisfied", broken: [], reason: null };
  };
  const result = await collectBlock(harness.bot, untouchedNavigation,
    parseCollectBlockRequest({ block_name: "gravel", drop: "flint", count: 2 }), {}, undefined, perform);
  assert.equal(result.status, "succeeded");
  assert.equal(result.collected.gained, 2);
  assert.deepEqual(result.collected.gainedByItem, { flint: 2, gravel: 9 });
});

test("a drop the block never gives is refused before any work", async () => {
  const harness = createFakeBot();
  const result = await collectBlock(harness.bot, untouchedNavigation,
    parseCollectBlockRequest({ block_name: "gravel", drop: "diamond" }), {}, undefined,
    async () => { assert.fail("a refused drop must never start mining"); });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[COLLECT_UNKNOWN_DROP\] gravel never drops diamond: it drops flint, gravel\./u);
  assert.equal(result.collected.blocksBroken, 0);
});

test("a mixed selector keeps only blocks that drop the requested item", async () => {
  const harness = createFakeBot();
  const eligible = Object.keys(harness.bot.registry.blocksByName).filter((name) =>
    blockMatchesSelector(name, "leaves", harness.bot) && ordinaryDrops(name, harness.bot.version).some((drop) => drop.item === "apple"));
  assert.ok(eligible.length > 0);
  const expected = new Set(eligible.flatMap((name) => {
    const block = harness.bot.registry.blocksByName[name]!;
    return Array.from({ length: block.maxStateId - block.minStateId + 1 }, (_, index) => block.minStateId + index);
  }));
  await collectBlock(harness.bot, untouchedNavigation,
    parseCollectBlockRequest({ block_name: "leaves", drop: "apple" }), {}, undefined,
    async (_bot, request) => {
      assert.deepEqual(request.matchingStateIds, expected);
      for (const name of Object.keys(harness.bot.registry.blocksByName).filter((name) => blockMatchesSelector(name, "leaves", harness.bot))) {
        harness.world.setCell(new Vec3(0, 64, 0), name);
        assert.equal(request.matches(harness.bot.blockAt(new Vec3(0, 64, 0))!), eligible.includes(name));
      }
      return { status: "no_targets", broken: [], reason: null };
    });
});

test("a drop request refuses the carried silk touch tool even when it is not held", async () => {
  const harness = createFakeBot({ slots: { 36: { name: "dirt" }, 37: { name: "diamond_shovel" } } });
  const tool = harness.bot.inventory.slots[37]!;
  (tool as typeof tool & { componentMap: Map<string, unknown> }).componentMap.set("enchantments", {
    type: "enchantments", data: { enchantments: [{ id: harness.bot.registry.enchantmentsByName.silk_touch!.id, level: 1 }] },
  });
  assert.equal(harness.bot.heldItem?.name, "dirt");
  const result = await collectBlock(harness.bot, untouchedNavigation,
    parseCollectBlockRequest({ block_name: "gravel", drop: "flint" }), {}, undefined,
    async () => { assert.fail("silk touch must be refused before mining"); });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[COLLECT_UNKNOWN_DROP\].*with the silk touch tool you carry/u);
  assert.equal(result.collected.blocksBroken, 0);
  const sameBlock = await collectBlock(harness.bot, untouchedNavigation,
    parseCollectBlockRequest({ block_name: "gravel", drop: "gravel" }), {}, undefined,
    async () => {
      carry(harness, "gravel", 1);
      return { status: "satisfied", broken: [], reason: null };
    });
  assert.equal(sameBlock.status, "succeeded", "silk touch still yields the requested block itself");
  assert.equal(sameBlock.collected.gained, 1);
});

test("cancel after one flint keeps only flint in the counted gain", async () => {
  const harness = createFakeBot();
  const controller = new AbortController();
  const result = await collectBlock(harness.bot, untouchedNavigation,
    parseCollectBlockRequest({ block_name: "gravel", drop: "flint", count: 2 }), { signal: controller.signal }, undefined,
    async () => {
      carry(harness, "gravel", 5);
      carry(harness, "flint", 1);
      controller.abort("cancel after one flint");
      return { status: "stopped", broken: [], reason: null };
    });
  assert.equal(result.status, "cancelled");
  assert.equal(result.collected.gained, 1);
  assert.deepEqual(result.collected.gainedByItem, { flint: 1, gravel: 5 });
});

/** Full stacks of stone filling `stacks` inventory slots, the filler that leaves the window's other slots empty. */
const stoneStacks = (stacks: number) => stacks * 64;

test("the receipt includes every sealed group's boundary", () => {
  const { bot } = createFakeBot();
  const request = parseCollectBlockRequest({ block_name: "gravel" });
  const result = settle(bot, request, {}, new Set(["gravel"]), new Vec3(0, 64, 0), {
    status: "unreachable", broken: [], reason: null, allSealed: true, attempted: false,
    sealed: [
      { blocks: [{ name: "stone", cause: "unharvestable", toolClass: "pickaxe", tools: ["wooden_pickaxe"], faceCount: 6 }], toolClass: "pickaxe", tools: ["wooden_pickaxe"] },
      { blocks: [{ name: "bedrock", cause: "protected", toolClass: null, tools: [], faceCount: 6 }], toolClass: null, tools: [] },
    ],
  });
  assert.deepEqual(new Set(result.sealed?.blocks.map((block) => block.name)), new Set(["stone", "bedrock"]));
  assert.equal(result.status, "failed");
  if (result.status !== "failed") throw new Error("expected failed collection");
  assert.match(result.error ?? "", /stone/u);
  assert.match(result.error ?? "", /bedrock.*protected/u);
  assert.equal(collectBlockResultSchema.safeParse(result).success, true);
});

test("the most frequent unharvestable boundary supplies the tool advice regardless of group order", () => {
  const { bot } = createFakeBot();
  const request = parseCollectBlockRequest({ block_name: "gravel" });
  const stone = { blocks: [{ name: "stone", cause: "unharvestable", toolClass: "pickaxe" as const, tools: ["wooden_pickaxe"], faceCount: 6 }], toolClass: "pickaxe" as const, tools: ["wooden_pickaxe"] };
  const obsidian = { blocks: [{ name: "obsidian", cause: "unharvestable", toolClass: "pickaxe" as const, tools: ["diamond_pickaxe"], faceCount: 24 }], toolClass: "pickaxe" as const, tools: ["diamond_pickaxe"] };
  for (const sealed of [[stone, obsidian], [obsidian, stone]]) {
    const result = settle(bot, request, {}, new Set(["gravel"]), new Vec3(0, 64, 0), {
      status: "unreachable", broken: [], reason: null, allSealed: true, attempted: false, sealed,
    });
    assert.deepEqual(result.sealed?.tools, ["diamond_pickaxe"]);
    assert.deepEqual(new Set(result.sealed?.blocks.map((block) => block.name)), new Set(["stone", "obsidian"]));
  }
  const mixed = { ...obsidian, blocks: [{ ...obsidian.blocks[0]!, faceCount: 10 }, { ...stone.blocks[0]!, faceCount: 5 }] };
  const result = settle(bot, request, {}, new Set(["gravel"]), new Vec3(0, 64, 0), {
    status: "unreachable", broken: [], reason: null, allSealed: true, attempted: false, sealed: [mixed, stone],
  });
  assert.deepEqual(result.sealed?.tools, ["wooden_pickaxe"], "the same boundary across groups sums to 11 faces");
});

test("the receipt sets toolRefused exactly when the failure text says no carried tool can harvest", () => {
  const { bot } = createFakeBot();
  const request = parseCollectBlockRequest({ block_name: "gravel" });
  const pick = { blocks: [{ name: "stone", cause: "unharvestable", toolClass: "pickaxe" as const, tools: ["wooden_pickaxe"], faceCount: 6 }], toolClass: "pickaxe" as const, tools: ["wooden_pickaxe"] };
  const bedrock = { blocks: [{ name: "bedrock", cause: "protected", toolClass: null, tools: [], faceCount: 6 }], toolClass: null, tools: [] };
  const shapes: Record<string, MineResult> = {
    "routing refusal": { status: "unreachable", broken: [], reason: null, sealed: [pick], routingRefusal: { unproductiveSearches: 4, limit: 4, walked: 0 } },
    "all sealed, with a tool": { status: "unreachable", broken: [], reason: null, allSealed: true, attempted: false, sealed: [pick] },
    "all sealed, no tool": { status: "unreachable", broken: [], reason: null, allSealed: true, attempted: false, sealed: [bedrock] },
    "mixed rejection, with a tool": { status: "unreachable", broken: [], attempted: true, sealed: [pick],
      reason: "1 loaded matching block(s) cannot be mined: walled in by stone, which no carried tool can harvest (needs a pickaxe)" },
    "mixed rejection, no tool": { status: "unreachable", broken: [], attempted: true, sealed: [bedrock],
      reason: "1 loaded matching block(s) cannot be mined: walled in by bedrock (protected)" },
    "mixed rejection, two seals, the tool one the lesser face": { status: "unreachable", broken: [], attempted: true,
      sealed: [{ blocks: [{ name: "obsidian", cause: "unharvestable", toolClass: null, tools: [], faceCount: 20 }], toolClass: null, tools: [] }, pick],
      reason: "2 loaded matching block(s) cannot be mined: walled in by obsidian; walled in by stone, which no carried tool can harvest (needs a pickaxe)" },
    "settled blacklist": { status: "unreachable", broken: [], reason: "every target is blacklisted", sealed: [bedrock] },
    "water failure": { status: "unreachable", broken: [], reason: "the drain failed", underWater: true, sealed: [pick] },
    "no seal": { status: "unreachable", broken: [], reason: "no route was found" },
  };
  for (const [shape, mined] of Object.entries(shapes)) {
    const result = settle(bot, request, {}, new Set(["gravel"]), new Vec3(0, 64, 0), mined);
    const text = "error" in result ? result.error : "";
    assert.equal(result.sealed?.toolRefused === true, /no carried tool/u.test(text), shape);
  }
});

test("a seal that no tool class opens names the next step: collect the block somewhere else", () => {
  const { bot } = createFakeBot();
  const request = parseCollectBlockRequest({ block_name: "gravel" });
  const bedrock = { blocks: [{ name: "bedrock", cause: "protected", toolClass: null, tools: [], faceCount: 6 }], toolClass: null, tools: [] };
  const result = settle(bot, request, {}, new Set(["gravel"]), new Vec3(0, 64, 0), {
    status: "unreachable", broken: [], reason: null, allSealed: true, attempted: false, sealed: [bedrock],
  });
  assert.match("error" in result ? result.error : "", /walled in by bedrock \(protected\): none was walked to\. Collect gravel somewhere else\./u);
});

test("a lost casting bucket reports the bucket, never toolRefused, even on a routing refusal", () => {
  const { bot } = createFakeBot({ carried: { obsidian: 4 } });
  const request = parseCollectBlockRequest({ block_name: "obsidian", count: 16 });
  const pick = { blocks: [{ name: "obsidian", cause: "unharvestable", toolClass: "pickaxe" as const, tools: ["diamond_pickaxe"], faceCount: 6 }], toolClass: "pickaxe" as const, tools: ["diamond_pickaxe"] };
  const result = settle(bot, request, { water_bucket: 1 }, new Set(["obsidian"]), new Vec3(0, 0, 0), {
    status: "unreachable", broken: [], reason: null, sealed: [pick], routingRefusal: { unproductiveSearches: 4, limit: 4, walked: 0 },
  });
  assert.match("error" in result ? result.error : "", /CASTING_BUCKET_MISSING/);
  assert.notEqual(result.sealed?.toolRefused, true);
});

test("capacity admission allows a clearing break with free space or a compatible partial stack", () => {
  // 63 cobbled deepslate in one slot and 31 full stacks of stone: four of the 36 slots empty.
  const harness = createFakeBot({ carried: { cobbled_deepslate: 63, stone: stoneStacks(31) } });
  const { bot } = harness;
  const request = parseCollectBlockRequest({ block_name: "deepslate", count: 1 });
  const collectable = new Set(["cobbled_deepslate"]);
  assert.equal(inventoryStop(bot, request, collectable), null);
  carry(harness, "stone", stoneStacks(35));
  assert.equal(inventoryStop(bot, request, collectable), null);
  carry(harness, "cobbled_deepslate", 64);
  assert.match(inventoryStop(bot, request, collectable) ?? "", /INVENTORY_FULL.*no room in a stack of cobbled_deepslate/);
  assert.equal(inventoryStop(bot, { ...request, allowFullInventory: true }, collectable), null);
});

/**
 * The stall behind "mine one log, stand on it for five minutes, mine another":
 * a spare birch slot satisfied the set-wide check while the oak log on the
 * ground had nowhere to go, so the run waited for the server to despawn it.
 */
test("a running collection asks whether the drop being walked to can enter, not whether any matching stack can", () => {
  // Three birch logs and 35 full stacks of stone: no empty slot, room for birch only.
  const harness: FakeHarness = createFakeBot({
    carried: { birch_log: 3, stone: stoneStacks(35) },
    entities: {
      7: { name: "item", position: new Vec3(0, 64, 0), getDroppedItem: () => itemOf(harness.bot.registry, "oak_log") },
      8: { name: "item", position: new Vec3(0, 64, 0), getDroppedItem: () => itemOf(harness.bot.registry, "birch_log") },
    },
  });
  const { bot } = harness;
  const request = parseCollectBlockRequest({ block_name: "logs", count: 4 });
  const collectable = new Set(["oak_log", "birch_log"]);
  const drop = (entityId: number) => ({ kind: "drop" as const, entityId, position: { x: 0, y: 64, z: 0 } });
  // With nothing on the ground yet, only the set can be asked, and birch answers for it.
  assert.equal(pursuedInventoryStop(bot, request, collectable, []), null);
  assert.equal(pursuedInventoryStop(bot, request, collectable, [drop(8)]), null);
  assert.match(
    pursuedInventoryStop(bot, request, collectable, [drop(7)]) ?? "",
    /INVENTORY_FULL.*no room in a stack of oak_log/,
  );
  assert.equal(pursuedInventoryStop(bot, { ...request, allowFullInventory: true }, collectable, [drop(7)]), null);
});

test("sixteen obsidian cannot conceal a casting bucket absent from the final inventory", () => {
  const harness = createFakeBot({ carried: { obsidian: 16 } });
  const { bot } = harness;
  const request = parseCollectBlockRequest({ block_name: "obsidian", count: 16 });
  const result = settle(bot, request, { water_bucket: 1 }, new Set(["obsidian"]), new Vec3(0, 0, 0), {
    status: "satisfied",
    broken: [],
    reason: null,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.collected.gained, 16);
  assert.match(result.error ?? "", /CASTING_BUCKET_MISSING.*1 to 0/);
  carry(harness, "bucket", 1);
  assert.equal(
    settle(bot, request, { water_bucket: 1 }, new Set(["obsidian"]), new Vec3(0, 0, 0), {
      status: "satisfied",
      broken: [],
      reason: null,
    }).status,
    "succeeded",
  );
});

/** Observed live on 2026-10-02: 27 minutes, 881 blocks walked, 7 of 32 stone, settled only by a server kick. */
test("a stalled collection settles with what it got and how far it walked meanwhile", () => {
  const { bot } = createFakeBot({ carried: { cobblestone: 30 } });
  const request = parseCollectBlockRequest({ block_name: "stone", count: 32 });
  const result = settle(bot, request, { cobblestone: 23 }, new Set(["cobblestone", "stone"]), new Vec3(0, 0, 0), {
    status: "stopped",
    broken: [new Vec3(1, 60, 1)],
    reason: outcomes.stalled(180, 3_600, 881, 8),
  });
  assert.equal(result.status, "partial");
  assert.match(
    result.error ?? "",
    /^\[COLLECTION_STALLED\] Nothing was broken or picked up for 180 s and 3600 world ticks \(walked 881 blocks meanwhile, now 8 blocks from the start\)\. Broke 1 matching block; inventory gained 7\/32/u,
  );
});

test("a 10 tps collection gets its world-tick stall window and the next call starts a fresh one", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock, server: { ticksPerSecond: 10 } });
  // The bot-wide break cache keeps its listeners for the bot's lifetime (movement-policy.ts, 2026-11-18).
  createMovements(harness.bot);
  const request = parseCollectBlockRequest({ block_name: "stone" });
  const waitForStop: MineRun = async (_bot, mining) => new Promise((_resolve, reject) => {
    const signal = mining.signal!;
    const aborted = () => { signal.removeEventListener("abort", aborted); reject(signal.reason); };
    signal.addEventListener("abort", aborted, { once: true });
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const added = listenersAddedSince(harness.bot);
    const inventoryAdded = listenersAddedSince(harness.bot.inventory);
    const age = harness.bot.time.age;
    const started = clock.now();
    const result = collectBlock(harness.bot, shoreNavigation(harness), request, {}, undefined, waitForStop);
    const pending = watch(result);
    await clock.advance(180_000, 1_000);
    assert.equal(harness.bot.time.age - age, 1_800);
    assert.equal(pending.over, false, "180 s at 10 tps is only half the work window");
    const stopped = await clock.settle(result, 185_000, 1_000);
    assert.equal(stopped.status, "failed");
    assert.equal(stopped.collected.gained, 0);
    assert.match(stopped.error ?? "", /COLLECTION_STALLED.*36[23] s and 3620 world ticks/u);
    assert.ok(clock.now() - started >= 362_000 && clock.now() - started <= 363_000);
    assert.equal(harness.bot.time.age - age, 3_620);
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(added("physicsTick"), 0);
    assert.equal(added("heldItemChanged"), 0);
    assert.equal(inventoryAdded("updateSlot"), 0);
  }
  await clock.advance(60_000, 1_000);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("collection completion, cancellation and death release the watch and caller listeners at both rates", async () => {
  for (const ticksPerSecond of [20, 10]) for (const end of ["done", "cancel", "death"] as const) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const harness = createFakeBot({ clock, server: { ticksPerSecond } });
    createMovements(harness.bot);
    const added = listenersAddedSince(harness.bot);
    const inventoryAdded = listenersAddedSince(harness.bot.inventory);
    const stop = new AbortController();
    const reason = new Error(end === "death" ? "bot died" : "request cancelled");
    let mineSignal: AbortSignal | undefined;
    const perform: MineRun = async (_bot, mining) => {
      mineSignal = mining.signal;
      await clock.sleep(end === "done" ? 50 : 600_000, mining.signal);
      carry(harness, "cobblestone", 1);
      return { status: "satisfied", broken: [], reason: null };
    };
    const result = collectBlock(harness.bot, shoreNavigation(harness), parseCollectBlockRequest({ block_name: "stone" }),
      { signal: stop.signal }, undefined, perform);
    const pending = watch(result);
    let settled = 0;
    void result.then(() => { settled += 1; }, () => { settled += 1; });
    if (end === "done") assert.equal((await clock.settle(result, 1_000)).status, "succeeded");
    else {
      assert.ok(mineSignal, "mining reached its cancellable wait");
      assert.equal(pending.over, false);
      stop.abort(reason);
      const cancelled = await result;
      assert.equal(cancelled.status, "cancelled");
      assert.equal("error" in cancelled ? cancelled.error : null, reason.message);
      assert.equal(cancelled.collected.gained, 0);
    }
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(clock.pendingTimers(), 0);
    for (const event of ["physicsTick", "heldItemChanged"]) assert.equal(added(event), 0, `${end}: ${event}`);
    assert.equal(inventoryAdded("updateSlot"), 0);
    const endedSignal = mineSignal?.aborted;
    await clock.advance(600_000, 1_000);
    assert.equal(mineSignal?.aborted, endedSignal, "the abandoned stall deadline never fires");
    assert.equal(settled, 1);
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("the break budget follows how often a break yields the item: grass gives seeds one time in eight", () => {
  const { bot } = createFakeBot({ version: "1.21.4" });
  assert.equal(collectionChance(bot, ["short_grass"], new Set(["short_grass", "wheat_seeds"])), 0.125);
  // Twice the breaks expected at that chance, so bad luck rarely cuts the run short.
  assert.equal(breakBudget(16, collectionChance(bot, ["short_grass"], new Set(["short_grass", "wheat_seeds"]))), 260);
  // A sure drop keeps today's budget exactly.
  assert.equal(collectionChance(bot, ["stone"], new Set(["stone", "cobblestone"])), 1);
  assert.equal(breakBudget(16, 1), 20);
  // Of several matching blocks the likeliest counts, and a block without shipped drops counts as sure.
  assert.equal(collectionChance(bot, ["short_grass", "not_a_block"], new Set(["wheat_seeds"])), 1);
});

test("collect_block presents collection evidence as Markdown", () => {
  const markdown = formatCollectBlockResult({
    status: "partial",
    error: "One drop was not recovered.",
    collected: {
      requested: 3,
      gained: 2,
      gainedByItem: { oak_log: 2 },
      blocksBroken: 3,
      brokenAt: [
        { x: 102, y: 4, z: 92, distanceFromStart: 1.4 },
        { x: 102, y: 5, z: 92, distanceFromStart: 2.1 },
        { x: 86, y: -55, z: 94, distanceFromStart: 61.3 },
      ],
    },
  });

  assert.match(markdown, /Inventory gained: 2/);
  assert.match(markdown, /Matching blocks broken: 3\n  - 102,4,92 \(1\.4 blocks from the start\)\n  - 102,5,92/);
  assert.match(markdown, /86,-55,94 \(61\.3 blocks from the start\)/);
  assert.match(markdown, /`oak_log`: 2/);
  assert.match(markdown, /Observed stop.*One drop was not recovered/s);
});

test("collect_block parses MCP arguments into its normalized action model", () => {
  assert.deepEqual(
    parseCollectBlockRequest({
      block_name: " MINECRAFT:OAK_LOG ",
      count: 4,
      scaffold: false,
      allow_full_inventory: true,
    }),
    {
      selector: "oak_log",
      requested: 4,
      exactTarget: null,
      scaffolding: false,
      allowFullInventory: true,
      onToolLoss: "stop",
      maxDistance: null,
      maxBreaks: null,
      allowSameNeed: true,
    },
  );
  assert.deepEqual(parseCollectBlockRequest({ block_name: "oak_log", x: 8, y: 64, z: -3 }), {
    selector: "oak_log",
    requested: 1,
    exactTarget: new Vec3(8, 64, -3),
    scaffolding: true,
    allowFullInventory: false,
    onToolLoss: "stop",
    maxDistance: null,
    maxBreaks: null,
    allowSameNeed: true,
  });
  assert.throws(() => parseCollectBlockRequest({ block_name: "minecraft:" }), /must identify a block/);
  assert.throws(
    () => parseCollectBlockRequest({ block_name: "minecraft:water" }),
    /minecraft:water is not a mineable block/,
  );
});

test("exact collection accepts one or omitted count and rejects larger counts at the input boundary", () => {
  const target = { block_name: "coal_ore", x: 6, y: -59, z: 0 };
  assert.equal(collectBlockInputSchema.parse(target).count, 1);
  assert.equal(collectBlockInputSchema.parse({ ...target, count: 1 }).count, 1);
  assert.equal(collectBlockInputSchema.parse({ block_name: "coal_ore", count: 3 }).count, 3);

  for (const count of [2, 3, 32]) {
    const result = collectBlockInputSchema.safeParse({ ...target, count });
    assert.ok(!result.success, "Contradictory exact-target count was accepted");
    assert.deepEqual(result.error.issues.map(({ path, message }) => ({ path, message })), [{
      path: ["count"],
      message: "Exact coordinates select one block. Omit count or set it to 1. To collect multiple blocks, omit x, y, and z.",
    }]);
  }
});

/**
 * Live 2026-10-03: with no bound, a fetch for a scarce wood walked 491, 907 and 806 blocks (an ocean twice), the loaded
 * nearest moving on as it walked. Under max_distance the run ends with the nearest farther one named instead.
 */
test("max_distance bounds the run and its stop names the nearest block beyond the range", () => {
  const request = parseCollectBlockRequest({ block_name: "dark_oak_log", count: 3, max_distance: 64 });
  assert.equal(request.maxDistance, 64);
  assert.throws(() => parseCollectBlockRequest({ block_name: "oak_log", max_distance: 0 }));
  assert.throws(() => parseCollectBlockRequest({ block_name: "oak_log", max_distance: 5000 }));
  assert.equal(
    outcomes.noTargetInRange("dark_oak_log", 64, { position: { x: -150, y: 70, z: -260 }, distance: 712 }),
    "[NO_TARGET_IN_RANGE] No dark_oak_log block left within 64 blocks of where the run started; the nearest loaded one is at -150,70,-260, 712 blocks from the start.",
  );
  // Nothing loaded at all, in range or beyond.
  // No column loaded: an empty list, as a client with no chunk loaded answers.
  const { bot } = createFakeBot({ version: "1.21.4", loadedColumns: [] });
  const result = settle(bot, request, {}, new Set(["dark_oak_log"]), new Vec3(0, 64, 0), { status: "no_targets", broken: [], reason: null });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[NO_TARGET_IN_RANGE\] No dark_oak_log block left within 64 blocks of where the run started; none is loaded farther either\./u);
});

/** The stop text of a `max_distance` run that found nothing in range, for a world of named cells and the nearest block beyond. */
function stopBeyondRange(blockName: string, cells: NonNullable<Parameters<typeof createFakeBot>[0]>["cells"], range = 64): string {
  const request = parseCollectBlockRequest({ block_name: blockName, count: 1, max_distance: range });
  const { bot } = createFakeBot({ cells, groundY: null });
  const result = settle(bot, request, {}, new Set([blockName]), new Vec3(0, 64, 0), { status: "no_targets", broken: [], reason: null });
  assert.equal(result.status, "failed");
  return result.error ?? "";
}

/** Live 2026-11-07, run 34: the "nearest oak_log" was a log 66 blocks under the sea; the model walked there and drowned its step. */
test("the hint says the nearest lies under water and names the nearest in the open", () => {
  const cells = {
    "80,64,0": "oak_log", "80,65,0": "water", "80,66,0": "water", "80,67,0": "water", "80,68,0": "water", "80,69,0": "water",
    "120,64,0": "oak_log",
  };
  assert.match(
    stopBeyondRange("oak_log", cells),
    /the nearest loaded one is at 80,64,0, 81 blocks from the start \(under water\); the nearest not under water or roofed over is at 120,64,0, 121 blocks\. Broke 0/u,
  );
});

test("an ore's and a Nether stem's hints name the nearest, roofed over, and say none is in the open", () => {
  assert.match(
    stopBeyondRange("coal_ore", { "100,20,0": "coal_ore", "100,21,0": "stone", "100,22,0": "stone" }),
    /the nearest loaded one is at 100,20,0, 101 blocks from the start \(roofed over\); none loaded is in the open\. Broke 0/u,
  );
  assert.match(
    stopBeyondRange("crimson_stem", { "100,60,0": "crimson_stem", "100,61,0": "nether_wart_block" }),
    /the nearest loaded one is at 100,60,0, 101 blocks from the start \(roofed over\); none loaded is in the open\. Broke 0/u,
  );
});

test("a capped scan says of the nearest 256 loaded", () => {
  const cells: Record<string, string> = {};
  for (let x = 100; x < 357; x++) {
    cells[`${x},64,0`] = "oak_log";
    cells[`${x},65,0`] = "water";
  }
  assert.match(stopBeyondRange("oak_log", cells), /\(under water\); none of the nearest 256 loaded is in the open\. Broke 0/u);
});

test("an open nearest block keeps today's words", () => {
  assert.match(stopBeyondRange("oak_log", { "80,64,0": "oak_log", "81,64,0": "oak_leaves" }), /the nearest loaded one is at 80,64,0, 81 blocks from the start\. Broke 0/u);
});

/** Live run 13: a shovel that broke while collecting dirt was only a sentence in the stop reason, and the fetch went on by hand. */
test("a tool that broke during the run is reported as a field of the result, not only in the stop reason", () => {
  const request = parseCollectBlockRequest({ block_name: "dirt", count: 4 });
  const { bot } = createFakeBot({ carried: { dirt: 2 } });
  const stopped = settle(bot, request, {}, new Set(["dirt"]), new Vec3(0, 64, 0), { status: "stopped", broken: [], reason: "[TOOL_TIER_LOST] wooden_shovel was lost at 1,64,2; family: shovel; no shovel remains." });
  const lost = {
    class: "shovel" as const,
    before: { class: "shovel" as const, rank: 2, item: "wooden_shovel", slot: 36, durabilityLeft: 1, maximumDurability: 59 },
    now: { class: "shovel" as const, rank: 0, item: null, slot: null, durabilityLeft: null, maximumDurability: null },
    remaining: null,
    reason: "[TOOL_TIER_LOST] wooden_shovel was lost at 1,64,2; family: shovel; no shovel remains.",
  };
  assert.deepEqual(reportToolLoss(stopped, lost).collected.toolLost, { item: "wooden_shovel", class: "shovel", remaining: null });
  // A spare carried: the field names it.
  assert.deepEqual(reportToolLoss(stopped, { ...lost, remaining: "stone_shovel" }).collected.toolLost, { item: "wooden_shovel", class: "shovel", remaining: "stone_shovel" });
  // No loss, no field.
  assert.equal("toolLost" in reportToolLoss(stopped, null).collected, false);
  // Spec S1 (2026-11-25): the result schema accepts the remaining item (none or a spare), and the text line prints it.
  const base = { requested: 4, gained: 2, gainedByItem: { dirt: 2 }, blocksBroken: 2, brokenAt: [] };
  const none = { ...base, toolLost: { item: "wooden_shovel", class: "shovel", remaining: null } };
  const spare = { ...base, toolLost: { item: "wooden_shovel", class: "shovel", remaining: "stone_shovel" } };
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected: none }).success, true);
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected: spare }).success, true);
  assert.match(formatCollectBlockResult({ status: "failed", error: "x", collected: none }), /^- Tool lost: wooden_shovel \(shovel; no shovel remained at the loss\)$/mu);
  assert.match(formatCollectBlockResult({ status: "failed", error: "x", collected: spare }), /^- Tool lost: wooden_shovel \(shovel; stone_shovel remained at the loss\)$/mu);
});

/** Run 14 review SF7: `get_items apple 5` asked for 5 drops at 0.5%, a budget of 2004 breaks, while the brain bounds a rare fetch at 64 blocks. */
test("max_breaks caps the break budget whatever the drop chance asks for", () => {
  assert.equal(parseCollectBlockRequest({ block_name: "oak_leaves", count: 5, max_breaks: 12 }).maxBreaks, 12);
  assert.equal(parseCollectBlockRequest({ block_name: "oak_leaves" }).maxBreaks, null);
  assert.throws(() => parseCollectBlockRequest({ block_name: "oak_leaves", max_breaks: 0 }));
  assert.equal(breakBudget(5, 0.005), 2004, "no cap: twice the expected breaks");
  assert.equal(breakBudget(5, 0.005, 12), 12);
  assert.equal(breakBudget(5, 1, 12), 9, "a sure drop needs fewer breaks than the cap: the cap does not raise it");
});

// ── An unknown name is refused before any movement (ACT-02) ────────────────────────────────

/** A navigation runtime that fails the test on any use: an unknown name must never reach it. */
const untouchedNavigation = new Proxy({}, {
  get: (_target, property) => { throw new Error(`the refusal reached navigation.${String(property)}`); },
}) as unknown as NavigationRuntime;

/** Keep the real scan and preparation; navigation is forbidden until the refusal has been decided. */
function shoreNavigation(harness: FakeHarness): NavigationRuntime {
  return new Proxy(untouchedNavigation, {
    get: (navigation, property) => {
      if (property === "world") return { blockAt: liveBlockReader(harness.bot), revision: 0, subscribe: () => () => {} };
      return Reflect.get(navigation, property);
    },
  });
}

test("sealed collection names missing tools or protection without walking", async () => {
  for (const protectedWall of [false, true]) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const target = new Vec3(4, 64, 0);
    const faces = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
      .map(([x, y, z]) => target.offset(x!, y!, z!));
    const cells: Record<string, string> = { "4,64,0": "gravel" };
    for (const cell of faces) cells[`${cell.x},${cell.y},${cell.z}`] = protectedWall ? "dirt" : "stone";
    const harness = createFakeBot({ clock, groundY: null, cells, carried: { iron_sword: 1 } });
    if (protectedWall) setProtectedRegionsProvider(harness.bot, () => faces.map((cell, index) => ({
      regionId: index, dimension: harness.bot.game.dimension, min: cell, max: cell, owner: "Builder", label: "wall",
    })));
    const result = await clock.settle(collectBlock(harness.bot, shoreNavigation(harness),
      parseCollectBlockRequest({ block_name: "gravel" }), {}, undefined, (bot, mining) => mine(bot, mining)), 5_000);
    assert.equal(result.status, "failed");
    if (result.status !== "failed") throw new Error("expected failed collection");
    assert.equal(result.collected.blocksBroken, 0);
    if (protectedWall) {
      assert.match(result.error, /dirt \(inside protected region/u);
      assert.equal(result.sealed?.toolClass, null);
      assert.doesNotMatch(result.error, /no carried tool/u);
    } else {
      assert.match(result.error, /^\[NO_REACHABLE_MATCHING_TARGETS\].*stone.*pickaxe.*none was walked to/u);
      assert.equal(result.sealed?.toolClass, "pickaxe");
      assert.match(formatCollectBlockResult(result), /stone.*pickaxe/u);
    }
  }
});

test("a sealed target beside an open one collects the open one", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const sealed = new Vec3(8, 64, 0);
  const open = new Vec3(3, 64, 0);
  const cells: Record<string, string> = { "8,64,0": "gravel", "3,64,0": "gravel" };
  for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    const cell = sealed.offset(x!, y!, z!);
    cells[`${cell.x},${cell.y},${cell.z}`] = "stone";
  }
  const harness = createFakeBot({ clock, groundY: 63, cells, carried: { iron_sword: 1 } });
  const result = await clock.settle(collectBlock(harness.bot, shoreNavigation(harness),
    parseCollectBlockRequest({ block_name: "gravel" }), {}, undefined, (bot, mining) => mine(bot, {
      ...mining,
      route: async () => {
        harness.world.setCell(open, "air");
        carry(harness, "gravel", 1);
        return { status: "completed", elapsedMs: 0 };
      },
    })), 5_000);
  assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
  assert.equal(result.collected.gained, 1);
  assert.equal(harness.bot.blockAt(sealed)?.name, "gravel");
});

test("a sea-only area says TARGETS_UNDER_WATER and walks nowhere", async () => {
  const cells: Record<string, string> = {};
  for (let x = 0; x <= 2; x++) for (let y = 64; y <= 66; y++) for (let z = -1; z <= 1; z++) cells[`${x},${y},${z}`] = "water";
  cells["1,64,0"] = "oak_log";
  cells["1,65,0"] = "oak_log";
  const harness = createFakeBot({ groundY: 63, cells, carried: { cobblestone: 16 }, position: new Vec3(-4.5, 64, 0.5) });
  const start = harness.bot.entity.position.clone();
  const result = await collectBlock(harness.bot, shoreNavigation(harness), parseCollectBlockRequest({ block_name: "oak_log", count: 1, max_distance: 16 }), {});
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[TARGETS_UNDER_WATER\]/u);
  assert.deepEqual(harness.bot.entity.position, start);
});

test("legacy and cave collections refuse undrainable water, then mine with the named blocks and retain source evidence", async () => {
  for (const cave of [false, true]) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const harness = createFakeBot({ clock, groundY: cave ? 70 : 63, cells: {
      "1,64,0": "oak_log", "2,64,0": "water", ...(cave ? { "0,64,0": "air", "0,65,0": "air" } : {}),
    }, position: new Vec3(0.5, 64, 0.5) });
    const navigation = shoreNavigation(harness);
    const request = parseCollectBlockRequest({ block_name: "oak_log", count: 1, max_distance: 16, ...(cave ? { cave_caution: 1 } : {}) });
    const refused = await clock.settle(collectBlock(harness.bot, navigation, request, {}), 5_000);
    assert.match("error" in refused ? refused.error : "", /TARGETS_UNDER_WATER.*takes 1 block to place, 0 carried/u);
    const exactRequest = parseCollectBlockRequest({ block_name: "oak_log", x: 1, y: 64, z: 0 });
    const exact = await clock.settle(collectBlock(harness.bot, navigation, exactRequest, {}), 5_000);
    assert.match("error" in exact ? exact.error : "", /TARGET_UNMINEABLE.*in water:/u);
    carry(harness, "cobblestone", 1);
    // The server-confirmed cell and slot changes are the boundary; the live drain placement is proved by drowned-trunk-drained.
    const perform: MineRun = (bot, mining) => mine(bot, {
      ...mining,
      placeInto: async (_bot, cell) => {
        harness.world.setCell(new Vec3(cell.x, cell.y, cell.z), "cobblestone");
        carry(harness, "cobblestone", 0);
        return { kind: "placed", block: bot.blockAt(new Vec3(cell.x, cell.y, cell.z))! };
      },
      breakInPlace: async ({ position }) => {
        harness.world.setCell(new Vec3(position.x, position.y, position.z), "air");
        carry(harness, "oak_log", 1);
        return { status: "broken" };
      },
    });
    const collected = await clock.settle(collectBlock(harness.bot, navigation, request, {}, undefined, perform), 5_000);
    assert.equal(collected.status, "succeeded");
    assert.equal(collected.collected.gained, 1);
    assert.equal(harness.bot.blockAt(new Vec3(2, 64, 0))?.name, "cobblestone");
    if (cave) {
      assert.deepEqual([collected.collected.caves?.brokeCave, collected.collected.caves?.openInReach, collected.collected.brokenAt[0]?.cave], [1, false, true]);
      assert.ok(formatCollectBlockResult(collected).includes("every matching block in range is in a cave"));
      const next = await clock.settle(collectBlock(harness.bot, navigation, request, {}, undefined, perform), 5_000);
      assert.deepEqual([next.status, next.collected.gained, next.collected.blocksBroken, next.collected.caves?.runs.length], ["failed", 0, 0, 1]);
    }
  }
});

/** `version` only sets the string the tag lookups read: the shared fake builds no registry older than 1.19.4. */
function refusedBot(version = "1.21.4") {
  return Object.assign(createFakeBot().bot, { version });
}

async function refusal(selector: string, version = "1.21.4", extra: Record<string, unknown> = {}) {
  const request = parseCollectBlockRequest({ block_name: selector, count: 3, ...extra });
  return collectBlock(refusedBot(version), untouchedNavigation, request, {});
}

test("a name that is an item, not a block, fails at once naming the blocks that drop it", async () => {
  const result = await refusal("coal");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[COLLECT_UNKNOWN_BLOCK\] Minecraft has no block or block tag named coal\./u);
  const droppers = sourcesOf("coal", "1.21.4").slice(0, 5).map((source) => source.block);
  assert.ok(droppers.length > 0);
  assert.ok((result.error ?? "").includes(`Blocks that drop it: ${droppers.join(", ")}. Name one of them as block_name.`));
  assert.equal(result.collected.blocksBroken, 0);
  assert.equal(result.collected.gained, 0);
});

test("an item no block drops but a recipe makes fails at once saying craft or smelt", async () => {
  for (const item of ["iron_ingot", "iron_pickaxe", "bread"]) {
    assert.equal(sourcesOf(item, "1.21.4").length, 0, `${item} must have no block source for this test`);
    const result = await refusal(item);
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /No block drops it: craft it or smelt it \(view_crafting_requirements, view_smelting_recipes\)\./u);
  }
});

test("a name that is nothing fails with the closest registry names", async () => {
  const result = await refusal("deepslat_coal_ore");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[COLLECT_UNKNOWN_BLOCK\] Minecraft has no block or block tag named deepslat_coal_ore\./u);
  assert.match(result.error ?? "", /Closest names: [^.]*deepslate_coal_ore/u);
});

test("the singular log is unknown and its refusal suggests the logs", async () => {
  const result = await refusal("log");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[COLLECT_UNKNOWN_BLOCK\] Minecraft has no block or block tag named log\./u);
  const closest = /Closest names: ([^.]*)\./u.exec(result.error ?? "")?.[1] ?? "";
  assert.match(closest, /\blogs\b/u);
  assert.match(closest, /oak_log/u);
});

test("a version with no shipped tags matches exact names only: logs is the unknown-name refusal, not an exploration", async () => {
  const result = await refusal("logs", "1.18.2");
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[COLLECT_UNKNOWN_BLOCK\]/u);
});

test("a refusal with coordinates names the unknown block, not a cell mismatch", async () => {
  const result = await refusal("coal", "1.21.4", { count: 1, x: 3, y: 64, z: 3 });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /^\[COLLECT_UNKNOWN_BLOCK\]/u);
});

// ── Drops that never appeared (P4-01a D8) ──────────────────────────────────────────────────

type MineRun = NonNullable<Parameters<typeof collectBlock>[5]>;

/** A mine process that reports `lost` expected drops never seen, then settles as `status`: no physical work, only the counting. */
const mineLosing = (lost: number, status: MineResult["status"] = "satisfied"): MineRun => async (_bot, mineRequest) => {
  for (let i = 0; i < lost; i++) mineRequest.onLostDrop?.();
  return { status, broken: [], reason: status === "stopped" ? "[TEST_STOP] the fake process stopped." : null };
};

async function collectWith(mineRun: MineRun, count = 1) {
  const { bot } = createFakeBot({ version: "1.21.4" });
  const request = parseCollectBlockRequest({ block_name: "stone", count });
  return collectBlock(bot, untouchedNavigation, request, {}, undefined, mineRun);
}

for (const caveBoldness of [undefined, "steady"] as const) {
  test(`repeated gravel breaks count physical work with cave policy ${caveBoldness ?? "legacy"}`, async () => {
    const { bot } = createFakeBot({ version: "1.21.4" });
    const cell = { x: 3, y: 63, z: 0 };
    const perform: MineRun = async (_bot, request) => {
      request.onBroken?.(cell);
      request.onBroken?.(cell);
      return { status: "exhausted", broken: [cell, cell], reason: null };
    };
    const request = parseCollectBlockRequest({ block_name: "gravel", count: 2,
      ...(caveBoldness && { cave_boldness: caveBoldness }) });
    const result = await collectBlock(bot, untouchedNavigation, request, {}, undefined, perform);
    assert.equal(result.collected.blocksBroken, 2);
    assert.equal(result.collected.brokenAt.length, 2);
    if (caveBoldness) {
      const caves = result.collected.caves!;
      assert.equal(caves.brokeCave + caves.brokeOpen + caves.brokeUnknown, 1);
      assert.equal(caves.runs.length, 1);
    } else assert.equal(result.collected.caves, undefined);
  });
}

test("lost drops are reported as a field, with a text line only when nonzero", async () => {
  for (const lost of [0, 1]) {
    const result = await collectWith(mineLosing(lost));
    assert.equal(result.collected.lostDrops, lost);
    if (lost === 1) assert.match(formatCollectBlockResult(result), /^- Expected drops never seen: 1$/mu);
    else assert.doesNotMatch(formatCollectBlockResult(result), /drops never seen/iu);
  }
});

test("an old result with no lostDrops field still parses and prints no line", () => {
  const old = { requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [] };
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected: old }).success, true);
  assert.doesNotMatch(formatCollectBlockResult({ status: "failed", error: "x", collected: old }), /drops never seen/iu);
});

/** A cobweb eight blocks east of a sword carrier, and routes the test scripts over the real mine process. */
function cobwebAcrossStone(clock: ReturnType<typeof createFakeClock>, server: { ticksPerSecond: number } = { ticksPerSecond: 20 }) {
  const harness = createFakeBot({ clock, server, groundY: 63, carried: { iron_sword: 1 }, cells: { "8,64,0": "cobweb" } });
  harness.bot.entity.onGround = true;
  const stone = harness.bot.registry.blocksByName.stone!.id;
  let searches = 0;
  /** Report `count` failed searches that each met stone no carried tool harvests, then ask the next route boundary. */
  const search = (options: NavigateOptions, count: number): string | null => {
    for (let index = 0; index < count; index += 1)
      options.onSearchSettled?.({ searchId: `collect:${++searches}`, kind: "failed", unharvestable: new Map([[stone, 2]]) });
    const world = { blockAt: liveBlockReader(harness.bot), revision: 0, subscribe: () => () => {} };
    return options.routeAdmission?.()?.check({ start: harness.bot.entity.position.floored(), steps: [] }, world) ?? null;
  };
  const navigation = (route: NavigationRuntime["navigate"]): NavigationRuntime =>
    new Proxy(shoreNavigation(harness), { get: (shore, property) => property === "navigate" ? route : Reflect.get(shore, property) });
  return { harness, search, navigation };
}

/** What navigation answers a route its admission refused. */
const REFUSED_ROUTE = { status: "stopped", reason: "route_refused", elapsedMs: 0, routeRefused: true, routeFailed: true } as const;

test("a collection whose routes get nowhere fails with the counted refusal and the tool it needs, and the next one with that tool succeeds", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { harness, search, navigation } = cobwebAcrossStone(clock);
  const timers = clock.pendingGlobalTimers();
  const request = parseCollectBlockRequest({ block_name: "cobweb" });
  const stuck = navigation(async (options) => {
    assert.notEqual(search(options, 4), null, "the fourth unproductive search refuses the route");
    return REFUSED_ROUTE;
  });
  const result = collectBlockResultSchema.parse(await clock.settle(collectBlock(harness.bot, stuck, request, {}), 60_000));
  assert.equal(result.status, "failed");
  assert.deepEqual(result.collected.routingRefusal, { unproductiveSearches: 4, limit: 4 });
  const tools = harvestToolsOf(harness.bot, "stone");
  assert.deepEqual(result.sealed, { blocks: [{ name: "stone", cause: "unharvestable", toolClass: "pickaxe", tools }], toolClass: "pickaxe", tools, toolRefused: true });
  assert.ok(result.status === "failed");
  assert.match(result.error, /^\[NO_REACHABLE_MATCHING_TARGETS\] 4 route searches /u);
  assert.match(result.error, /stone, which no carried tool can harvest \(needs a pickaxe\)/u);
  assert.match(result.error, /\bwalked 0 blocks\b/u);
  assert.equal(clock.pendingGlobalTimers(), timers);

  carry(harness, "iron_pickaxe", 1);
  const through = navigation(async () => {
    harness.world.setCell(new Vec3(8, 64, 0), "air");
    carry(harness, "string", 1);
    return { status: "completed", elapsedMs: 0 };
  });
  const next = collectBlockResultSchema.parse(await clock.settle(collectBlock(harness.bot, through, request, {}), 60_000));
  assert.equal(next.status, "succeeded");
  assert.equal(next.collected.routingRefusal, undefined);
});

test("a collection resumed after a reflex took its body keeps its search count and holds no deadline meanwhile", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { harness, search, navigation } = cobwebAcrossStone(clock);
  const timers = clock.pendingGlobalTimers();
  const reflex = new AbortController();
  let routes = 0;
  const lifetime = new AbortController();
  const run = beginCollectBlock(harness.bot, navigation(async (options) => {
    if (++routes === 1) {
      assert.equal(search(options, 3), null);
      reflex.abort(new Error("a reflex took the body"));
      throw reflex.signal.reason;
    }
    assert.equal(search(options, 0), null, "the resumed count is not yet spent");
    assert.notEqual(search(options, 1), null);
    return REFUSED_ROUTE;
  }), parseCollectBlockRequest({ block_name: "cobweb" }), createDiscardedItems(), () => {}, lifetime.signal);
  const interrupted = await clock.settle(run({ signal: reflex.signal }), 60_000);
  assert.equal(interrupted.status, "cancelled");
  assert.equal(interrupted.collected.routingRefusal, undefined);
  assert.equal(clock.pendingGlobalTimers(), timers);
  await clock.advance(200_000, 1_000);
  const resumed = await clock.settle(run({}), 60_000);
  assert.deepEqual(resumed.collected.routingRefusal, { unproductiveSearches: 4, limit: 4 });
  assert.equal(routes, 2);
  lifetime.abort("collection settled");
  assert.equal(clock.pendingGlobalTimers(), timers);
});

test("the routing refusal's words say how many searches and what the blocks need, on each side of one search and of a missing tool class", () => {
  const stone = { name: "stone", toolClass: "pickaxe", tools: ["iron_pickaxe"], faceCount: 12 };
  const words = (blocks: Parameters<typeof outcomes.routingRefused>[1], unproductiveSearches: number) =>
    outcomes.routingRefused("cobweb", blocks, { unproductiveSearches, walked: 7 });
  assert.match(words([stone], 1), /^\[NO_REACHABLE_MATCHING_TARGETS\] 1 route search in a row got no nearer/u);
  assert.match(words([stone], 4), /^\[NO_REACHABLE_MATCHING_TARGETS\] 4 route searches in a row got no nearer/u);
  assert.match(words([stone], 4), /stone, which no carried tool can harvest \(needs a pickaxe\)\. The bot walked 7 blocks\./u);
  assert.match(words([{ ...stone, toolClass: null }], 4), /stone, which no carried tool can harvest \(harvested by iron_pickaxe\)\./u);
  assert.match(words([{ ...stone, toolClass: null, tools: [] }], 4), /stone, which no carried tool can harvest\. The bot walked/u);
  assert.match(words([{ ...stone, faceCount: 2 }, { ...stone, name: "andesite", faceCount: 9 }], 4), /refused most are andesite,/u);
});

for (const ticksPerSecond of [20, 10]) {
  test(`a collection whose backstop ends its waiting route reports the searches it counted, at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { harness, search, navigation } = cobwebAcrossStone(clock, { ticksPerSecond });
    const timers = clock.pendingGlobalTimers();
    const request = parseCollectBlockRequest({ block_name: "cobweb" });
    const slow = navigation(async (options) => {
      assert.equal(search(options, 1), null);
      // The server keeps moving: the backstop only marks the refusal, the route's next boundary ends it.
      const start = harness.bot.time.age;
      await clock.advance(81_000, 1_000);
      // The world went on for the whole backstop (its age moves in packets, so a few ticks either side are not counted).
      assert.ok(harness.bot.time.age - start >= 80 * ticksPerSecond, `age moved ${harness.bot.time.age - start}`);
      assert.equal(options.stopSignal?.aborted, false);
      assert.notEqual(search(options, 0), null);
      return REFUSED_ROUTE;
    });
    const result = collectBlockResultSchema.parse(await clock.settle(collectBlock(harness.bot, slow, request, {}), 120_000));
    assert.equal(result.status, "failed");
    assert.deepEqual(result.collected.routingRefusal, { unproductiveSearches: 1, limit: 4 });
    assert.match("error" in result ? result.error : "", /^\[NO_REACHABLE_MATCHING_TARGETS\] 1 route search in a row /u);
    assert.equal(clock.pendingGlobalTimers(), timers);
  });
}

/** The ways a collection with a running search deadline ends other than by the guard's refusal. */
const ARMED_EXITS = ["succeeded", "cancelled while a reflex holds the body", "failed in its cleanup"] as const;

for (const exit of ARMED_EXITS) {
  test(`a collection that ${exit} after an unproductive search leaves no deadline or listener, and the next one counts its own`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { harness, search, navigation } = cobwebAcrossStone(clock);
    createMovements(harness.bot);
    const timers = clock.pendingGlobalTimers();
    const added = listenersAddedSince(harness.bot);
    const reflex = new AbortController();
    const lifetime = new AbortController();
    const run = beginCollectBlock(harness.bot, navigation(async (options) => {
      assert.equal(search(options, 1), null);
      if (exit === "failed in its cleanup") throw new Error("the route's cleanup failed");
      if (exit === "succeeded") {
        harness.world.setCell(new Vec3(8, 64, 0), "air");
        carry(harness, "string", 1);
        return { status: "completed", elapsedMs: 0 };
      }
      reflex.abort(new Error("a reflex took the body"));
      throw reflex.signal.reason;
    }), parseCollectBlockRequest({ block_name: "cobweb" }), createDiscardedItems(), () => {}, lifetime.signal);
    const ended = clock.settle(run({ signal: reflex.signal }), 60_000);
    if (exit === "failed in its cleanup") await assert.rejects(ended, /cleanup failed/u);
    else assert.equal((await ended).status, exit === "succeeded" ? "succeeded" : "cancelled");
    assert.equal(clock.pendingGlobalTimers(), timers);
    // The request is given up while the reflex still holds the body.
    lifetime.abort("collection over");
    await clock.advance(200_000, 1_000);
    assert.equal(clock.pendingGlobalTimers(), timers);
    for (const event of ["physicsTick", "heldItemChanged", "death", "blockUpdate", "respawn", "time"]) assert.equal(added(event), 0, event);

    harness.world.setCell(new Vec3(8, 64, 0), "cobweb");
    const next = navigation(async (options) => {
      assert.equal(search(options, 3), null, "the new request starts from no searches");
      assert.notEqual(search(options, 1), null);
      return REFUSED_ROUTE;
    });
    const result = await clock.settle(collectBlock(harness.bot, next, parseCollectBlockRequest({ block_name: "cobweb", count: 2 }), {}), 60_000);
    assert.deepEqual(result.collected.routingRefusal, { unproductiveSearches: 4, limit: 4 });
    assert.equal(clock.pendingGlobalTimers(), timers);
  });
}

for (const ticksPerSecond of [20, 10]) {
  test(`a collection whose searches met nothing unharvestable is still ended by the stall, at ${ticksPerSecond} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { harness, navigation } = cobwebAcrossStone(clock, { ticksPerSecond });
    const waiting = navigation((options) => new Promise((_resolve, reject) => {
      for (let index = 0; index < 6; index += 1)
        options.onSearchSettled?.({ searchId: `unarmed:${index}`, kind: "failed", unharvestable: new Map() });
      options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
    }));
    const start = harness.bot.time.age;
    const result = await clock.settle(collectBlock(harness.bot, waiting, parseCollectBlockRequest({ block_name: "cobweb" }), {}),
      (COLLECT_STALL_TICKS / ticksPerSecond + 10) * 1_000, 1_000);
    assert.match("error" in result ? result.error : "", /^\[COLLECTION_STALLED\]/u);
    assert.equal(result.collected.routingRefusal, undefined);
    assert.ok(harness.bot.time.age - start >= COLLECT_STALL_TICKS);
  });
}

/** The capacity watch stops the run (the drop it walks to cannot enter): a stopped result, built from the catch path. */
function capacityStoppedHarness() {
  const harness: FakeHarness = createFakeBot({
    carried: { birch_log: 3, stone: stoneStacks(35) },
    entities: { 7: { name: "item", position: new Vec3(0, 64, 0), getDroppedItem: () => itemOf(harness.bot.registry, "oak_log") } },
  });
  const request = parseCollectBlockRequest({ block_name: "logs", count: 4 });
  const stopWhileLosing = (lost: number): MineRun => async (bot, mineRequest) => {
    for (let i = 0; i < lost; i++) mineRequest.onLostDrop?.();
    mineRequest.onTargets?.([{ kind: "drop", entityId: 7, position: { x: 0, y: 64, z: 0 } }]);
    bot.emit("physicsTick");
    mineRequest.signal?.throwIfAborted();
    throw new Error("the capacity watch did not stop the run");
  };
  return { harness, request, stopWhileLosing };
}

test("a lost drop, a stop that makes mine() throw, the resume and a second lost drop report both", async () => {
  const { harness, request, stopWhileLosing } = capacityStoppedHarness();
  const lifetime = new AbortController();
  try {
    let current = stopWhileLosing(1);
    const run = beginCollectBlock(harness.bot, untouchedNavigation, request, createDiscardedItems(), () => {}, lifetime.signal, { mineRun: (...args) => current(...args) });
    const first = await run({});
    assert.match("error" in first ? first.error : "", /INVENTORY_FULL/u, "the first run ended by the capacity stop, not by a normal result");
    assert.equal(first.collected.lostDrops, 1);
    current = mineLosing(1, "stopped");
    assert.equal((await run({})).collected.lostDrops, 2);
  } finally {
    lifetime.abort("test done");
  }
});

/** Exercise the real scan ordering and policy callbacks at the mine-process boundary. */
function scanCollection(harness: FakeHarness, request: Parameters<MineRun>[1], positions: readonly Vec3[]) {
  request.targetCost?.beginScan();
  const blocks = positions.map((position) => ({ kind: "block" as const, position, routeMayBreak: true, excludedStances: new Set<string>() }));
  const cost = request.targetCost?.enabled?.() === false ? undefined : request.targetCost;
  const scan = { ...scanTargets(blocks, [], harness.bot.entity.position, cost, 64), rejections: new Map<string, number>(), rejectionEvidence: [], underWaterRejections: 0, sealed: [] };
  request.onScan?.(scan);
  return scan;
}

/** A two-high pocket under six blocks of roof and a separate open source. */
function caveCollectionHarness(options: Parameters<typeof createFakeBot>[0] = {}) {
  const harness = createFakeBot({ groundY: 70, carried: { wooden_pickaxe: 1 }, cells: { "0,64,0": "air", "0,65,0": "air", "9,78,0": "stone" }, ...options });
  if (options?.server?.timePacketYet !== false) harness.server.setDayTime(1_000);
  return harness;
}

for (const caveX of [30, 1]) {
  test(`cave collection retains the maximum scan's witness with cave at x${caveX}`, async () => {
    const harness = caveCollectionHarness({ cells: { [`${caveX - 1},64,0`]: "air", [`${caveX - 1},65,0`]: "air", "9,78,0": "stone" } });
    const cave = new Vec3(caveX, 66, 0), second = new Vec3(caveX + 1, 66, 0), open = new Vec3(9, 78, 0);
    const perform: MineRun = async (_bot, request) => {
      const scan = scanCollection(harness, request, [cave, second, open]);
      assert.deepEqual(scan.targets.map(({ position }) => position), [open]);
      request.onBroken?.(open);
      // Later scans cannot replace the witness belonging to the larger passed-over count.
      scanCollection(harness, request, [second, open]);
      carry(harness, "cobblestone", 1);
      return { status: "satisfied", broken: [open], reason: null };
    };
    const result = await collectBlock(harness.bot, untouchedNavigation, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }), {}, undefined, perform);
    assert.equal(result.status, "succeeded");
    const caves = result.collected.caves!;
    assert.deepEqual([caves.brokeOpen, caves.brokeCave, caves.brokeUnknown, caves.openInReach, caves.caveInReach, caves.passedOverCave], [1, 0, 0, true, true, 2]);
    assert.equal(caves.passedOverNearest?.x, caveX);
    const distance = caveX === 1 ? Math.sqrt(7.25) : Math.sqrt(906.25);
    assert.ok(Math.abs(caves.passedOverNearest!.distance - distance) < 1e-9);
    assert.equal(caves.runs.length, 1);
    assert.equal(result.collected.brokenAt[0]?.cave, false);
    const text = formatCollectBlockResult(result);
    assert.doesNotMatch(text, /nearer cave blocks/u, "passed-over targets can already be farther than the selected open source");
    assert.ok(text.includes(`Cave caution 1, gear exposure 1: took 1 open blocks and 0 in caves; passed over 2 cave blocks (nearest ${caveX === 1 ? "2.7" : "30.1"} blocks away).`));
  });
}

for (const [name, options, input, reason] of [
  ["legacy", {}, {}, undefined],
  ["zero", {}, { cave_caution: 0 }, "caution 0"],
  ["peaceful", { difficulty: "peaceful" }, { cave_caution: 1 }, "peaceful"],
  ["exact", {}, { cave_caution: 1, x: 1, y: 66, z: 0 }, "exact target"],
  ["unknown", { server: { timePacketYet: false } }, { cave_caution: 1 }, "unknown conditions"],
] as const) {
  test(`cave collection ${name} keeps legacy ordering and reports its disabled reason`, async () => {
    const harness = caveCollectionHarness(options);
    const source = new Vec3(1, 66, 0);
    const perform: MineRun = async (_bot, request) => {
      const scan = scanCollection(harness, request, [source, new Vec3(9, 78, 0)]);
      assert.equal(scan.targets[0]?.position, source);
      if (name === "legacy") assert.deepEqual([request.targetCost, request.onScan], [undefined, undefined]);
      request.onBroken?.(source);
      carry(harness, "cobblestone", 1);
      return { status: "satisfied", broken: [source], reason: null };
    };
    const result = await collectBlock(harness.bot, shoreNavigation(harness), parseCollectBlockRequest({ block_name: "stone", ...input }), {}, undefined, perform);
    assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
    if (name === "legacy") {
      assert.equal("caves" in result.collected, false);
      assert.equal("cave" in result.collected.brokenAt[0]!, false);
    } else {
      assert.deepEqual([result.collected.caves?.weighed, result.collected.caves?.notWeighed, result.collected.caves?.brokeCave], [false, reason, 1]);
      assert.ok(formatCollectBlockResult(result).includes(`Cave caution: not weighed (${reason}).`));
    }
  });
}

for (const weather of ["night", "thunder"] as const) {
  test(`cave collection weighs ${weather} targets and selects the open source`, async () => {
    const harness = caveCollectionHarness(weather === "thunder" ? { server: { weather: "thunder" } } : {});
    if (weather === "night") harness.server.setDayTime(12_500);
    const cave = new Vec3(1, 66, 0);
    const open = new Vec3(9, 78, 0);
    const perform: MineRun = async (_bot, request) => {
      const scan = scanCollection(harness, request, [cave, open]);
      assert.equal(scan.targets[0]?.position, open);
      request.onBroken?.(open);
      carry(harness, "cobblestone", 1);
      return { status: "satisfied", broken: [open], reason: null };
    };
    const result = await collectBlock(harness.bot, shoreNavigation(harness), parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }), {}, undefined, perform);
    assert.deepEqual([result.collected.caves?.weighed, result.collected.caves?.notWeighed, result.collected.caves?.brokeOpen], [true, null, 1]);
  });
}

test("cave collection keeps weighing at dusk and preserves a source label after its roof changes", async () => {
  const harness = caveCollectionHarness();
  const source = new Vec3(1, 66, 0);
  const perform: MineRun = async (_bot, request) => {
    harness.server.setDayTime(11_999);
    scanCollection(harness, request, [source]);
    assert.equal(request.targetCost?.enabled?.(), true);
    harness.server.setDayTime(12_000);
    scanCollection(harness, request, [source]);
    assert.equal(request.targetCost?.enabled?.(), true);
    request.onBroken?.(source);
    for (let y = 66; y <= 70; y++) harness.world.setCell(new Vec3(0, y, 0), "air");
    harness.world.setCell(source, "air");
    scanCollection(harness, request, [source]);
    carry(harness, "cobblestone", 1);
    return { status: "satisfied", broken: [source], reason: null };
  };
  const result = await collectBlock(harness.bot, untouchedNavigation, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }), {}, undefined, perform);
  assert.equal(result.collected.brokenAt[0]?.cave, true);
  assert.equal(result.collected.caves?.brokeCave, 1);
  assert.equal(result.collected.caves?.notWeighed, null);
});

for (const loadedColumns of [undefined, []] as const) {
  test(`cave collection keeps ${loadedColumns ? "unloaded" : "budget-limited"} sources unknown`, async () => {
    // A full-height pillar raises the section hint without inventing a cave or a heightmap packet.
    const cells = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`0,${64 + i},0`, "stone"]));
    const harness = caveCollectionHarness({ groundY: 63, cells, loadedColumns });
    const source = new Vec3(1, 63, 0);
    assert.equal(harness.bot.blockAt(source) === null, loadedColumns !== undefined);
    const perform: MineRun = async (_bot, request) => {
      scanCollection(harness, request, [source]);
      request.onBroken?.(source);
      carry(harness, "cobblestone", 1);
      return { status: "satisfied", broken: [source], reason: null };
    };
    const result = await collectBlock(harness.bot, untouchedNavigation, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }), {}, undefined, perform);
    assert.deepEqual([result.collected.caves?.brokeUnknown, result.collected.caves?.brokeOpen, result.collected.caves?.openInReach], [1, 0, false]);
    assert.equal("cave" in result.collected.brokenAt[0]!, false);
  });
}

for (const ticksPerSecond of [20, 10]) {
    test(`cave collection interruption at ${ticksPerSecond} tps resumes with fresh gear and distinct cave evidence`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const harness = caveCollectionHarness({ clock, server: { ticksPerSecond }, carried: { iron_chestplate: 1, wooden_pickaxe: 1 } });
      createMovements(harness.bot); // Bot-lifetime break-plan cache, as in the stall tests above.
      caveReader(harness.bot); // The shared column revision observer also lives as long as the bot.
      const added = listenersAddedSince(harness.bot);
      const clientAdded = listenersAddedSince(harness.bot._client);
      const inventoryAdded = listenersAddedSince(harness.bot.inventory);
      const lifetime = new AbortController(), interrupted = new AbortController();
      const source = new Vec3(1, 66, 0), open = new Vec3(9, 78, 0);
      let first = true;
      let draws = 0;
      const costs: (number | null | undefined)[] = [];
      const perform: MineRun = async (_bot, request) => {
        scanCollection(harness, request, [source]);
        costs.push(request.targetCost?.cost(source));
        request.onBroken?.(source);
        if (first) {
          first = false;
          carry(harness, "cobblestone", 1);
          request.onLostDrop?.();
          interrupted.abort("cancel");
          request.signal?.throwIfAborted();
        }
        scanCollection(harness, request, [open]);
        request.onBroken?.(open);
        carry(harness, "cobblestone", 2);
        return { status: "satisfied", broken: [source, open], reason: null };
      };
      const run = beginCollectBlock(harness.bot, untouchedNavigation, parseCollectBlockRequest({ block_name: "stone", count: 2, cave_boldness: "steady" }), createDiscardedItems(), () => {}, lifetime.signal,
        { mineRun: perform, random: () => [0, 0.99][draws++]! });
      const cancelled = await run({ signal: interrupted.signal });
      assert.equal(cancelled.status, "cancelled");
      assert.equal("error" in cancelled ? cancelled.error : null, "cancel");
      assert.deepEqual([cancelled.collected.gained, cancelled.collected.blocksBroken, cancelled.collected.caves?.runs.length], [1, 1, 1]);
      const attributes = new Promise<void>((resolve) => harness.bot.once("entityAttributes", () => resolve()));
      const equip = harness.bot.equip(harness.bot.inventory.items().find((item) => item.name === "iron_chestplate")!, "torso");
      await clock.settle(Promise.all([equip, attributes]), 1_000);
      assert.deepEqual(armourPoints(harness.bot), { armor: 6, toughness: 0 });
      assert.equal(clock.now(), 50);
      assert.equal(harness.server.gameTime, ticksPerSecond === 20 ? 24_001 : 24_000);
      assert.equal(harness.bot.time.age, 24_000);
      const result = await run({});
      lifetime.abort();
      assert.equal(result.status, "succeeded");
      assert.equal(result.collected.gained, 2);
      assert.equal(result.collected.blocksBroken, 3);
      assert.equal(result.collected.lostDrops, 1);
      const caves = result.collected.caves!;
      assert.deepEqual(caves.runs.map((receipt) => [receipt.exposure, receipt.brokeCave, receipt.brokeOpen]), [[1, 1, 0], [0.96, 0, 1]]);
      assert.equal(caves.runs[0]!.effectiveCaution, 1);
      assert.equal(caves.runs[1]!.effectiveCaution, 0);
      assert.deepEqual(caves.runs.map((receipt) => [receipt.risk?.chance, receipt.risk?.draw]), [[0.9, 0], [0.845454545, 0.99]]);
      assert.equal(draws, 2);
      assert.ok(Math.abs(costs[0]! - 64) < 1e-9);
      assert.equal(costs[1], 0);
      assert.ok(formatCollectBlockResult(result).includes("inherited from steady"));
      assert.equal(collectBlockResultSchema.safeParse(result).success, true);
      const next = await collectBlock(harness.bot, untouchedNavigation, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }), {}, undefined, mineLosing(0, "no_targets"));
      assert.deepEqual([next.collected.blocksBroken, next.collected.gained, next.collected.caves?.brokeCave, next.collected.caves?.runs.length], [0, 0, 0, 1]);
      await clock.advance(600_000);
      for (const event of ["physicsTick", "entityAttributes", "heldItemChanged", "death", "blockUpdate", "respawn"]) assert.equal(added(event), 0);
      for (const event of ["unload_chunk", "map_chunk"]) assert.equal(clientAdded(event), 0);
      assert.equal(inventoryAdded("updateSlot"), 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
    });
}

for (const rate of [20, 10, "stopped"] as const) {
  test(`cave collection retains a stalled run's receipt with server ${rate}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const harness = caveCollectionHarness({ clock, server: { ticksPerSecond: rate === "stopped" ? 20 : rate } });
    createMovements(harness.bot);
    caveReader(harness.bot);
    const added = listenersAddedSince(harness.bot);
    const inventoryAdded = listenersAddedSince(harness.bot.inventory);
    if (rate === "stopped") harness.server.stop();
    const age = harness.bot.time.age;
    const perform: MineRun = async (_bot, request) => {
      const source = new Vec3(1, 66, 0);
      scanCollection(harness, request, [source]);
      request.onBroken?.(source);
      request.onLostDrop?.();
      await clock.sleep(600_000, request.signal);
      throw new Error("the stall did not release mining");
    };
    const pending = collectBlock(harness.bot, untouchedNavigation, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }), {}, undefined, perform);
    const result = await clock.settle(pending, 400_000, 1_000);
    assert.equal(result.status, "partial");
    assert.match(result.error ?? "", /COLLECTION_STALLED/u);
    assert.deepEqual([result.collected.caves?.brokeCave, result.collected.caves?.runs.length, result.collected.lostDrops], [1, 1, 1]);
    if (rate === "stopped") assert.equal(harness.bot.time.age, age);
    else assert.equal(harness.bot.time.age - age, rate === 20 ? 3_640 : 3_620);
    await clock.advance(600_000, 1_000);
    assert.equal(added("physicsTick"), 0);
    assert.equal(added("heldItemChanged"), 0);
    assert.equal(inventoryAdded("updateSlot"), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("cave collection early capacity settlement retains earlier receipt and scan evidence", async () => {
  const harness = caveCollectionHarness();
  const lifetime = new AbortController();
  const perform: MineRun = async (_bot, request) => {
    const source = new Vec3(1, 66, 0);
    scanCollection(harness, request, [source]);
    request.onBroken?.(source);
    return { status: "stopped", broken: [source], reason: "work interrupted" };
  };
  const run = beginCollectBlock(harness.bot, untouchedNavigation, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }), createDiscardedItems(), () => {}, lifetime.signal, { mineRun: perform });
  try {
    const first = await run({});
    carry(harness, "dirt", stoneStacks(35));
    const next = await run({});
    assert.match("error" in next ? next.error : "", /INVENTORY_FULL/u);
    assert.equal(next.collected.caves?.runs.length, 2);
    assert.deepEqual(next.collected.caves?.runs[0], first.collected.caves?.runs[0]);
    assert.equal(next.collected.caves?.runs[1]?.brokeCave, 0);
    assert.equal(next.collected.caves?.brokeCave, 1);
    assert.equal(next.collected.caves?.caveInReach, true);
  } finally { lifetime.abort(); }
});

test("zero-break stopped, cancelled and failed invocations each retain one draw before successful resume", async () => {
  for (const rate of [20, 10, "stopped"] as const) for (const end of ["stop", "cancel", "throw"] as const) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const harness = caveCollectionHarness({ clock, server: { ticksPerSecond: rate === "stopped" ? 20 : rate } });
    createMovements(harness.bot);
    caveReader(harness.bot);
    const added = listenersAddedSince(harness.bot), inventoryAdded = listenersAddedSince(harness.bot.inventory);
    if (rate === "stopped") harness.server.stop();
    const lifetime = new AbortController(), interrupted = new AbortController();
    let calls = 0, draws = 0, settlements = 0;
    const run = beginCollectBlock(harness.bot, untouchedNavigation,
      parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), createDiscardedItems(), () => {}, lifetime.signal, {
        random: () => [0, 0.99][draws++]!,
        mineRun: async (_bot, request) => {
          if (calls++ === 0) {
            if (end === "throw") throw new Error("failed mining cleanup");
            if (end === "cancel") { interrupted.abort("reflex handoff"); request.signal?.throwIfAborted(); }
            return { status: "no_targets", broken: [], reason: null };
          }
          const source = new Vec3(1, 66, 0);
          scanCollection(harness, request, [source]);
          request.onBroken?.(source);
          carry(harness, "cobblestone", 1);
          return { status: "satisfied", broken: [source], reason: null };
        },
      });
    try {
      const first = run({ signal: interrupted.signal }).finally(() => { settlements++; });
      if (end === "throw") await assert.rejects(first, /failed mining cleanup/u);
      else {
        const result = await first;
        assert.equal(result.status, end === "cancel" ? "cancelled" : "failed");
        assert.deepEqual([result.collected.blocksBroken, result.collected.caves?.runs.length, result.collected.caves?.runs[0]?.eligibleScans], [0, 1, 0]);
      }
      const result = await run({});
      assert.equal(result.status, "succeeded");
      assert.deepEqual(result.collected.caves?.runs.map((receipt) => [receipt.risk?.draw, receipt.brokeCave, receipt.eligibleScans, receipt.appliedScans]),
        [[0, 0, 0, 0], [0.99, 1, 1, 0]]);
      assert.equal(draws, 2);
    } finally { lifetime.abort(); }
    await clock.advance(600_000, 1_000);
    assert.equal(settlements, 1);
    for (const event of ["physicsTick", "heldItemChanged", "death", "blockUpdate", "respawn"]) assert.equal(added(event), 0);
    assert.equal(inventoryAdded("updateSlot"), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("an already cancelled collection owns its zero-gain evidence without reaching navigation", async () => {
  const harness = caveCollectionHarness();
  const result = await collectBlock(harness.bot, untouchedNavigation,
    parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }), { signal: AbortSignal.abort("choose another source") });
  assert.equal(result.status, "cancelled");
  assert.equal("error" in result ? result.error : null, "choose another source");
  assert.deepEqual([result.collected.gained, result.collected.blocksBroken, result.collected.caves?.runs.length], [0, 0, 1]);
  assert.equal(collectBlockResultSchema.safeParse(result).success, true);
});

test("cancellation retains a met inventory target and lost drops, while an unexpected mining fault still throws", async () => {
  for (const rejects of [true, false]) {
    const harness = caveCollectionHarness();
    const request = parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 });
    const stop = new AbortController();
    const perform: MineRun = async (_bot, mining) => {
      const source = new Vec3(1, 66, 0);
      scanCollection(harness, mining, [source]);
      mining.onBroken?.(source);
      mining.onLostDrop?.();
      carry(harness, "cobblestone", 1);
      stop.abort(new Error("stop after pickup"));
      if (rejects) mining.signal?.throwIfAborted();
      return { status: "satisfied", broken: [source], reason: null };
    };
    const result = await collectBlock(harness.bot, untouchedNavigation, request, { signal: stop.signal }, undefined, perform);
    assert.equal(result.status, "cancelled");
    assert.equal("error" in result ? result.error : null, "stop after pickup");
    assert.deepEqual([result.collected.gained, result.collected.lostDrops, result.collected.caves?.brokeCave], [1, 1, 1]);
    const fault = new Error("unexpected mining fault");
    await assert.rejects(collectBlock(harness.bot, untouchedNavigation, request, {}, undefined, async () => { throw fault; }), (error) => error === fault);
  }
});

/** One invocation with a fixed inherited draw, through the same begin path the tests above use. */
function invokeWithDraw(harness: FakeHarness, request: ReturnType<typeof parseCollectBlockRequest>, draw: number, mineRun: MineRun) {
  return beginCollectBlock(harness.bot, untouchedNavigation, request, createDiscardedItems(), () => {},
    new AbortController().signal, { random: () => draw, mineRun })({});
}

/** Cave cell 30 blocks east of the bot (its roof at y 66). The ground is stone, but the scripted scans never give it to the run. */
const FAR_CAVE_CELLS = { "29,64,0": "air", "29,65,0": "air", "9,78,0": "air" } as const;

test("only far cave targets left: the call refuses, and a new call draws again", async () => {
  const harness = caveCollectionHarness({ cells: FAR_CAVE_CELLS });
  const far = new Vec3(30, 66, 0);
  const request = parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" });
  const first = await invokeWithDraw(harness, request, 0, async (_bot, mining) => {
    scanCollection(harness, mining, [far]);
    return { status: "no_targets", broken: [], reason: null, refused: 1 };
  });
  const error = "error" in first ? first.error : "";
  assert.equal(first.status, "failed");
  assert.ok(error.startsWith("[CAVE_TARGETS_TOO_FAR]"), error);
  assert.ok(error.includes("16 blocks") && error.includes("gear exposure 1"), error);
  assert.ok(error.includes("1 of them, the nearest 30"), error);
  assert.equal(first.collected.blocksBroken, 0);
  assert.equal(first.collected.caves?.refusedEnd, true);

  const second = await invokeWithDraw(harness, request, 0.99, async (_bot, mining) => {
    scanCollection(harness, mining, [far]);
    mining.onBroken?.(far);
    carry(harness, "cobblestone", 1);
    return { status: "satisfied", broken: [far], reason: null };
  });
  assert.equal(second.status, "succeeded");
  assert.equal(second.collected.caves?.brokeCave, 1);
});

test("a partial gain before the refusal keeps the open break and names the refusal", async () => {
  const harness = caveCollectionHarness({ cells: { ...FAR_CAVE_CELLS, "9,78,0": "stone" } });
  const open = new Vec3(9, 78, 0), far = new Vec3(30, 66, 0);
  const request = parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady", count: 2 });
  const result = await invokeWithDraw(harness, request, 0, async (_bot, mining) => {
    scanCollection(harness, mining, [open]);
    mining.onBroken?.(open);
    carry(harness, "cobblestone", 1);
    scanCollection(harness, mining, [far]);
    return { status: "no_targets", broken: [open], reason: null, refused: 1 };
  });
  const error = "error" in result ? result.error : "";
  assert.equal(result.status, "partial");
  assert.deepEqual([result.collected.gained, result.collected.blocksBroken], [1, 1]);
  assert.ok(error.startsWith("[CAVE_TARGETS_TOO_FAR]"), error);
});

test("unreachable with refused caves: the refusal names the old reason after Also", async () => {
  const harness = caveCollectionHarness({ cells: FAR_CAVE_CELLS });
  const request = parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" });
  const old = outcomes.targetsUnreachable("stone", "fake route blocked");
  const result = await invokeWithDraw(harness, request, 0, async (_bot, mining) => {
    scanCollection(harness, mining, [new Vec3(30, 66, 0)]);
    return { status: "unreachable", broken: [], reason: "fake route blocked", refused: 2 };
  });
  const error = "error" in result ? result.error : "";
  assert.equal(result.status, "failed");
  assert.ok(error.startsWith("[CAVE_TARGETS_TOO_FAR]"), error);
  assert.ok(error.includes(` Also: ${old}`), error);
  assert.equal(result.collected.caves?.refusedEnd, true);
});

test("a routing refusal keeps its own code and writes no refusedEnd, even with refused caves", async () => {
  const harness = caveCollectionHarness({ cells: FAR_CAVE_CELLS });
  const request = parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" });
  const pick = { blocks: [{ name: "stone", cause: "unharvestable", toolClass: "pickaxe" as const, tools: ["wooden_pickaxe"], faceCount: 6 }], toolClass: "pickaxe" as const, tools: ["wooden_pickaxe"] };
  const result = await invokeWithDraw(harness, request, 0, async (_bot, mining) => {
    scanCollection(harness, mining, [new Vec3(30, 66, 0)]);
    return { status: "unreachable", broken: [], reason: null, sealed: [pick], refused: 2,
      routingRefusal: { unproductiveSearches: 4, limit: 4, walked: 0 } };
  });
  const error = "error" in result ? result.error : "";
  assert.doesNotMatch(error, /CAVE_TARGETS_TOO_FAR/u);
  assert.equal(result.sealed?.toolRefused, true);
  assert.equal(result.collected.caves?.refusedEnd, undefined);
});

test("through the real mine, only far cave targets: the call refuses with no break", async () => {
  // Coal ore is asked so that the stone ground is no target: the only coal ore is the far cave cell.
  const harness = caveCollectionHarness({ cells: { ...FAR_CAVE_CELLS, "30,66,0": "coal_ore" } });
  createMovements(harness.bot);
  const result = await beginCollectBlock(harness.bot, shoreNavigation(harness),
    parseCollectBlockRequest({ block_name: "coal_ore", cave_boldness: "steady", max_distance: 64 }), createDiscardedItems(), () => {},
    new AbortController().signal, { random: () => 0 })({});
  const error = "error" in result ? result.error : "";
  assert.equal(result.status, "failed");
  assert.ok(error.startsWith("[CAVE_TARGETS_TOO_FAR]"), error);
  assert.equal(result.collected.blocksBroken, 0);
});

test("a refused same-need substitute is not counted as the asked blocks in the refusal", async () => {
  // The asked stone cave cell (30,65,0) and a substitute deepslate cave cell beyond it (30,66,0): the text names one stone block.
  const harness = caveCollectionHarness({ cells: { ...FAR_CAVE_CELLS, "30,65,0": "stone", "30,66,0": "deepslate" } });
  const request = parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" });
  const result = await beginCollectBlock(harness.bot, shoreNavigation(harness), request, createDiscardedItems(), () => {},
    new AbortController().signal, { random: () => 0, mineRun: async (_bot, mining) => {
      // The substitutes are asked after the scan's beginScan, as mine-target-scan.ts does; then both lists are weighed.
      mining.targetCost?.beginScan();
      const block = (position: Vec3) => ({ kind: "block" as const, position, routeMayBreak: true, excludedStances: new Set<string>() });
      const asked = [new Vec3(30, 65, 0)];
      const extras = (mining.additionalTargets?.(asked.map(block)) ?? []).map((position) => new Vec3(position.x, position.y, position.z));
      const scan = { ...scanTargets([...asked, ...extras].map(block), [], harness.bot.entity.position, mining.targetCost, 64),
        rejections: new Map<string, number>(), rejectionEvidence: [], underWaterRejections: 0, sealed: [] };
      mining.onScan?.(scan);
      return { status: "no_targets", broken: [], reason: null, refused: 2 };
    } })({});
  const error = "error" in result ? result.error : "";
  assert.equal(result.status, "failed");
  assert.ok(error.includes("are in caves: 1 of them, the nearest 30 blocks away"), error);
});

test("a run that refused a far cave cell and met its count stays a success", async () => {
  const harness = caveCollectionHarness({ cells: { ...FAR_CAVE_CELLS, "9,78,0": "stone" } });
  const open = new Vec3(9, 78, 0), far = new Vec3(30, 66, 0);
  const request = parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" });
  const result = await invokeWithDraw(harness, request, 0, async (_bot, mining) => {
    scanCollection(harness, mining, [open, far]);
    mining.onBroken?.(open);
    carry(harness, "cobblestone", 1);
    return { status: "satisfied", broken: [open], reason: null, refused: 1 };
  });
  assert.equal(result.status, "succeeded");
  assert.equal(result.collected.caves?.refusedEnd, undefined);
});

test("a capacity stop outranks refused caves: INVENTORY_FULL, and no refusedEnd", async () => {
  const harness: FakeHarness = caveCollectionHarness({ cells: FAR_CAVE_CELLS, carried: { birch_log: 3, stone: stoneStacks(35) },
    entities: { 7: { name: "item", position: new Vec3(0, 64, 0), getDroppedItem: () => itemOf(harness.bot.registry, "oak_log") } } });
  const request = parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" });
  const result = await invokeWithDraw(harness, request, 0, async (bot, mining) => {
    scanCollection(harness, mining, [new Vec3(30, 66, 0)]);
    mining.onLostDrop?.();
    mining.onTargets?.([{ kind: "drop", entityId: 7, position: { x: 0, y: 64, z: 0 } }]);
    bot.emit("physicsTick");
    return { status: "no_targets", broken: [], reason: null, refused: 1 };
  });
  const error = "error" in result ? result.error : "";
  assert.match(error, /INVENTORY_FULL/u, error);
  assert.doesNotMatch(error, /CAVE_TARGETS_TOO_FAR/u);
  assert.equal(result.collected.caves?.refusedEnd, undefined);
});

test("a sealed end refused for want of a tool keeps its code and writes no refusedEnd", async () => {
  const harness = caveCollectionHarness({ cells: FAR_CAVE_CELLS });
  const request = parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" });
  const pick = { blocks: [{ name: "stone", cause: "unharvestable", toolClass: "pickaxe" as const, tools: ["wooden_pickaxe"], faceCount: 6 }], toolClass: "pickaxe" as const, tools: ["wooden_pickaxe"] };
  const result = await invokeWithDraw(harness, request, 0, async (_bot, mining) => {
    scanCollection(harness, mining, [new Vec3(30, 66, 0)]);
    return { status: "unreachable", broken: [], reason: null, allSealed: true, attempted: false, sealed: [pick], refused: 1 };
  });
  const error = "error" in result ? result.error : "";
  assert.ok(error.startsWith("[NO_REACHABLE_MATCHING_TARGETS]"), error);
  assert.equal(result.sealed?.toolRefused, true);
  assert.equal(result.collected.caves?.refusedEnd, undefined);
});

/** Real scanner admission at the injectable mine boundary; no simulated movement or dig answer. */
function scanSameNeed(harness: FakeHarness, request: Parameters<MineRun>[1]) {
  const scan = scanMineTargets(harness.bot, request, {
    blockCells: new Set(), blockStances: new Map(), stanceRefusals: new Map(), dropEntities: new Set(),
  });
  request.onScan?.(scan);
  return scan;
}

/** One asked deepslate source by a measured-shape cave pocket, and open stone above the roof. */
function sameNeedHarness(options: Parameters<typeof createFakeBot>[0] = {}) {
  const harness = caveCollectionHarness({ groundY: null, ...options, cells: {
    "0,63,0": "dirt", "0,70,0": "dirt", "1,65,0": "dirt", "1,66,0": "deepslate",
    "9,77,0": "dirt", "9,78,0": "stone", "2,77,0": "dirt", "1,62,0": "dirt",
    ...options?.cells,
  } });
  return { ...harness, navigation: shoreNavigation(harness) };
}

test("unadmitted cobblestone funds a lava face and remains scaffold at night", async () => {
  for (const night of [false, true]) {
    const harness = sameNeedHarness({ carried: { cobblestone: 1, wooden_pickaxe: 1 }, cells: { "2,66,0": "lava" } });
    if (night) harness.server.setDayTime(12_000);
    await collectBlock(harness.bot, harness.navigation,
      parseCollectBlockRequest({ block_name: "deepslate", cave_boldness: "steady" }), {}, undefined,
      async (_bot, request) => {
        const decision = request.canMine(harness.bot.blockAt(new Vec3(1, 66, 0))!);
        assert.equal(decision.kind, "mineable", JSON.stringify(decision));
        assert.notEqual(request.movements.scaffold, null);
        return { status: "no_targets", broken: [], reason: null };
      });
  }
});

test("an admitted substitute is reserved live while unrelated scaffold remains available", async () => {
  const harness = sameNeedHarness({ carried: { cobblestone: 1, wooden_pickaxe: 1 } });
  await collectBlock(harness.bot, harness.navigation,
    parseCollectBlockRequest({ block_name: "deepslate", cave_boldness: "steady" }), {}, undefined,
    async (_bot, request) => {
      const scaffold = () => request.movements.scaffold;
      assert.notEqual(scaffold(), null);
      scanSameNeed(harness, request);
      carry(harness, "cobblestone", 2);
      assert.equal(scaffold(), null);
      harness.world.setCell(new Vec3(2, 66, 0), "lava");
      assert.equal(request.canMine(harness.bot.blockAt(new Vec3(1, 66, 0))!).kind, "prohibited");
      carry(harness, "dirt", 1);
      assert.equal(scaffold()?.itemType, harness.bot.registry.itemsByName.dirt!.id);
      assert.equal(request.canMine(harness.bot.blockAt(new Vec3(1, 66, 0))!).kind, "mineable");
      return { status: "no_targets", broken: [], reason: null };
    }, () => 0);
});

test("same-need collection takes open stone, credits its drop, reserves scaffold and tells the model", async () => {
  const harness = sameNeedHarness({ carried: { wooden_pickaxe: 1, cobblestone: 2 } });
  const perform: MineRun = async (_bot, request) => {
    const scan = scanSameNeed(harness, request);
    assert.deepEqual(scan.targets.map(({ position }) => position), [new Vec3(9, 78, 0)], JSON.stringify([...scan.rejections]));
    assert.equal(request.matchingStateIds.has(harness.bot.registry.blocksByName.stone!.minStateId), false);
    assert.equal(request.collects("cobblestone"), true);
    assert.equal(request.movements.scaffold, null);
    assert.equal(request.matches(harness.bot.blockAt(new Vec3(8, 70, 0))!), false, "same family outside admitted cells stays unrequested");
    const open = scan.targets[0]!.position;
    request.onBroken?.(open);
    carry(harness, "cobblestone", 3);
    assert.equal(request.observedInventoryGain?.(), 1);
    return { status: "satisfied", broken: [open], reason: null };
  };
  const result = await collectBlock(harness.bot, harness.navigation,
    parseCollectBlockRequest({ block_name: "deepslate", cave_caution: 1, for_item: "stone_pickaxe", max_distance: 9 }), {}, undefined, perform);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.collected.gainedByItem, { cobblestone: 1 });
  assert.deepEqual(result.collected.caves?.sameNeed, { asked: "cobbled_deepslate", took: ["cobblestone"], forItem: "stone_pickaxe" });
  assert.deepEqual([result.collected.caves?.brokeOpen, result.collected.caves?.passedOverCave], [1, 1]);
  assert.match(formatCollectBlockResult(result), /took cobblestone for the same need as cobbled_deepslate/u);
  assert.equal(collectBlockResultSchema.safeParse(result).success, true);
});

test("same-need default direct collect expands, but explicit false and incompatible needs do not", async () => {
  for (const [extra, expands] of [
    [{}, true], [{ allow_same_need: true }, true], [{ allow_same_need: false, for_item: "stone_pickaxe" }, false],
    [{ for_item: "polished_deepslate" }, false], [{ for_item: "unknown_item" }, false],
  ] as const) {
    const harness = sameNeedHarness();
    const perform: MineRun = async (_bot, request) => {
      const scan = scanSameNeed(harness, request);
      assert.equal(scan.targets[0]?.position.x, expands ? 9 : 1);
      assert.equal(request.collects("cobblestone"), expands);
      return { status: "stopped", broken: [], reason: "inspection complete" };
    };
    const result = await collectBlock(harness.bot, harness.navigation,
      parseCollectBlockRequest({ block_name: "deepslate", cave_caution: 1, ...extra }), {}, undefined, perform);
    assert.equal(result.collected.caves?.sameNeed, null, "candidates alone are not observed gains");
  }
});

test("same-need eligibility clears on open, unknown and empty scans but persists in night and thunder", async () => {
  for (const change of ["open", "unknown", "empty", "night", "thunder"]) {
    const harness = sameNeedHarness();
    const perform: MineRun = async (_bot, request) => {
      scanSameNeed(harness, request);
      const open = harness.bot.blockAt(new Vec3(9, 78, 0))!;
      assert.equal(request.matches(open), true);
      const observed = observeMineflayerBlock(open);
      const interactive = { ...observed, traits: { ...observed.traits, interactive: true } };
      assert.equal(request.movements.evaluateBreak(interactive, open.position, harness.navigation.world).decision.kind, "penalized");
      if (change === "open") harness.world.setCell(new Vec3(2, 78, 0), "deepslate");
      if (change === "unknown") {
        for (let x = -2; x <= 4; x++) for (let z = -3; z <= 3; z++) for (let y = 63; y <= 69; y++) {
          if (x === 1 && z === 0 && (y === 65 || y === 66)) continue;
          harness.world.setCell(new Vec3(x, y, z), "void");
        }
      }
      if (change === "empty") harness.world.setCell(new Vec3(1, 66, 0), "air");
      if (change === "night") harness.server.setDayTime(12_000);
      if (change === "thunder") {
        harness.server.setWeather("thunder");
        await harness.clock.advance(50);
      }
      const scan = scanSameNeed(harness, request);
      const weather = change === "night" || change === "thunder";
      assert.equal(request.matches(open), weather, change);
      assert.equal(request.movements.evaluateBreak(interactive, open.position, harness.navigation.world).decision.kind, weather ? "penalized" : "prohibited", change);
      if (weather) assert.equal(scan.targets[0]?.position.x, 9, change);
      assert.equal(request.matchesTracked?.(open, open), true, "an intact extra stays intact after eligibility ends");
      harness.world.setCell(open.position, "air");
      assert.equal(request.matchesTracked?.(harness.bot.blockAt(open.position)!, open), false);
      assert.equal(request.collects("cobblestone"), true, "already admitted drops remain collectable");
      return { status: "stopped", broken: [], reason: "inspection complete" };
    };
    await collectBlock(harness.bot, harness.navigation, parseCollectBlockRequest({ block_name: "deepslate", cave_caution: 1 }), {}, undefined, perform);
  }
});

test("same-need extras retain range and water admission; an open asked block and disabled policies do not expand", async () => {
  for (const kind of ["range", "water", "asked open", "exact", "zero", "night", "peaceful", "legacy", "no need"]) {
    const harness = sameNeedHarness(kind === "peaceful" ? { difficulty: "peaceful" }
      : kind === "no need" ? { carried: { iron_pickaxe: 1 } } : {});
    if (kind === "water") harness.world.setCell(new Vec3(9, 79, 0), "water");
    if (kind === "asked open") harness.world.setCell(new Vec3(2, 78, 0), "deepslate");
    if (kind === "no need") harness.world.setCell(new Vec3(1, 66, 0), "diamond_ore");
    if (kind === "night") harness.server.setDayTime(12_000);
    const input = { block_name: kind === "no need" ? "diamond_ore" : "deepslate",
      ...(kind !== "legacy" && { cave_caution: kind === "zero" ? 0 : 1 }),
      ...(kind === "range" && { max_distance: 8 }), ...(kind === "exact" && { x: 1, y: 66, z: 0 }) };
    const perform: MineRun = async (_bot, request) => {
      const scan = scanSameNeed(harness, request);
      assert.equal(scan.targets.some(({ position }) => position.x === 9), kind === "night", kind);
      const asked = kind === "night" ? scan.candidates : scan.targets;
      assert.ok(asked.some(({ position }) => position.x === (kind === "asked open" ? 2 : 1)), `${kind}: an asked-kind target is retained`);
      assert.equal(request.matches(harness.bot.blockAt(new Vec3(9, 78, 0))!), kind === "water" || kind === "night", "wet extras still pass the predicate but fail safety");
      return { status: "stopped", broken: [], reason: "inspection complete" };
    };
    await collectBlock(harness.bot, harness.navigation, parseCollectBlockRequest(input), {}, undefined, perform);
  }
});

test("a possible substitute cannot provide capacity before admission", async () => {
  for (const [block, carried] of [
    ["stone", { cobbled_deepslate: 63, dirt: stoneStacks(35) }],
    ["deepslate", { cobblestone: 63, dirt: stoneStacks(34), wooden_pickaxe: 1 }],
    ["deepslate", { cobblestone: 64, dirt: stoneStacks(34), wooden_pickaxe: 1 }],
  ] as const) {
    const harness = sameNeedHarness({ carried });
    let entered = false;
    const result = await collectBlock(harness.bot, harness.navigation,
      parseCollectBlockRequest({ block_name: block, cave_boldness: "steady" }), {}, undefined,
      async () => { entered = true; return { status: "no_targets", broken: [], reason: null }; });
    assert.match("error" in result ? result.error : "", /INVENTORY_FULL/u);
    assert.equal(entered, false);
    assert.equal(result.status, "failed");
    assert.equal(result.collected.gained, 0);
  }
});

for (const rate of [20, 10, "stopped"] as const) {
  test(`same-need cancellation retains gains and resume reservations with server ${rate}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const harness = sameNeedHarness({ clock, server: { ticksPerSecond: rate === "stopped" ? 20 : rate } });
    createMovements(harness.bot);
    caveReader(harness.bot);
    const added = listenersAddedSince(harness.bot), inventoryAdded = listenersAddedSince(harness.bot.inventory);
    if (rate === "stopped") harness.server.stop();
    const age = harness.bot.time.age;
    const lifetime = new AbortController(), cancelled = new AbortController();
    let first = true;
    const perform: MineRun = async (_bot, request) => {
      if (first) {
        first = false;
        scanSameNeed(harness, request);
        request.onBroken?.(new Vec3(9, 78, 0));
        harness.world.setCell(new Vec3(9, 78, 0), "air");
        carry(harness, "cobblestone", 1);
        cancelled.abort("reflex handoff");
        request.signal?.throwIfAborted();
      }
      harness.server.setDayTime(12_000);
      scanSameNeed(harness, request);
      assert.equal(request.collects("cobblestone"), true);
      assert.equal(request.movements.scaffold, null);
      harness.world.setCell(new Vec3(2, 66, 0), "lava");
      assert.equal(request.canMine(harness.bot.blockAt(new Vec3(1, 66, 0))!).kind, "prohibited");
      harness.world.setCell(new Vec3(2, 66, 0), "air");
      carry(harness, "cobblestone", 2);
      return { status: "satisfied", broken: [], reason: null };
    };
    const run = beginCollectBlock(harness.bot, harness.navigation,
      parseCollectBlockRequest({ block_name: "deepslate", count: 2, cave_caution: 1 }), createDiscardedItems(), () => {}, lifetime.signal, { mineRun: perform });
    const firstResult = await run({ signal: cancelled.signal });
    assert.equal(firstResult.status, "cancelled");
    assert.deepEqual(firstResult.collected.caves?.sameNeed?.took, ["cobblestone"]);
    const result = await run({});
    lifetime.abort();
    assert.deepEqual([result.status, result.collected.gained, result.collected.blocksBroken], ["succeeded", 2, 1]);
    assert.deepEqual(result.collected.caves?.sameNeed, firstResult.collected.caves?.sameNeed);
    assert.deepEqual([result.collected.caves?.brokeOpen, result.collected.caves?.runs.length], [1, 2]);
    assert.equal(harness.bot.time.age, age, "no elapsed game time is fabricated by the boundary stub");
    const next = await collectBlock(harness.bot, harness.navigation,
      parseCollectBlockRequest({ block_name: "deepslate", cave_caution: 1, allow_same_need: false }), {}, undefined,
      async (_bot, request) => {
        assert.equal(request.collects("cobblestone"), false);
        return { status: "no_targets", broken: [], reason: null };
      });
    assert.equal(next.collected.gained, 0);
    await clock.advance(600_000, 1_000);
    for (const event of ["physicsTick", "heldItemChanged", "death", "blockUpdate", "respawn"]) assert.equal(added(event), 0);
    assert.equal(inventoryAdded("updateSlot"), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}
