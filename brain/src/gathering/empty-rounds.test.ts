// A gathering round that does no action and changes nothing planning reads ends the gathering at once, and the failure
// carries the refusal that caused it (plan 2026-12-07-l4b-empty-gather-rounds, spec 2026-12-07-l4b-empty-gather-rounds).
import assert from "node:assert/strict";
import test from "node:test";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import type { ItemCount } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { collectRefusal, contextFor, describeCall, GLASS_RECIPES, HOUSE_RECIPES, type CollectRefusalShape } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { gatherMaterials, stallReason, type GatherContext, type GatherResult } from "./gather-materials.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";
import { newKnowledge } from "./how-to-get.ts";
import { planRound, type Round, type SmeltJob } from "./plan-round.ts";

const LOG = [{ item: "oak_log", count: 1 }];
const STICKS = { item: "stick", count: 4 };
const STALL = /then no round could act|cannot go on gathering/u;
const HOSTILE = "[HOSTILE_CONTACT] fight response for zombie#1 at 1,64,1 (3.0 blocks)";
/** How a fetch opens when no oak log is near and no farther place is known. */
const NO_PLACE_KNOWN = "no oak_log within 64 blocks that you may take, and you know of none farther away outside protected areas: explore for it";
type Failed = Extract<GatherResult, { readonly status: "failed" }>;

/** A gathering context with its own interruption history and a still clock. */
function gathering(runtime: FakeRuntime): GatherContext {
  return { ...contextFor(runtime), hostileInterruptions: new HostileInterruptions(() => 0) };
}

/** Gathers `bill` from where the bot stands. */
function gather(runtime: FakeRuntime, bill: readonly ItemCount[], keep: readonly ItemCount[] = []): Promise<GatherResult> {
  return gatherMaterials(gathering(runtime), bill, "supplies", runtime.snapshot.position, keep);
}

/** The result, asserted to be a failure. */
function asFailed(result: GatherResult): Failed {
  assert.equal(result.status, "failed", JSON.stringify(result));
  return result as Failed;
}

/** The failure's own words, after the "got ... so far ...; still missing ...: " list of what came before. */
function ownPart(detail: string): string {
  return detail.replace(/^got .*? so far \(carried now: [^)]*\); still missing [^:]*: /u, "");
}

/** Counts every question put to the crafting planner. */
function countPlannerCalls(runtime: FakeRuntime): { calls: number } {
  const counted = { calls: 0 };
  const ordinary = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = (items, prefer) => {
    counted.calls += 1;
    return ordinary(items, prefer);
  };
  return counted;
}

/** Every wooden thing comes from the very log whose collect is refused: nothing can be made once it is sealed. */
function sealedWoodRuntime(carriedItems: FakeRuntime["snapshot"]["inventory"] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const { crafting_table, wooden_pickaxe, oak_planks, stick } = HOUSE_RECIPES;
  runtime.recipes = { crafting_table, wooden_pickaxe, oak_planks, stick };
  runtime.snapshot = { ...runtime.snapshot, inventory: carriedItems };
  return runtime;
}

const SEALED_CASES: readonly { readonly shape: CollectRefusalShape; readonly hostileFirst?: true }[] = [
  { shape: "routing refusal" }, { shape: "all sealed, tool" }, { shape: "routing refusal", hostileFirst: true },
];

for (const { shape, hostileFirst } of SEALED_CASES) {
  test(`a sealed source with no tool material ends at the explore words after one collect (${shape}${hostileFirst ? ", after a hostile contact" : ""})`, async () => {
    const runtime = sealedWoodRuntime();
    const refusal = collectRefusal(shape, "oak_log");
    const seal = (): void => { runtime.failNext.collect_block = refusal; };
    if (hostileFirst) runtime.failNext.collect_block = { error: HOSTILE, effect: seal };
    else seal();
    const planner = countPlannerCalls(runtime);
    const result = asFailed(await gather(runtime, LOG));
    const spentCalls = planner.calls;
    assert.deepEqual(runtime.submitted.map(describeCall), Array(hostileFirst ? 2 : 1).fill("collect oak_log"));
    // With nothing listed before it, the refusal opens the whole text, so its code is read.
    const said = hostileFirst ? ownPart(result.detail) : result.detail;
    assert.ok(said.startsWith(NO_PLACE_KNOWN), result.detail);
    assert.equal(result.detail.split(refusal.error).length, 2, "the refusal is said once");
    // A hostile contact heads no later failure, and its step is never judged for the tool.
    assert.equal(said.includes("HOSTILE_CONTACT"), false, result.detail);

    const knowledge = newKnowledge();
    const { tools } = refusal.result.sealed as { tools: string[] };
    knowledge.sealedBy.set("oak_log", { toolClass: "pickaxe", tools, retried: false });
    planner.calls = 0;
    await planRound(runtime, LOG, [], knowledge);
    // The refused round's plan and the tool question after its collect, never 23 empty rounds; the hostile contact adds
    // one plan.
    assert.ok(spentCalls <= (hostileFirst ? 4 : 3) * planner.calls, `${spentCalls} planner calls, one plan takes ${planner.calls}`);
  });
}

