// Protocol behavior after crafting an item for the bot itself.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { wearGained } from "./single-action.ts";

function shieldRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  // Minecraft 1.21.4 shield recipe: six planks and an iron ingot.
  runtime.recipes = { shield: { makes: 1, needs: [{ item: "oak_planks", count: 6 }, { item: "iron_ingot", count: 1 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 6 }, { name: "iron_ingot", count: 1 }, { name: "crafting_table", count: 1 }] };
  runtime.succeedEffects.craft_item = () => { runtime.snapshot = { ...runtime.snapshot, gearBetter: [{ slot: "off-hand", item: "shield", sourceSlot: 24 }] }; };
  return runtime;
}

test("an equip transport failure preserves the crafted shield and the next step runs", async () => {
  const runtime = shieldRuntime();
  runtime.throwNext.equip = "transport disconnected";
  const context = contextFor(runtime);
  const result = await runStep({ skill: "craft_item", item: "shield", count: 1 }, context);
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /could not wear shield: transport disconnected/u);
  assert.equal((await runStep({ skill: "sleep" }, context)).status, "done");
});

test("crafting a shield wears it in the off-hand", async () => {
  const runtime = shieldRuntime();
  const result = await runStep({ skill: "craft_item", item: "shield", count: 1 }, contextFor(runtime));
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /; wore shield$/u);
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "equip").map((call) => call.input), [{ items: [{ item_name: "shield", source_slot: 24 }] }]);
});

test("a failed or interrupted status read leaves the craft result and sends no equip", async () => {
  for (const failure of ["throw", "abort", "death"] as const) {
    const runtime = shieldRuntime();
    const controller = new AbortController();
    const status = runtime.status.bind(runtime);
    const gear = runtime.succeedEffects.craft_item!;
    runtime.succeedEffects.craft_item = () => {
      gear({});
      runtime.status = async () => {
        if (failure === "throw") throw new Error("status unavailable");
        const snapshot = await status();
        if (failure === "abort") controller.abort();
        return failure === "death" ? { ...snapshot, health: 0 } : snapshot;
      };
    };
    const messages: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { messages.push(args); };
    let result;
    try {
      result = await runStep({ skill: "craft_item", item: "shield", count: 1 }, contextFor(runtime, { signal: controller.signal }));
    } finally {
      console.warn = warn;
    }
    assert.equal(result.status, "done", failure);
    assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 0, failure);
    if (failure === "throw") assert.match(String(messages[0]?.[0]), /Could not read status/u);
    assert.equal((await runStep({ skill: "sleep" }, contextFor(runtime))).status, "done");
  }
});

test("a cancel before the extra status read returns the finished result without reading", async () => {
  const runtime = shieldRuntime();
  const before = await runtime.status();
  let reads = 0;
  runtime.status = async () => { reads++; return before; };
  const controller = new AbortController();
  controller.abort();
  const result = { status: "done" as const, detail: "crafted shield" };
  assert.deepEqual(await wearGained(contextFor(runtime, { signal: controller.signal }), before, result), result);
  assert.equal(reads, 0);
  assert.equal((await runStep({ skill: "sleep" }, contextFor(runtime))).status, "done");
});

test("a cancelled equip keeps the craft result and allows the next step", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const runtime = shieldRuntime();
  const submit = runtime.submit.bind(runtime);
  const wait = runtime.wait.bind(runtime);
  let equips = 0;
  let reflex = false;
  let busySeen!: () => void;
  const busy = new Promise<void>((resolve) => { busySeen = resolve; });
  runtime.submit = async (tool, input) => {
    if (tool === "equip") {
      equips++;
      return { state: "pending", actionId: "equip-interrupted" };
    }
    if (reflex) {
      busySeen();
      return { state: "refused", code: "ACTION_BUSY", error: "body owner: hostile_reflex", activeActionId: null, unretrievedActionId: null };
    }
    return submit(tool, input);
  };
  runtime.wait = async (actionId) => {
    if (actionId !== "equip-interrupted") return wait(actionId);
    reflex = true;
    return { state: "settled", actionId, status: "cancelled", error: "reflex took the body" };
  };
  const context = contextFor(runtime);
  const crafted = await runStep({ skill: "craft_item", item: "shield", count: 1 }, context);
  assert.deepEqual(crafted, { status: "done", detail: "crafted 1 shield" });
  const next = runStep({ skill: "sleep" }, context);
  await busy;
  assert.deepEqual(runtime.cancelled, []);
  reflex = false;
  await clock.advance(1000, 1);
  assert.equal((await clock.settle(next, 0)).status, "done");
  assert.equal(equips, 1);
});

// Plan 2026-12-13-l6fix-armour T4: a failed craft that gained nothing keeps its detail byte for byte, and the retry branches still read it.
// Guard, green before and after the change (the old code never wore after a failure either way).
test("a failed craft that gained nothing keeps its detail, and the get_items hint is added as before", async () => {
  const runtime = shieldRuntime();
  const error = "[CRAFT_MATERIALS_MISSING] No iron_ingot is carried.";
  runtime.failNext.craft_item = { error };
  const result = await runStep({ skill: "craft_item", item: "shield", count: 1 }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: `${error} craft only uses what you carry: \`get_items shield 1\` gathers the missing materials and crafts it.` });
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 0);
});

// Guard, green before and after the change: a full inventory's own detail stays, and nothing is worn.
test("a failed craft for a full inventory with no room to make returns its own detail, and sends no equip", async () => {
  const runtime = shieldRuntime();
  const error = "[INVENTORY_FULL] Your inventory has no free inventory slot for 1 shield.";
  runtime.failNext.craft_item = { error };
  const result = await runStep({ skill: "craft_item", item: "shield", count: 1 }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: error });
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 0);
});

test("crafting that needs a table makes one from what it carries: a chest holding a crafting table in range is not taken from (only the get_items step takes)", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...shieldRuntime().recipes, crafting_table: { makes: 1, needs: [{ item: "oak_planks", count: 4 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 10 }, { name: "iron_ingot", count: 1 }] };
  runtime.queryBotData = async (sql) => {
    runtime.queries.push(sql);
    return [[10, 64, 0, "chest", "crafting_table", 1]];
  };
  runtime.failNext.craft_item = { error: "[WORKSTATION_NOT_CARRIED] No crafting_table is carried." };
  const result = await runStep({ skill: "craft_item", item: "shield", count: 1 }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.submitted.filter((call) => call.tool === "use_container").length, 0);
  assert.deepEqual(runtime.queries, []);
  assert.ok(runtime.submitted.some((call) => call.tool === "craft_item" && JSON.stringify(call.input).includes("crafting_table")), "the table was crafted from the carried planks");
});
