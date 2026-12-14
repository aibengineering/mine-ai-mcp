// Tests of the get_items skill: fetching, smelting, tools that break, buckets, boats and rare drops.
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import { fuelsOf } from "#src/world/smelting.ts";
import { createFakeClock } from "#src/test-support/fake-bot/fake-clock.ts";
import { runStep } from "../skills.ts";
import { getItems } from "./get-items.ts";
import type { CavePolicy } from "../cave-caution.ts";
import { newKnowledge, RARE_DROP_BREAKS } from "../gathering/how-to-get.ts";
import { huntAll } from "../gathering/hunt-drops.ts";
import { acrossWaterWords } from "../gathering/fetch-farther.ts";
import type { MobSource } from "../runtime-client.ts";
import { act } from "../gathering/gather-action.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { gatherMaterials, keepInputRefusal, type GatherContext } from "../gathering/gather-materials.ts";
import { planRound } from "../gathering/plan-round.ts";
import { carried } from "../gathering/stacks.ts";
import { smeltAtHome, craftAtHome } from "../gathering/stations.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE as SMALL_MEDIEVAL } from "../testing.ts";
import { caveFetchRuntime, contextFor, describeCall, HOUSE_RECIPES, needsOnlyTools, GLASS_RECIPES } from "./skill-fixtures.test.ts";

/** Enforce settle's cell/count invariant, which the receipt schema cannot express (gathering-b review, 2026-12-05). */
function collectReceipt(value: unknown) {
  const receipt = collectBlockResultSchema.parse(value);
  assert.ok(receipt.collected);
  assert.equal(receipt.collected.blocksBroken, receipt.collected.brokenAt.length, "collect receipts list every broken block");
  return receipt;
}

/** Loaded source cells within the fetch range, with settle's center-to-start distances. */
function brokenCells(count: number, start = { x: 0, y: 64, z: 0 }) {
  return Array.from({ length: count }, (_, index) => {
    const cell = { x: Math.floor(start.x) + index, y: Math.floor(start.y), z: Math.floor(start.z) + 1 };
    return { ...cell, distanceFromStart: Math.round(Math.hypot(cell.x + 0.5 - start.x, cell.y + 0.5 - start.y, cell.z + 0.5 - start.z) * 10) / 10 };
  });
}

/** Complete D1/D2 executor receipts; stone's harvest list follows the game's registry, like block-kind.ts. */
function sealedGravel(d2 = false, tool = true) {
  const registry = minecraftData("1.21.4");
  const tools = tool ? Object.keys(registry.blocksByName.stone!.harvestTools!).map(Number).sort((a, b) => a - b).map((id) => registry.items[id]!.name) : [];
  const toolClass = tool ? "pickaxe" : null;
  const error = `[NO_REACHABLE_MATCHING_TARGETS] ${d2 ? "Routing searches made no progress (walked 12 blocks); " : ""}Every loaded gravel block found is walled in by ${tool ? "stone, which no carried tool can harvest (needs a pickaxe)" : "bedrock (unbreakable)"}${d2 ? "." : ": none was walked to."}`;
  const receipt = collectReceipt({ status: "failed", error, collected: {
    requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [],
    ...(d2 && { routingRefusal: { unproductiveSearches: 4, limit: 4 } }),
  }, sealed: { blocks: [{ name: tool ? "stone" : "bedrock", cause: tool ? "unharvestable" : "unbreakable", toolClass, tools }], toolClass, tools, toolRefused: tool } });
  assert.ok(receipt.status === "failed");
  return receipt;
}

/** Stock-only leaves, as tool-replacement.test.ts: FakeRuntime otherwise expands carried planks back into logs. */
function sealRuntime() {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { crafting_table: HOUSE_RECIPES.crafting_table, wooden_pickaxe: HOUSE_RECIPES.wooden_pickaxe };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 7 }, { name: "stick", count: 2 }] };
  return runtime;
}

for (const { d2, lost } of [{ d2: false, lost: false }, { d2: true, lost: false }, { d2: false, lost: true }]) {
  test(lost ? "a lost pickaxe and a seal make one pickaxe" : `a sealed refusal makes the pickaxe and collects (${d2 ? "D2" : "D1"})`, async () => {
    const runtime = sealRuntime();
    const sealed = sealedGravel(d2);
    const receipt = lost ? collectReceipt({ ...sealed, collected: { ...sealed.collected!, toolLost: { item: "wooden_pickaxe", class: "pickaxe", remaining: null } } }) : sealed;
    assert.ok(receipt.status === "failed");
    if (lost) runtime.addItem("wooden_pickaxe", 1);
    runtime.failNext.collect_block = { error: receipt.error, result: receipt, effect: () => {
      if (lost) runtime.addItem("wooden_pickaxe", -1);
    } };
    const context = { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
    const result = await gatherMaterials(context, [{ item: "gravel", count: 1 }], "supplies", runtime.snapshot.position);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel", "craft crafting_table", "craft wooden_pickaxe at table", "collect gravel"]);
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "gravel")?.count, 1);
    if (lost) assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "wooden_pickaxe")?.count, 1);
    assert.match(result.status === "done" ? result.detail : "", /setback.*walled in by stone/u);
  });
}

for (const d2 of [false, true]) {
  test(`a second seal of the same block ends the order (${d2 ? "D2" : "D1"})`, async () => {
    const runtime = sealRuntime();
    const receipt = sealedGravel(d2);
    runtime.failures.collect_block = receipt.error!;
    runtime.failureResults.collect_block = receipt;
    const result = await gatherMaterials({ ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) }, [{ item: "gravel", count: 1 }], "supplies", runtime.snapshot.position);
    assert.equal(result.status, "failed");
    assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel", "craft crafting_table", "craft wooden_pickaxe at table", "collect gravel"]);
    assert.match(result.status === "failed" ? result.detail : "", /walled in by stone/u);
    delete runtime.failures.collect_block;
    delete runtime.failureResults.collect_block;
    runtime.submitted.length = 0;
    assert.equal((await runStep({ skill: "get_items", items: [{ item: "gravel", count: 1 }] }, contextFor(runtime))).status, "done");
    assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel"]);
  });
}

test("the seal retry is spent even if its pickaxe breaks before another seal", async () => {
  const runtime = sealRuntime();
  const receipt = sealedGravel();
  const lost = collectReceipt({ ...receipt, collected: { ...receipt.collected!, toolLost: { item: "wooden_pickaxe", class: "pickaxe", remaining: null } } });
  assert.ok(lost.status === "failed");
  runtime.failNext.collect_block = { error: receipt.error!, result: receipt, effect: () => {
    runtime.failNext.collect_block = { error: lost.error!, result: lost, effect: () => runtime.addItem("wooden_pickaxe", -1) };
  } };
  const result = await gatherMaterials({ ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) }, [{ item: "gravel", count: 1 }], "supplies", runtime.snapshot.position);
  assert.equal(result.status, "failed");
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel", "craft crafting_table", "craft wooden_pickaxe at table", "collect gravel"]);
  assert.match(result.status === "failed" ? result.detail : "", /walled in by stone/u);
});

test("a seal whose tool is already carried ends without another craft", async () => {
  const runtime = sealRuntime();
  const receipt = sealedGravel();
  runtime.failNext.collect_block = { error: receipt.error!, result: receipt, effect: () => runtime.addItem("wooden_pickaxe", 1) };
  const result = await runStep({ skill: "get_items", items: [{ item: "gravel", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /walled in by stone/u);
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel"]);
});

test("only complete tool seals are learned; non-tool seals clear earlier actionable knowledge", async () => {
  for (const { kind, prior } of [
    { kind: "no class", prior: false }, { kind: "no tools", prior: false }, { kind: "malformed", prior: false },
    { kind: "no class", prior: true }, { kind: "no tools", prior: true },
  ]) {
    const runtime = sealRuntime();
    const receipt = sealedGravel();
    const knowledge = newKnowledge();
    const context = { ...contextFor(runtime), wear: knowledge };
    if (prior) {
      runtime.failNext.collect_block = { error: receipt.error, result: receipt };
      await act(context, "collect_block", { block_name: "gravel", count: 1 }, "Gather.");
    }
    const result = kind === "malformed" ? { sealed: receipt.sealed } : kind === "no class" ? sealedGravel(false, false)
      : collectReceipt({ ...receipt, sealed: { ...receipt.sealed!, tools: [] } });
    runtime.failNext.collect_block = { error: receipt.error, result };
    assert.equal((await act(context, "collect_block", { block_name: "gravel", count: 1 }, "Gather."))?.status, "failed");
    assert.deepEqual([...knowledge.sealedBy], [], `${kind}, prior=${prior}`);
  }
});

test("a seal with no tool class ends the order and the far fetch may try elsewhere", async () => {
  const runtime = sealRuntime();
  const receipt = sealedGravel(false, false);
  runtime.failures.collect_block = receipt.error!;
  runtime.failureResults.collect_block = receipt;
  runtime.seen = { gravel: { dimension: "overworld", x: 300, z: 8 } };
  const result = await runStep({ skill: "get_items", items: [{ item: "gravel", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /bedrock/u);
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel", "navigate", "collect gravel"]);
});

test("abort between the seal's table and tool stops; a new get_items has fresh seal knowledge", async () => {
  const runtime = sealRuntime();
  const receipt = sealedGravel();
  const controller = new AbortController();
  runtime.failNext.collect_block = { error: receipt.error!, result: receipt };
  runtime.succeedEffects.craft_item = () => controller.abort();
  const result = await gatherMaterials({ ...contextFor(runtime, { signal: controller.signal }), hostileInterruptions: new HostileInterruptions(() => 0) }, [{ item: "gravel", count: 1 }], "supplies", runtime.snapshot.position);
  assert.equal(result.status, "stopped");
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel", "craft crafting_table"]);
  delete runtime.succeedEffects.craft_item;
  runtime.submitted.length = 0;
  const next = await runStep({ skill: "get_items", items: [{ item: "gravel", count: 1 }] }, contextFor(runtime));
  assert.equal(next.status, "done");
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel"], "the new gathering does not gate gravel on an earlier seal");
});

test("a reflex interrupting the seal's second collect retries without spending retried", async () => {
  const runtime = sealRuntime();
  const receipt = sealedGravel();
  const knowledge = newKnowledge();
  const context = { ...contextFor(runtime), wear: knowledge };
  runtime.failNext.collect_block = { error: receipt.error!, result: receipt };
  await act(context, "collect_block", { block_name: "gravel", count: 1 }, "Gather.");
  const seal = knowledge.sealedBy?.get("gravel");
  assert.ok(seal);
  runtime.addItem("wooden_pickaxe", 1);
  runtime.failNext.collect_block = { error: "[HOSTILE_CONTACT] evade response for zombie#1 at 2,64,0 (2 blocks)." };
  await act(context, "collect_block", { block_name: "gravel", count: 1 }, "Gather.");
  assert.equal(seal.retried, false);
  await act(context, "collect_block", { block_name: "gravel", count: 1 }, "Gather.");
  assert.equal(seal.retried, true);

  const interrupted = sealRuntime();
  interrupted.recipes = HOUSE_RECIPES;
  interrupted.snapshot = { ...interrupted.snapshot, inventory: [{ name: "oak_log", count: 3 }] };
  interrupted.failNext.collect_block = { error: receipt.error!, result: receipt, effect: () => {
    interrupted.failNext.collect_block = { error: "[HOSTILE_CONTACT] evade response for zombie#1 at 2,64,0 (2 blocks)." };
  } };
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "gravel", count: 1 }] }, contextFor(interrupted))).status, "done");
  assert.deepEqual(interrupted.submitted.filter(({ tool }) => tool === "collect_block").map(describeCall), ["collect gravel", "collect gravel", "collect gravel"]);
});

test("a deepslate ingredient fetch asks for its exact drop near and far, then crafts with the carried drop", async () => {
  for (const farther of [false, true]) {
    const runtime = caveFetchRuntime(false);
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }, { name: "stick", count: 2 }] };
    runtime.dropSources = { cobbled_deepslate: [{ block: "deepslate", chance: 1, planted: false }] };
    runtime.recipes = { stone_pickaxe: { makes: 1, needs: [{ item: "cobbled_deepslate", count: 3 }, { item: "stick", count: 2 }] } };
    const needs = runtime.craftingNeeds.bind(runtime);
    const plannedStock: number[] = [];
    runtime.craftingNeeds = async (items, prefer) => {
      const stone = runtime.snapshot.inventory.find(({ name }) => name === "cobbled_deepslate")?.count ?? 0;
      plannedStock.push(stone);
      return needs(items, prefer);
    };
    const receipt = collectReceipt({ status: "succeeded", collected: {
      requested: 3, gained: 3, gainedByItem: { cobbled_deepslate: 3 }, blocksBroken: 3, brokenAt: brokenCells(3, farther ? { x: 300, y: 64, z: 8 } : runtime.snapshot.position),
    } });
    runtime.succeedNext.collect_block = { result: receipt, effect: () => {
      runtime.addItem("cobbled_deepslate", 3);
    } };
    if (farther) {
      runtime.seen = { deepslate: { dimension: "overworld", x: 300, z: 8 } };
      runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] No deepslate nearby." };
    }
    const result = await runStep({ skill: "get_items", items: [{ item: "stone_pickaxe", count: 1 }] }, contextFor(runtime));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(runtime.submitted.filter(({ tool }) => tool === "collect_block").map(({ input }) => input),
      Array.from({ length: farther ? 2 : 1 }, () => ({ block_name: "deepslate", drop: "cobbled_deepslate", count: 3, max_distance: 64, allow_same_need: false })));
    assert.ok(plannedStock.includes(3), "the next round plans with the drop in inventory");
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "stone_pickaxe")?.count, 1);
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "cobbled_deepslate")?.count ?? 0, 0);
    assert.match(result.status === "done" ? result.detail : "", /collected 3 cobbled_deepslate/u);
  }
});

test("exact and ambiguous get_items collects disable substitutions while direct model collect keeps its default", async () => {
  for (const items of [
    [{ item: "cobbled_deepslate", count: 1 }],
    [{ item: "stone_pickaxe", count: 1 }, { item: "furnace", count: 1 }],
  ]) {
    const runtime = caveFetchRuntime(false);
    runtime.dropSources = { cobbled_deepslate: [{ block: "deepslate", chance: 1, planted: false }] };
    runtime.succeedEffects.collect_block = (input) => {
      runtime.addItem("deepslate", -Number(input.count));
      runtime.addItem("cobbled_deepslate", Number(input.count));
    };
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }] };
    runtime.recipes = {
      stone_pickaxe: { makes: 1, needs: [{ item: "cobbled_deepslate", count: 3 }] },
      furnace: { makes: 1, needs: [{ item: "cobbled_deepslate", count: 8 }] },
    };
    assert.equal((await runStep({ skill: "get_items", items }, contextFor(runtime))).status, "done");
    const collect = runtime.submitted.find(({ tool }) => tool === "collect_block")!;
    assert.equal(collect.input.block_name, "deepslate");
    assert.equal(collect.input.drop, "cobbled_deepslate");
    assert.equal(collect.input.allow_same_need, false);
    assert.equal(collect.input.for_item, undefined);
  }
  const direct = new FakeRuntime();
  assert.equal((await runStep({ skill: "collect_block", block: "cobbled_deepslate", count: 1 }, contextFor(direct))).status, "done");
  assert.equal(direct.submitted.at(-1)?.input.allow_same_need, undefined);
});

test("nested near and far collect deliver each result once, independently of the outcome observer", async () => {
  for (const farther of [false, true]) {
    const runtime = caveFetchRuntime(farther);
    const delivered: unknown[] = [];
    const settled: unknown[] = [];
    const context = contextFor(runtime, { onCollectEvidence: (result) => delivered.push(result) });
    context.body.onAction = (tool, _input, _ms, outcome) => { if (tool === "collect_block") settled.push(outcome?.result); };
    const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, context);
    assert.equal(result.status, "done");
    assert.equal(delivered.length, farther ? 2 : 1);
    assert.ok(delivered.every((result, index) => result === settled[index]));
    if (farther) continue;
    const observed: unknown[] = [];
    assert.equal(await act(context, "collect_block", { block_name: "oak_log", count: 1 }, "Gather.", undefined, (outcome) => observed.push(outcome.result)), null);
    assert.equal(observed.length, 1);
    assert.equal(delivered.at(-1), observed[0]);
    assert.equal(delivered.length, 2, "observe must not double-deliver evidence");
  }
});