test("next action after a stall: a fresh get_items collects the item", async () => {
  // Kept behaviour, green before this plan too: a new gathering starts with fresh knowledge.
  const runtime = sealedWoodRuntime();
  runtime.failNext.collect_block = collectRefusal("routing refusal", "oak_log");
  asFailed(await gather(runtime, LOG));
  const result = await runStep({ skill: "get_items", items: LOG }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.submitted.map(describeCall).at(-1), "collect oak_log");
});

test("a circular tool refusal with a placed table ends at the explore words, no walk to the table", async () => {
  const runtime = sealedWoodRuntime();
  runtime.world.set("3,64,0", "crafting_table");
  runtime.failNext.collect_block = collectRefusal("routing refusal", "oak_log");
  const result = asFailed(await gather(runtime, LOG));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect oak_log"]);
  assert.ok(result.detail.startsWith(NO_PLACE_KNOWN), result.detail);
});

/** Trial 1 (live 2026-12-11): oak logs seen `count` places away, nearest first. */
function seenFarther(count: number): FakeRuntime {
  const runtime = sealedWoodRuntime();
  runtime.alsoSeen = { oak_log: Array.from({ length: count }, (_, index) => ({ dimension: "overworld", x: 300 + index * 160, z: 8 })) };
  return runtime;
}

test("the refused oak nearest and birch loaded farther: the question the next round asks, so no bare stall", async () => {
  const runtime = sealedWoodRuntime();
  runtime.world.set("2,64,0", "oak_log");
  runtime.world.set("9,64,0", "birch_log");
  // With no wood carried and equal seen counts the real planner names the first preferred wood.
  Object.assign(runtime, { craftingNeeds: async (_items: unknown, prefer: readonly string[] = []) => ({ status: "missing_materials", missing: [{ item: prefer[0] ?? "oak_log", count: 1 }] }) });
  runtime.failNext.collect_block = collectRefusal("routing refusal", "oak_log");
  const result = asFailed(await gather(runtime, LOG));
  assert.ok(result.detail.startsWith(NO_PLACE_KNOWN), result.detail);
});

test("trial 1 replay: six known places refused: the D4 words, then the stall", async () => {
  const runtime = seenFarther(6);
  const refusal = collectRefusal("routing refusal", "oak_log");
  const refuse = (): void => { runtime.failNext.collect_block = { ...refusal, effect: refuse }; };
  refuse();
  const result = asFailed(await gather(runtime, LOG));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect oak_log", ...Array(5).fill(["navigate", "collect oak_log"]).flat()]);
  const said = ownPart(result.detail);
  assert.match(said, /^no oak_log within 64 blocks; you saw some /u);
  assert.match(said, /go_to 1100 8 .*; then no round could act: crafting_table needs /u);
  assert.equal(result.detail.split(refusal.error).length, 2, "the refusal is said once");
  // The next action from where the walks ended: the places refused are not walked again, and the fetch ends.
  delete runtime.failNext.collect_block;
  const next = await runStep({ skill: "get_items", items: LOG }, contextFor(runtime));
  assert.equal(next.status, "done", JSON.stringify(next));
});

/** Stock-only planks and a table standing near: the sticks of the bill are one walk and one craft away. */
function stickRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const { stick, crafting_table } = HOUSE_RECIPES;
  runtime.recipes = { stick, crafting_table };
  // Planning counts a table's four planks even beside a placed one: six keep the first round from collecting.
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 6 }] };
  runtime.world.set("3,64,0", "crafting_table");
  return runtime;
}

/**
 * No live source: guards a planner race. The runtime's planner reads only the inventory; here it answers "missing" for
 * the two reads at the station (the load's batch, then its one item) while the stock has not changed.
 */
