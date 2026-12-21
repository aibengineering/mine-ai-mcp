// Recipe dispatch after a proven source miss; recipe/drop fixtures use the shipped 1.21.4 game data.
import assert from "node:assert/strict";
import test from "node:test";
import itemTags from "#src/world/data/item-tags/1.21.4.json" with { type: "json" };
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import { botDataQueryResultSchema } from "#src/actions/query-bot-data/contract.ts";
import { collectAll } from "../gathering/fetch-farther.ts";
import { newKnowledge } from "../gathering/how-to-get.ts";
import { HostileInterruptions } from "../gathering/hostile-interruptions.ts";
import { McpBotRuntime, type CraftingNeeds, type ItemCount } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime, type FakeRecipe } from "../testing.ts";
import { collectRefusal, contextFor, HOUSE_RECIPES } from "./skill-fixtures.test.ts";

const MISS = "[NO_TARGET_IN_RANGE] none near";
const FAMILIES = [
  { target: "stone_pickaxe", count: 1, leaves: ["cobblestone", "cobbled_deepslate"], blocks: ["stone", "deepslate"], units: 3 },
  { target: "stick", count: 16, leaves: ["birch_log", "oak_log"], blocks: ["birch_log", "oak_log"], units: 2 },
] as const;
type Family = typeof FAMILIES[number];

/** Two explicit valid recipe paths; live inventory is recalculated by the existing fake planner on every call. */
class VariantRuntime extends FakeRuntime {
  readonly avoidance: string[][] = [];
  readonly plans: Readonly<Record<string, FakeRecipe>>[];

  constructor(readonly family: Family) {
    super();
    this.simulateInventory = true;
    this.plans = family.leaves.map((leaf): Readonly<Record<string, FakeRecipe>> => family.target === "stone_pickaxe"
      ? { stone_pickaxe: { makes: 1, needs: [{ item: leaf, count: 3 }, { item: "stick", count: 2 }] } }
      : { stick: { makes: 4, needs: [{ item: `${leaf.slice(0, -4)}_planks`, count: 2 }] },
        [`${leaf.slice(0, -4)}_planks`]: { makes: 4, needs: [{ item: leaf, count: 1 }] } });
    this.recipes = this.plans[0]!;
    this.dropSources = { ...this.dropSources, cobbled_deepslate: [{ block: "deepslate", chance: 1, planted: false }] };
    this.harvestTools = { ...this.harvestTools, deepslate: ["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"] };
    this.snapshot = { ...this.snapshot, inventory: [{ name: "crafting_table", count: 1 },
      ...(family.target === "stone_pickaxe" ? [{ name: "wooden_pickaxe", count: 1 }, { name: "stick", count: 2 }] : [])] };
  }

  override async craftingNeeds(items: readonly ItemCount[], prefer: readonly string[] = [], avoid?: readonly string[]): Promise<CraftingNeeds> {
    const answers: CraftingNeeds[] = [];
    for (const plan of this.plans) {
      this.recipes = plan;
      answers.push(await super.craftingNeeds(items, prefer));
    }
    const ready = answers.findIndex((answer) => answer.status === "ready");
    const usable = answers.findIndex((answer) => !answer.missing.some(({ item }) => avoid?.includes(item)));
    const chosen = ready >= 0 ? ready : usable >= 0 ? usable : 0;
    this.recipes = this.plans[chosen]!;
    if (avoid !== undefined) this.avoidance.push([...avoid]);
    return answers[chosen]!;
  }
}

/** Receipt and effect bypass the ordinary self-drop fake; deepslate drops cobbled_deepslate (block-drops/1.21.4.json). */
function alternativeDrop(runtime: VariantRuntime): void {
  if (runtime.family.target !== "stone_pickaxe") return;
  const result = collectBlockResultSchema.parse({ status: "succeeded", collected: {
    requested: 3, gained: 3, gainedByItem: { cobbled_deepslate: 3 }, blocksBroken: 3,
    brokenAt: [1, 2, 3].map((x) => ({ x, y: 64, z: 0, distanceFromStart: x })),
  } });
  runtime.succeedNext.collect_block = { result, effect: () => runtime.addItem("cobbled_deepslate", 3) };
}

