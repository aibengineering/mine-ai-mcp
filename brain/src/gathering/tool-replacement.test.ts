// A gathering replaces lost tools from carried stock at its next planning boundary.
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import { craftItemResultSchema } from "#src/actions/craft-item/contract.ts";
import { createFakeBot } from "#src/test-support/fake-bot/index.ts";
import { familyMembers, ITEM_FAMILIES } from "#src/world/item-families.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor, describeCall, HOUSE_RECIPES } from "../skills/skill-fixtures.test.ts";
import { act } from "./gather-action.ts";
import { gatherMaterials, type GatherContext, type GatherResult } from "./gather-materials.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";
import { newKnowledge } from "./how-to-get.ts";
import { planRound } from "./plan-round.ts";

const HOME = { x: 8, y: 64, z: -12 };
const TUNNEL = { x: 40, y: 30, z: -20 };
const STONE = [{ item: "cobblestone", count: 2 }];
const FAILED_CRAFT = "[CRAFT_EXECUTION_FAILED] tool craft failed";

/** Stock-only recipe leaves credit carried intermediates, which FakeRuntime otherwise expands unconditionally. */
function replacementRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = {
    crafting_table: HOUSE_RECIPES.crafting_table, wooden_pickaxe: HOUSE_RECIPES.wooden_pickaxe,
    stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] },
    iron_pickaxe: { makes: 1, needs: [{ item: "iron_ingot", count: 3 }, { item: "stick", count: 2 }] },
    wooden_axe: { makes: 1, needs: [{ item: "oak_planks", count: 3 }, { item: "stick", count: 2 }] },
    stone_axe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] },
    wooden_shovel: { makes: 1, needs: [{ item: "oak_planks", count: 1 }, { item: "stick", count: 2 }] },
    stone_shovel: { makes: 1, needs: [{ item: "cobblestone", count: 1 }, { item: "stick", count: 2 }] },
  };
  const registry = minecraftData("1.21.4");
  const { bot } = createFakeBot({ version: "1.21.4" });
  runtime.itemFamilies = Object.fromEntries(ITEM_FAMILIES.map((kind) => [kind, familyMembers(bot, kind)]));
  for (const block of ["stone", "iron_ore", "furnace"]) {
    runtime.harvestTools = { ...runtime.harvestTools, [block]: Object.keys(registry.blocksByName[block]!.harvestTools!).map(Number).sort((a, b) => a - b).map((id) => registry.items[id]!.name) };
    runtime.toolClasses = { ...runtime.toolClasses, [block]: "pickaxe" };
  }
  runtime.snapshot = { ...runtime.snapshot, position: HOME, inventory: [
    { name: "wooden_pickaxe", count: 1 }, { name: "crafting_table", count: 1 },
    { name: "oak_planks", count: 3 }, { name: "stick", count: 2 },
  ] };
  runtime.succeedEffects.navigate = (input) => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: Number(input.x), y: Number(input.y ?? TUNNEL.y), z: Number(input.z) } };
  };
  return runtime;
}

/** A loss can stop a collect partial; bind its receipt to that invocation before the shared fake returns it. */
function loseTool(runtime: FakeRuntime, item = "wooden_pickaxe", kind = "pickaxe", drop = "cobblestone", remaining: string | null = null): void {
  const error = `[TOOL_TIER_LOST] ${item} was lost; family: ${kind}.`;
  const result = { status: "partial", error, collected: {
    requested: 2, gained: 1, gainedByItem: { [drop]: 1 }, blocksBroken: 1, lostDrops: 0,
    brokenAt: [{ ...TUNNEL, distanceFromStart: 47.3 }], toolLost: { item, class: kind, remaining },
  } };
  collectBlockResultSchema.parse(result);
  runtime.failNext.collect_block = {
    status: "partial", error, result,
    effect: () => {
      const call = runtime.submitted.at(-1)!;
      assert.equal(call.tool, "collect_block");
      result.collected.requested = Number(call.input.count);
      const start = runtime.snapshot.position;
      result.collected.brokenAt[0]!.distanceFromStart = Math.round(Math.hypot(TUNNEL.x + 0.5 - start.x, TUNNEL.y + 0.5 - start.y, TUNNEL.z + 0.5 - start.z) * 10) / 10;
      collectBlockResultSchema.parse(result);
      const before = runtime.snapshot.inventory.find(({ name }) => name === drop)?.count ?? 0;
      runtime.addItem(item, -1); runtime.addItem(drop, 1);
      runtime.snapshot = { ...runtime.snapshot, position: TUNNEL };
      assert.equal(runtime.snapshot.inventory.find(({ name }) => name === drop)?.count, before + result.collected.gained);
      assert.equal(result.collected.blocksBroken, result.collected.brokenAt.length);
      assert.equal(result.collected.gainedByItem[drop], 1);
    },
  };
}

