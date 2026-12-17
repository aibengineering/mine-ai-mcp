// Material activities track live sources while static block tags stay cached.
import assert from "node:assert/strict";
import test from "node:test";
import type { MobSource } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { GameFacts } from "./game-facts.ts";

/** Wool can be crafted from string; beef and cod have no block or recipe source. */
function materialRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = { white_wool: { makes: 1, needs: [{ item: "string", count: 4 }] } };
  runtime.dropSources = { ...runtime.dropSources, white_wool: [], beef: [], cod: [] };
  return runtime;
}

for (const change of ["loaded", "biomes"] as const) {
  test(`material activities follow current hunt eligibility (${change})`, async () => {
    const runtime = materialRuntime();
    const facts = new GameFacts(runtime, () => {});
    const sheep: MobSource = { mob: "sheep", chance: 1, hostile: false, loaded: 0, biomes: [] };
    const items = [{ item: "white_wool", count: 3 }];
    runtime.mobDrops = { white_wool: [sheep] };
    assert.deepEqual(await facts.withActivities(items), [{ ...items[0], activity: "crafting" }]);
    runtime.mobDrops = { white_wool: [{ ...sheep, ...(change === "loaded" ? { loaded: 1 } : { biomes: ["plains"] }) }] };
    if (change === "loaded") {
      const independent = new GameFacts(runtime, () => {});
      assert.deepEqual(await independent.withActivities(items), [{ ...items[0], activity: "hunting" }]);
    }
    assert.deepEqual(await facts.withActivities(items), [{ ...items[0], activity: "hunting" }]);
    runtime.mobDrops = { white_wool: [sheep] };
    assert.deepEqual(await facts.withActivities(items), [{ ...items[0], activity: "crafting" }]);
  });
}

test("material activities refresh the dolphin margin at the fight boundary", async () => {
  const runtime = materialRuntime();
  const facts = new GameFacts(runtime, () => {});
  const dolphin: MobSource = { mob: "dolphin", chance: 1, hostile: false, loaded: 1, biomes: [], fight: { margin: 1.49, fightMargin: 1.5, estimate: "species" } };
  runtime.mobDrops = { cod: [dolphin] };
  assert.deepEqual(await facts.withActivities([{ item: "cod", count: 1 }]), []);
  runtime.mobDrops = { cod: [{ ...dolphin, fight: { ...dolphin.fight!, margin: 1.5 } }] };
  assert.deepEqual(await facts.withActivities([{ item: "cod", count: 1 }]), [{ item: "cod", count: 1, activity: "hunting" }]);
});

test("a material with no source can become hunting on the same facts instance", async () => {
  const runtime = materialRuntime();
  const facts = new GameFacts(runtime, () => {});
  const cow: MobSource = { mob: "cow", chance: 1, hostile: false, loaded: 0, biomes: [] };
  runtime.mobDrops = { beef: [cow] };
  assert.deepEqual(await facts.withActivities([{ item: "beef", count: 2 }]), []);
  runtime.mobDrops = { beef: [{ ...cow, loaded: 1 }] };
  assert.deepEqual(await facts.withActivities([{ item: "beef", count: 2 }]), [{ item: "beef", count: 2, activity: "hunting" }]);
});

test("duplicate material rows preserve order and counts with one derivation per invocation", async () => {
  const runtime = materialRuntime();
  const facts = new GameFacts(runtime, () => {});
  const needs = runtime.craftingNeeds.bind(runtime);
  const asked: string[] = [];
  runtime.craftingNeeds = async (items, prefer) => { asked.push(...items.map(({ item }) => item)); return needs(items, prefer); };
  const items = [{ item: "white_wool", count: 3 }, { item: "beef", count: 2 }, { item: "white_wool", count: 1 }, { item: "beef", count: 4 }];
  const wool = [{ item: "white_wool", count: 3, activity: "crafting" }, { item: "white_wool", count: 1, activity: "crafting" }];
  assert.deepEqual(await facts.withActivities(items), wool);
  assert.deepEqual(asked, ["white_wool", "beef"]);
  asked.length = 0;
  assert.deepEqual(await facts.withActivities(items), wool);
  assert.deepEqual(asked, ["white_wool", "beef"]);
});

test("material mappings and static block tags survive activity refreshes", async () => {
  const runtime = materialRuntime();
  runtime.smelting = { glass: ["sand"] };
  runtime.dropSources = { ...runtime.dropSources, wheat: [{ block: "wheat", chance: 1, planted: true }] };
  runtime.notBlocks = new Set(["beef"]);
  const kinds = runtime.blockKinds.bind(runtime);
  const asked: (readonly string[])[] = [];
  runtime.blockKinds = async (names) => { asked.push([...names]); return kinds(names); };
  const facts = new GameFacts(runtime, () => {});
  facts.foods.add("apple");
  const items = ["oak_log", "cobblestone", "dirt", "apple", "glass", "wheat", "beef"].map((item) => ({ item, count: 1 }));
  const expected = [
    { item: "oak_log", count: 1, activity: "woodcutting" }, { item: "cobblestone", count: 1, activity: "mining" },
    { item: "dirt", count: 1, activity: "digging" }, { item: "apple", count: 1, activity: "foraging" },
    { item: "glass", count: 1, activity: "crafting" }, { item: "wheat", count: 1, activity: "farming" },
  ];
  assert.deepEqual(await facts.withActivities(items), expected);
  await facts.kindsOf(["beef"]);
  const cold = [...asked];
  assert.deepEqual(cold, [["oak_log"], ["stone"], ["dirt"], ["apple"], ["beef"]]);
  assert.deepEqual(await facts.withActivities(items), expected);
  assert.deepEqual(await facts.tagsOf(["oak_log", "beef"]), { oak_log: ["logs", "mineable/axe"], beef: [] });
  assert.deepEqual(asked, cold);
  assert.deepEqual([...facts.foods], ["apple"]);
});