/** Queue the first source miss after the optional dirt gain, without replacing inventory on the next round. */
function missFirst(runtime: VariantRuntime, dirt: boolean, both: boolean, effect?: () => void): void {
  const install = () => {
    runtime.failNext.collect_block = { error: MISS, effect: () => {
      effect?.();
      if (both) runtime.failNext.collect_block = { error: MISS };
      else alternativeDrop(runtime);
    } };
  };
  if (dirt) runtime.succeedEffects.collect_block = (input) => { if (input.block_name === "dirt") install(); };
  else install();
}

/** Run the public additive request with the shared skill/body fixture. */
function getVariant(runtime: VariantRuntime, dirt = false) {
  return runStep({ skill: "get_items", items: [...(dirt ? [{ item: "dirt", count: 1 }] : []), { item: runtime.family.target, count: runtime.family.count }] }, contextFor(runtime));
}

const collections = (runtime: FakeRuntime) => runtime.submitted.filter(({ tool }) => tool === "collect_block").map(({ input }) => [input.block_name, input.count]);
const count = (runtime: FakeRuntime, item: string) => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);

for (const family of FAMILIES) for (const dirt of [false, true]) for (const both of [false, true]) {
  test(`${family.target}: ${both ? "exhausted alternatives and fresh-call recovery" : "alternative completes original bill"}${dirt ? " after a retained dirt gain" : ""}`, async () => {
    const runtime = new VariantRuntime(family);
    const beforeCraft: number[] = [];
    runtime.succeedEffects.craft_item = () => { if (family.target === "stone_pickaxe") assert.equal(count(runtime, "stick"), 0); };
    const submit = runtime.submit.bind(runtime);
    runtime.submit = async (tool, input) => {
      if (tool === "craft_item" && family.target === "stone_pickaxe") beforeCraft.push(count(runtime, "cobbled_deepslate"));
      return submit(tool, input);
    };
    missFirst(runtime, dirt, both);
    const result = await getVariant(runtime, dirt);
    assert.deepEqual(collections(runtime), [...(dirt ? [["dirt", 1]] : []), [family.blocks[0], family.units], [family.blocks[1], family.units]]);
    assert.ok(runtime.avoidance.some((avoid) => avoid.includes(family.leaves[0])));
    if (family.target === "stone_pickaxe") assert.ok(runtime.avoidance.every((avoid) => !avoid.includes("stone")));
    assert.equal(count(runtime, "dirt"), dirt ? 1 : 0);
    if (!both) {
      assert.equal(result.status, "done", JSON.stringify(result));
      assert.equal(count(runtime, family.target), family.count);
      assert.equal(count(runtime, family.leaves[1]), 0);
      if (family.target === "stone_pickaxe") assert.deepEqual(beforeCraft, [3]);
      return;
    }
    assert.equal(result.status, "failed");
    assert.match(result.detail, /no usable alternative recipe/u);
    assert.ok(result.detail.includes(`no ${family.blocks[0]} within`) && result.detail.includes(`no ${family.blocks[1]} within`), result.detail);
    assert.match(result.detail, /explore.*use another material.*another task/u);
    assert.ok(result.detail.includes(`still missing ${family.count} ${family.target}`), result.detail);
    if (dirt) assert.match(result.detail, /carried now: 1 dirt/u);
    assert.equal(count(runtime, family.target), 0);
    assert.equal(count(runtime, "stick"), family.target === "stone_pickaxe" ? 2 : 0);
    runtime.succeedEffects.collect_block = undefined;
    runtime.addItem("stick", family.target === "stone_pickaxe" ? 2 - count(runtime, "stick") : 0);
    const start = runtime.submitted.length;
    const retry = await getVariant(runtime);
    assert.equal(retry.status, "done", JSON.stringify(retry));
    assert.equal(count(runtime, family.target), family.count);
    assert.equal(runtime.submitted.slice(start).find(({ tool }) => tool === "collect_block")?.input.block_name, family.blocks[0]);
  });
}