test("nested collect delivers its result before abort while the existing outcome observer stays suppressed", async () => {
  for (const partial of [false, true]) {
    const runtime = new FakeRuntime();
    const controller = new AbortController();
    const count = partial ? 1 : 2;
    const receipt = collectBlockResultSchema.parse({
      ...(partial ? { status: "partial", error: "[COLLECTION_INCOMPLETE] Interrupted." } : { status: "succeeded" }),
      collected: { requested: 2, gained: count, gainedByItem: { oak_log: count }, blocksBroken: count,
        brokenAt: Array.from({ length: count }, (_, x) => ({ x, y: 64, z: 1, distanceFromStart: 1 })) },
    });
    const effect = () => controller.abort();
    if (receipt.status === "partial") runtime.failNext.collect_block = { status: "partial", error: receipt.error, result: receipt, effect };
    else runtime.succeedNext.collect_block = { result: receipt, effect };
    const events: unknown[] = [];
    const context = contextFor(runtime, { signal: controller.signal, onCollectEvidence: (result) => events.push(result) });
    const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 2 }] }, context);
    events.push(result.status);
    assert.equal(events[0], receipt);
    assert.deepEqual([...events], [receipt, "stopped"]);
    const next = new AbortController();
    const fresh = contextFor(runtime, { signal: next.signal, onCollectEvidence: (result) => events.push(result) });
    const observed: unknown[] = [];
    const abortNext = () => next.abort();
    if (receipt.status === "partial") runtime.failNext.collect_block = { status: "partial", error: receipt.error, result: receipt, effect: abortNext };
    else runtime.succeedNext.collect_block = { result: receipt, effect: abortNext };
    const stopped = await act(fresh, "collect_block", { block_name: "oak_log", count: 2 }, "Gather.", undefined, (outcome) => observed.push(outcome));
    assert.deepEqual(stopped, { status: "stopped" });
    assert.deepEqual(observed, []);
    assert.equal(events[2], receipt);
    assert.equal((await runStep({ skill: "eat", food: "bread" }, { ...context, signal: new AbortController().signal })).status, "done");
    assert.equal(events.length, 3, "other tools emit no collect evidence");
  }
});

test("cave policy reaches every near and far collect without freezing changed equipment", async () => {
  const policies: readonly (readonly [CavePolicy | undefined, Record<string, unknown>, number?])[] = [
    [undefined, {}],
    [undefined, {}, 3],
    [{ caveCaution: 0 }, { cave_caution: 0 }],
    [{ caveCaution: 1 }, { cave_caution: 1 }],
    [{ caveBoldness: "cautious" }, { cave_boldness: "cautious" }],
    [{ caveBoldness: "steady" }, { cave_boldness: "steady" }],
    [{ caveBoldness: "bold" }, { cave_boldness: "bold" }],
  ];
  const actual: unknown[] = [];
  const expected: unknown[] = [];
  for (const farther of [false, true]) {
    for (const [cavePolicy, options, count = 1] of policies) {
      const runtime = caveFetchRuntime(farther);
      const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count }] }, contextFor(runtime, { cavePolicy }));
      assert.equal(result.status, "done");
      const collects = runtime.submitted.filter((call) => call.tool === "collect_block");
      actual.push(collects.map((call) => call.input));
      expected.push(Array.from({ length: farther ? 2 : 1 }, () => ({ block_name: "oak_log", count, max_distance: 64, allow_same_need: false, ...options })));
      assert.equal(runtime.snapshot.combat?.exposure, farther ? 0.96 : 1);
      assert.equal(runtime.submitted.some((call) => call.tool === "navigate"), farther);
    }
  }
  assert.deepEqual(actual, expected);
});

test("cave policy survives nested ingredient and crafting-table gathering", async () => {
  const actual: unknown[] = [];
  for (const skill of ["get_items", "craft_item"] as const) {
    const runtime = caveFetchRuntime(false);
    runtime.recipes = HOUSE_RECIPES;
    if (skill === "craft_item") runtime.failNext.craft_item = { error: "[WORKSTATION_NOT_CARRIED] No crafting_table is carried." };
    const step = skill === "get_items" ? { skill, items: [{ item: "wooden_pickaxe", count: 1 }] }
      : { skill, item: "wooden_pickaxe", count: 1 };
    const result = await runStep(step, contextFor(runtime, { cavePolicy: { caveBoldness: "steady" }, accepted: false, onCollectEvidence: () => undefined }));
    assert.equal(result.status, "done", JSON.stringify(result));
    const collects = runtime.submitted.filter((call) => call.tool === "collect_block");
    assert.ok(collects.length > 0);
    actual.push(...collects.map((call) => call.input.cave_boldness));
    assert.ok(collects.every((call) => !("cave_caution" in call.input)));
  }
  assert.ok(actual.length > 0);
  assert.deepEqual(actual, actual.map(() => "steady"));
});

test("cave policy survives a house's nested replacement-tool gathering", async () => {
  const runtime = caveFetchRuntime(false);
  runtime.recipes = { ...HOUSE_RECIPES, wooden_axe: { makes: 1, needs: [{ item: "spruce_planks", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [
    ...SMALL_MEDIEVAL, { name: "wooden_axe", count: 1 }, { name: "crafting_table", count: 1 },
  ] };
  runtime.failNext.build_structure = { error: "[TOOL_TIER_LOST] wooden_axe was lost; family: axe; no axe remains.", effect: () => runtime.addItem("wooden_axe", -1) };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, {
    style: "medieval", building: { unfinished: null }, cavePolicy: { caveCaution: 1 }, accepted: false, onCollectEvidence: () => undefined,
  }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const collects = runtime.submitted.filter((call) => call.tool === "collect_block");
  assert.ok(collects.length > 0, JSON.stringify(runtime.submitted.map(describeCall)));
  assert.deepEqual(collects.map((call) => call.input.cave_caution), collects.map(() => 1));
  assert.ok(collects.every((call) => !("cave_boldness" in call.input)));
});

/** Run 13: Brea's shovel broke while digging dirt; dirt drops by hand, so the fetch went on bare-handed and never asked for another. */
const SHOVEL_RECIPES = { ...HOUSE_RECIPES, wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };

function chestplateRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  // Minecraft 1.21.4 chestplate recipe: eight iron ingots.
  runtime.recipes = { iron_chestplate: { makes: 1, needs: [{ item: "iron_ingot", count: 8 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_helmet", count: 1 }, { name: "iron_ingot", count: 8 }, { name: "crafting_table", count: 1 }], gearBetter: [{ slot: "head", item: "iron_helmet", sourceSlot: 10 }] };
  runtime.succeedEffects.craft_item = () => { runtime.snapshot = { ...runtime.snapshot, gearBetter: [
    { slot: "head", item: "iron_helmet", sourceSlot: 10 }, { slot: "torso", item: "iron_chestplate", sourceSlot: 12 },
  ] }; };
  return runtime;
}

test("a fetch wears only gained gear, including after retry or refusal", async () => {
  for (const mode of ["wear", "refused", "retry", "planks"] as const) {
    const runtime = mode === "planks" ? new FakeRuntime() : chestplateRuntime();
    if (mode === "planks") {
      runtime.simulateInventory = true;
      runtime.recipes = HOUSE_RECIPES;
      runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 1 }, { name: "iron_chestplate", count: 1 }], gearBetter: [{ slot: "torso", item: "iron_chestplate", sourceSlot: 12 }] };
    }
    if (mode === "refused") runtime.failures.equip = "[EQUIP_REJECTED] cannot wear it";
    if (mode === "retry") runtime.failNext.craft_item = { error: "[TEMPORARY] interrupted" };
    const step = { skill: "get_items" as const, items: [{ item: mode === "planks" ? "oak_planks" : "iron_chestplate", count: 1 }] };
    if (mode === "retry") assert.equal((await runStep(step, contextFor(runtime))).status, "failed");
    const result = await runStep(step, contextFor(runtime));
    assert.equal(result.status, "done", mode);
    if (mode !== "planks") assert.match(result.status === "done" ? result.detail : "", mode === "refused" ? /; could not wear iron_chestplate: \[EQUIP_REJECTED\] cannot wear it$/u : /; wore iron_chestplate$/u);
    assert.deepEqual(runtime.submitted.filter((call) => call.tool === "equip").map((call) => call.input), mode === "planks" ? [] : [{ items: [{ item_name: "iron_chestplate", source_slot: 12 }] }], mode);
  }
});

test("a fetch that stays dry or cannot walk back still wears gained gear", async () => {
  for (const ending of ["dry", "walk-failed"] as const) {
    const runtime = chestplateRuntime();
    const effect = runtime.succeedEffects.craft_item!;
    runtime.succeedEffects.craft_item = (input) => {
      effect(input);
      runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
    };
    if (ending === "dry") runtime.waterCells.add("0,64,0");
    else runtime.failures.navigate = "[NO_PATH] cannot walk back";
    const result = await runStep({ skill: "get_items", items: [{ item: "iron_chestplate", count: 1 }] }, contextFor(runtime));
    assert.equal(result.status, "done", ending);
    assert.match(result.status === "done" ? result.detail : "", ending === "dry" ? /stayed on dry land.*; wore iron_chestplate/u : /could not walk back.*; wore iron_chestplate/u);
    assert.deepEqual(runtime.submitted.filter((call) => call.tool === "equip").map((call) => call.input), [{ items: [{ item_name: "iron_chestplate", source_slot: 12 }] }]);
  }
});

// Plan 2026-12-13-l6fix-armour T4: a chestplate crafted in a fetch that then failed is worn. The fetch asks for a chestplate and
// one more iron ingot than the chestplate leaves: the ready craft makes the chestplate (its effect wears it in the torso slot),
// then the round smelts raw iron, and that smelt fails with a TEMPORARY error armed by the craft's effect.
function chestplateThenSmeltFails(): FakeRuntime {
  const runtime = chestplateRuntime();
  runtime.smelting = { iron_ingot: ["raw_iron"] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [
    { name: "iron_helmet", count: 1 }, { name: "iron_ingot", count: 8 }, { name: "raw_iron", count: 1 }, { name: "coal", count: 1 },
    { name: "furnace", count: 1 }, { name: "crafting_table", count: 1 }, { name: "stone_pickaxe", count: 1 },
  ] };
  const crafted = runtime.succeedEffects.craft_item!;
  runtime.succeedEffects.craft_item = (input) => {
    crafted(input);
    // A failure after the craft that the gather does not replan: a plain smelt error. (The plan's TOOL_TIER_LOST is replanned as a
    // setback, the fetch goes on and ends done, so it cannot stand for the stop here: tested, the fetch ends done.)
    runtime.failNext.smelt_item = { error: "[TEMPORARY] interrupted" };
  };
  return runtime;
}
const CHESTPLATE_AND_INGOT = [{ item: "iron_chestplate", count: 1 }, { item: "iron_ingot", count: 1 }];

test("a fetch that crafts a chestplate and then fails wears it and stays failed", async () => {
  const runtime = chestplateThenSmeltFails();
  const result = await runStep({ skill: "get_items", items: CHESTPLATE_AND_INGOT }, contextFor(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.status === "failed" ? result.detail : "", /; wore iron_chestplate$/u);
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "equip").map((call) => call.input), [{ items: [{ item_name: "iron_chestplate", source_slot: 12 }] }]);
  // The next action after the failed fetch: the bot eats the bread it carries and the step finishes.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "bread", count: 1 }] };
  assert.equal((await runStep({ skill: "eat", food: "bread" }, contextFor(runtime))).status, "done");
});

// Guard, green before and after the change: the old failed branch never wore, and a fetch with a purpose leaves wearing to its caller.
test("a failed internal fetch with a purpose that crafted a chestplate wears nothing", async () => {
  const runtime = chestplateThenSmeltFails();
  const result = await getItems(contextFor(runtime), CHESTPLATE_AND_INGOT, "crafting something else");
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.doesNotMatch(result.status === "failed" ? result.detail : "", /wore/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "craft_item").length, 1, "the chestplate was crafted before the smelt failed");
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 0);
});

test("a house's internal fetch for a replacement tool does not wear it", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, stone_axe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [
    ...SMALL_MEDIEVAL.map((stack) => stack.name === "oak_planks" ? { ...stack, count: stack.count + 3 } : stack),
    { name: "stone_axe", count: 1 }, { name: "cobblestone", count: 3 }, { name: "stick", count: 2 }, { name: "crafting_table", count: 1 },
  ] };
  runtime.succeedEffects.craft_item = () => { runtime.snapshot = { ...runtime.snapshot, gearBetter: [{ slot: "hand", item: "stone_axe", sourceSlot: 12 }] }; };
  runtime.failNext.build_structure = { error: "[TOOL_TIER_LOST] stone_axe was lost; family: axe; no axe remains.", effect: () => runtime.addItem("stone_axe", -1) };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building: { unfinished: null } }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(runtime.snapshot.inventory.some(({ name }) => name === "stone_axe"));
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 0);
});

test("three interruptions by one unmoved zombie end the gathering naming it; the second gathering stops at once; afterwards gathering elsewhere runs", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const context = { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
  runtime.failures.collect_block = "[HOSTILE_CONTACT] evade response for zombie#84159 at -553,59,-48 (3.2 blocks) (withdraw: ...).";
  runtime.failNext.collect_block = { error: runtime.failures.collect_block, effect: () => runtime.addItem("oak_log", 1) };
  const step = { skill: "get_items" as const, items: [{ item: "oak_log", count: 4 }] };
  const first = await runStep(step, context);
  assert.equal(first.status, "failed");
  assert.match(first.status === "failed" ? first.detail : "", /zombie#84159 at -553,59,-48 interrupted gathering 3 times in .*has not moved/u);
  assert.match(first.status === "failed" ? first.detail : "", /got .* so far \(carried now: 1 oak_log\)/u);
  const second = await runStep(step, context);
  assert.match(second.status === "failed" ? second.detail : "", /^stopped: .*interrupted gathering 4 times/u);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 200, y: 64, z: 200 } };
  delete runtime.failures.collect_block;
  const next = await runStep(step, context);
  assert.equal(next.status, "done");
  assert.equal(runtime.snapshot.inventory.find((item) => item.name === "oak_log")?.count, 5);
});

test("a chaser seen no farther away reaches the gathering stop with keeps coming back", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.collect_block = "[HOSTILE_CONTACT] evade response for zombie#1 at 2,64,0 (2 blocks).";
  runtime.failNext.collect_block = { error: "[HOSTILE_CONTACT] evade response for zombie#1 at 3,64,0 (3 blocks)." };
  const context = { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, context);
  assert.match(result.status === "failed" ? result.detail : "", /interrupted gathering 3 times.*keeps coming back/u);
});

test("two mobs two interruptions each go on, and other setbacks do not count", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const context = { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
  const errors = [
    "[HOSTILE_CONTACT] evade response for zombie#1 at 2,64,0 (2 blocks).",
    "[HOSTILE_CONTACT] evade response for zombie#2 at 3,64,0 (3 blocks).",
    "[HOSTILE_CONTACT] evade response for zombie#1 at 2,64,0 (2 blocks).",
    "[HOSTILE_CONTACT] evade response for zombie#2 at 3,64,0 (3 blocks).",
    "[SOMETHING_ODD] the axe slipped",
    "[SOMETHING_ODD] the axe slipped",
  ];
  const queue = (index: number): void => {
    const error = errors[index];
    if (error !== undefined) runtime.failNext.collect_block = { error, effect: () => {
      if (index >= 4) runtime.addItem("oak_log", 1);
      queue(index + 1);
    } };
  };
  queue(0);
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, context);
  assert.equal(result.status, "done");
  runtime.failNext.collect_block = { error: errors[0]! };
  const later = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, context);
  assert.match(later.status === "failed" ? later.detail : "", /zombie#1.*interrupted gathering 3 times/u);
});