/** Reuse this Body for the gathering and its following action, replacing only an aborted signal. */
function gathering(runtime: FakeRuntime, toolsLost = new Set<string>()): GatherContext {
  return { ...contextFor(runtime, { toolsLost }), hostileInterruptions: new HostileInterruptions(() => 0) };
}
async function nextEquip(context: GatherContext): Promise<void> {
  const signal = context.signal.aborted ? new AbortController().signal : context.signal;
  assert.equal((await runStep({ skill: "equip", best: true }, { ...context, signal })).status, "done");
}
function failedDetail(result: GatherResult): string {
  assert.equal(result.status, "failed", JSON.stringify(result));
  return result.status === "failed" ? result.detail : "";
}

for (const stoneOnly of [false, true]) test(`a pickaxe lost at y 30 is remade there: ${stoneOnly ? "only stone stock" : "wooden ready"}`, async () => {
  const runtime = replacementRuntime();
  if (stoneOnly) { runtime.addItem("oak_planks", -3); runtime.addItem("cobblestone", 3); }
  loseTool(runtime);
  let craftedAt = HOME;
  runtime.succeedEffects.craft_item = () => { craftedAt = runtime.snapshot.position; };
  const context = gathering(runtime);
  const result = await gatherMaterials(context, [{ item: "cobblestone", count: stoneOnly ? 5 : 2 }], "supplies", HOME);
  const tool = stoneOnly ? "stone_pickaxe" : "wooden_pickaxe";
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", `craft ${tool} at table`, "collect stone"]);
  assert.deepEqual(craftedAt, TUNNEL);
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === tool)?.count, 1);
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "cobblestone")?.count, stoneOnly ? 5 : 2);
});

test("no cell without a gain: home x y z, craft, then collect", async () => {
  const runtime = replacementRuntime(); loseTool(runtime);
  runtime.failNext.craft_item = { error: "[WORKSTATION_PLACEMENT_FAILED] crafting_table: no_cell (no dry, clear cell within 8 blocks)" };
  assert.equal((await gatherMaterials(gathering(runtime), STONE, "supplies", HOME)).status, "done");
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "craft wooden_pickaxe at table", "navigate", "craft wooden_pickaxe at table", "collect stone"]);
  // The walk home keeps the stone it is gathering from being laid on the way (`keep_items`).
  assert.deepEqual(runtime.submitted[2]?.input, { ...HOME, range: 1, keep_items: ["cobblestone"] });
});

test("an unconfirmed placement that left its table returns the original failure without home fallback", async () => {
  const runtime = replacementRuntime(); loseTool(runtime);
  const error = "[WORKSTATION_PLACEMENT_FAILED] slot update missing [WORKSTATION_NOT_RECOVERED] crafting_table at (41, 30, -20): recovery refused";
  const position = { x: 41, y: 30, z: -20 };
  const result = craftItemResultSchema.parse({ status: "failed", error, craft: {
    items: [{ item: "wooden_pickaxe", requested: 1, gained: 0, usedForWorkstation: 0, inventoryBefore: 0, inventoryAfter: 0, confirmed: true }],
    completedSteps: 0, craftingTablePlaced: position,
  }, workstation: { block: "crafting_table", position, recovered: false } });
  runtime.failNext.craft_item = { error, result, effect: () => {
    runtime.addItem("crafting_table", -1); runtime.world.set("41,30,-20", "crafting_table");
  } };
  runtime.failures.craft_item = FAILED_CRAFT;
  const context = gathering(runtime);
  assert.equal(failedDetail(await gatherMaterials(context, STONE, "supplies", HOME)), error);
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "craft wooden_pickaxe at table"]);
  assert.equal(context.toolsLost?.has("pickaxe"), true);
  await nextEquip(context);
});