for (const both of [false, true]) test(`live stock consumed between plans: ${both ? "oak absent" : "two fresh oak logs"}`, async () => {
  const runtime = new VariantRuntime(FAMILIES[1]);
  runtime.addItem("birch_log", 1);
  runtime.addItem("oak_log", 1);
  missFirst(runtime, true, both, () => runtime.addItem("oak_log", -1));
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    if (tool === "craft_item") assert.equal(count(runtime, "oak_log"), 2, "no craft before both fresh inputs arrive");
    return submit(tool, input);
  };
  const result = await getVariant(runtime, true);
  assert.deepEqual(collections(runtime), [["dirt", 1], ["birch_log", 1], ["oak_log", 2]]);
  assert.equal(count(runtime, "dirt"), 1);
  assert.equal(count(runtime, "oak_log"), 0);
  assert.equal(result.status, both ? "failed" : "done", JSON.stringify(result));
  assert.equal(count(runtime, "stick"), both ? 0 : 16);
  if (both) {
    assert.equal(runtime.submitted.some(({ tool }) => tool === "craft_item"), false);
    assert.match(result.detail, /carried now: 1 dirt.*still missing 16 stick/u);
    assert.ok(result.detail.includes("birch_log") && result.detail.includes("oak_log"), result.detail);
  }
});

test("inputs lost before craft readiness keep the exhausted source context", async () => {
  const runtime = new VariantRuntime(FAMILIES[1]);
  missFirst(runtime, false, false);
  const needs = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = async (items, prefer, avoid) => {
    if (avoid === undefined && runtime.avoidance.some((past) => past.includes("birch_log")) && count(runtime, "oak_log") === 2) runtime.addItem("oak_log", -2);
    return needs(items, prefer, avoid);
  };
  const result = await getVariant(runtime);
  assert.equal(result.status, "failed");
  assert.match(result.detail, /nothing left to gather, craft or smelt/u);
  assert.match(result.detail, /birch_log within 64 blocks/u);
  assert.equal(runtime.submitted.some(({ tool }) => tool === "craft_item"), false);
});

for (const status of ["unknown", "uncraftable", "planner_failed"] as const) test(`planner ${status} retains the last source failure`, async () => {
  const runtime = new VariantRuntime(FAMILIES[1]);
  const needs = runtime.craftingNeeds.bind(runtime);
  let failedSource = false;
  runtime.craftingNeeds = async (items, prefer, avoid) => failedSource ? { status, missing: [] } : needs(items, prefer, avoid);
  missFirst(runtime, false, false, () => { failedSource = true; });
  const result = await getVariant(runtime);
  assert.equal(result.status, "failed");
  assert.match(result.detail, /cannot work out how to craft/u);
  assert.match(result.detail, /birch_log within 64 blocks/u);
  assert.deepEqual(collections(runtime), [["birch_log", 2]]);
});

/** Action-shaped metadata goes through the real adapter; no fictional 256-row transport pages. */
function queryEvidence(runtime: FakeRuntime, protectedRead: boolean, rowsCount: number, evidence: "complete" | "truncated" | "absent"): void {
  const adapter = McpBotRuntime.over({ close: async () => {}, callTool: async ({ arguments: input }) => {
    const isProtected = String(input?.sql).includes("protected_regions");
    const columns = isProtected ? ["id", "label", "owner", "min_x", "min_y", "min_z", "max_x", "max_y", "max_z"] : ["x", "z", "water"];
    const rows = isProtected ? Array.from({ length: protectedRead ? rowsCount : 0 }, (_, id) => [id, "home", "Alex", -100, 0, -100, -90, 80, -90])
      : Array.from({ length: protectedRead ? 0 : rowsCount }, (_, id) => [300 + id * 160, 8, 0]);
    const full = botDataQueryResultSchema.parse({ columns, rows, returnedRows: rows.length, truncated: isProtected === protectedRead && evidence === "truncated" });
    const query = isProtected === protectedRead && evidence === "absent" ? { columns, rows } : full;
    return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query } } } } };
  } }, "Ayla");
  runtime.readSeenPlaces = (block, from, beyond, limit, dimension) => adapter.readSeenPlaces(block, from, beyond, limit, dimension ?? "overworld");
  runtime.readProtectedRegions = () => adapter.readProtectedRegions();
}