test("a hostile interrupting replacement-tool crafting counts before the gather continues by hand", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = SHOVEL_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }] };
  const hostileInterruptions = new HostileInterruptions(() => 0);
  const detail = "[HOSTILE_CONTACT] evade response for zombie#84159 at -553,59,-48 (3.2 blocks).";
  hostileInterruptions.note(detail);
  hostileInterruptions.note(detail);
  runtime.failNext.craft_item = { error: detail };
  const result = await runStep({ skill: "get_items", items: [{ item: "dirt", count: 16 }] }, contextFor(runtime, {
    hostileInterruptions, toolsLost: new Set(["shovel"]),
  }));
  assert.equal(result.status, "failed", JSON.stringify({ result, submitted: runtime.submitted }));
  assert.match(result.status === "failed" ? result.detail : "", /zombie#84159.*interrupted gathering 3 times.*has not moved/u);
  assert.ok(!runtime.snapshot.inventory.some((item) => item.name === "dirt"));
});

const shovelLost = (runtime: FakeRuntime, dirt: number) => ({
  error: "[TOOL_TIER_LOST] wooden_shovel was lost at 1,64,2; no shovel remains. Broke 6 matching blocks; inventory gained 6/16 requested items.",
  result: { collected: { requested: 16, gained: dirt, gainedByItem: { dirt }, blocksBroken: dirt, brokenAt: [], toolLost: { item: "wooden_shovel", class: "shovel" } } },
  effect: () => {
    runtime.addItem("dirt", dirt);
    runtime.addItem("wooden_shovel", -1);
  },
});

function smeltRuntime(inventory: { name: string; count: number }[] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = GLASS_RECIPES;
  runtime.smelting = { glass: ["sand", "red_sand"], iron_ingot: ["deepslate_iron_ore", "iron_ore", "raw_iron"], coal: ["coal_ore", "deepslate_coal_ore"], cooked_beef: ["beef"] };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory };
  return runtime;
}

function smeltCalls(runtime: FakeRuntime) {
  return runtime.submitted.filter((call) => call.tool === "smelt_item").map((call) => call.input);
}

/** A planned food load before a walk; the live hunger outcomes in food Task 6 consumed its raw input. */
const BEEF_JOB = { input: "beef", output: "cooked_beef", count: 5, fuel: "coal", fuelCount: 1, fuelWorth: 8 };

/** Uses the shared runtime's inventory and action effects, including a real gathering context. */
function foodSmeltContext(): GatherContext & { runtime: FakeRuntime } {
  const runtime = smeltRuntime([{ name: "beef", count: 5 }, { name: "coal", count: 1 }, { name: "furnace", count: 1 }]);
  runtime.walkOnNavigate = true;
  return { ...contextFor(runtime), runtime, hostileInterruptions: new HostileInterruptions(() => 0) };
}

for (const station of ["nearby", "home", "dry-ground"] as const) {
  test(`raw meat eaten on the way ${station}: the furnace cooks what is left`, async () => {
    const context = foodSmeltContext();
    const { runtime } = context;
    if (station === "nearby") runtime.world.set("6,64,0", "furnace");
    if (station === "home") runtime.world.set("-6,64,0", "furnace");
    if (station === "home") runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
    if (station === "dry-ground") {
      runtime.water = { "0,0": 1, "2,0": 0 };
      runtime.failNext.smelt_item = { error: "[WORKSTATION_PLACEMENT_FAILED] furnace: no_cell (move to open dry ground first)." };
    }
    let eaten = false;
    runtime.succeedEffects.navigate = () => {
      if (!eaten) runtime.addItem("beef", -1);
      eaten = true;
    };
    const result = await smeltAtHome(context, BEEF_JOB, "food", { home: { x: 0, y: 64, z: 0 } });
    assert.equal(smeltCalls(runtime).at(-1)?.count, 4);
    assert.deepEqual(result, { status: "done", detail: "smelted 4 cooked_beef from beef with coal" });
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "cooked_beef")?.count, 4);
  });
}

for (const depleted of ["beef", "coal"] as const) {
  test(`${depleted === "beef" ? "all eaten" : "fuel gone"}: no stale smelt and the round goes on`, async () => {
    const context = foodSmeltContext();
    const { runtime } = context;
    runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
    runtime.mobDrops = { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }] };
    let lost = false;
    runtime.succeedEffects.navigate = () => {
      if (!lost) runtime.addItem(depleted, depleted === "beef" ? -5 : -1);
      lost = true;
    };
    const result = await gatherMaterials(context, [{ item: "cooked_beef", count: 5 }], "food", { x: 0, y: 64, z: 0 });
    assert.equal(result.status, "done", JSON.stringify(result));
    const actions = runtime.submitted.map(({ tool }) => tool);
    const replenished = actions.indexOf(depleted === "beef" ? "collect_mob_drop" : "collect_block");
    assert.ok(replenished >= 0 && replenished < actions.indexOf("smelt_item"), actions.join(", "));
    assert.equal(smeltCalls(runtime).length, 1);
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "cooked_beef")?.count, 5);
  });
}

test("an abort during the inventory re-read stops before smelting", async () => {
  const context = foodSmeltContext();
  const controller = new AbortController();
  const { runtime } = context;
  runtime.world.set("6,64,0", "furnace");
  const status = runtime.status.bind(runtime);
  let arrived = false;
  runtime.succeedEffects.navigate = () => { arrived = true; };
  runtime.status = async () => {
    const snapshot = await status();
    if (arrived) controller.abort();
    return snapshot;
  };
  const result = await smeltAtHome({ ...context, signal: controller.signal }, BEEF_JOB, "food", { home: { x: 0, y: 64, z: 0 } });
  assert.deepEqual(result, { status: "stopped" });
  assert.deepEqual(smeltCalls(runtime), []);
});

test("death on the walk home keeps the navigation death result and never smelts", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const context = foodSmeltContext();
  const { runtime } = context;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
  runtime.durations.navigate = 1;
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (tool === "navigate") runtime.die("fell");
    return state;
  };
  const result = await clock.settle(smeltAtHome(context, BEEF_JOB, "food", { home: { x: 0, y: 64, z: 0 } }), 1, 1);
  assert.deepEqual(result, { status: "failed", detail: "cancelled by caller" });
  assert.deepEqual(smeltCalls(context.runtime), []);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a smaller first furnace load leaves the missing cooked food for the next round", async () => {
  const context = foodSmeltContext();
  const { runtime } = context;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
  runtime.mobDrops = { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }] };
  runtime.succeedEffects.navigate = () => { runtime.addItem("beef", -1); };
  const result = await gatherMaterials(context, [{ item: "cooked_beef", count: 5 }], "food", { x: 0, y: 64, z: 0 });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(smeltCalls(runtime).map(({ count }) => count), [4, 1]);
  assert.match(result.status === "done" ? result.detail : "", /smelted 4 cooked_beef/u);
});

test("an apple eaten on the way: replan before crafting with food that is gone", async () => {
  const context = foodSmeltContext();
  const { runtime } = context;
  runtime.recipes = { golden_apple: { makes: 1, needs: [{ item: "apple", count: 1 }, { item: "gold_ingot", count: 8 }] } };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 }, inventory: [{ name: "apple", count: 1 }, { name: "gold_ingot", count: 8 }, { name: "crafting_table", count: 1 }] };
  runtime.succeedEffects.navigate = () => { runtime.addItem("apple", -1); };
  const result = await craftAtHome(context, [{ item: "golden_apple", count: 1 }], "food", { home: { x: 0, y: 64, z: 0 } }, () => undefined);
  assert.equal(result, null, "changed materials return to planning without claiming a craft");
  assert.deepEqual(runtime.submitted.map(({ tool }) => tool), ["navigate"]);
});

test("a cooked food with no pickaxe: the pickaxe is crafted before the temporary smelt and the bill completes", async () => {
  const runtime = smeltRuntime([
    { name: "furnace", count: 1 }, { name: "crafting_table", count: 1 }, { name: "oak_log", count: 4 },
    { name: "beef", count: 1 }, { name: "coal", count: 1 },
  ]);
  const registry = minecraftData("1.21.4");
  runtime.harvestTools = { ...runtime.harvestTools, furnace: Object.keys(registry.blocksByName.furnace!.harvestTools!).map(Number).sort((a, b) => a - b).map((id) => registry.items[id]!.name) };
  runtime.toolClasses = { ...runtime.toolClasses, furnace: "pickaxe" };
  const result = await runStep({ skill: "get_items", items: [{ item: "cooked_beef", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.map(describeCall), ["craft wooden_pickaxe at table", "smelt_item"]);
  assert.deepEqual(smeltCalls(runtime), [{ item_name: "beef", count: 1, fuel_item_name: "coal", temporary_workstation: true }]);
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "cooked_beef")?.count, 1);
});

const COW = [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }];
const NO_COW = "[HUNT_TARGET_NOT_LOADED] No loaded cow remained after observing beef 0/1.";
const FOOD_HOME = { x: 0, y: 64, z: 0 };

/**
 * Raw beef carried with fuel and a furnace, and a cow to hunt for any beef the bill still needs. `foods` stays empty on
 * purpose (the game would list the beef): it keeps carried-food-first off, to test a refused source on its own.
 */
function carriedBeefContext(beef: number): GatherContext & { runtime: FakeRuntime } {
  const context = foodSmeltContext();
  context.runtime.snapshot = { ...context.runtime.snapshot, inventory: [{ name: "beef", count: beef }, { name: "coal", count: 2 }, { name: "furnace", count: 1 }] };
  context.runtime.mobDrops = { beef: COW };
  return context;
}

function fetchFood(context: GatherContext, ...bill: [string, number][]) {
  return gatherMaterials(context, bill.map(([item, count]) => ({ item, count })), "food", FOOD_HOME);
}

function hunted(runtime: FakeRuntime) {
  return runtime.submitted.filter((call) => call.tool === "collect_mob_drop").map((call) => call.input.drop_name);
}

/** Check C's shape (2026-12-09): 4 raw beef carried for 5 cooked and no cow for the fifth. */
async function refusedBeefFetch() {
  const context = carriedBeefContext(4);
  context.runtime.failNext.collect_mob_drop = { error: NO_COW };
  return { context, result: await fetchFood(context, ["cooked_beef", 5]) };
}

/** Fuel, a furnace and `inventory` carried, and no source block anywhere she knows of. */
function exhaustedSourceRuntime(...inventory: { name: string; count: number }[]): FakeRuntime {
  const runtime = smeltRuntime([{ name: "coal", count: 2 }, { name: "furnace", count: 1 }, ...inventory]);
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] none usable";
  runtime.alsoSeen = {};
  return runtime;
}

test("a refused hunt for the rest of the beef smelts the carried beef, then ends with the refusal", async () => {
  const { context: { runtime }, result } = await refusedBeefFetch();
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect_mob_drop", "smelt_item"]);
  assert.deepEqual(smeltCalls(runtime).map(({ count }) => count), [4]);
  assert.equal(carried(runtime.snapshot.inventory, "cooked_beef"), 4);
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /smelted 4 cooked_beef from beef/u);
  assert.match(detail, /still missing 1 cooked_beef: \[HUNT_TARGET_NOT_LOADED\]/u);
  assert.equal(detail.match(/HUNT_TARGET_NOT_LOADED/gu)?.length, 1, detail);
});

for (const { why, held, bill, made, missing } of [
  { why: "sand", held: [{ name: "sand", count: 2 }], bill: ["glass", 3], made: "glass", missing: /still missing 1 glass: .*no sand within/u },
  { why: "sand the panes wait for", held: [{ name: "sand", count: 2 }, { name: "crafting_table", count: 1 }], bill: ["glass_pane", 16], made: "glass", missing: /still missing 16 glass_pane: .*no sand within/u },
  { why: "iron ore, which drops another item", held: [{ name: "raw_iron", count: 2 }, { name: "stone_pickaxe", count: 1 }], bill: ["iron_ingot", 3], made: "iron_ingot", missing: /still missing 1 iron_ingot: .*no iron_ore within/u },
] satisfies { why: string; held: { name: string; count: number }[]; bill: [string, number]; made: string; missing: RegExp }[]) {
  test(`an exhausted source smelts the carried part, then ends with it: ${why}`, async () => {
    const runtime = exhaustedSourceRuntime(...held);
    const result = await fetchFood({ ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) }, bill);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.deepEqual(smeltCalls(runtime).map(({ count }) => count), [2]);
    assert.equal(carried(runtime.snapshot.inventory, made), 2);
    assert.match(result.status === "failed" ? result.detail : "", missing);
  });
}

test("the fetch after a refused hunt tries the cow again and finishes the bill", async () => {
  const { context } = await refusedBeefFetch();
  const { runtime } = context;
  runtime.submitted.length = 0;
  const result = await fetchFood(context, ["cooked_beef", 5]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect_mob_drop", "smelt_item"]);
  assert.deepEqual(runtime.submitted.map(({ input }) => input.count), [1, 1]);
  assert.equal(carried(runtime.snapshot.inventory, "cooked_beef"), 5);
});

for (const porkchop of [3, 0]) {
  test(`a refused cow hunt leaves the porkchop job running, ${porkchop > 0 ? "its input carried" : "its pig still to hunt"}`, async () => {
    const context = carriedBeefContext(4);
    const { runtime } = context;
    runtime.smelting = { ...runtime.smelting, cooked_porkchop: ["porkchop"] };
    if (porkchop > 0) runtime.addItem("porkchop", porkchop);
    runtime.mobDrops = { beef: COW, porkchop: [{ mob: "pig", chance: 1, hostile: false, loaded: 1 }] };
    runtime.failNext.collect_mob_drop = { error: NO_COW };
    const result = await fetchFood(context, ["cooked_beef", 5], ["cooked_porkchop", 3]);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.match(result.status === "failed" ? result.detail : "", /still missing 1 cooked_beef: \[HUNT_TARGET_NOT_LOADED\]/u);
    assert.deepEqual(hunted(runtime), porkchop > 0 ? ["beef"] : ["beef", "porkchop"]);
    assert.deepEqual(smeltCalls(runtime).map(({ item_name, count }) => `${String(item_name)}:${String(count)}`).sort(), ["beef:4", "porkchop:3"]);
    assert.equal(carried(runtime.snapshot.inventory, "cooked_beef"), 4);
    assert.equal(carried(runtime.snapshot.inventory, "cooked_porkchop"), 3);
  });
}

const refuseCow = (runtime: FakeRuntime) => { runtime.failNext.collect_mob_drop = { error: NO_COW }; };

for (const { why, arrange, bill, code, calls } of [
  { why: "the bill asks for more raw beef too", arrange: refuseCow, bill: [["beef", 6], ["cooked_beef", 2]], code: "HUNT_TARGET_NOT_LOADED", calls: ["collect_mob_drop"] },
  { why: "the bill asks for the raw beef it carries", arrange: refuseCow, bill: [["beef", 4], ["cooked_beef", 5]], code: "HUNT_TARGET_NOT_LOADED", calls: ["collect_mob_drop"] },
  { why: "the fight with the cow failed", arrange: (runtime) => { runtime.failNext.collect_mob_drop = { error: "[HUNT_ATTACK_FAILED] Combat with the selected cow failed: the swing never landed" }; },
    bill: [["cooked_beef", 5]], code: "HUNT_ATTACK_FAILED", calls: ["collect_mob_drop"] },
  { why: "the log collect for fuel stalled before the hunt", arrange: (runtime) => {
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "beef", count: 4 }] };
    runtime.failNext.collect_block = { error: "[COLLECTION_STALLED] stopped" };
  }, bill: [["cooked_beef", 5]], code: "COLLECTION_STALLED", calls: ["collect_block"] },
  { why: "sand for the bill's glass is exhausted", arrange: (runtime) => {
    runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] none usable";
    runtime.alsoSeen = {};
  }, bill: [["cooked_beef", 5], ["glass", 1]], code: "NO_TARGET_IN_RANGE", calls: ["collect_block"] },
] satisfies { why: string; arrange: (runtime: FakeRuntime) => void; bill: [string, number][]; code: string; calls: string[] }[]) {
  test(`a refusal that is not the carried beef's ends at once and smelts nothing: ${why}`, async () => {
    const context = carriedBeefContext(4);
    const { runtime } = context;
    arrange(runtime);
    const result = await fetchFood(context, ...bill);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.deepEqual(runtime.submitted.map(({ tool }) => tool), calls);
    const detail = result.status === "failed" ? result.detail : "";
    assert.equal(detail.split(code).length, 2, detail);
    assert.equal(carried(runtime.snapshot.inventory, "beef"), 4);
  });
}