function refuseCraftAtStation(runtime: FakeRuntime): void {
  let refusals = 0;
  runtime.succeedEffects.navigate = () => { refusals = 2; };
  const ordinary = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = async (items, prefer) => {
    if (refusals === 0 || items.length !== 1 || items[0]!.item !== STICKS.item) return ordinary(items, prefer);
    refusals -= 1;
    return { status: "missing_materials", missing: [{ item: "oak_planks", count: 2 }] };
  };
}

test("race: a craft ready in planning but not at the station ends at once (no live source)", async () => {
  const runtime = stickRuntime();
  refuseCraftAtStation(runtime);
  const result = asFailed(await gather(runtime, [STICKS]));
  assert.deepEqual(runtime.submitted.map(describeCall), ["navigate"]);
  assert.match(result.detail, /^cannot go on gathering 4 stick: stick was not ready to craft when tried/u);
});

/** One gathering into the N2 stall, aborted during its `abortAt`th planner read; how many reads it made. */
async function stallReading(abortAt: number): Promise<{ readonly result: GatherResult; readonly reads: number }> {
  const runtime = stickRuntime();
  refuseCraftAtStation(runtime);
  const controller = new AbortController();
  const ordinary = runtime.craftingNeeds.bind(runtime);
  let reads = 0;
  runtime.craftingNeeds = async (items, prefer) => {
    reads += 1;
    if (reads === abortAt) controller.abort();
    return ordinary(items, prefer);
  };
  const result = await gatherMaterials({ ...gathering(runtime), signal: controller.signal }, [STICKS], "supplies", runtime.snapshot.position);
  return { result, reads };
}

test("an abort while the reason is read stops the gathering instead of failing it", async () => {
  // The reason is the stall's last planner read.
  const whole = await stallReading(0);
  assert.match(asFailed(whole.result).detail, STALL);
  assert.deepEqual((await stallReading(whole.reads)).result, { status: "stopped" });
});

const BROKE = "[TOOL_TIER_LOST] wooden_shovel was lost; family: shovel.";

/** A partial gravel collect's receipt that reports the shovel broken, as the collect contract states it. */
function shovelLossReceipt(error: string): Record<string, unknown> {
  return collectBlockResultSchema.parse({ status: "partial", error, collected: {
    requested: 2, gained: 1, gainedByItem: { gravel: 1 }, blocksBroken: 1, lostDrops: 0,
    brokenAt: [{ x: 0, y: 64, z: 1, distanceFromStart: 1.6 }],
    toolLost: { item: "wooden_shovel", class: "shovel", remaining: null },
  } });
}

/**
 * Round 1 collects half the gravel and ends with `error`; `then` scripts round 2's collect; round 3 meets the stall.
 * No live source: the stall is {@link refuseCraftAtStation}'s planner race.
 */
async function stallAfterCollect(error: string, result?: Record<string, unknown>, then?: (runtime: FakeRuntime) => void): Promise<string> {
  const runtime = stickRuntime();
  refuseCraftAtStation(runtime);
  runtime.failNext.collect_block = { error, ...(result !== undefined && { result, status: "partial" }), effect: () => {
    runtime.addItem("gravel", 1);
    then?.(runtime);
  } };
  const { detail } = asFailed(await gather(runtime, [STICKS, { item: "gravel", count: 2 }]));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel", "collect gravel", "navigate"]);
  return detail;
}

test("a collect that succeeds clears the earlier refusal", async () => {
  const miss = "[NO_TARGET_IN_RANGE] No gravel within 64 blocks.";
  const detail = await stallAfterCollect(miss, undefined, (runtime) => {
    runtime.succeedNext.collect_block = { result: {}, effect: () => runtime.addItem("gravel", 1) };
  });
  assert.match(ownPart(detail), /^cannot go on gathering 4 stick: /u, detail);
  assert.doesNotMatch(ownPart(detail), /NO_TARGET_IN_RANGE|within/u);
});

/** Round 2 gets the last gravel but ends in a hostile contact, which keeps whatever refusal came before it. */
function thenHostile(runtime: FakeRuntime): void {
  runtime.failNext.collect_block = { error: HOSTILE, effect: () => runtime.addItem("gravel", 1) };
}

for (const { name, error, result } of [
  { name: "a collect stalled after a gain", error: "[COLLECTION_STALLED] stopped after one gain" },
  { name: "a broken tool the runtime reports", error: BROKE, result: shovelLossReceipt(BROKE) },
]) {
  test(`${name} heads a later stall, once, past a hostile contact`, async () => {
    const detail = await stallAfterCollect(error, result, thenHostile);
    assert.ok(ownPart(detail).startsWith(`${error}; then no round could act: stick was not ready to craft when tried`), detail);
    assert.equal(detail.split(error).length, 2, "its setback entry is dropped from the list");
    assert.ok(detail.includes(`setback (${HOSTILE})`), "other setbacks stay listed");
  });
}