for (const protectedRead of [false, true]) for (const rows of [0, 1]) for (const evidence of ["complete", "truncated", "absent"] as const) {
  test(`query completeness reaches recipe dispatch: ${protectedRead ? "protected" : "source"}/${rows}/${evidence}`, async () => {
    const runtime = new VariantRuntime(FAMILIES[1]);
    runtime.failures.collect_block = MISS;
    queryEvidence(runtime, protectedRead, rows, evidence);
    const result = await getVariant(runtime);
    assert.equal(result.status, "failed");
    assert.equal(collections(runtime).some(([block]) => block === "oak_log"), evidence === "complete", `${protectedRead}/${rows}/${evidence}`);
    assert.match(result.detail, /birch_log/u);
  });
}

for (const history of ["different block", "navigation failure", "underwater refusal", "other dimension"]) {
  test(`opaque tried history cannot switch a crafted leaf: ${history}`, async () => {
    const runtime = new VariantRuntime(FAMILIES[1]);
    const block = history === "different block" ? "spruce_log" : "birch_log";
    const dimension = history === "other dimension" ? "the_nether" : "overworld";
    runtime.snapshot = { ...runtime.snapshot, dimension };
    runtime.alsoSeen = { [block]: [{ dimension, x: 300, z: 8 }] };
    runtime.failures.collect_block = history === "underwater refusal" ? "[TARGETS_UNDER_WATER] never mines under water" : MISS;
    if (history === "navigation failure") runtime.failures.navigate = "[NO_PATH] blocked";
    const context = { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
    await collectAll(context, [[block, 1]], "earlier task", newKnowledge());
    delete runtime.failures.navigate;
    runtime.failures.collect_block = MISS;
    runtime.snapshot = { ...runtime.snapshot, dimension: "overworld" };
    runtime.alsoSeen = { birch_log: [{ dimension: "overworld", x: 300, z: 8 }] };
    const result = await getVariant(runtime);
    assert.equal(result.status, "failed");
    assert.equal(collections(runtime).some(([name]) => name === "oak_log"), false, history);
    assert.equal(runtime.submitted.some(({ tool }) => tool === "craft_item"), false);
  });
}

/** Ordinary stops must retain their failure, not turn explanatory `unavailable` into recipe permission. */
function safetyStop(runtime: VariantRuntime, kind: string, controller: AbortController): RegExp {
  runtime.failures.collect_block = MISS;
  runtime.seen = { birch_log: { dimension: "overworld", x: 300, z: 8 } };
  if (kind === "slow" || kind === "deep") runtime.failures.navigate = kind === "slow" ? "[NAVIGATION_SLOW] slow" : "[NAVIGATION_DEEP_WATER] deep";
  if (kind === "slow" || kind === "abort") runtime.failNext.collect_block = { error: MISS, effect: () => { if (kind === "abort") controller.abort(); else runtime.addItem("stick", 1); } };
  if (kind === "wet") runtime.seen = { birch_log: { dimension: "overworld", x: 300, z: 8, waterShare: 0.9 } };
  if (kind === "water") runtime.waterAlong = async () => ({ chunks: 1, share: 1 });
  if (kind === "budget") runtime.alsoSeen = { birch_log: Array.from({ length: 6 }, (_, id) => ({ dimension: "overworld", x: 300 + id * 160, z: 8 })) };
  if (kind === "incomplete") runtime.readSeenPlaces = async () => ({ values: [], complete: false });
  if (["underwater", "tool", "error", "death"].includes(kind)) {
    runtime.seen = {};
    // The tool refusal is the receipt's flag, built by the runtime's settle; only the first collect's answer carries the receipt, later ones the text.
    if (kind === "tool") runtime.failures.collect_block = collectRefusal("all sealed, tool").error;
    else runtime.failures.collect_block = kind === "underwater" ? "[TARGETS_UNDER_WATER] never mines under water"
      : kind === "death" ? "[BOT_DIED] died" : "[OTHER] failed";
    if (kind === "tool") runtime.failNext.collect_block = collectRefusal("all sealed, tool");
  }
  if (kind === "dimension") runtime.readProtectedRegions = async () => {
    runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" };
    return { values: [], complete: true };
  };
  return kind === "slow" ? /NAVIGATION_SLOW/u : kind === "deep" || kind === "water" ? /across the water/u
    : kind === "wet" ? /mostly water/u : kind === "underwater" ? /TARGETS_UNDER_WATER/u
      : kind === "tool" ? /no carried tool/u : kind === "error" ? /OTHER/u : kind === "death" ? /BOT_DIED/u : /birch_log/u;
}

for (const kind of ["slow", "deep", "wet", "water", "underwater", "tool", "error", "death", "abort", "incomplete", "dimension", "budget"]) {
  test(`safety and incomplete searches never dispatch an alternative: ${kind}`, async () => {
    const runtime = new VariantRuntime(FAMILIES[1]);
    const controller = new AbortController();
    const detail = safetyStop(runtime, kind, controller);
    const result = await runStep({ skill: "get_items", items: [{ item: "stick", count: 16 }] }, contextFor(runtime, { signal: controller.signal }));
    assert.notEqual(result.status, "done", kind);
    if (result.status !== "stopped") assert.match(result.detail, detail, kind);
    assert.equal(collections(runtime).some(([block]) => block === "oak_log"), false, kind);
    assert.equal(count(runtime, "stick"), kind === "slow" ? 1 : 0);
    if (kind === "slow") assert.equal(collections(runtime).length, 1, "slow walk ends even after partial gain");
    if (kind === "abort") assert.equal(result.status, "stopped");
  });
}

test("an exact shared source demand cannot be replaced by another recipe leaf", async () => {
  const runtime = new VariantRuntime(FAMILIES[1]);
  runtime.failures.collect_block = MISS;
  const result = await runStep({ skill: "get_items", items: [{ item: "birch_log", count: 1 }, { item: "stick", count: 16 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.deepEqual(collections(runtime), [["birch_log", 3]]);
  assert.ok(runtime.avoidance.every((avoid) => avoid.length === 0));
  assert.match(result.detail, /birch_log/u);
  assert.equal(count(runtime, "stick"), 0);
});

test("same-hostile limit retains its stop before any variant fetch", async () => {
  const runtime = new VariantRuntime(FAMILIES[1]);
  const hostile = "[HOSTILE_CONTACT] evade response for zombie#9 at 1,64,2 (3 blocks)";
  runtime.failures.collect_block = hostile;
  const interruptions = new HostileInterruptions(() => 0);
  interruptions.note(hostile);
  interruptions.note(hostile);
  const result = await runStep({ skill: "get_items", items: [{ item: "stick", count: 16 }] }, contextFor(runtime, { hostileInterruptions: interruptions }));
  assert.equal(result.status, "failed");
  assert.match(result.detail, /interrupted gathering 3 times/u);
  assert.deepEqual(collections(runtime), [["birch_log", 2]]);
});

test("newly lost harvest tool is locally remade before source work, and its third loss stops", async () => {
  for (const losses of [1, 3]) for (const failedCraft of (losses === 1 ? [false, true] : [false])) {
    const runtime = new VariantRuntime(FAMILIES[0]);
    for (const plan of runtime.plans) Object.assign(plan, { wooden_pickaxe: HOUSE_RECIPES.wooden_pickaxe });
    runtime.addItem("oak_planks", 6);
    runtime.addItem("stick", 4);
    let remaining = losses;
    const lose = () => {
      runtime.failNext.collect_block = { error: MISS, result: collectBlockResultSchema.parse({ status: "failed", error: MISS, collected: {
        requested: 3, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [],
        toolLost: { item: "wooden_pickaxe", class: "pickaxe", remaining: null },
      } }), effect: () => { runtime.addItem("wooden_pickaxe", -1); remaining -= 1; } };
    };
    lose();
    runtime.succeedEffects.craft_item = () => { if (remaining > 0) lose(); };
    if (failedCraft) runtime.failNext.craft_item = { error: "[CRAFT_EXECUTION_FAILED] tool craft failed" };
    const result = await getVariant(runtime);
    assert.equal(result.status, losses === 1 && !failedCraft ? "done" : "failed", JSON.stringify(result));
    assert.notEqual(result.status, "stopped");
    assert.equal(collections(runtime).some(([block]) => block === "deepslate"), false);
    const work = runtime.submitted.filter(({ tool }) => tool === "collect_block" || tool === "craft_item");
    assert.equal(work[1]?.tool, "craft_item", "replacement precedes another collect");
    if (losses === 3) assert.match(result.detail, /lost 3 times.*remade 2 times/u);
    if (failedCraft) assert.match(result.detail, /CRAFT_EXECUTION_FAILED/u);
  }
});

test("rare-drop budget stops before switching an exhausted recipe leaf", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { golden_apple: { makes: 1, needs: [{ item: "apple", count: 1 }, { item: "gold_ingot", count: 8 }] } };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "gold_ingot", count: 8 }, { name: "crafting_table", count: 1 }] };
  runtime.dropSources = { apple: [{ block: "oak_leaves", chance: 0.005, planted: false }] };
  runtime.failNext.collect_block = { error: MISS, result: collectBlockResultSchema.parse({ status: "failed", error: MISS, collected: {
    requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 64,
    brokenAt: Array.from({ length: 64 }, (_, x) => ({ x, y: 64, z: 0, distanceFromStart: x })),
  } }) };
  const result = await runStep({ skill: "get_items", items: [{ item: "golden_apple", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.detail, /broke 64 oak_leaves without gaining apple/u);
  assert.deepEqual(collections(runtime), [["oak_leaves", 1]]);
});

test("a fetch whose fence craft would spend the kept planks collects the two logs, then stops with the replacement guard's sentence", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = HOUSE_RECIPES;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 20 }, { name: "oak_log", count: 2 }, { name: "crafting_table", count: 1 }] };
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    // Same carried-intermediate seam as get-items.test.ts: the game craft spends six carried planks.
    if (tool === "craft_item") runtime.addItem("oak_planks", -6);
    return submit(tool, input);
  };
  runtime.failures.collect_block = MISS;
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_fence", count: 3 }] }, contextFor(runtime));
  // The ReplacementGuard (`kept-replacement.ts`, phase5-poc's: main has no such guard) holds a craft that takes carried
  // planks: the planks are fetched first and, none being near, the step stops naming the craft instead of using them up
  // (the same stop as `get-items-walks-and-means.test.ts`, "not a means fetch"). Main alone ended "done, used 6 oak_planks".
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.detail, /^oak_fence would be crafted from 6 of the oak_planks you carry, and no more oak_planks could be got/u);
  assert.deepEqual(collections(runtime), [["oak_log", 2]]);
  assert.equal(count(runtime, "oak_fence"), 0);
});