test("a hostile contact on the cow hunt keeps no refusal: the cow is hunted again and all five smelted at once", async () => {
  const context = carriedBeefContext(4);
  const { runtime } = context;
  runtime.failNext.collect_mob_drop = { error: "[HOSTILE_CONTACT] fight response for zombie" };
  const result = await fetchFood(context, ["cooked_beef", 5]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect_mob_drop", "collect_mob_drop", "smelt_item"]);
  assert.deepEqual(smeltCalls(runtime).map(({ count }) => count), [5]);
  assert.equal(carried(runtime.snapshot.inventory, "cooked_beef"), 5);
});

test("a stalled fuel collect after the cow refusal is not taken for it", async () => {
  const context = carriedBeefContext(4);
  const { runtime } = context;
  runtime.mobDrops = { beef: COW, leather: COW };
  runtime.succeedEffects.collect_mob_drop = () => {
    runtime.addItem("coal", -2);
    runtime.failNext.collect_mob_drop = { error: NO_COW };
    runtime.failNext.collect_block = { error: "[COLLECTION_STALLED] stopped" };
  };
  const result = await fetchFood(context, ["cooked_beef", 5], ["leather", 1]);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.status === "failed" ? result.detail : "", /COLLECTION_STALLED/u);
  assert.deepEqual(runtime.submitted.map(({ tool }) => tool), ["collect_mob_drop", "collect_mob_drop", "collect_block"]);
});

test("beef all eaten on the way to the furnace after the refusal: the fetch ends with the refusal", async () => {
  const context = carriedBeefContext(4);
  const { runtime } = context;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
  runtime.failNext.collect_mob_drop = { error: NO_COW };
  runtime.succeedEffects.navigate = () => { runtime.addItem("beef", -4); };
  const result = await fetchFood(context, ["cooked_beef", 5]);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.status === "failed" ? result.detail : "", /^\[HUNT_TARGET_NOT_LOADED\]/u);
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect_mob_drop", "navigate"]);
});

/** `view_status`'s food list for 4 raw beef carried; the fake's list is static, so only a test that needs it sets it. */
const FOODS_BEEF = [{ name: "beef", count: 4, points: 3, saturation: 1.8, cooksInto: { name: "cooked_beef", points: 8 } }];

/** {@link carriedBeefContext}, with the beef listed as carried food. */
function carriedRawFoodContext(beef: number) {
  const context = carriedBeefContext(beef);
  context.runtime.snapshot = { ...context.runtime.snapshot, foods: FOODS_BEEF };
  return context;
}

const counted = (runtime: FakeRuntime) => runtime.submitted.map(({ tool, input }) => `${tool} ${String(input.count)}`);

test("fuel still to craft and no cow: the carried beef is cooked before the hunt is tried", async () => {
  const context = carriedRawFoodContext(4);
  const { runtime } = context;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "beef", count: 4 }, { name: "oak_log", count: 1 }, { name: "furnace", count: 1 }] };
  runtime.failNext.collect_mob_drop = { error: NO_COW };
  const result = await fetchFood(context, ["cooked_beef", 5]);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.status === "failed" ? result.detail : "", /still missing 1 cooked_beef: \[HUNT_TARGET_NOT_LOADED\]/u);
  assert.deepEqual(smeltCalls(runtime).map(({ count }) => count), [4]);
  const tools = runtime.submitted.map(({ tool }) => tool);
  assert.ok(tools.indexOf("smelt_item") < tools.indexOf("collect_mob_drop"), tools.join(", "));
});

for (const { why, beef, bill, calls } of [
  { why: "fewer are carried than asked: smelted before the hunt", beef: 4, bill: [["cooked_beef", 5]], calls: ["smelt_item 4", "collect_mob_drop 1", "smelt_item 1"] },
  { why: "the bill asks for the raw beef too: hunted first, one smelt", beef: 2, bill: [["beef", 2], ["cooked_beef", 3]], calls: ["collect_mob_drop 1", "smelt_item 3", "collect_mob_drop 2"] },
  { why: "more than enough is carried: only what is asked is smelted, no hunt", beef: 8, bill: [["cooked_beef", 5]], calls: ["smelt_item 5"] },
  { why: "none is carried: hunted first, one smelt", beef: 0, bill: [["cooked_beef", 5]], calls: ["collect_mob_drop 5", "smelt_item 5"] },
] satisfies { why: string; beef: number; bill: [string, number][]; calls: string[] }[]) {
  test(`raw food and ${why}`, async () => {
    const context = carriedRawFoodContext(beef);
    const result = await fetchFood(context, ...bill);
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(counted(context.runtime), calls);
  });
}

test("a cow hunt refused part way: the beef it brought is cooked, then the fetch ends with the refusal", async () => {
  const context = carriedRawFoodContext(0);
  const { runtime } = context;
  runtime.failNext.collect_mob_drop = { error: NO_COW, effect: () => { runtime.addItem("beef", 3); } };
  const result = await fetchFood(context, ["cooked_beef", 5]);
  assert.deepEqual(counted(runtime), ["collect_mob_drop 5", "smelt_item 3"]);
  assert.match(result.status === "failed" ? result.detail : "", /still missing 2 cooked_beef: \[HUNT_TARGET_NOT_LOADED\]/u);
});

test("an input that is no food is fetched in full before one smelt", async () => {
  const runtime = smeltRuntime([{ name: "sand", count: 2 }, { name: "coal", count: 2 }, { name: "furnace", count: 1 }]);
  runtime.world.set("2,64,0", "sand");
  const result = await fetchFood({ ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) }, ["glass", 3]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(counted(runtime), ["collect_block 1", "smelt_item 3"]);
});

test("a kept input refused a second time is not kept again", async () => {
  const runtime = exhaustedSourceRuntime({ name: "sand", count: 2 });
  const knowledge = newKnowledge();
  const wanted = [{ item: "glass", count: 3 }];
  const { inventory } = await runtime.status();
  const plan = await planRound(runtime, wanted, inventory, knowledge);
  assert.ok(typeof plan !== "string");
  const step = { status: "failed", detail: "[NO_TARGET_IN_RANGE] none usable", unavailable: "sand", sourceExhausted: "sand" } as const;
  const context = { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
  const outcome = { context, step, plan, state: { wanted, usedOwn: [], actions: [] }, bill: wanted, keep: [], missing: wanted, knowledge, lossesBefore: 0, replacementStep: undefined };
  assert.equal(keepInputRefusal(outcome, inventory), true);
  assert.equal(keepInputRefusal(outcome, inventory), false);
});

/** A gather that ends on ground thirty blocks from the step's start, as a successful collect can. */
function gatherAwayFromHome(runtime: FakeRuntime): void {
  runtime.walkOnNavigate = true;
  runtime.succeedEffects.collect_block = () => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
  };
}

/** The fuel table the brain gets from the runtime: `view_smelting_recipes`' `fuels` (`fuelsOf`), as `runtime-client.ts` reads it. */
const RUNTIME_FUELS_1_21_4: Readonly<Record<string, number>> = Object.fromEntries(fuelsOf(Object.keys(minecraftData("1.21.4").itemsByName), "1.21.4").map(({ item, itemsSmelted }) => [item, itemsSmelted]));

/** Run 14 review N13: the boat of a wood is found from the recipe data, not by cutting the wood's name at its last word. */
const BOAT_ASKS = async (wood: string, tags: Record<string, readonly string[]>) => {
  const runtime = new FakeRuntime();
  runtime.recipes = { oak_boat: { makes: 1, needs: [{ item: "oak_planks", count: 5 }] }, birch_boat: { makes: 1, needs: [{ item: "birch_planks", count: 5 }] } };
  runtime.blockTags = { ...runtime.blockTags, oak_log: ["logs", "oak_logs"], birch_log: ["logs", "birch_logs"], spruce_log: ["logs", "spruce_logs"], ...tags };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
  runtime.seen = { oak_log: { dimension: "overworld", x: 700, z: 8 } };
  runtime.water = Object.fromEntries(Array.from({ length: 40 }, (_unused, index) => [`${index + 1},0`, 1]));
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: wood, count: 5 }] };
  const asked: string[] = [];
  const lookup = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = async (items, prefer) => {
    asked.push(...items.map((entry) => entry.item));
    return lookup(items, prefer);
  };
  const result = await runStep({ skill: "collect_block", block: "oak_log", count: 3 }, contextFor(runtime));
  return { asked, detail: result.status === "failed" ? result.detail : "" };
};

/** A pickaxe breaking after `stone` blocks; `then` is what the next collect does (another loss, or nothing: it succeeds). */
function pickaxeLost(runtime: FakeRuntime, stone: number, then?: () => void) {
  return {
    error: `[TOOL_TIER_LOST] wooden_pickaxe was lost; no pickaxe remains. Broke ${stone} matching blocks.`,
    result: { collected: { requested: 16, gained: stone, gainedByItem: { cobblestone: stone }, blocksBroken: stone, brokenAt: [], toolLost: { item: "wooden_pickaxe", class: "pickaxe" } } },
    effect: () => {
      runtime.addItem("cobblestone", stone);
      runtime.addItem("wooden_pickaxe", -1);
      then?.();
    },
  };
}

test("a carried crafting table with no dry cell around is set down on the nearest land she has seen", async () => {
  // Live 2026-10-07: at the water's edge, "crafting_table: no_cell", and the boat she needed was never crafted.
  for (const wetStart of [false, true]) {
    const runtime = new FakeRuntime();
    runtime.recipes = HOUSE_RECIPES;
    runtime.simulateInventory = true;
    runtime.walkOnNavigate = true;
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 4 }, { name: "crafting_table", count: 1 }] };
    runtime.water = { "0,0": 1, "2,0": 0 };
    if (wetStart) runtime.waterCells.add("0,64,0");
    runtime.failNext.craft_item = { error: "[WORKSTATION_PLACEMENT_FAILED] crafting_table: no_cell (no dry, clear cell with something solid to set it on within reach: in water, a tunnel or a crowded spot); move to open dry ground first." };
    const result = await runStep({ skill: "get_items", items: [{ item: "oak_door", count: 3 }] }, contextFor(runtime));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input.x]).filter(([tool]) => tool !== "collect_block"), [
      ["craft_item", undefined], ["navigate", 40], ["craft_item", undefined], ...(wetStart ? [] : [["navigate", 0]]),
    ]);
  }
});

test("home in water, bot on dry land: crafts where she stands and does not walk back; dry and unknown homes still are walked to", async () => {
  for (const home of ["feet", "floor", "dry", "snow", "stone_slab", "farmland", "unloaded-unknown", "unloaded-wet", "read-error"] as const) {
    const runtime = new FakeRuntime();
    runtime.recipes = HOUSE_RECIPES;
    runtime.simulateInventory = true;
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }] };
    gatherAwayFromHome(runtime);
    if (home === "feet") runtime.waterCells.add("0,64,0");
    if (home === "floor") runtime.waterCells.add("0,63,0");
    if (["snow", "stone_slab", "farmland"].includes(home)) runtime.world.set("0,63,0", home);
    if (home.startsWith("unloaded")) runtime.unloadedCells.add("0,64,0");
    if (home === "unloaded-wet") runtime.water = { "0,0": 0.9 };
    if (home === "read-error") runtime.cellsAt = async () => { throw new Error("view_blocks unavailable"); };
    const result = await runStep({ skill: "get_items", items: [{ item: "oak_door", count: 3 }] }, contextFor(runtime));
    assert.equal(result.status, "done", `${home}: ${JSON.stringify(result)}`);
    const wet = home === "feet" || home === "floor" || home === "unloaded-wet";
    assert.equal(runtime.submitted.some((call) => call.tool === "navigate" && call.input.x === 0), !wet, home);
    assert.ok(runtime.submitted.some((call) => call.tool === "craft_item"), home);
    assert.equal(runtime.snapshot.position.x, wet ? 30 : 0, home);
    if (wet) assert.match("detail" in result ? result.detail : "", /stayed on dry land: where the fetch started is in water/u);
  }
});

test("home wet and bot wet: the no_cell net walks to the nearest land", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }] };
  gatherAwayFromHome(runtime);
  runtime.waterCells = new Set(["0,64,0", "30,64,0"]);
  runtime.water = { "0,0": 1, "2,0": 0 };
  runtime.failNext.craft_item = { error: "[WORKSTATION_PLACEMENT_FAILED] crafting_table: no_cell" };
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "oak_door", count: 3 }] }, contextFor(runtime))).status, "done");
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input.x), [0, 40]);
});

test("smelting uses dry ground away from a wet home, including the next round and the next fetch", async () => {
  const runtime = smeltRuntime([{ name: "oak_planks", count: 2 }, { name: "sand", count: 3 }, { name: "furnace", count: 1 }, { name: "crafting_table", count: 1 }]);
  gatherAwayFromHome(runtime);
  runtime.waterCells.add("0,64,0");
  const result = await runStep({ skill: "get_items", items: [{ item: "glass", count: 3 }, { item: "oak_planks", count: 2 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(runtime.submitted.filter((call) => call.tool === "craft_item").length >= 2, "the spent fuel planks are crafted again in the next round");
  assert.ok(runtime.submitted.some((call) => call.tool === "smelt_item"));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate"), []);
  assert.equal(runtime.snapshot.position.x, 30);
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "oak_door", count: 3 }] }, contextFor(runtime))).status, "done");
  assert.equal(runtime.snapshot.position.x, 30);
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate"), []);
});

test("smeltAtHome does not return to water after gathering its input on dry ground", async () => {
  const runtime = smeltRuntime([{ name: "coal", count: 1 }, { name: "furnace", count: 1 }]);
  gatherAwayFromHome(runtime);
  runtime.waterCells.add("0,64,0");
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "glass", count: 3 }] }, contextFor(runtime))).status, "done");
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["collect_block", "smelt_item"]);
  assert.equal(runtime.snapshot.position.x, 30);
});

test("a cancel or death during the wet-site reads stops the fetch instead of reporting carried items", async () => {
  for (const abortAt of [1, 2]) {
    const runtime = new FakeRuntime();
    const controller = new AbortController();
    runtime.simulateInventory = true;
    runtime.succeedEffects.collect_block = () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } }; };
    runtime.waterCells.add("0,64,0");
    const cellsAt = runtime.cellsAt.bind(runtime);
    let reads = 0;
    runtime.cellsAt = async (positions) => {
      if (++reads === abortAt) {
        controller.abort();
        if (abortAt === 2) runtime.snapshot = { ...runtime.snapshot, inventory: [] };
      }
      return cellsAt(positions);
    };
    const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime, { signal: controller.signal }));
    assert.equal(result.status, "stopped", JSON.stringify(result));
  }
});

test("get_items fetches items like a player: logs, a table to carry, a wooden pickaxe for stone, then the crafts", async () => {
  const runtime = smeltRuntime();
  const items = SMALL_MEDIEVAL.map(({ name, count }) => ({ item: name, count }));
  const result = await runStep({ skill: "get_items", items }, contextFor(runtime));
  assert.equal(result.status, "done");
  // Glass panes for the windows: sand with the rest, the furnace crafted with the house blocks, glass smelted with
  // planks, then the panes and the planks the fuel used up.
  assert.deepEqual([...new Set(runtime.submitted.map(describeCall))], [
    "collect oak_log",
    "collect sand",
    "collect spruce_log",
    "craft crafting_table",
    "craft wooden_pickaxe at table",
    "collect stone",
    "craft spruce_stairs+oak_planks+spruce_slab+oak_door+furnace at table",
    "smelt_item",
    "craft oak_planks+glass_pane at table",
  ]);
  assert.ok(runtime.submitted.filter((call) => call.tool === "collect_block").every((call) => Number(call.input.count) <= 32));
  const calls = runtime.submitted.map((call) => call.tool === "smelt_item" ? `smelt ${String(call.input.item_name)}` : describeCall(call));
  assert.ok(calls.indexOf("collect sand") >= 0, calls.join(" | "));
  assert.ok(calls.indexOf("craft wooden_pickaxe at table") < calls.indexOf("collect stone"), calls.join(" | "));
  assert.ok(calls.findIndex((call) => call.startsWith("craft") && call.includes("furnace")) < calls.indexOf("smelt sand"), calls.join(" | "));
  assert.ok(calls.indexOf("smelt sand") < calls.findIndex((call) => call.includes("glass_pane")), calls.join(" | "));
  assert.deepEqual(smeltCalls(runtime), [{ item_name: "sand", count: 6, fuel_item_name: "oak_planks", temporary_workstation: true }]);
  assert.ok(runtime.snapshot.inventory.some((stack) => stack.name === "glass_pane" && stack.count >= 3));
});