for (const inherited of [false, true]) test(`missing replacement stock: no trip, ${inherited ? "unknown inherited item" : "observed broken item"}`, async () => {
  const runtime = replacementRuntime();
  runtime.addItem("oak_planks", -3); runtime.addItem("stick", -2);
  if (inherited) runtime.addItem("wooden_pickaxe", -1); else loseTool(runtime);
  const context = gathering(runtime, new Set(inherited ? ["pickaxe"] : []));
  const detail = failedDetail(await gatherMaterials(context, STONE, "supplies", HOME));
  assert.deepEqual(runtime.submitted.map(describeCall), inherited ? [] : ["collect stone"]);
  assert.ok(detail.includes(inherited ? "a pickaxe broke earlier (item unknown) and no pickaxe remains" : "wooden_pickaxe broke and no pickaxe remains"), detail);
  assert.ok(detail.includes("another wooden_pickaxe needs 3 oak_planks, 2 stick"), detail);
  if (!inherited) assert.match(detail, /carried now: 1 cobblestone/u);
  await nextEquip(context);
});

for (const planks of [0, 1]) test(`lost shovel without table stock: next dirt collect completes by hand (${planks} planks)`, async () => {
  const runtime = replacementRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [
    { name: "wooden_shovel", count: 1 }, { name: "oak_planks", count: planks }, { name: "stick", count: planks * 2 },
  ].filter(({ count }) => count > 0) };
  loseTool(runtime, "wooden_shovel", "shovel", "dirt");
  assert.equal((await gatherMaterials(gathering(runtime), [{ item: "dirt", count: 2 }], "soil", HOME)).status, "done");
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect dirt", "collect dirt"]);
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "dirt")?.count, 2);
});

for (const planks of [7, 6, 3]) test(`table prerequisite spends carried stock then replans: ${planks} planks`, async () => {
  const runtime = replacementRuntime(); loseTool(runtime);
  runtime.addItem("crafting_table", -1); runtime.addItem("oak_planks", planks - 3);
  const context = gathering(runtime);
  runtime.succeedEffects.craft_item = (input) => {
    assert.equal(context.toolsLost?.has("pickaxe"), true, "a table alone cannot clear the pending class");
    if (input.temporary_workstation !== true) assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "oak_planks")?.count, planks - 4);
  };
  const result = await gatherMaterials(context, STONE, "supplies", HOME);
  if (planks === 7) {
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "craft crafting_table", "craft wooden_pickaxe at table", "collect stone"]);
    assert.equal(context.toolsLost?.has("pickaxe"), false);
  } else {
    const detail = failedDetail(result);
    assert.ok(detail.includes("wooden_pickaxe broke and no pickaxe remains"), detail);
    assert.ok(detail.includes(planks === 6 ? "another wooden_pickaxe needs 1 oak_planks" : "crafting_table needs 1 oak_planks"), detail);
    assert.deepEqual(runtime.submitted.map(describeCall), planks === 6 ? ["collect stone", "craft crafting_table"] : ["collect stone"]);
    if (planks === 6) assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "crafting_table")?.count, 1);
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "oak_planks")?.count, planks === 6 ? 2 : 3);
    assert.equal(context.toolsLost?.has("pickaxe"), true);
    await nextEquip(context);
  }
});