test("variant setbacks consume the existing 24 rounds without losing partial gains", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "crafting_table", count: 1 }] };
  // Logs tag supplies >24 distinct game ingredients; the fixture scripts a different valid wood path per round.
  const woods = Object.entries(itemTags.tags).filter(([tag]) => tag.endsWith("_logs"));
  const leaves = woods.flatMap(([tag, logs]) => logs.map((log) => ({ log, planks: `${tag.slice(0, -5)}_planks` })));
  assert.ok(leaves.length > 24);
  const ordinary = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = async (items, prefer, avoid: readonly string[] = []) => {
    const leaf = leaves.find(({ log }) => !avoid.includes(log)) ?? leaves[0]!;
    runtime.recipes = { stick: { makes: 4, needs: [{ item: leaf.planks, count: 2 }] }, [leaf.planks]: { makes: 4, needs: [{ item: leaf.log, count: 1 }] } };
    return ordinary(items, prefer);
  };
  const miss = () => { runtime.failNext.collect_block = { error: MISS, effect: () => {
    if (collections(runtime).length % 2 === 1) runtime.addItem("stick", 1);
    miss();
  } }; };
  miss();
  const result = await runStep({ skill: "get_items", items: [{ item: "stick", count: 100 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.detail, /still missing 88 stick after 24 rounds/u);
  assert.equal(count(runtime, "stick"), 12);
  assert.equal(collections(runtime).length, 24);
  assert.equal(new Set(collections(runtime).map(([block]) => block)).size, 24);
});
