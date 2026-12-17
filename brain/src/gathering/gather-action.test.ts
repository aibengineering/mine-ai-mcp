// Gathering records tool wear on every action, and replans the next work after a loss.
import assert from "node:assert/strict";
import test from "node:test";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { collectRefusal, contextFor, describeCall, HOUSE_RECIPES } from "../skills/skill-fixtures.test.ts";
import { act } from "./gather-action.ts";
import { gatherMaterials } from "./gather-materials.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";
import { newKnowledge } from "./how-to-get.ts";
import { walkToStation } from "./stations.ts";

const PICKAXE_LOST = { item: "wooden_pickaxe", class: "pickaxe", remaining: null };

/** Carried stock for replacing a pickaxe, with real-game recipe and harvest answers supplied by FakeRuntime. */
function gatheringRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.recipes = HOUSE_RECIPES;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_pickaxe", count: 1 }, { name: "crafting_table", count: 1 }, { name: "oak_log", count: 10 }] };
  return runtime;
}

for (const lossCount of [1, 3]) test(lossCount === 1 ? "a pickaxe tier lost on the walk home is made before the next stone" : "three losses on a successful walk home stop before another remake", async () => {
  const runtime = gatheringRuntime();
  const toolsLost = new Set<string>();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30, y: 50, z: 0 }, inventory: [...runtime.snapshot.inventory, { name: "cobblestone", count: 1 }] };
  if (lossCount === 3) {
    runtime.addItem("iron_pickaxe", 1);
    runtime.addItem("stone_pickaxe", 1);
  }
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: lossCount === 1 ? [PICKAXE_LOST] : [
      { item: "iron_pickaxe", class: "pickaxe", remaining: null },
      { item: "stone_pickaxe", class: "pickaxe", remaining: null },
      PICKAXE_LOST,
    ] } },
    effect: () => {
      runtime.addItem("wooden_pickaxe", -1);
      if (lossCount === 3) {
        runtime.addItem("iron_pickaxe", -1);
        runtime.addItem("stone_pickaxe", -1);
      }
      // A carried building block was spent on the route before crafting, so the bill needs stone again.
      runtime.addItem("cobblestone", -1);
      runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 } };
    },
  };
  // Only the first planks craft comes before the pickaxe is remade: the loss is cleared once it is (a later planks craft, for the bill the remade pickaxe's own crafts ate, sees none).
  let planksCrafts = 0;
  runtime.succeedEffects.craft_item = (input) => {
    if ((input.items as { item_name: string }[]).some(({ item_name }) => item_name === "oak_planks")) {
      planksCrafts += 1;
      if (planksCrafts === 1) assert.ok(toolsLost.has("pickaxe"), "the walk home recorded the pickaxe loss before the next round");
    }
  };
  const context = contextFor(runtime, { toolsLost });
  const result = await gatherMaterials({ ...context, hostileInterruptions: new HostileInterruptions(() => 0) }, [{ item: "cobblestone", count: 1 }, { item: "oak_planks", count: 4 }], "supplies", { x: 0, y: 64, z: 0 });
  if (lossCount === 3) {
    assert.match(result.status === "failed" ? result.detail : "", /pickaxe was lost 3 times/u);
    assert.deepEqual(runtime.submitted.map(describeCall), ["navigate"]);
    return;
  }
  assert.equal(result.status, "done", JSON.stringify(result));
  // The fake plans as the game does (carried intermediates first): the pickaxe's craft takes the 4 planks the bill asked for, so they are crafted again after the stone.
  assert.deepEqual(runtime.submitted.map(describeCall), ["navigate", "craft oak_planks at table", "craft wooden_pickaxe at table", "collect stone", "craft oak_planks at table"]);
  assert.equal((await runtime.status()).inventory.find(({ name }) => name === "cobblestone")?.count, 1);
  assert.equal((await runtime.status()).inventory.find(({ name }) => name === "oak_planks")?.count, 4);
});

for (const lossCount of [1, 3]) test(lossCount === 1 ? "a far walk that lost the tool, then a collect refused for it: the round replans" : "the third loss hits wornOutTool before another remake", async () => {
  const runtime = gatheringRuntime();
  if (lossCount === 3) {
    runtime.addItem("iron_pickaxe", 1);
    runtime.addItem("stone_pickaxe", 1);
  }
  runtime.seen = { stone: { dimension: "overworld", x: 160, z: 8 } };
  runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] none near" };
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: lossCount === 1 ? [PICKAXE_LOST] : [
      { item: "iron_pickaxe", class: "pickaxe", remaining: null },
      { item: "stone_pickaxe", class: "pickaxe", remaining: null },
      PICKAXE_LOST,
    ] } },
    effect: () => {
      runtime.addItem("wooden_pickaxe", -1);
      if (lossCount === 3) {
        runtime.addItem("iron_pickaxe", -1);
        runtime.addItem("stone_pickaxe", -1);
      }
      runtime.snapshot = { ...runtime.snapshot, position: { x: 160, y: 48, z: 8 } };
      runtime.failNext.collect_block = { error: "[TARGET_UNMINEABLE] no carried tool can harvest stone" };
    },
  };
  runtime.walkOnNavigate = true;
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 1 }] }, contextFor(runtime));
  if (lossCount === 3) {
    assert.match(result.status === "failed" ? result.detail : "", /pickaxe was lost 3 times/u);
    assert.match(result.status === "failed" ? result.detail : "", /remade 0 times/u);
    assert.equal(runtime.submitted.filter(({ tool }) => tool === "craft_item").length, 0);
    return;
  }
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.filter(({ tool }) => tool !== "navigate").map(describeCall), ["collect stone", "collect stone", "craft wooden_pickaxe at table", "collect stone"]);
  assert.equal((await runtime.status()).inventory.find(({ name }) => name === "cobblestone")?.count, 1);
});