for (const phase of ["table", "tool", "stopped table", "stopped tool"] as const) test(`a failed or stopped ${phase} step leaves the loss pending and dispatches equip next`, async () => {
  const runtime = replacementRuntime(); loseTool(runtime);
  runtime.addItem("crafting_table", -1); runtime.addItem("oak_planks", 4);
  const controller = new AbortController();
  const context = { ...gathering(runtime), signal: controller.signal };
  const failure = { error: FAILED_CRAFT, effect: () => { if (phase.startsWith("stopped")) controller.abort(); } };
  if (phase.endsWith("table")) runtime.failNext.craft_item = failure;
  else runtime.succeedEffects.craft_item = () => { runtime.failNext.craft_item = failure; };
  const result = await gatherMaterials(context, STONE, "supplies", HOME);
  if (phase.startsWith("stopped")) assert.equal(result.status, "stopped");
  else assert.equal(failedDetail(result), FAILED_CRAFT);
  assert.deepEqual(runtime.submitted.map(describeCall), phase.endsWith("table") ? ["collect stone", "craft crafting_table"] : ["collect stone", "craft crafting_table", "craft wooden_pickaxe at table"]);
  assert.equal(context.toolsLost?.has("pickaxe"), true);
  await nextEquip(context);
});

test("a stopped local no-cell craft makes no home fallback", async () => {
  const runtime = replacementRuntime(); loseTool(runtime);
  const controller = new AbortController();
  const context = { ...gathering(runtime), signal: controller.signal };
  runtime.failNext.craft_item = { error: "[WORKSTATION_PLACEMENT_FAILED] crafting_table: no_cell", effect: () => controller.abort() };
  assert.equal((await gatherMaterials(context, STONE, "supplies", HOME)).status, "stopped");
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "craft wooden_pickaxe at table"]);
  await nextEquip(context);
});

for (const suitable of [true, false]) test(`a lower carried spare ${suitable ? "satisfies stone" : "cannot replace the iron-ore tool after a failed craft"}`, async () => {
  const runtime = replacementRuntime(); runtime.addItem("stone_pickaxe", 1); runtime.addItem("cobblestone", 3);
  loseTool(runtime, "stone_pickaxe", "pickaxe", suitable ? "cobblestone" : "raw_iron", "wooden_pickaxe");
  const context = gathering(runtime);
  if (!suitable) runtime.failNext.craft_item = { error: FAILED_CRAFT };
  const result = await gatherMaterials(context, [{ item: suitable ? "cobblestone" : "raw_iron", count: suitable ? 5 : 2 }], "supplies", HOME);
  if (suitable) {
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "collect stone"]);
  } else {
    assert.equal(failedDetail(result), FAILED_CRAFT);
    assert.deepEqual(runtime.submitted.map(describeCall), ["collect iron_ore", "craft stone_pickaxe at table"]);
    await nextEquip(context);
  }
  assert.equal(context.toolsLost?.has("pickaxe"), !suitable);
});

for (const fails of [false, true]) test(`placed replacement table: ${fails ? "failed walk starts no craft" : "walk, craft, collect"}`, async () => {
  const runtime = replacementRuntime(); loseTool(runtime);
  runtime.world.set("44,30,-20", "crafting_table");
  if (fails) runtime.failNext.navigate = { error: "[NAVIGATION_FAILED] no route to the table" };
  const context = gathering(runtime);
  const result = await gatherMaterials(context, STONE, "supplies", HOME);
  if (fails) {
    assert.equal(failedDetail(result), "[NAVIGATION_FAILED] no route to the table");
    assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "navigate"]);
    await nextEquip(context);
  } else {
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "navigate", "craft wooden_pickaxe", "collect stone"]);
    assert.deepEqual(runtime.submitted[1]?.input, { x: 44, y: 30, z: -20, range: 2 });
  }
});

for (const stock of [false, true]) test(`furnace-only work after a lost pickaxe: ${stock ? "craft then smelt" : "missing need before any action"}`, async () => {
  const runtime = replacementRuntime(); runtime.addItem("wooden_pickaxe", -1);
  runtime.addItem("furnace", 1); runtime.addItem("beef", 1); runtime.addItem("coal", 1);
  if (!stock) { runtime.addItem("oak_planks", -3); runtime.addItem("stick", -2); }
  runtime.smelting = { cooked_beef: ["beef"] };
  const context = gathering(runtime, new Set(["pickaxe"]));
  const result = await gatherMaterials(context, [{ item: "cooked_beef", count: 1 }], "food", HOME);
  if (stock) {
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(runtime.submitted.map(describeCall), ["craft wooden_pickaxe at table", "smelt_item"]);
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "cooked_beef")?.count, 1);
  } else {
    const detail = failedDetail(result);
    assert.ok(detail.includes("another wooden_pickaxe needs 3 oak_planks, 2 stick"), detail);
    assert.deepEqual(runtime.submitted, []);
    await nextEquip(context);
  }
});