// The two shovel-less shapes guard spec D3's exclusions; neither a hostile contact whose receipt reports a loss nor a
// tier loss with no receipt has a live record (unverified).
for (const { name, error, result } of [
  { name: "a hostile contact", error: HOSTILE },
  { name: "a hostile contact that broke a tool", error: HOSTILE, result: shovelLossReceipt(HOSTILE) },
  { name: "a lost tool tier with no loss evidence", error: BROKE },
]) {
  test(`${name} never heads a later stall`, async () => {
    // The second round's hostile contact clears nothing: a refusal set by the first would still head the stall.
    const detail = await stallAfterCollect(error, result, thenHostile);
    assert.match(ownPart(detail), /^cannot go on gathering 4 stick: /u, detail);
  });
}

test("a filled bucket clears the earlier refusal", async () => {
  // No live source for the stall (the planner race); the bucket handed over with the gravel only arranges the fill.
  const runtime = stickRuntime();
  refuseCraftAtStation(runtime);
  runtime.recipes = { ...runtime.recipes, bucket: { makes: 1, needs: [{ item: "iron_ingot", count: 3 }] } };
  runtime.addItem("iron_ingot", 3);
  runtime.failNext.collect_block = { error: "[COLLECTION_STALLED] stopped after one gain", effect: () => {
    runtime.addItem("gravel", 1);
    runtime.addItem("bucket", 1);
    thenHostile(runtime);
  } };
  const { detail } = asFailed(await gather(runtime, [STICKS, { item: "gravel", count: 2 }, { item: "water_bucket", count: 1 }]));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect gravel", "use_bucket", "collect gravel", "navigate"]);
  assert.match(ownPart(detail), /^cannot go on gathering 4 stick: /u, detail);
});

test("a stock change on the walk lets the next round run", async () => {
  // Kept behaviour, green before this plan too: a walk can spend a carried block as scaffold (live 2026-10-01, with
  // dirt; planks spent that way are unverified).
  const runtime = stickRuntime();
  runtime.succeedEffects.navigate = () => {
    delete runtime.succeedEffects.navigate;
    runtime.addItem("oak_planks", -5);
  };
  const result = await gather(runtime, [STICKS]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.doesNotMatch(result.detail, STALL);
  assert.deepEqual(runtime.submitted.map(describeCall), ["navigate", "collect oak_planks", "navigate", "craft stick"]);
});

test("the 24-round failure names its last refusal", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  let round = 0;
  const stallAgain = (): void => {
    round += 1;
    runtime.failNext.collect_block = { error: `[COLLECTION_STALLED] stop ${round}`, effect: () => {
      runtime.addItem("gravel", 1);
      stallAgain();
    } };
  };
  stallAgain();
  const { detail } = asFailed(await gather(runtime, [{ item: "gravel", count: 30 }]));
  assert.equal(detail, "still missing 6 gravel after 24 rounds of gathering; last refusal: [COLLECTION_STALLED] stop 24");
});