test("a pickaxe that breaks while digging is a setback, not a failure: another one is crafted and digging goes on", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }, { name: "wooden_pickaxe", count: 1 }] };
  runtime.failNext.collect_block = {
    error: "[TOOL_TIER_LOST] wooden_pickaxe was lost; no pickaxe remains. Broke 15 matching blocks; inventory gained 15/16 requested items.",
    effect: () => {
      runtime.addItem("cobblestone", 15);
      runtime.addItem("wooden_pickaxe", -1);
    },
  };
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 16 }] }, contextFor(runtime));
  assert.equal(result.status, "done");
  // The logs the new pickaxe used are hers to use: nothing is chopped to replace them (live 2026-10-04: Tom).
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "craft wooden_pickaxe at table", "collect stone"]);
});

test("a shovel that breaks mid-fetch is made again for the dirt still to dig, though dirt drops by hand", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = SHOVEL_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }] };
  runtime.failNext.collect_block = shovelLost(runtime, 6);
  const result = await runStep({ skill: "get_items", items: [{ item: "dirt", count: 16 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect dirt", "craft wooden_shovel at table", "collect dirt"]);
  // The setback is told, with the tool that broke.
  assert.match(result.status === "done" ? result.detail : "", /setback \(\[TOOL_TIER_LOST\] wooden_shovel was lost/u);
});

test("a failed replacement shovel craft is returned as-is, without another hand collect", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = SHOVEL_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }] };
  // The replacement cannot be made.
  runtime.failures.craft_item = "[CRAFT_FAILED] no recipe works here";
  const loss = shovelLost(runtime, 6);
  const brokenAt = Array.from({ length: 6 }, (_, index) => ({ x: index + 1, y: 64, z: 2, distanceFromStart: Number(Math.hypot(index + 1.5, 0.5, 2.5).toFixed(1)) }));
  runtime.failNext.collect_block = { ...loss, status: "partial", result: collectBlockResultSchema.parse({ status: "partial", error: loss.error, collected: {
    requested: 16, gained: 6, gainedByItem: { dirt: 6 }, blocksBroken: brokenAt.length, brokenAt, lostDrops: 0,
    toolLost: { item: "wooden_shovel", class: "shovel", remaining: null },
  } }) };
  const toolsLost = new Set<string>();
  const context = contextFor(runtime, { toolsLost });
  const result = await runStep({ skill: "get_items", items: [{ item: "dirt", count: 16 }] }, context);
  assert.deepEqual(result, { status: "failed", detail: "[CRAFT_FAILED] no recipe works here" });
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect dirt", "craft wooden_shovel at table"]);
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "dirt")?.count, 6);
  assert.equal(toolsLost.has("shovel"), true);
  assert.equal((await runStep({ skill: "equip", best: true }, context)).status, "done");
});

test("a pickaxe that breaks with stone still to dig is made again from the structured loss, even when the stop reason names nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }, { name: "wooden_pickaxe", count: 1 }] };
  runtime.failNext.collect_block = {
    error: "[SOMETHING_ODD] stopped after 15 matching blocks",
    result: { collected: { requested: 16, gained: 15, gainedByItem: { cobblestone: 15 }, blocksBroken: 15, brokenAt: [], toolLost: { item: "wooden_pickaxe", class: "pickaxe" } } },
    effect: () => {
      runtime.addItem("cobblestone", 15);
      runtime.addItem("wooden_pickaxe", -1);
    },
  };
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 16 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "craft wooden_pickaxe at table", "collect stone"]);
});

test("the harvest tool comes from game data and climbs the tiers: a wooden pickaxe for the stone of a stone one for iron ore", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }] };
  // Iron ore drops raw iron (game data): without silk touch, the ore block itself is never gathered.
  const result = await runStep({ skill: "get_items", items: [{ item: "raw_iron", count: 2 }] }, contextFor(runtime));
  assert.equal(result.status, "done", result.status === "done" ? "" : JSON.stringify(result));
  const calls = runtime.submitted.map(describeCall);
  assert.deepEqual(calls.filter((call) => call.startsWith("craft")), ["craft wooden_pickaxe at table", "craft stone_pickaxe at table"]);
  assert.ok(calls.indexOf("collect stone") > calls.indexOf("craft wooden_pickaxe at table"), calls.join(" | "));
  assert.ok(calls.indexOf("collect iron_ore") > calls.indexOf("craft stone_pickaxe at table"), calls.join(" | "));
});

test("an item asked for by a wrong name is answered by the runtime, and an ore block with what it drops", async () => {
  const runtime = new FakeRuntime();
  // Live 2026-10-07: "sticks", three steps in a row; the runtime's answer names the ids close to it.
  runtime.notItems = new Set(["sticks"]);
  const plural = await runStep({ skill: "get_items", items: [{ item: "sticks", count: 4 }] }, contextFor(runtime));
  assert.deepEqual(plural, { status: "failed", detail: "[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: sticks." });
  // Live 2026-10-07: Vex asked for iron_ore, which only silk touch gets; what it drops comes from the game data.
  runtime.notDropped = new Set([...runtime.notDropped, "iron_ore"]);
  const ore = await runStep({ skill: "get_items", items: [{ item: "iron_ore", count: 2 }] }, contextFor(runtime));
  assert.deepEqual(ore, { status: "failed", detail: "iron_ore is never got as itself: broken, it drops raw_iron; get_items raw_iron" });
});

test("seed and flint fetches send their exact drop near and far and end with it carried", async () => {
  for (const { item, block, count, chance, farther, gravel } of [
    { item: "wheat_seeds", block: "short_grass", count: 8, chance: 0.125, farther: false, gravel: 0 },
    { item: "flint", block: "gravel", count: 4, chance: 0.1, farther: false, gravel: 12 },
    { item: "flint", block: "gravel", count: 4, chance: 0.1, farther: true, gravel: 12 },
  ]) {
    const runtime = new FakeRuntime();
    runtime.dropSources = { [item]: [{ block, chance, planted: false }] };
    runtime.succeedNext.collect_block = { result: collectReceipt({ status: "succeeded", collected: {
      requested: count, gained: count, gainedByItem: { [item]: count, ...(gravel > 0 && { gravel }) },
      blocksBroken: count + gravel, brokenAt: brokenCells(count + gravel, farther ? { x: 300, y: 64, z: 8 } : runtime.snapshot.position),
    } }), effect: () => { runtime.addItem(item, count); if (gravel > 0) runtime.addItem("gravel", gravel); } };
    if (farther) {
      runtime.seen = { [block]: { dimension: "overworld", x: 300, z: 8 } };
      runtime.failNext.collect_block = { error: `[NO_TARGET_IN_RANGE] No ${block} nearby.` };
    }
    const progress: string[] = [];
    const result = await runStep({ skill: "get_items", items: [{ item, count }] }, contextFor(runtime, { progress: (text) => progress.push(text) }));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(runtime.submitted.filter(({ tool }) => tool === "collect_block").map(({ input }) => input),
      Array.from({ length: farther ? 2 : 1 }, () => ({ block_name: block, drop: item, count, max_distance: 64, allow_same_need: false })));
    assert.ok(progress.some((text) => text.includes(`gathering ${count} ${item} from ${block}`)));
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === item)?.count, count);
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "gravel")?.count ?? 0, gravel);
  }
});

test("abort after a partial flint gain stops; the next get_items fetches only the missing flint", async () => {
  const runtime = new FakeRuntime();
  runtime.dropSources = { flint: [{ block: "gravel", chance: 0.1, planted: false }] };
  const controller = new AbortController();
  const error = "[COLLECTION_INCOMPLETE] Stopped after two flint.";
  runtime.failNext.collect_block = { status: "partial", error, result: collectReceipt({ status: "partial", error, collected: {
    requested: 4, gained: 2, gainedByItem: { flint: 2, gravel: 6 }, blocksBroken: 8, brokenAt: brokenCells(8),
  } }), effect: () => { runtime.addItem("flint", 2); runtime.addItem("gravel", 6); controller.abort(); } };
  assert.deepEqual(await runStep({ skill: "get_items", items: [{ item: "flint", count: 4 }] }, contextFor(runtime, { signal: controller.signal })), { status: "stopped" });
  runtime.succeedNext.collect_block = { result: collectReceipt({ status: "succeeded", collected: {
    requested: 2, gained: 2, gainedByItem: { flint: 2 }, blocksBroken: 2, brokenAt: brokenCells(2),
  } }), effect: () => { runtime.addItem("flint", 2); } };
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "flint", count: 2 }] }, contextFor(runtime))).status, "done");
  assert.deepEqual(runtime.submitted.filter(({ tool }) => tool === "collect_block").map(({ input }) => [input.drop, input.count]), [["flint", 4], ["flint", 2]]);
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "flint")?.count, 4);
});

for (const broken of [63, 64]) test(`apple and stick from one leaves block keep separate rare counts (${broken} breaks)`, async () => {
  const runtime = new FakeRuntime();
  runtime.dropSources = {
    apple: [{ block: "oak_leaves", chance: 0.005, planted: false }],
    stick: [{ block: "oak_leaves", chance: 0.02, planted: false }],
  };
  const error = "[COLLECTION_INCOMPLETE] No apple gained.";
  runtime.failNext.collect_block = { status: "partial", error, result: collectReceipt({ status: "partial", error, collected: {
    requested: 1, gained: 0, gainedByItem: { stick: 1 }, blocksBroken: broken, brokenAt: brokenCells(broken),
  } }), effect: () => { runtime.addItem("stick", 1); } };
  runtime.succeedNext.collect_block = { result: collectReceipt({ status: "succeeded", collected: {
    requested: 1, gained: 1, gainedByItem: { apple: 1 }, blocksBroken: 1, brokenAt: brokenCells(1),
  } }), effect: () => { runtime.addItem("apple", 1); } };
  const result = await runStep({ skill: "get_items", items: [{ item: "apple", count: 1 }, { item: "stick", count: 1 }] }, contextFor(runtime));
  const calls = runtime.submitted.filter(({ tool }) => tool === "collect_block");
  if (broken === 64) {
    assert.equal(result.status, "failed");
    assert.match(result.status === "failed" ? result.detail : "", /broke 64 oak_leaves without gaining apple/u);
    assert.equal(calls.length, 1);
  } else {
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(calls.map(({ input }) => [input.drop, input.count, input.max_breaks]), [["apple", 1, 64], ["apple", 1, 1]]);
  }
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "stick")?.count, 1);
});

test("among equally likely sources, the nearest open hit is broken before a drowned one", async () => {
  for (const drowned of [false, true]) {
    const runtime = new FakeRuntime();
    runtime.simulateInventory = true;
    runtime.world.set("2,64,0", "fern");
    runtime.world.set("30,64,0", "short_grass");
    runtime.world.set("50,64,0", "fern");
    if (drowned) runtime.situations = { "2,64,0": "under_water" };
    await runStep({ skill: "get_items", items: [{ item: "wheat_seeds", count: 2 }] }, contextFor(runtime));
    assert.deepEqual(runtime.submitted.map((call) => call.input.block_name), [drowned ? "short_grass" : "fern"]);
  }
});

test("the iron for a bucket is mined as iron ore (raw iron is its drop), then smelted and crafted", async () => {
  const runtime = smeltRuntime([{ name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }, { name: "stone_pickaxe", count: 1 }, { name: "furnace", count: 1 }, { name: "coal", count: 4 }]);
  runtime.recipes = { ...GLASS_RECIPES, bucket: { makes: 1, needs: [{ item: "iron_ingot", count: 3 }] } };
  const result = await runStep({ skill: "get_items", items: [{ item: "bucket", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  const calls = runtime.submitted.map(describeCall);
  assert.ok(calls.includes("collect iron_ore"), calls.join(" | "));
  assert.ok(!calls.includes("collect raw_iron"), calls.join(" | "));
});

test("an item that only grows as a crop is not gathered from someone's farm: get_items says to farm it", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.dropSources = { ...runtime.dropSources, wheat: [{ block: "wheat", chance: 1, planted: true }] };
  const result = await runStep({ skill: "get_items", items: [{ item: "wheat", count: 3 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /wheat grows as a crop: farm it/u);
  assert.deepEqual(runtime.submitted, []);
});

test("what get_items fetches is not scaffolding meanwhile; the scaffold list is put back after", async () => {
  // Live 2026-10-04: walking out of a cave, Tom's routes used 16 of the 36 cobblestone fetched for his house.
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  const result = await runStep({ skill: "get_items", items: [{ item: "dirt", count: 4 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.scaffoldSettings, [["cobblestone"], ["dirt", "cobblestone"]]);
});

test("what get_items carries is not struck off the scaffold list: only the bill and the crafted keep are", async () => {
  // Review B7: every carried scaffold block (dirt, cobblestone) came off the list for the whole fetch.
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 20 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_planks", count: 4 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.scaffoldSettings, []);
});

test("an item no block drops, and nothing crafts or smelts, ends get_items saying so", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const result = await runStep({ skill: "get_items", items: [{ item: "glass_pane", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /no block or mob drops glass_pane, and it is not crafted or smelted/u);
  assert.deepEqual(runtime.submitted, []);
});

test("a water bucket is a carried bucket filled at water", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bucket", count: 1 }] };
  const result = await runStep({ skill: "get_items", items: [{ item: "water_bucket", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [["use_bucket", { action: "fill", liquid: "water" }]]);
  assert.ok(runtime.snapshot.inventory.some((stack) => stack.name === "water_bucket"));
});

test("a full bucket is filled only with a liquid the use_bucket contract lists: others get the generic refusal", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bucket", count: 1 }] };
  runtime.notDropped = new Set(["milk_bucket", "lava_bucket"]);
  const milk = await runStep({ skill: "get_items", items: [{ item: "milk_bucket", count: 1 }] }, contextFor(runtime));
  assert.equal(milk.status, "failed");
  assert.ok(!runtime.submitted.some((call) => call.tool === "use_bucket"), "no fill for milk");
  // The liquids come from the contract: with only water listed, a lava bucket is no fill either.
  runtime.toolEnums = { "use_bucket.liquid": ["water"] };
  const lava = await runStep({ skill: "get_items", items: [{ item: "lava_bucket", count: 1 }] }, contextFor(runtime));
  assert.equal(lava.status, "failed");
  assert.ok(!runtime.submitted.some((call) => call.tool === "use_bucket"), "no fill for a liquid the contract does not list");
  runtime.toolEnums = { "use_bucket.liquid": ["water", "lava"] };
  const listed = await runStep({ skill: "get_items", items: [{ item: "lava_bucket", count: 1 }] }, contextFor(runtime));
  assert.equal(listed.status, "done", JSON.stringify(listed));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "use_bucket").map((call) => call.input), [{ action: "fill", liquid: "lava" }]);
});

test("get_items of a water bucket with no bucket carried makes the bucket first, then fills it", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }, { name: "iron_ingot", count: 3 }] };
  runtime.recipes = { bucket: { makes: 1, needs: [{ item: "iron_ingot", count: 3 }] } };
  const result = await runStep({ skill: "get_items", items: [{ item: "water_bucket", count: 1 }] }, contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "got 1 water_bucket, now carrying 1 water_bucket (crafted 1 bucket, filled a bucket with water)" });
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [
    ["craft_item", { items: [{ item_name: "bucket", count: 1 }], temporary_workstation: true }],
    ["use_bucket", { action: "fill", liquid: "water" }],
  ]);
});

test("a fill that finds no water ends get_items with the runtime's words", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bucket", count: 1 }] };
  runtime.failures.use_bucket = "[BUCKET_NO_SOURCE] No water source in any loaded column.";
  const result = await runStep({ skill: "get_items", items: [{ item: "water_bucket", count: 1 }] }, contextFor(runtime));
  assert.match(result.status === "failed" ? result.detail : "", /BUCKET_NO_SOURCE/u);
});

test("the boat named across water is the one her carried wood makes, oak_boat when it says nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { birch_boat: { makes: 1, needs: [{ item: "birch_planks", count: 5 }] }, oak_boat: { makes: 1, needs: [{ item: "oak_planks", count: 5 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
  runtime.seen = { oak_log: { dimension: "overworld", x: 700, z: 8 } };
  runtime.water = Object.fromEntries(Array.from({ length: 40 }, (_unused, index) => [`${index + 1},0`, 1]));
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "birch_planks", count: 5 }] };
  const birch = await runStep({ skill: "collect_block", block: "oak_log", count: 3 }, contextFor(runtime));
  assert.match(birch.status === "failed" ? birch.detail : "", /take a boat \(get_items birch_boat\) and go_to 700 8/u);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "birch_planks", count: 2 }] };
  const short = await runStep({ skill: "collect_block", block: "oak_log", count: 3 }, contextFor(runtime));
  assert.match(short.status === "failed" ? short.detail : "", /get_items birch_boat\)/u, "a recipe the wood has, short of planks");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 2 }] };
  const none = await runStep({ skill: "collect_block", block: "oak_log", count: 3 }, contextFor(runtime));
  assert.match(none.status === "failed" ? none.detail : "", /get_items oak_boat\)/u);
});