test("one loss reader retains the latest observed item; only a suitable spare clears both fields", async () => {
  const runtime = replacementRuntime();
  const wear = newKnowledge(new Set(["pickaxe"]));
  assert.equal(wear.lostItems?.size, 0, "inherited classes carry no invented item");
  const context = { ...gathering(runtime), wear };
  runtime.addItem("iron_pickaxe", 1); runtime.addItem("stone_pickaxe", 1);
  runtime.succeedNext.navigate = { result: { status: "succeeded", navigation: { toolsLost: [
    { item: "iron_pickaxe", class: "pickaxe", remaining: "wooden_pickaxe" },
    { item: "stone_pickaxe", class: "pickaxe", remaining: "wooden_pickaxe" },
  ] } }, effect: () => { runtime.addItem("iron_pickaxe", -1); runtime.addItem("stone_pickaxe", -1); } };
  await act(context, "navigate", { ...HOME }, "Walk.");
  assert.equal(wear.lostItems.get("pickaxe"), "stone_pickaxe");
  const plan = await planRound(runtime, [{ item: "raw_iron", count: 1 }], (await runtime.status()).inventory, wear);
  assert.notEqual(typeof plan, "string");
  assert.equal(wear.lost.has("pickaxe"), true);
  assert.equal(wear.lostItems.get("pickaxe"), "stone_pickaxe");
  await planRound(runtime, STONE, (await runtime.status()).inventory, wear);
  assert.equal(wear.lost.has("pickaxe"), false);
  assert.equal(wear.lostItems.has("pickaxe"), false);
});

for (const fixture of [
  { name: "placed table near", stone: 3, iron: 0, planks: 0, table: false, placed: true, last: false, tool: "stone_pickaxe" },
  { name: "planks for table and tool", stone: 0, iron: 0, planks: 7, table: false, placed: false, last: false, tool: "wooden_pickaxe" },
  { name: "nothing to make it from", stone: 0, iron: 0, planks: 0, table: true, placed: false, last: false, tool: null },
  { name: "one plank short of table and tool", stone: 0, iron: 0, planks: 6, table: false, placed: false, last: false, tool: null },
  { name: "stone before iron", stone: 3, iron: 3, planks: 0, table: true, placed: false, last: false, tool: "stone_pickaxe" },
  { name: "stone after a ready wooden member", stone: 3, iron: 0, planks: 3, table: true, placed: false, last: false, tool: "stone_pickaxe" },
  { name: "wood when stone is not ready", stone: 0, iron: 3, planks: 3, table: true, placed: false, last: false, tool: "wooden_pickaxe" },
  { name: "iron when no earlier member is ready", stone: 0, iron: 3, planks: 0, table: true, placed: false, last: false, tool: "iron_pickaxe" },
  { name: "loss on the last collect", stone: 3, iron: 0, planks: 0, table: true, placed: false, last: true, tool: "stone_pickaxe" },
] as const) test(`a pickaxe lost on the way to gravel: ${fixture.name}`, async () => {
  const runtime = replacementRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [
    { name: "stone_pickaxe", count: 1 }, { name: "stick", count: 2 },
    { name: "cobblestone", count: fixture.stone }, { name: "iron_ingot", count: fixture.iron },
    { name: "oak_planks", count: fixture.planks }, { name: "crafting_table", count: Number(fixture.table) },
  ].filter(({ count }) => count > 0) };
  if (fixture.placed) runtime.world.set("44,30,-20", "crafting_table");
  if (fixture.last) {
    const result = collectBlockResultSchema.parse({ status: "succeeded", collected: {
      requested: 1, gained: 1, gainedByItem: { gravel: 1 }, blocksBroken: 1, lostDrops: 0,
      brokenAt: [{ ...TUNNEL, distanceFromStart: 47.3 }], toolLost: { item: "stone_pickaxe", class: "pickaxe", remaining: null },
    } });
    runtime.succeedNext.collect_block = { result, effect: () => { runtime.addItem("stone_pickaxe", -1); runtime.addItem("gravel", 1); } };
  } else loseTool(runtime, "stone_pickaxe", "pickaxe", "gravel");
  const context = gathering(runtime);
  const result = await gatherMaterials(context, [{ item: "gravel", count: fixture.last ? 1 : 2 }], "gravel", HOME);
  assert.equal(result.status, "done", JSON.stringify(result));
  const crafts = fixture.tool === null ? [] : [
    ...(fixture.planks === 7 ? ["craft crafting_table"] : []),
    ...(fixture.placed ? ["navigate"] : []),
    `craft ${fixture.tool}${fixture.placed ? "" : " at table"}`,
  ];
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel", ...crafts, ...(fixture.last ? [] : ["collect gravel"])]);
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "gravel")?.count, fixture.last ? 1 : 2);
  assert.equal(context.toolsLost?.has("pickaxe"), fixture.tool === null);
  if (fixture.tool !== null) assert.equal(runtime.snapshot.inventory.find(({ name }) => name === fixture.tool)?.count, 1);
  if (fixture.planks === 6) assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "oak_planks")?.count, 6);
});