test("collect_block toolLost is recorded on a zero-gain failure without a tool-loss error", async () => {
  const runtime = gatheringRuntime();
  runtime.failNext.collect_block = {
    error: "[TARGET_UNMINEABLE] the tool broke before the first block",
    result: { status: "failed", collected: { requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [], toolLost: PICKAXE_LOST } },
    effect: () => runtime.addItem("wooden_pickaxe", -1),
  };
  const result = await runStep({ skill: "get_items", items: [{ item: "cobblestone", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect stone", "craft wooden_pickaxe at table", "collect stone"]);
});

for (const route of ["home", "station", "dry ground"] as const) test(`a third loss on the replacement's ${route} walk stops before crafting`, async () => {
  const runtime = gatheringRuntime();
  runtime.recipes = { ...runtime.recipes, stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.addItem("iron_pickaxe", 1);
  runtime.addItem("stone_pickaxe", 1);
  runtime.addItem("cobblestone", 3);
  const home = runtime.snapshot.position;
  const outside = { x: 30, y: 48, z: 0 };
  if (route === "station") runtime.world.set("36,48,0", "crafting_table");
  if (route === "dry ground") {
    runtime.failNext.craft_item = { error: "[WORKSTATION_PLACEMENT_FAILED] crafting_table: no_cell" };
    runtime.water = { "1,0": 0 };
  }
  const loss = (item: string, remaining: string) => ({ collected: { requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [], toolLost: { item, class: "pickaxe", remaining } } });
  runtime.failNext.collect_block = {
    error: "[TOOL_TIER_LOST] iron lost", result: loss("iron_pickaxe", "stone_pickaxe"),
    effect: () => {
      runtime.addItem("iron_pickaxe", -1);
      runtime.failNext.collect_block = {
        error: "[TOOL_TIER_LOST] stone lost", result: loss("stone_pickaxe", "wooden_pickaxe"),
        effect: () => {
          runtime.addItem("stone_pickaxe", -1);
          runtime.snapshot = { ...runtime.snapshot, position: route === "dry ground" ? home : outside };
        },
      };
    },
  };
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: [PICKAXE_LOST] } },
    effect: () => {
      runtime.addItem("wooden_pickaxe", -1);
      runtime.snapshot = { ...runtime.snapshot, position: route === "station" ? { x: 36, y: 48, z: 0 } : route === "dry ground" ? { x: 24, y: 48, z: 8 } : home };
    },
  };
  const context = contextFor(runtime);
  const result = await gatherMaterials({ ...context, hostileInterruptions: new HostileInterruptions(() => 0) }, [{ item: "raw_iron", count: 1 }], "supplies", home);
  assert.match(result.status === "failed" ? result.detail : "", /pickaxe was lost 3 times/u);
  assert.equal(runtime.submitted.filter(({ tool }) => tool === "craft_item").length, route === "dry ground" ? 1 : 0, "no replacement after the cap, including after a failed placement");
  assert.equal((await runtime.status()).inventory.some(({ name }) => name === "stone_pickaxe"), false);
  assert.equal((await runStep({ skill: "equip", best: true }, context)).status, "done");
});

test("a walk to a placed station records all losses through the gathering context", async () => {
  const runtime = gatheringRuntime();
  runtime.world.set("6,64,0", "crafting_table");
  const wear = newKnowledge();
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: [PICKAXE_LOST, { item: "wooden_axe", class: "axe", remaining: null }] } },
    effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 6, y: 64, z: 0 } }; },
  };
  assert.deepEqual(await walkToStation({ ...contextFor(runtime), wear }, "crafting_table"), { x: 6, y: 64, z: 0 });
  assert.deepEqual([...wear.losses], [["pickaxe", 1], ["axe", 1]]);
});

// The runtime layer maps each refusal shape to the flag (collect-block.test.ts); here one shape per answer is enough.
test("a failed action says it was refused for want of a tool only when a collect's receipt says so", async () => {
  const refused = collectRefusal("all sealed, tool");
  const cases: readonly (readonly [string, "collect_block" | "navigate", { readonly error: string; readonly result?: Record<string, unknown> }, true | undefined])[] = [
    ["a tool refusal", "collect_block", refused, true],
    ["a refusal with no tool", "collect_block", collectRefusal("all sealed, no tool"), undefined],
    ["no receipt, the words alone", "collect_block", { error: "[NO_REACHABLE_MATCHING_TARGETS] walled in by stone, which no carried tool can harvest (needs a pickaxe)" }, undefined],
    ["no seal in the receipt", "collect_block", { error: refused.error, result: { ...refused.result, sealed: null } }, undefined],
    ["a reflex interruption", "collect_block", { error: `[HOSTILE_CONTACT] ${refused.error}`, result: refused.result }, undefined],
    ["the same receipt on a navigate failure", "navigate", refused, undefined],
  ];
  for (const [name, tool, failure, expected] of cases) {
    const runtime = gatheringRuntime();
    runtime.failNext[tool] = failure;
    const failed = await act(contextFor(runtime), tool, tool === "navigate" ? { x: 1, z: 1 } : { block_name: "gravel" }, "Go on.");
    assert.equal(failed?.status, "failed", name);
    assert.equal(failed?.status === "failed" ? failed.toolRefused : undefined, expected, name);
    assert.deepEqual(failed?.status === "failed" ? failed.sealTools : undefined, expected && (refused.result.sealed as { tools: string[] }).tools, name);
  }
});