test("get_items hunts what an animal gives instead of crafting it the long way: wool from sheep, not from string", async () => {
  // Live 2026-10-04: a first bed planned "12 string"; Tom walked 200-300 blocks three ways and never hunted sheep.
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { white_wool: { makes: 1, needs: [{ item: "string", count: 4 }] }, arrow: { makes: 4, needs: [{ item: "flint", count: 1 }] } };
  runtime.mobDrops = {
    white_wool: [{ mob: "sheep", chance: 1, hostile: false, loaded: 1 }],
    beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }],
    arrow: [{ mob: "skeleton", chance: 1, hostile: true }],
  };
  const wool = await runStep({ skill: "get_items", items: [{ item: "white_wool", count: 3 }, { item: "beef", count: 2 }] }, contextFor(runtime));
  assert.equal(wool.status, "done", JSON.stringify(wool));
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input.mob_name, call.input.drop_name, call.input.count]), [
    ["collect_mob_drop", "sheep", "white_wool", 3],
    ["collect_mob_drop", "cow", "beef", 2],
  ]);
  // A fight is no source when a craft will do: arrows are crafted, not taken from skeletons.
  await runStep({ skill: "get_items", items: [{ item: "arrow", count: 4 }] }, contextFor(runtime));
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_mob_drop" && call.input.mob_name === "skeleton").length, 0);
});

test("get_items refuses a drop only hostile mobs give on a peaceful server, before walking; an animal's drop is still hunted", async () => {
  // Run 12: HUNT_TARGET_NOT_LOADED for rotten_flesh and bone, the server being peaceful (no zombie ever spawns).
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.mobDrops = {
    rotten_flesh: [{ mob: "zombie", chance: 1, hostile: true }],
    beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }],
  };
  runtime.dropSources = { rotten_flesh: [] };
  runtime.snapshot = { ...runtime.snapshot, difficulty: "peaceful" };
  const flesh = await runStep({ skill: "get_items", items: [{ item: "rotten_flesh", count: 2 }] }, contextFor(runtime));
  assert.equal(flesh.status, "failed");
  assert.match(flesh.status === "failed" ? flesh.detail : "", /no zombie spawns on this peaceful server: rotten_flesh cannot be hunted here/u);
  assert.equal(runtime.submitted.length, 0, "refused before any action");

  const beef = await runStep({ skill: "get_items", items: [{ item: "beef", count: 2 }] }, contextFor(runtime));
  assert.equal(beef.status, "done", JSON.stringify(beef));

});

test("items that cannot be found end get_items, saying why", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.failures.collect_block = "[NO_LOADED_MATCHING_TARGETS] Observed 0 loaded spruce_log blocks.";
  const result = await runStep({ skill: "get_items", items: [{ item: "spruce_planks", count: 8 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /no \w+ within 64 blocks that you may take, and you know of none farther away outside protected areas: explore for it \(toward land you have not seen\), use another material, or say so \(\[NO_LOADED_MATCHING_TARGETS\]/u);
});

test("get_items with none near she may take goes to the nearest place she saw it, however far, never into a protected area", async () => {
  // Live 2026-10-04: every oak log near Ayla was a wall of her houses, a forest 140 blocks off, and every order failed.
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.walkOnNavigate = true;
  runtime.simulateInventory = true;
  runtime.failNext.collect_block = { error: "[NO_REACHABLE_MATCHING_TARGETS] Every loaded oak_log block was found but none could be reached. Last routing stop: 48 loaded matching block(s) cannot be mined: inside protected region #4 'small medieval house' (owner Ayla) (×48)" };
  runtime.seen = { oak_log: { dimension: "overworld", x: 150, z: 8 } };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(runtime));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.slice(0, 3).map((call) => [call.tool, call.input.x ?? call.input.block_name]), [["collect_block", "oak_log"], ["navigate", 150], ["collect_block", "oak_log"]]);

  const far = new FakeRuntime();
  far.recipes = HOUSE_RECIPES;
  far.walkOnNavigate = true;
  far.simulateInventory = true;
  far.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either." };
  far.seen = { oak_log: { dimension: "overworld", x: 900, z: 0 } };
  const walked = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(far));
  assert.equal(walked.status, "done", JSON.stringify(walked));
  assert.deepEqual(far.submitted.slice(0, 3).map((call) => [call.tool, call.input.x ?? call.input.block_name]), [["collect_block", "oak_log"], ["navigate", 900], ["collect_block", "oak_log"]]);

  // Owner, 2026-10-07: gathering is mining, and a protected area's blocks are its walls: such a place is never a trip.
  const guarded = new FakeRuntime();
  guarded.recipes = HOUSE_RECIPES;
  guarded.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either." };
  guarded.seen = { oak_log: { dimension: "overworld", x: 150, z: 8 } };
  guarded.areas = [{ regionId: 4, owner: "self", label: "small medieval house", min: { x: 145, y: 60, z: 4 }, max: { x: 151, y: 70, z: 10 } }];
  const told = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(guarded));
  assert.match(told.status === "failed" ? told.detail : "", /^no oak_log within 64 blocks that you may take, and you know of none farther away outside protected areas: explore for it/u);
  assert.deepEqual(guarded.submitted.filter((call) => call.tool === "navigate"), []);
});

test("a far place in a chunk mostly water is not walked to by the fetch, but is named and not forgotten", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_boat", count: 1 }] };
  runtime.simulateInventory = true;
  runtime.seen = { oak_log: { dimension: "overworld", x: 700, z: 8 } };
  runtime.water = { "43,0": 0.9 };
  runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] none near" };
  const wet = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime));
  assert.equal(wet.status, "failed");
  assert.match("detail" in wet ? wet.detail : "", /mostly water \(1 place, nearest around 700 8\)/u);
  assert.match("detail" in wet ? wet.detail : "", /it may lie under water, and get_items does not go there/u);
  assert.doesNotMatch("detail" in wet ? wet.detail : "", /go_to/u);
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate"), []);
  runtime.water = { "43,0": 0.2 };
  runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] none near" };
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime))).status, "done");
  assert.ok(runtime.submitted.some((call) => call.tool === "navigate" && call.input.x === 700));
});

test("a shore and a chunk exactly half water are still walked to", async () => {
  for (const share of [0.4, 0.5]) {
    const runtime = new FakeRuntime();
    runtime.simulateInventory = true;
    runtime.seen = { oak_log: { dimension: "overworld", x: 700, z: 8 } };
    runtime.water = { "43,0": share };
    runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] none near" };
    assert.equal((await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime))).status, "done");
    assert.ok(runtime.submitted.some((call) => call.tool === "navigate" && call.input.x === 700), String(share));
  }
});

test("a swamp far place is named with its water when collect_block leaves the trip to the model", async () => {
  const runtime = new FakeRuntime();
  runtime.seen = { oak_log: { dimension: "overworld", x: 700, z: 8 } };
  runtime.water = { "1,0": 0, "43,0": 0.9 };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] none near";
  const result = await runStep({ skill: "collect_block", block: "oak_log", count: 1 }, contextFor(runtime));
  assert.match("detail" in result ? result.detail : "", /mostly water \(1 place, nearest around 700 8\)/u);
  assert.doesNotMatch("detail" in result ? result.detail : "", /go_to/u);
});

test("a fetch tells where it is travelling to before the walk and that it arrived after it", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.simulateInventory = true;
  runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either." };
  runtime.seen = { oak_log: { dimension: "overworld", x: 900, z: 0 } };
  const headings: ({ x: number; z: number } | null)[] = [];
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(runtime, { heading: (target) => headings.push(target) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(headings, [{ x: 900, z: 0 }, null]);
});

test("a fetch stays within 64 blocks and, finding nothing, says where she last saw some and which way", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No dark_oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
  runtime.seen = { dark_oak_log: { dimension: "overworld", x: 700, z: 8 } };
  const result = await runStep({ skill: "collect_block", block: "dark_oak_log", count: 3 }, contextFor(runtime));
  assert.equal(runtime.submitted[0]?.input.max_distance, 64);
  assert.match(result.status === "failed" ? result.detail : "", /^no dark_oak_log within 64 blocks; you saw some 700 blocks east, around 700 8: go_to 700 8 yourself if it is worth the trip/u);
  // Across the sea she knows: a trip by boat, with one carried or to get first.
  runtime.water = Object.fromEntries(Array.from({ length: 40 }, (_unused, index) => [`${index + 1},0`, 1]));
  const across = await runStep({ skill: "collect_block", block: "dark_oak_log", count: 3 }, contextFor(runtime));
  assert.match(across.status === "failed" ? across.detail : "", /you saw some 700 blocks east, across the water, around 700 8: take a boat \(get_items oak_boat\) and go_to 700 8/u);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_boat", count: 1 }] };
  const boat = await runStep({ skill: "collect_block", block: "dark_oak_log", count: 3 }, contextFor(runtime));
  assert.match(boat.status === "failed" ? boat.detail : "", /go_to 700 8 crosses by boat \(you carry one\)/u);
  // The boat is whatever carried item has the boat family, a raft or a modded skiff too; a name alone is no boat.
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "mythril_skiff", count: 1, families: ["boat"] }] };
  const skiff = await runStep({ skill: "collect_block", block: "dark_oak_log", count: 3 }, contextFor(runtime));
  assert.match(skiff.status === "failed" ? skiff.detail : "", /go_to 700 8 crosses by boat \(you carry one\)/u);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "paper_boat", count: 1, families: [] }] };
  const paper = await runStep({ skill: "collect_block", block: "dark_oak_log", count: 3 }, contextFor(runtime));
  assert.match(paper.status === "failed" ? paper.detail : "", /take a boat \(get_items oak_boat\) and go_to 700 8/u);
  runtime.water = {};
  runtime.seen = { dark_oak_log: { dimension: "the_nether", x: 40, z: -8 } };
  const nether = await runStep({ skill: "collect_block", block: "dark_oak_log", count: 3 }, contextFor(runtime));
  assert.match(nether.status === "failed" ? nether.detail : "", /you saw some in the nether around 40 -8/u);
  // Live 2026-10-03: a record inside the range just searched is stale (logs cut long ago); it is not offered as a trip.
  runtime.seen = { dark_oak_log: { dimension: "overworld", x: -4, z: 5 } };
  const stale = await runStep({ skill: "collect_block", block: "dark_oak_log", count: 3 }, contextFor(runtime));
  assert.match(stale.status === "failed" ? stale.detail : "", /^no dark_oak_log within 64 blocks, and you know of none farther away/u);
});

/**
 * Live 2026-10-03: the pickaxe Vex crafted used one of the 12 dark oak logs he carried, and get_items walked 700 blocks
 * to replace that one log; live 2026-10-04: Tom's 24 logs, gathered for his house, were "replaced" 24 rounds in a row.
 * Raw materials she carries are what crafting uses: nothing is fetched to replace them.
 */
test("the raw materials she carries are used by the crafts, never fetched again to replace them", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, crafting_table: { makes: 1, needs: [{ item: "oak_log", count: 1 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 12 }] };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
  const result = await runStep({ skill: "get_items", items: [{ item: "crafting_table", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "collect_block"), []);
});

test("carried coal burns before planks, and carried red sand is smelted before any sand is dug", async () => {
  const runtime = smeltRuntime([{ name: "red_sand", count: 8 }, { name: "coal", count: 2 }, { name: "oak_planks", count: 20 }, { name: "furnace", count: 1 }]);
  const result = await runStep({ skill: "get_items", items: [{ item: "glass", count: 8 }] }, contextFor(runtime));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["smelt_item"]);
  assert.deepEqual(smeltCalls(runtime), [{ item_name: "red_sand", count: 8, fuel_item_name: "coal", temporary_workstation: true }]);
});

test("carried lava buckets and boats are kept while ordinary fuel burns, from the runtime's real fuel list", async () => {
  for (const { kept, keptCount, fuel, fuelCount, count } of [
    { kept: "lava_bucket", keptCount: 1, fuel: "coal", fuelCount: 1, count: 8 },
    { kept: "oak_boat", keptCount: 2, fuel: "oak_planks", fuelCount: 2, count: 3 },
  ]) {
    const runtime = smeltRuntime([{ name: "sand", count }, { name: kept, count: keptCount }, { name: fuel, count: fuelCount }, { name: "furnace", count: 1 }]);
    runtime.fuels = RUNTIME_FUELS_1_21_4;
    const result = await runStep({ skill: "get_items", items: [{ item: "glass", count }] }, contextFor(runtime));
    assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
    assert.deepEqual(smeltCalls(runtime), [{ item_name: "sand", count, fuel_item_name: fuel, temporary_workstation: true }]);
    assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === kept)?.count ?? 0, keptCount);
  }
});

test("with only a lava bucket to burn, planks are made from the carried log", async () => {
  const runtime = smeltRuntime([{ name: "sand", count: 3 }, { name: "lava_bucket", count: 1 }, { name: "oak_log", count: 1 }, { name: "crafting_table", count: 1 }, { name: "furnace", count: 1 }]);
  runtime.fuels = RUNTIME_FUELS_1_21_4;
  const result = await runStep({ skill: "get_items", items: [{ item: "glass", count: 3 }] }, contextFor(runtime));
  assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
  assert.deepEqual(smeltCalls(runtime), [{ item_name: "sand", count: 3, fuel_item_name: "oak_planks", temporary_workstation: true }]);
  const carried = (item: string) => runtime.snapshot.inventory.find((stack) => stack.name === item)?.count ?? 0;
  assert.equal(carried("lava_bucket"), 1);
  assert.equal(carried("glass"), 3);
});

test("planks asked for and burnt as fuel are made again", async () => {
  const runtime = smeltRuntime([{ name: "sand", count: 3 }, { name: "oak_planks", count: 2 }, { name: "furnace", count: 1 }, { name: "crafting_table", count: 1 }]);
  const result = await runStep({ skill: "get_items", items: [{ item: "glass", count: 3 }, { item: "oak_planks", count: 2 }] }, contextFor(runtime));
  assert.equal(result.status, "done");
  const carried = (item: string) => runtime.snapshot.inventory.find((stack) => stack.name === item)?.count ?? 0;
  assert.equal(carried("glass"), 3);
  assert.ok(carried("oak_planks") >= 4, `planks: ${carried("oak_planks")}`);
});