test("abort during an optional replacement craft stops before the next gravel collect", async () => {
  const runtime = replacementRuntime();
  runtime.addItem("cobblestone", 3);
  loseTool(runtime, "wooden_pickaxe", "pickaxe", "gravel");
  const controller = new AbortController();
  runtime.failNext.craft_item = { error: FAILED_CRAFT, effect: () => controller.abort() };
  const context = { ...gathering(runtime), signal: controller.signal };
  assert.equal((await gatherMaterials(context, [{ item: "gravel", count: 2 }], "gravel", HOME)).status, "stopped");
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel", "craft wooden_pickaxe at table"]);
  assert.equal(context.toolsLost?.has("pickaxe"), true);
  await nextEquip(context);
});

test("the finishing round names why a lost tool cannot be remade", async () => {
  const runtime = replacementRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [
    { name: "crafting_table", count: 1 }, { name: "oak_planks", count: 3 }, { name: "stick", count: 2 },
  ] };
  // No live source: guards a planner race. Reads of one wooden_pickaxe, in order: 1 the family's ready check, 2 the
  // load's batch and 3 its one item (both "missing" here), 4 the reason.
  const ordinary = runtime.craftingNeeds.bind(runtime);
  let reads = 0;
  runtime.craftingNeeds = async (items, prefer) => {
    if (items.length !== 1 || items[0]!.item !== "wooden_pickaxe") return ordinary(items, prefer);
    reads += 1;
    return reads === 2 || reads === 3 ? { status: "missing_materials", missing: [{ item: "oak_planks", count: 3 }] } : ordinary(items, prefer);
  };
  const detail = failedDetail(await gatherMaterials(gathering(runtime, new Set(["pickaxe"])), [{ item: "stick", count: 1 }], "supplies", HOME));
  assert.match(detail, /^could not finish replacing lost tools: wooden_pickaxe was not ready to craft when tried/u);
  assert.deepEqual(runtime.submitted.map(describeCall), []);
});

for (const skipped of [false, true]) test(`an inherited class uses its first ready member${skipped ? " after an unready class" : ""}`, async () => {
  const runtime = replacementRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [
    { name: "crafting_table", count: 1 }, { name: "stick", count: 2 },
    { name: skipped ? "cobblestone" : "oak_planks", count: skipped ? 1 : 3 },
  ] };
  const context = gathering(runtime, new Set(skipped ? ["axe", "shovel"] : ["pickaxe"]));
  assert.equal((await gatherMaterials(context, [{ item: "gravel", count: 1 }], "gravel", HOME)).status, "done");
  const tool = skipped ? "stone_shovel" : "wooden_pickaxe";
  assert.deepEqual(runtime.submitted.map(describeCall), [`craft ${tool} at table`, "collect gravel"]);
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === tool)?.count, 1);
  assert.deepEqual([...context.toolsLost ?? []], skipped ? ["axe"] : []);
});