test("an own item left unreplaced is the last refusal, and later hostile contacts do not replace it", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = { iron_pickaxe: { makes: 1, needs: [{ item: "iron_ingot", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.smelting = { iron_ingot: ["raw_iron"] };
  runtime.harvestTools = { ...runtime.harvestTools, diamond_ore: ["iron_pickaxe"] };
  runtime.dropSources = { ...runtime.dropSources, diamond: [{ block: "diamond_ore", chance: 1, planted: false }] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [
    { name: "iron_ingot", count: 3 }, { name: "stick", count: 2 }, { name: "crafting_table", count: 1 }, { name: "furnace", count: 1 },
  ] };
  let mob = 0;
  const attack = (): void => {
    mob += 1;
    runtime.failNext.collect_block = { error: `[HOSTILE_CONTACT] fight response for zombie#${mob} at 1,64,1 (3.0 blocks)`, effect: attack };
  };
  // The pickaxe takes the kept ingots; fetching them again finds nothing near, then every collect is interrupted.
  runtime.succeedEffects.craft_item = () => {
    runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] No diamond_ore within 64 blocks.", effect: attack };
  };
  const { detail } = asFailed(await gather(runtime, [{ item: "diamond", count: 30 }], [{ item: "iron_ingot", count: 3 }]));
  assert.match(detail, /after 24 rounds of gathering; last refusal: no diamond_ore within /u);
});

/**
 * A diamond fetch whose harvest tool, an iron pickaxe, needs 3 iron ingots the bot can only smelt from raw iron
 * (plan 2026-12-13-l6fix-armour T1: set 56 stopped 56 times at "iron_pickaxe needs 3 iron_ingot" with the raw iron carried).
 */
function ironToolRuntime(carriedItems: FakeRuntime["snapshot"]["inventory"]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  // Sticks stay a leaf: the fake's planner expands every recipe to its leaves and counts no carried intermediate.
  runtime.recipes = {
    oak_planks: HOUSE_RECIPES.oak_planks,
    furnace: GLASS_RECIPES.furnace,
    iron_pickaxe: { makes: 1, needs: [{ item: "iron_ingot", count: 3 }, { item: "stick", count: 2 }] },
  };
  runtime.smelting = { iron_ingot: ["raw_iron"] };
  runtime.harvestTools = { ...runtime.harvestTools, diamond_ore: ["iron_pickaxe"] };
  runtime.dropSources = { ...runtime.dropSources, diamond: [{ block: "diamond_ore", chance: 1, planted: false }] };
  runtime.succeedEffects.collect_block = () => runtime.addItem("diamond", 1);
  runtime.snapshot = { ...runtime.snapshot, inventory: carriedItems };
  return runtime;
}

/** The tools the fetch called, in order, without where a craft stood. */
function calledTools(runtime: FakeRuntime): string[] {
  return runtime.submitted.map(describeCall).map((call) => call.replace(/ at table$/u, ""));
}

const IRON_KIT = [{ name: "raw_iron", count: 3 }, { name: "stick", count: 2 }, { name: "crafting_table", count: 1 }];
const DIAMOND = [{ item: "diamond", count: 1 }];
const TOOL_INPUT_STALL = /iron_pickaxe needs 3 iron_ingot/u;

test("the harvest tool's carried raw input is smelted before the tool is crafted", async () => {
  const runtime = ironToolRuntime([...IRON_KIT, { name: "furnace", count: 1 }, { name: "coal", count: 2 }]);
  const result = await gather(runtime, DIAMOND);
  assert.doesNotMatch(JSON.stringify(result), TOOL_INPUT_STALL);
  assert.equal(result.status, "done", JSON.stringify(result));
  const calls = calledTools(runtime);
  assert.ok(calls.indexOf("smelt_item") >= 0, calls.join(", "));
  assert.ok(calls.indexOf("smelt_item") < calls.indexOf("craft iron_pickaxe"), calls.join(", "));
  const smelt = runtime.submitted.find((call) => call.tool === "smelt_item")!;
  assert.equal(smelt.input.item_name, "raw_iron");
  assert.equal(smelt.input.count, 3);
  // The next round crafts the pickaxe, then the diamond ore is collected.
  assert.deepEqual(calls.filter((call) => ["smelt_item", "craft iron_pickaxe", "collect diamond_ore"].includes(call)),
    ["smelt_item", "craft iron_pickaxe", "collect diamond_ore"], calls.join(", "));
});

test("with no furnace, the furnace is crafted, then the smelt, then the tool, then the collect", async () => {
  const runtime = ironToolRuntime([...IRON_KIT, { name: "cobblestone", count: 8 }, { name: "coal", count: 2 }]);
  const result = await gather(runtime, DIAMOND);
  assert.equal(result.status, "done", JSON.stringify(result));
  const calls = calledTools(runtime);
  assert.deepEqual(calls.filter((call) => ["craft furnace", "smelt_item", "craft iron_pickaxe", "collect diamond_ore"].includes(call)),
    ["craft furnace", "smelt_item", "craft iron_pickaxe", "collect diamond_ore"], calls.join(", "));
});

test("with logs as the only fuel, the planks come before the smelt", async () => {
  // One log burns 1.5 items, short of the 3 ingots: `chooseFuel` takes the planks of its wood (2 logs would cover the job themselves).
  const runtime = ironToolRuntime([...IRON_KIT, { name: "furnace", count: 1 }, { name: "oak_log", count: 1 }]);
  const result = await gather(runtime, DIAMOND);
  assert.equal(result.status, "done", JSON.stringify(result));
  const calls = calledTools(runtime);
  assert.ok(calls.indexOf("craft oak_planks") >= 0, calls.join(", "));
  assert.ok(calls.indexOf("craft oak_planks") < calls.indexOf("smelt_item"), calls.join(", "));
});

test("a ready tool is crafted first, as before", async () => {
  const runtime = ironToolRuntime([...IRON_KIT, { name: "iron_ingot", count: 3 }, { name: "raw_iron", count: 2 }, { name: "furnace", count: 1 }, { name: "coal", count: 2 }]);
  await gather(runtime, DIAMOND);
  const calls = calledTools(runtime);
  assert.equal(calls.indexOf("craft iron_pickaxe"), 0, calls.join(", "));
  assert.ok(!calls.includes("smelt_item") || calls.indexOf("craft iron_pickaxe") < calls.indexOf("smelt_item"), calls.join(", "));
});

test("a waiting tool that nothing can supply ends on the tool's own stall reason", async () => {
  // The planner calls the tool unready yet lists nothing missing (as the REASONS row "an empty need" does): no craft and no
  // furnace job can act, so the round stalls with the tool's reason, never the "cannot work out" string (task review B1).
  const runtime = ironToolRuntime([{ name: "iron_ingot", count: 3 }, { name: "stick", count: 2 }, { name: "crafting_table", count: 1 }]);
  const ordinary = runtime.craftingNeeds.bind(runtime);
  runtime.craftingNeeds = async (items, prefer) => items.length === 1 && items[0]!.item === "iron_pickaxe"
    ? { status: "missing_materials", missing: [] } : ordinary(items, prefer);
  const { detail } = asFailed(await gather(runtime, DIAMOND));
  assert.match(detail, /iron_pickaxe (needs|was not ready)/u, detail);
  assert.doesNotMatch(detail, /cannot work out how to get/u, detail);
});

const NOTHING: Round = { collect: new Map(), forItems: new Map(), recipeLeaves: new Map(), hunt: new Map(), tableFirst: false, toolFirst: null, toolFirstKind: null, replacement: null, craft: [], smelt: [] };
const GLASS: SmeltJob = { output: "glass", count: 3, input: "sand", fuel: "coal", fuelCount: 1, fuelWorth: 8 };
const FURNACE_STOCK = [{ name: "furnace", count: 1 }, { name: "sand", count: 3 }, { name: "coal", count: 1 }];
const REMAKE: NonNullable<Round["replacement"]> = { kind: "pickaxe", tool: "stone_pickaxe", need: [], required: false, candidate: "stone_pickaxe" };
const HARVEST = { toolFirst: "wooden_pickaxe", toolFirstKind: "pickaxe", craft: [STICKS] };

/** Each row sets two neighbours of the reason's order, so that swapping them changes the answer. */
const REASONS: readonly { readonly name: string; readonly plan: Partial<Round>; readonly carried?: typeof FURNACE_STOCK; readonly unplannable?: string[]; readonly reason: RegExp }[] = [
  { name: "the table before the replacement tool", plan: { tableFirst: true, replacement: REMAKE }, reason: /^crafting_table needs / },
  { name: "the replacement tool before a harvest tool", plan: { replacement: REMAKE, ...HARVEST, toolFirstKind: "axe" }, reason: /^stone_pickaxe needs / },
  { name: "the harvest tool before the crafts", plan: HARVEST, reason: /^wooden_pickaxe needs / },
  { name: "no harvest tool of the lost tool's own class", plan: { replacement: { ...REMAKE, tool: null }, ...HARVEST }, reason: /^stick needs / },
  { name: "an unready craft before a furnace job", plan: { craft: [STICKS], smelt: [GLASS] }, reason: /^stick needs / },
  { name: "what the furnace load lacks", plan: { smelt: [GLASS] }, carried: [{ name: "sand", count: 1 }], reason: /^smelting glass needs 1 furnace, 2 sand, 1 coal$/ },
  { name: "a furnace load that lacks nothing", plan: { smelt: [GLASS] }, carried: FURNACE_STOCK, reason: /^smelting glass was not ready when tried$/ },
  { name: "never an empty need for a craft the planner cannot explain", plan: { craft: [STICKS] }, unplannable: ["stick"], reason: /^stick was not ready to craft when tried$/ },
];

for (const row of REASONS) {
  test(`the stall reason names ${row.name}`, async () => {
    const runtime = sealedWoodRuntime();
    runtime.recipes = { ...runtime.recipes, stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }] } };
    runtime.unplannable = row.unplannable ?? [];
    assert.match(await stallReason(runtime, { ...NOTHING, ...row.plan }, row.carried ?? []), row.reason);
  });
}

