// Recipe edges retained by the real and fake brain runtimes.
import assert from "node:assert/strict";
import test from "node:test";
import { McpBotRuntime, type ToolClient } from "./runtime-client.ts";
import { FakeRuntime } from "./testing.ts";

test("crafting plans preserve nested chosen edges and repeated input counts", async () => {
  const steps = [
    { item: "planks", count: 8, applications: 2, ingredients: [{ item: "log", count: 2 }], requiresCraftingTable: false },
    { item: "table", count: 2, applications: 2, ingredients: [{ item: "planks", count: 8 }], requiresCraftingTable: false },
  ];
  const plan = { status: "missing_materials", steps, requiredMaterials: [{ item: "log", count: 2 }], carriedMaterials: [], missingMaterials: [{ item: "log", count: 2 }], requiresCraftingTable: false, tree: "" };
  const client: ToolClient = { close: async () => {}, callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: { status: "succeeded", requirements: { plan } } } } } }) };
  const real = await McpBotRuntime.over(client, "Ayla").craftingNeeds([{ item: "table", count: 2 }]);
  const fake = new FakeRuntime();
  fake.recipes = { planks: { makes: 4, needs: [{ item: "log", count: 1 }] }, table: { makes: 1, needs: [{ item: "planks", count: 4 }] } };
  const simulated = await fake.craftingNeeds([{ item: "table", count: 2 }]);
  const recipes = [{ result: "planks", ingredients: [{ item: "log", count: 2 }] }, { result: "table", ingredients: [{ item: "planks", count: 8 }] }];
  assert.deepEqual(simulated.recipes, recipes);
  assert.deepEqual(real.recipes, recipes);
  assert.deepEqual(simulated.missing, real.missing);
  assert.deepEqual(new Set(simulated.inputs), new Set(real.inputs));
});

test("missing and legacy plans leave recipe provenance unknown", async () => {
  let result: unknown = { status: "failed", error: "unknown" };
  const client: ToolClient = { close: async () => {}, callTool: async () => ({ structuredContent: { response: { format: "json", data: { result } } } }) };
  const runtime = McpBotRuntime.over(client, "Ayla");
  assert.equal((await runtime.craftingNeeds([{ item: "unknown", count: 1 }])).recipes, undefined);
  for (const steps of [
    [{ ingredients: [{ item: "log", count: 1 }] }],
    [{ item: "planks", ingredients: [{ item: "log" }] }],
    [{ item: "planks", ingredients: [{ item: "log", count: 1 }] }, { item: "table" }],
  ]) {
    result = { status: "succeeded", requirements: { plan: { status: "ready", missingMaterials: [], steps } } };
    assert.equal((await runtime.craftingNeeds([{ item: "planks", count: 1 }])).recipes, undefined);
  }
});