test("iron ingots come from the carried raw iron; coal is mined, never smelted from its ore", async () => {
  const runtime = smeltRuntime([{ name: "raw_iron", count: 3 }, { name: "coal", count: 1 }, { name: "furnace", count: 1 }]);
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "iron_ingot", count: 3 }] }, contextFor(runtime))).status, "done");
  assert.deepEqual(smeltCalls(runtime), [{ item_name: "raw_iron", count: 3, fuel_item_name: "coal", temporary_workstation: true }]);

  const miner = smeltRuntime([{ name: "wooden_pickaxe", count: 1 }]);
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "coal", count: 2 }] }, contextFor(miner))).status, "done");
  assert.deepEqual(miner.submitted.map(describeCall), ["collect coal"]);
});

test("an item whose only recipe cannot be planned (coal from a coal block) is mined or smelted instead", async () => {
  const miner = smeltRuntime([{ name: "wooden_pickaxe", count: 1 }, { name: "raw_iron", count: 2 }, { name: "furnace", count: 1 }]);
  miner.unplannable = ["coal", "iron_ingot"];
  const result = await runStep({ skill: "get_items", items: [{ item: "coal", count: 1 }, { item: "iron_ingot", count: 2 }] }, contextFor(miner));
  assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
  assert.deepEqual(miner.submitted.map((call) => call.tool === "smelt_item" ? `smelt ${String(call.input.item_name)} with ${String(call.input.fuel_item_name)}` : describeCall(call)), ["collect coal", "smelt raw_iron with coal"]);
});

test("a furnace item whose input cannot be gathered ends get_items with the runtime's reason", async () => {
  const runtime = smeltRuntime([{ name: "coal", count: 1 }, { name: "furnace", count: 1 }]);
  runtime.failures.collect_block = "[UNKNOWN_BLOCK] Minecraft has no block named beef.";
  const result = await runStep({ skill: "get_items", items: [{ item: "cooked_beef", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /beef/u);
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect beef"]);
});

test("a fetch that got its items is done when only the walk back failed (live 2026-10-10 run 10: counted as failed, the explore loop followed)", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    const settled = await submit(tool, input, ...rest);
    if (tool === "collect_block") runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 64, z: 0.5 } };
    return settled;
  };
  runtime.failures.navigate = "[NAVIGATION_DEEP_WATER] Deep open water ahead";
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 3 }] }, contextFor(runtime));
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /^got 3 oak_log; could not walk back: \[NAVIGATION_DEEP_WATER\]/u);
});

test("get_items fetches that many more of each item", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 5 }] };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 3 }] }, contextFor(runtime));
  assert.match(result.status === "done" ? result.detail : "", /^got 3 oak_log, now carrying 8 oak_log/u);
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input.count]), [["collect_block", 3]]);
});

test("get_items keeps what it carried: planks that crafting the new items used up are made again", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 20 }] };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_fence", count: 3 }] }, contextFor(runtime));
  assert.equal(result.status, "done");
  const count = (item: string) => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
  assert.ok(count("oak_fence") >= 3);
  assert.ok(count("oak_planks") >= 20, `still carries the 20 planks (${count("oak_planks")})`);
  assert.ok(runtime.submitted.some((call) => call.tool === "collect_block" && call.input.block_name === "oak_log"), "chopped logs to make the planks again");
});

test("get_items that used her own carried planks for a craft, with no logs near to replace them, says what it used", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 20 }, { name: "oak_log", count: 2 }, { name: "crafting_table", count: 1 }] };
  // The fake planner counts only raw leaves, so the craft itself takes her planks the way the game's does (6 of the 20).
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "craft_item") runtime.addItem("oak_planks", -6);
    return submit(tool, input, ...rest);
  };
  // The logs that would make them again are out of range.
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_fence", count: 3 }] }, contextFor(runtime));
  assert.deepEqual(runtime.submitted.map(describeCall), ["craft oak_fence at table", "collect oak_log"]);
  assert.deepEqual(result, { status: "done", detail: "got 3 oak_fence, now carrying 3 oak_fence (crafted 3 oak_fence; used 6 oak_planks of what you carried (none near to replace it))" });
});

test("get_items does not fetch back the scaffold blocks spent walking home to craft", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 10 }, { name: "crafting_table", count: 1 }] };
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    // The logs are far away; the way back home pillars and bridges with carried dirt.
    if (tool === "collect_block") runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 64, z: 0 } };
    if (tool === "navigate") {
      runtime.addItem("dirt", -3);
      runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 } };
    }
    return submit(tool, input, ...rest);
  };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_planks", count: 8 }] }, contextFor(runtime));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect oak_log", "navigate", "craft oak_planks at table"]);
});

test("a crafting table close by is walked to and used; a far one is not, her own is set down instead", async () => {
  const near = new FakeRuntime();
  near.recipes = HOUSE_RECIPES;
  near.simulateInventory = true;
  near.snapshot = { ...near.snapshot, inventory: [{ name: "oak_log", count: 4 }, { name: "crafting_table", count: 1 }] };
  near.world.set("6,64,3", "crafting_table");
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "wooden_pickaxe", count: 1 }] }, contextFor(near))).status, "done");
  const nearCalls = near.submitted.filter((call) => call.tool === "navigate" || call.tool === "craft_item");
  assert.deepEqual(nearCalls.map((call) => call.tool === "navigate" ? `walk to ${call.input.x} ${call.input.z}` : describeCall(call)), ["walk to 6 3", "craft wooden_pickaxe"]);

  const far = new FakeRuntime();
  far.recipes = HOUSE_RECIPES;
  far.simulateInventory = true;
  far.snapshot = { ...far.snapshot, inventory: [{ name: "oak_log", count: 4 }, { name: "crafting_table", count: 1 }] };
  far.world.set("40,64,3", "crafting_table");
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "wooden_pickaxe", count: 1 }] }, contextFor(far))).status, "done");
  assert.deepEqual(far.submitted.filter((call) => call.tool === "craft_item").map(describeCall), ["craft wooden_pickaxe at table"]);

  // Without a table of her own, that one 40 blocks off is worth the walk (owner, 2026-10-07: 48 blocks).
  const none = new FakeRuntime();
  none.recipes = HOUSE_RECIPES;
  none.simulateInventory = true;
  none.snapshot = { ...none.snapshot, inventory: [{ name: "oak_log", count: 4 }] };
  none.world.set("40,64,3", "crafting_table");
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "wooden_pickaxe", count: 1 }] }, contextFor(none))).status, "done");
  assert.deepEqual(none.submitted.filter((call) => call.tool === "navigate" || call.tool === "craft_item").map((call) => call.tool === "navigate" ? `walk to ${call.input.x} ${call.input.z}` : describeCall(call)), ["walk to 40 3", "craft wooden_pickaxe"]);
});

test("wood recipes prefer the nearest open logs, before nearer drowned logs and without duplicate woods", async () => {
  for (const drownedOak of [false, true]) {
    const runtime = new FakeRuntime();
    runtime.recipes = HOUSE_RECIPES;
    runtime.world.set("3,64,0", "birch_log");
    runtime.world.set("5,64,0", "birch_log");
    runtime.world.set(drownedOak ? "2,60,0" : "9,64,0", "oak_log");
    if (drownedOak) runtime.situations = { "2,60,0": "under_water" };
    await runStep({ skill: "get_items", items: [{ item: "stick", count: 4 }] }, contextFor(runtime));
    assert.ok(runtime.preferences.some((prefer) => prefer.join(",") === "birch_log,oak_log"), JSON.stringify(runtime.preferences));
  }
});

test("a far place whose walk failed is not walked to again by the next round", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
  runtime.failures.navigate = "[NO_PATH] no route";
  runtime.seen = { oak_log: { dimension: "overworld", x: 300, z: 8 } };
  await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(runtime));
  await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(runtime));
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 1, "the second round does not offer the place again");
});

for (const [name, gained] of [
  ["a slow walk to a far place ends the fetch at once", 0],
  ["a slow walk after a partial gain ends the step", 1],
] as const) {
  test(name, async () => {
    const runtime = new FakeRuntime();
    const absent = "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
    runtime.failures.collect_block = absent;
    if (gained > 0) runtime.failNext.collect_block = { error: absent, effect: () => runtime.addItem("oak_log", gained) };
    const slow = "[NAVIGATION_SLOW] Got 3 blocks nearer in 120 s (1.5 blocks a minute); 297 blocks left. On the way: no navigation dig attempts recorded. Feet at 3,64,0. The leg needed 12 blocks nearer in 120 s. Try a different route or improve the tools you carry.";
    runtime.failures.navigate = slow;
    runtime.seen = { oak_log: { dimension: "overworld", x: 300, z: 8 } };
    runtime.alsoSeen = { oak_log: [{ dimension: "overworld", x: 400, z: 8 }] };

    const first = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(runtime));
    assert.ok(first.status === "failed" && first.detail.includes(slow));
    if (gained > 0) assert.match(first.detail, /carried now: 1 oak_log/u);
    assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input.x), [300]);

    await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(runtime));
    assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input.x), [300, 300], "a later step can offer the same place again");
  });
}

test("a near area all in water fetches farther and forgets the unusable near place", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.collect_block = "[TARGETS_UNDER_WATER] Every oak_log block found lies in water.";
  runtime.seen = { oak_log: { dimension: "overworld", x: 20, z: 8 } };
  runtime.alsoSeen = { oak_log: [{ dimension: "overworld", x: 300, z: 8 }] };
  await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(runtime));
  const walks = runtime.submitted.filter((call) => call.tool === "navigate");
  assert.ok(walks.some((call) => call.input.x === 300));
  assert.ok(!walks.some((call) => call.input.x === 20));
});

test("near trees none could be reached are not offered again, and a fetch failing after a partial gather says what it got", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.collect_block = "[NO_REACHABLE_MATCHING_TARGETS] Every loaded oak_log block was found but none could be reached.";
  runtime.seen = { oak_log: { dimension: "overworld", x: 20, z: 8 } };
  await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(runtime));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate"), [], "the near place is marked, so no trip to it");

  const partial = new FakeRuntime();
  partial.recipes = HOUSE_RECIPES;
  partial.failures.collect_block = "[SOMETHING_ODD] the axe slipped";
  // The first collect fails but got 2 logs (a setback that gained); the next round fails with no gain at all.
  partial.failNext.collect_block = { error: "[SOMETHING_ODD] the axe slipped", effect: () => { partial.snapshot = { ...partial.snapshot, inventory: [{ name: "oak_log", count: 2 }] }; } };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 4 }] }, contextFor(partial));
  assert.equal(result.status === "failed" ? result.detail : "", "got setback ([SOMETHING_ODD] the axe slipped) so far (carried now: 2 oak_log); still missing 2 oak_log: [SOMETHING_ODD] the axe slipped");
});

test("a rare fetch bounds reported breaks, retains carried drops, and passes the remaining cap", async () => {
  for (const [brokenPerCall, carriedBefore] of [[null, 0], [8, 0], [16, 2]] as const) {
    const runtime = new FakeRuntime();
    runtime.simulateInventory = true;
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "apple", count: carriedBefore }] };
    runtime.dropSources = { ...runtime.dropSources, apple: [{ block: "oak_leaves", chance: 0.005, planted: false }] };
    if (brokenPerCall !== null) runtime.collectBroken = () => brokenPerCall;
    const result = await runStep({ skill: "get_items", items: [{ item: "apple", count: 5 }] }, contextFor(runtime));
    assert.equal(result.status, "failed");
    const detail = result.status === "failed" ? result.detail : "";
    assert.match(detail, new RegExp(`broke ${RARE_DROP_BREAKS} oak_leaves without gaining apple`, "u"));
    assert.match(detail, /rare \(0\.5% of breaks\)/u);
    const calls = runtime.submitted.filter((call) => call.tool === "collect_block");
    if (brokenPerCall === null) {
      assert.equal(calls.reduce((sum, call) => sum + Number(call.input.count), 0), RARE_DROP_BREAKS);
    } else {
      assert.equal(calls.length, RARE_DROP_BREAKS / brokenPerCall);
      assert.deepEqual(calls.map((call) => call.input.max_breaks), Array.from({ length: RARE_DROP_BREAKS / brokenPerCall }, (_unused, call) => RARE_DROP_BREAKS - call * brokenPerCall));
    }
    assert.equal(runtime.snapshot.inventory.find((item) => item.name === "apple")?.count, carriedBefore);
  }
});

test("a boat is looked up only for carried woods: iron_block costs no recipe lookup", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { birch_boat: { makes: 1, needs: [{ item: "birch_planks", count: 5 }] }, oak_boat: { makes: 1, needs: [{ item: "oak_planks", count: 5 }] } };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
  runtime.seen = { oak_log: { dimension: "overworld", x: 700, z: 8 } };
  runtime.water = Object.fromEntries(Array.from({ length: 40 }, (_unused, index) => [`${index + 1},0`, 1]));
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_block", count: 4 }, { name: "hay_block", count: 2 }, { name: "birch_planks", count: 5 }] };
  const asked: string[] = [];
  const lookup = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = async (items, prefer) => {
    asked.push(...items.map((entry) => entry.item));
    return lookup(items, prefer);
  };
  const result = await runStep({ skill: "collect_block", block: "oak_log", count: 3 }, contextFor(runtime));
  assert.match(result.status === "failed" ? result.detail : "", /get_items birch_boat\)/u);
  assert.deepEqual(asked.filter((item) => /^(iron|hay)_/u.test(item)), [], "no recipe was asked for a block that is no wood");
});

test("a fetch whose craft finds no room makes room and crafts again once", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 8 }, { name: "stick", count: 4 }, { name: "crafting_table", count: 1 }, { name: "dirt", count: 64 }] };
  runtime.failNext.craft_item = { error: "[WORKSTATION_NO_ROOM] crafting_table: no free inventory slot to pick it back up afterwards; make room first." };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "dirt", dropped: 64 }] });
  const result = await runStep({ skill: "get_items", items: [{ item: "wooden_pickaxe", count: 1 }] }, { ...contextFor(runtime), needed: needsOnlyTools });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => call.tool).filter((tool) => tool === "craft_item" || tool === "drop_item"), ["craft_item", "drop_item", "craft_item"]);
});

test("a required modded harvest tool that cannot be replaced ends the fetch once, by class", async () => {
  const tool = "mythril_digger";
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, mythril_digger: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] } };
  runtime.harvestTools = { stone: [tool], cobblestone: [tool] };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }, { name: tool, count: 1, families: ["pickaxe"] }] };
  runtime.failNext.collect_block = {
    error: `[TOOL_TIER_LOST] ${tool} was lost; no pickaxe remains.`,
    result: { collected: { requested: 16, gained: 15, gainedByItem: { cobblestone: 15 }, blocksBroken: 15, brokenAt: [], toolLost: { item: tool, class: "pickaxe" } } },
    effect: () => {
      runtime.addItem("cobblestone", 15);
      runtime.addItem(tool, -1);
    },
  };
  runtime.failures.craft_item = "[CRAFT_FAILED] no recipe works here";
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 16 }] }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "[CRAFT_FAILED] no recipe works here" }, tool);
  assert.equal(runtime.submitted.filter((call) => call.tool === "craft_item").length, 1, tool);
  assert.equal(runtime.submitted.filter((call) => call.tool === "collect_block").length, 1, tool);
});

test("a stripped log looks up only its tree's boat, while a stem with no boat recipe names the default without a lookup", async () => {
  for (const { wood, family, expected } of [
    { wood: "stripped_oak_log", family: "oak_logs", expected: ["oak_boat"] },
    { wood: "crimson_stem", family: "crimson_stems", expected: [] },
  ]) {
    const { asked, detail } = await BOAT_ASKS(wood, { [wood]: ["logs", family] });
    assert.match(detail, /get_items oak_boat\)/u);
    assert.deepEqual(asked.filter((item) => /boat|raft/u.test(item)), expected);
  }
});