test("the third loss on the final gravel collect makes no third replacement", async () => {
  const runtime = replacementRuntime();
  runtime.addItem("wooden_pickaxe", -1); runtime.addItem("stone_pickaxe", 1);
  runtime.addItem("cobblestone", 9); runtime.addItem("stick", 4);
  let remade = 0;
  runtime.succeedEffects.craft_item = () => { remade += 1; loseTool(runtime, "stone_pickaxe", "pickaxe", "gravel"); };
  loseTool(runtime, "stone_pickaxe", "pickaxe", "gravel");
  const context = gathering(runtime);
  const detail = failedDetail(await gatherMaterials(context, [{ item: "gravel", count: 3 }], "gravel", HOME));
  assert.match(detail, /pickaxe was lost 3 times.*remade 2 times/u);
  assert.equal(remade, 2);
  assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "gravel")?.count, 3);
  await nextEquip(context);
});

/** A stalled collect may gain one matching block; the final satisfied collect also reports a lost tool. */
function stageGravelCollect(runtime: FakeRuntime, asked: number, progress: { collects: number }): void {
  const requested = asked - progress.collects;
  const last = requested === 1;
  const error = "[COLLECTION_STALLED] stopped after one gain";
  const result = collectBlockResultSchema.parse({ status: last ? "succeeded" : "partial", ...(!last && { error }), collected: {
    requested, gained: 1, gainedByItem: { gravel: 1 }, blocksBroken: 1, lostDrops: 0,
    brokenAt: [{ ...HOME, distanceFromStart: 0.9 }],
    ...(last && { toolLost: { item: "stone_pickaxe", class: "pickaxe", remaining: null } }),
  } });
  const effect = () => {
    assert.equal(runtime.submitted.at(-1)?.input.count, requested);
    progress.collects += 1; runtime.addItem("gravel", 1);
    if (last) runtime.addItem("stone_pickaxe", -1); else stageGravelCollect(runtime, asked, progress);
  };
  if (last) runtime.succeedNext.collect_block = { result, effect };
  else runtime.failNext.collect_block = { status: "partial", error, result, effect };
}

for (const fixture of [
  { asked: 24, table: true }, { asked: 24, table: false }, { asked: 23, table: false }, { asked: 25, table: true },
]) test(`final replacement preserves the gather bound: ${fixture.asked} gravel, table ${fixture.table}`, async () => {
  const runtime = replacementRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [
    { name: "stone_pickaxe", count: 1 }, { name: "cobblestone", count: 3 }, { name: "stick", count: 2 },
    { name: "crafting_table", count: Number(fixture.table) }, { name: "oak_planks", count: fixture.table ? 0 : 4 },
  ].filter(({ count }) => count > 0) };
  const progress = { collects: 0 };
  stageGravelCollect(runtime, fixture.asked, progress);
  const context = gathering(runtime);
  const result = await gatherMaterials(context, [{ item: "gravel", count: fixture.asked }], "gravel", HOME);
  assert.equal(progress.collects, Math.min(24, fixture.asked));
  if (fixture.asked === 25) {
    assert.match(failedDetail(result), /after 24 rounds/u);
    assert.equal(runtime.submitted.filter(({ tool }) => tool === "craft_item").length, 0);
  } else {
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.equal(runtime.snapshot.inventory.find(({ name }) => name === "stone_pickaxe")?.count, 1);
    assert.equal(context.toolsLost?.has("pickaxe"), false);
    assert.deepEqual(runtime.submitted.filter(({ tool }) => tool === "craft_item").map(describeCall), [
      ...(!fixture.table ? ["craft crafting_table"] : []), "craft stone_pickaxe at table",
    ]);
  }
  await nextEquip(context);
});