test("a crop that is its own seed: get_items names where a first one comes from, not 'farm it' (N1)", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.dropSources = { ...runtime.dropSources, carrot: [{ block: "carrots", chance: 1, planted: true, seed: "carrot" }] };
  runtime.mobDrops = { carrot: [{ mob: "zombie", chance: 0.025, hostile: true }] };
  const result = await runStep({ skill: "get_items", items: [{ item: "carrot", count: 16 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /carrot grows as a crop/u);
  assert.match(detail, /zombie/u);
  assert.doesNotMatch(detail, /farm it/u);
  assert.deepEqual(runtime.submitted, []);
});

test("get_items hunts the runtime's first non-hostile source: porkchop with a pig loaded hunts the pig, not the hoglin", async () => {
  // Run 15: the registry type put hoglin (hostile by the hunt's own category) before pig.
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.mobDrops = { porkchop: [
    { mob: "pig", chance: 1, hostile: false, spawnsInDimension: true, loaded: 1 },
    { mob: "hoglin", chance: 1, hostile: true, spawnsInDimension: false, loaded: 0 },
  ] };
  const result = await runStep({ skill: "get_items", items: [{ item: "porkchop", count: 2 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => call.input.mob_name), ["pig"]);
});

test("a failed hunt names other sources and their whereabouts and margins without submitting them", async () => {
  const cases: readonly { item: string; mob: string; others: readonly MobSource[]; after?: readonly MobSource[]; expected: string }[] = [
    { item: "beef", mob: "cow", others: [{ mob: "mooshroom", chance: 1, hostile: false, loaded: 0, biomes: ["mushroom_fields"], explored: null }], expected: "mooshroom: none loaded, spawns in mushroom_fields, none explored" },
    { item: "porkchop", mob: "pig", others: [{ mob: "hoglin", chance: 1, hostile: true, loaded: 0, biomes: [], elsewhere: ["the_nether"], fight: { margin: null, fightMargin: 1.5, estimate: "species" } }], expected: "hoglin: none loaded, spawns only in the_nether, margin unknown, hostile" },
    { item: "cod", mob: "cod", others: [
      { mob: "guardian", chance: 1, hostile: true, loaded: 2, fight: { margin: 0.22, fightMargin: 1.5, estimate: "species" } },
      { mob: "dolphin", chance: 1, hostile: false, loaded: 1, fight: { margin: 1.33, fightMargin: 1.5, estimate: "species" } },
    ], expected: "guardian: 2 loaded, margin 0.22 (fight_margin 1.5), hostile; dolphin: 1 loaded, margin 1.33 (fight_margin 1.5)" },
    { item: "beef", mob: "cow", others: [{ mob: "mooshroom", chance: 1, hostile: false, loaded: 0, biomes: ["mushroom_fields"], explored: { biome: "mushroom_fields", x: 24, z: 8, distance: 9 } }], expected: "mooshroom: explored mushroom_fields within 16 blocks of you; none loaded, spawns in mushroom_fields" },
    { item: "leather", mob: "cow", others: [{ mob: "horse", chance: 1, hostile: false, loaded: 0 }], after: [{ mob: "horse", chance: 1, hostile: false, loaded: 1 }], expected: "horse: 1 loaded" },
  ];
  for (const { item, mob, others, after, expected } of cases) {
    const runtime = new FakeRuntime();
    runtime.simulateInventory = true;
    runtime.mobDrops = { [item]: [{ mob, chance: 1, hostile: false, loaded: 0, biomes: ["plains"] }, ...others] };
    const error = `[HUNT_TARGET_NOT_LOADED] no ${mob} loaded`;
    runtime.failNext.collect_mob_drop = { error, effect: () => { if (after !== undefined) runtime.mobDrops = { [item]: after }; } };
    const result = await runStep({ skill: "get_items", items: [{ item, count: 1 }] }, contextFor(runtime));
    assert.deepEqual(runtime.submitted.map((call) => call.input.mob_name), [mob]);
    // The re-read after an `after` fixture no longer lists the hunted mob, so it has no clause of its own.
    const hunted = after === undefined ? `${mob}: none loaded, spawns in plains, none explored; ` : "";
    assert.deepEqual(result, { status: "failed", detail: `${error} (${hunted}hunted ${mob} for ${item}; other sources: ${expected})` });
  }
});

for (const { gain, eligibleAfter } of [{ gain: 2, eligibleAfter: false }, { gain: 0, eligibleAfter: false }, { gain: 2, eligibleAfter: true }]) {
  test(`a failed cow hunt keeps progress without resubmission (gain ${gain}, eligible after ${eligibleAfter})`, async () => {
    const runtime = new FakeRuntime();
    runtime.simulateInventory = true;
    runtime.dropSources = { beef: [] };
    const cow = { mob: "cow", chance: 1, hostile: false, loaded: 1, biomes: [] };
    runtime.mobDrops = { beef: [cow] };
    const error = "[HUNT_TARGET_NOT_LOADED] no cow remained";
    runtime.failNext.collect_mob_drop = { status: gain > 0 ? "partial" : "failed", error, effect: () => {
      runtime.addItem("beef", gain);
      runtime.mobDrops = { beef: [{ ...cow, loaded: eligibleAfter ? 1 : 0 }] };
    } };
    const result = await runStep({ skill: "get_items", items: [{ item: "beef", count: 5 }] }, contextFor(runtime));
    assert.equal(result.status, "failed", JSON.stringify(result));
    const detail = result.status === "failed" ? result.detail : "";
    if (gain > 0) {
      assert.match(detail, /got .* so far \(carried now: 2 beef\); still missing 3 beef/u);
    } else {
      assert.equal(detail, `${error} (hunted cow for beef; no other mob drops it)`);
    }
    assert.ok(detail.includes(`${error} (hunted cow for beef; no other mob drops it)`));
    assert.deepEqual(runtime.submitted.map(({ tool, input }) => [tool, input.mob_name, input.count]), [["collect_mob_drop", "cow", 5]]);
    runtime.mobDrops = { beef: [cow] };
    const next = await runStep({ skill: "get_items", items: [{ item: "beef", count: 5 - gain }] }, contextFor(runtime));
    assert.equal(next.status, "done", JSON.stringify(next));
    assert.equal(runtime.submitted.at(-1)?.input.count, 5 - gain);
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "beef")?.count, 5);
  });
}

test("a readiness failure keeps progress after craft inputs disappear", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { oak_door: HOUSE_RECIPES.oak_door };
  runtime.dropSources = { beef: [] };
  runtime.mobDrops = { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 1, biomes: [] }] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }, { name: "oak_planks", count: 6 }] };
  const needs = runtime.craftingNeeds.bind(runtime);
  let plannedWithBeef = false;
  runtime.craftingNeeds = async (items, prefer) => {
    if (runtime.snapshot.inventory.some(({ name }) => name === "beef")) {
      if (plannedWithBeef) runtime.addItem("oak_planks", -6);
      plannedWithBeef = true;
    }
    return needs(items, prefer);
  };
  const result = await runStep({ skill: "get_items", items: [{ item: "beef", count: 1 }, { item: "oak_door", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /got .* so far \(carried now: 1 beef\)/u);
  assert.ok(detail.includes("still missing 1 oak_door"), detail);
  assert.ok(detail.includes("cannot work out how to get 1 oak_door: nothing left to gather, craft or smelt"), detail);
  assert.deepEqual(runtime.submitted.map(({ tool }) => tool), ["collect_mob_drop"]);
});

test("hunt source failures are cached without caching the quarry until success", async () => {
  const runtime = new FakeRuntime();
  const knowledge = newKnowledge();
  runtime.mobDrops = { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }], porkchop: [{ mob: "pig", chance: 1, hostile: false, loaded: 1 }] };
  runtime.failNext.collect_mob_drop = { error: "[HUNT_TARGET_NOT_LOADED] no cow" };
  const context = { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
  const hunts = new Map([["beef", { mob: "cow", count: 1 }]]);
  const failed = await huntAll(context, hunts, "food", knowledge);
  assert.equal(knowledge.mob.has("beef"), false);
  assert.deepEqual(await huntAll(context, hunts, "food", knowledge), failed);
  assert.equal(runtime.submitted.length, 1);
  await huntAll(context, new Map([["porkchop", { mob: "pig", count: 1 }]]), "food", knowledge);
  assert.equal(knowledge.mob.get("porkchop")?.mob, "pig");
});

test("death keeps the runtime hunt detail alone while abort during source reassessment stops", async () => {
  for (const code of ["HUNT_BOT_DIED", "HUNT_TARGET_NOT_LOADED"]) {
    const runtime = new FakeRuntime();
    const controller = new AbortController();
    let reads = 0;
    runtime.mobSources = async () => { reads += 1; controller.abort(); return {}; };
    const error = `[${code}] stopped hunting`;
    runtime.failNext.collect_mob_drop = { error };
    const context = { ...contextFor(runtime, { signal: controller.signal }), hostileInterruptions: new HostileInterruptions(() => 0) };
    const result = await huntAll(context, new Map([["beef", { mob: "cow", count: 1 }]]), "food", newKnowledge());
    assert.deepEqual(result, code === "HUNT_BOT_DIED" ? { status: "failed", detail: error } : { status: "stopped" });
    assert.equal(reads, code === "HUNT_BOT_DIED" ? 0 : 1);
  }
});

test("get_items chooses only a local non-hostile source with a sufficient known margin", async () => {
  for (const margin of [1.49, 1.5]) {
    const runtime = new FakeRuntime();
    runtime.simulateInventory = true;
    runtime.dropSources = { cod: [] };
    runtime.mobDrops = { cod: [{ mob: "dolphin", chance: 1, hostile: false, loaded: 1, fight: { margin, fightMargin: 1.5, estimate: "species" } }] };
    const result = await runStep({ skill: "get_items", items: [{ item: "cod", count: 1 }] }, contextFor(runtime));
    assert.equal(result.status, margin === 1.49 ? "failed" : "done");
    assert.deepEqual(runtime.submitted.map((call) => call.input.mob_name), margin === 1.49 ? [] : ["dolphin"]);
    if (result.status === "failed") assert.match(result.detail, /no mob to hunt here for cod: dolphin: 1 loaded, margin 1.49 \(fight_margin 1.5\)/u);
  }
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.dropSources = { rotten_flesh: [] };
  runtime.mobDrops = { beef: [
    { mob: "cow", chance: 1, hostile: false, loaded: 0, biomes: [] },
    { mob: "mooshroom", chance: 1, hostile: false, loaded: 0, biomes: ["mushroom_fields"] },
  ], rotten_flesh: [{ mob: "zombie", chance: 1, hostile: true, loaded: 1 }] };
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "beef", count: 1 }] }, contextFor(runtime))).status, "done");
  const refused = await runStep({ skill: "get_items", items: [{ item: "rotten_flesh", count: 1 }] }, contextFor(runtime));
  assert.match(refused.status === "failed" ? refused.detail : "", /no mob to hunt here for rotten_flesh: zombie:/u);
  assert.deepEqual(runtime.submitted.map((call) => call.input.mob_name), ["mooshroom"]);
});

test("the model's hunt appends other sources after an outmatched refusal", async () => {
  const runtime = new FakeRuntime();
  runtime.mobDrops = { cod: [{ mob: "dolphin", chance: 1, hostile: false, loaded: 1 }] };
  runtime.failNext.collect_mob_drop = { error: "[HUNT_OUTMATCHED] Refused before approaching." };
  assert.deepEqual(await runStep({ skill: "hunt", mob: "guardian", drop: "cod", count: 1 }, contextFor(runtime)), {
    status: "failed", detail: "[HUNT_OUTMATCHED] Refused before approaching. (hunted guardian for cod; other sources: dolphin: 1 loaded)",
  });
});

test("an unreadable hunt assessment preserves the failure and honors cancellation", async () => {
  for (const abort of [false, true]) {
    const runtime = new FakeRuntime();
    const controller = new AbortController();
    runtime.failNext.collect_mob_drop = { error: "[HUNT_OUTMATCHED] Refused before approaching." };
    runtime.mobSources = async () => {
      if (abort) controller.abort();
      throw new Error("view_block_drops unavailable");
    };
    const result = await runStep({ skill: "hunt", mob: "guardian", drop: "cod", count: 1 }, contextFor(runtime, { signal: controller.signal }));
    assert.deepEqual(result, abort ? { status: "stopped" } : { status: "failed", detail: "[HUNT_OUTMATCHED] Refused before approaching." });
    assert.deepEqual(runtime.submitted.map((call) => call.input.mob_name), ["guardian"]);
  }
});

test("a pickaxe lost twice in one get_items is remade twice and the collect goes on; the third loss stops with the reason", async () => {
  const twice = new FakeRuntime();
  twice.recipes = HOUSE_RECIPES;
  twice.simulateInventory = true;
  twice.snapshot = { ...twice.snapshot, inventory: [{ name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }, { name: "wooden_pickaxe", count: 1 }] };
  twice.failNext.collect_block = pickaxeLost(twice, 5, () => { twice.failNext.collect_block = pickaxeLost(twice, 5); });
  const done = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 16 }] }, contextFor(twice));
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.deepEqual(twice.submitted.map(describeCall), ["collect stone", "craft wooden_pickaxe at table", "collect stone", "craft wooden_pickaxe at table", "collect stone"]);

  const thrice = new FakeRuntime();
  thrice.recipes = HOUSE_RECIPES;
  thrice.simulateInventory = true;
  thrice.snapshot = { ...thrice.snapshot, inventory: [{ name: "oak_log", count: 20 }, { name: "crafting_table", count: 1 }, { name: "wooden_pickaxe", count: 1 }] };
  thrice.failNext.collect_block = pickaxeLost(thrice, 2, () => {
    thrice.failNext.collect_block = pickaxeLost(thrice, 2, () => { thrice.failNext.collect_block = pickaxeLost(thrice, 2); });
  });
  const stopped = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 16 }] }, contextFor(thrice));
  assert.equal(stopped.status, "failed");
  assert.match(stopped.status === "failed" ? stopped.detail : "", /pickaxe was lost 3 times in this step \(remade 2 times\)/u);
  assert.equal(thrice.submitted.filter((call) => call.tool === "craft_item").length, 2, "remade twice, not after the third loss");
});

test("a tool that broke in one fetch is remembered by the next fetch of the same objective", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = SHOVEL_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_shovel", count: 1 }, { name: "oak_log", count: 10 }, { name: "crafting_table", count: 1 }] };
  const toolsLost = new Set<string>();
  // It broke on the last dirt (nothing left to dig, so not remade in that call)...
  runtime.failNext.collect_block = shovelLost(runtime, 16);
  const first = await runStep({ skill: "get_items", items: [{ item: "dirt", count: 16 }] }, contextFor(runtime, { toolsLost }));
  assert.equal(first.status, "done", JSON.stringify(first));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect dirt"]);
  runtime.submitted.length = 0;
  // ...and the next call of the objective makes it before it digs again.
  const second = await runStep({ skill: "get_items", items: [{ item: "dirt", count: 32 }] }, contextFor(runtime, { toolsLost }));
  assert.equal(second.status, "done", JSON.stringify(second));
  assert.deepEqual(runtime.submitted.map(describeCall).slice(0, 2), ["craft wooden_shovel at table", "collect dirt"]);
});

test("the words of a place across the water name its go_to X Z, not go_to there", () => {
  const words = acrossWaterWords("spruce_log", "oak_boat", { x: 583, z: 761 }, { x: -696, z: 216 }, "none near");
  assert.ok(words.includes("or go_to -696 216 yourself. Or use another material"), words);
  assert.doesNotMatch(words, /go_to there/u);
});

test("in the Nether, logs seen in the overworld are named as the overworld's, not offered as a walk; Nether places are walked to", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" };
  runtime.recipes = HOUSE_RECIPES;
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No dark_oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
  runtime.seen = { dark_oak_log: { dimension: "overworld", x: 700, z: 8 } };
  const elsewhere = await runStep({ skill: "collect_block", block: "dark_oak_log", count: 3 }, contextFor(runtime));
  assert.match(elsewhere.status === "failed" ? elsewhere.detail : "", /you saw some in overworld around 700 8/u);
  runtime.seen = { dark_oak_log: { dimension: "the_nether", x: 700, z: 8 } };
  const here = await runStep({ skill: "collect_block", block: "dark_oak_log", count: 3 }, contextFor(runtime));
  assert.match(here.status === "failed" ? here.detail : "", /you saw some 700 blocks east, around 700 8: go_to 700 8 yourself/u);
});
