import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { Bot } from "mineflayer";
import type { Recipe as RecipeType } from "prismarine-recipe";
import { Vec3 } from "vec3";
import { seenInWorld } from "../../runtime/frontier.js";
import { craftingBot, craftingRecipe } from "../../test-support/crafting.js";
import { createFakeBot, createFakeClock, type FakeClock } from "../../test-support/fake-bot/index.js";
import { watch } from "../../test-support/pending.js";
import { createViewCraftingRequirementsAction, formatViewCraftingRequirementsResult, parseViewCraftingRequirementsRequest, viewCraftingRequirements, viewCraftingRequirementsResultSchema } from "./index.js";

/**
 * Every requirements answer over the same planner, varying only what is carried
 * and what is asked for. Missing materials and an item with no recipe are
 * information, not failures; only an item Minecraft does not have is a failure.
 */
const rows = [
  {
    name: "a shared plan the carried materials already satisfy",
    carried: { oak_log: 1 },
    items: [
      { itemName: "stick", count: 4 },
      { itemName: "oak_button", count: 1 },
    ],
    status: "succeeded",
    planStatus: "ready",
    requiredMaterials: [{ item: "oak_log", count: 1 }],
    carriedMaterials: [{ item: "oak_log", count: 1 }],
    markdown: /stick ×4/,
  },
  {
    name: "materials the bot does not carry",
    carried: {},
    items: [{ itemName: "stone_pickaxe", count: 1 }],
    status: "succeeded",
    planStatus: "missing_materials",
    requiredMaterials: [
      { item: "cobblestone", count: 3 },
      { item: "oak_log", count: 1 },
    ],
    carriedMaterials: [],
    markdown: /Carried leaf materials reserved: none/,
  },
  {
    name: "a known item with no recipe",
    carried: {},
    items: [{ itemName: "apple", count: 1 }],
    status: "succeeded",
    planStatus: "uncraftable",
    requiredMaterials: undefined,
    carriedMaterials: undefined,
    markdown: undefined,
  },
  {
    name: "an item Minecraft does not have",
    carried: {},
    items: [{ itemName: "definitely_not_an_item", count: 1 }],
    status: "failed",
    planStatus: undefined,
    requiredMaterials: undefined,
    carriedMaterials: undefined,
    markdown: /UNKNOWN_CRAFT_ITEMS/,
  },
] as const;

test("a bed's recipe edge from an empty inventory", async () => {
  // The fake has no recipe list of its own: the game's recipes (prismarine-recipe, 1.21.4) answer recipesAll, as Mineflayer
  // filters them: a recipe that needs a crafting table only when one is given (craft.js recipesAll).
  let Recipe: typeof RecipeType | undefined;
  const harness = createFakeBot({
    overrides: {
      recipesAll: (id: number, _metadata: unknown, craftingTable: unknown) => {
        Recipe ??= (createRequire(import.meta.url)("prismarine-recipe") as (registry: Bot["registry"]) => { Recipe: typeof RecipeType })(harness.bot.registry).Recipe;
        return Recipe.find(id, null).filter((recipe) => !recipe.requiresTable || Boolean(craftingTable));
      },
    },
  });
  const { bot } = harness;
  const result = await viewCraftingRequirements(bot, { items: [{ itemName: "white_bed", count: 1 }] }, {});
  assert.equal(result.status, "succeeded");
  const step = result.requirements.plan?.steps.find((entry) => entry.item === "white_bed");
  assert.ok(step, "the plan has a step whose result is the white bed");
  assert.deepEqual(step.ingredients.find((entry) => entry.item === "white_wool"), { item: "white_wool", count: 3 });
  const planks = step.ingredients.filter((entry) => entry.item.endsWith("_planks"));
  assert.equal(planks.length, 1, "one planks item");
  assert.equal(planks[0]?.count, 3);
  assert.equal(step.ingredients.length, 2, "the wool and the planks, nothing else");
});

test("reports what a craft batch would need without crafting anything", async () => {
  for (const row of rows) {
    const { bot, craftCalls } = craftingBot({ ...row.carried });
    const result = await viewCraftingRequirements(bot, { items: [...row.items] }, {});

    assert.equal(result.status, row.status, row.name);
    assert.equal(craftCalls.length, 0, `${row.name}: inspection must never craft`);
    if (row.planStatus === undefined) assert.equal(result.requirements.plan, undefined, row.name);
    else assert.equal(result.requirements.plan?.status, row.planStatus, row.name);
    if (row.requiredMaterials) {
      assert.deepEqual(result.requirements.plan?.requiredMaterials, row.requiredMaterials, row.name);
      assert.deepEqual(result.requirements.plan?.carriedMaterials, row.carriedMaterials, row.name);
      assert.equal(
        (result.requirements.plan?.missingMaterials.length ?? 0) > 0,
        row.planStatus === "missing_materials",
        row.name,
      );
    }
    if (row.markdown)
      assert.match(
        result.status === "failed" ? result.error : formatViewCraftingRequirementsResult(result),
        row.markdown,
        row.name,
      );
  }
});

test("with nothing carried, wood choices follow default, parsed preference or explored sources", async () => {
  const { bot } = craftingBot({}, true, [
    craftingRecipe("oak_planks", 4, { oak_log: 1 }),
    craftingRecipe("birch_planks", 4, { birch_log: 1 }),
    craftingRecipe("stick", 4, { oak_planks: 2 }),
    craftingRecipe("stick", 4, { birch_planks: 2 }),
  ]);
  const seen = (item: string) => ({ count: item === "birch_log" ? 7 : 0, nearest: null });
  for (const row of [
    { name: "default", prefer: undefined, seen: undefined, expected: "oak_log" },
    { name: "preference", prefer: ["birch_log"], seen: undefined, expected: "birch_log" },
    { name: "explored source", prefer: undefined, seen, expected: "birch_log" },
  ]) {
    const request = parseViewCraftingRequirementsRequest({ items: [{ item_name: "stick", count: 4 }], ...(row.prefer && { prefer: row.prefer }) });
    assert.deepEqual(request.prefer, row.prefer ?? [], row.name);
    assert.deepEqual((await viewCraftingRequirements(bot, request, {}, row.seen)).requirements.plan?.requiredMaterials,
      [{ item: row.expected, count: 1 }], row.name);
  }
});

test("avoid passes through the requirements request and keeps carried materials usable", async () => {
  const recipes = [craftingRecipe("furnace", 1, { cobbled_deepslate: 8 }, true), craftingRecipe("furnace", 1, { cobblestone: 8 }, true)];
  const input = { items: [{ item_name: "furnace", count: 1 }], prefer: ["cobbled_deepslate"] };
  const seen = (item: string) => ({ count: item === "cobbled_deepslate" ? 64 : 1, nearest: 1 });
  const request = parseViewCraftingRequirementsRequest({ ...input, avoid: ["cobbled_deepslate"] });
  assert.deepEqual(request.avoid, ["cobbled_deepslate"]);
  assert.deepEqual((await viewCraftingRequirements(craftingBot({}, true, recipes).bot, request, {}, seen)).requirements.plan?.missingMaterials, [{ item: "cobblestone", count: 8 }]);
  assert.equal((await viewCraftingRequirements(craftingBot({ cobbled_deepslate: 8 }, true, recipes).bot, request, {}, seen)).requirements.plan?.status, "ready");
  const omitted = parseViewCraftingRequirementsRequest(input);
  assert.deepEqual(omitted.avoid, []);
  assert.deepEqual((await viewCraftingRequirements(craftingBot({}, true, recipes).bot, omitted, {}, seen)).requirements.plan?.missingMaterials, [{ item: "cobbled_deepslate", count: 8 }]);
  for (const avoid of [[""], "cobblestone"]) assert.throws(() => parseViewCraftingRequirementsRequest({ ...input, avoid }));
});

test("an unknown item that is a mob is answered with what the mob drops; other unknown names with closest ids", async () => {
  const { bot } = craftingBot({}, false);
  const result = await viewCraftingRequirements(bot, { items: [{ itemName: "cow", count: 1 }, { itemName: "sticks", count: 1 }] }, {});
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /cow is a mob, not an item: it drops beef, leather \(get_items beef hunts it\), sticks \(closest: stick/u);
});

/** A surface respawn with no column; table recipes are inspected even without a table nearby. */
function respawnPlanner(clock: FakeClock, ticksPerSecond = 20) {
  const setup = craftingBot({}, false, [
    craftingRecipe("furnace", 1, { cobbled_deepslate: 8 }, true),
    craftingRecipe("furnace", 1, { cobblestone: 8 }, true),
  ], { clock, groundY: null, loadedColumns: [], server: { startAge: 1_000, ticksPerSecond } });
  setup.bot.entity.position = new Vec3(8, 70, 8);
  const seen = seenInWorld(setup.bot, { chunksWithMaterial: () => 0 });
  const action = createViewCraftingRequirementsAction(setup.bot, seen);
  const ask = async (signal?: AbortSignal) => viewCraftingRequirementsResultSchema.parse(
    await action.execute({ items: [{ itemName: "furnace", count: 1 }] }, { signal }),
  );
  return { ...setup, ask };
}

test("a plan asked before the bot's own column has blocks waits, then takes the stone", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot, harness, ask } = respawnPlanner(clock, ticksPerSecond);
    const pending = ask();
    await clock.advance(1_000);
    for (let x = 0; x < 16; x += 1) for (let z = 0; z < 16; z += 1) {
      for (let y = 66; y < 70; y += 1) harness.world.setCell(new Vec3(x, y, z), "stone");
      for (let y = -8; y < -4; y += 1) harness.world.setCell(new Vec3(x, y, z), "deepslate");
    }
    const result = await clock.settle(pending, 50);
    assert.deepEqual(result.requirements.plan?.missingMaterials, [{ item: "cobblestone", count: 8 }]);
    assert.equal(clock.now(), 1_050);
    assert.equal(bot.time.age, ticksPerSecond === 20 ? 1_020 : 1_000);
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("after a wait ran out, nearby questions skip it; moving farther waits again and readiness resets it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, harness, ask } = respawnPlanner(clock);
  await clock.settle(ask(), 4_000);
  assert.equal(clock.now(), 4_000);
  assert.equal(bot.time.age, 1_080);
  bot.entity.position.x += 8;
  await clock.settle(ask(), 0);
  assert.equal(clock.now(), 4_000);
  assert.equal(bot.time.age, 1_080);
  bot.entity.position.x += 1;
  const moved = ask();
  const state = watch(moved);
  await clock.advance(1_000);
  assert.equal(state.over, false, "past eight blocks, a missing column gets a fresh wait");
  harness.world.setCell(new Vec3(17, 69, 8), "stone");
  assert.deepEqual((await clock.settle(moved, 50)).requirements.plan?.missingMaterials, [{ item: "cobblestone", count: 8 }]);
  const age = bot.time.age;
  await clock.settle(ask(), 0);
  assert.equal(bot.time.age, age, "a ready column skips waiting");
  harness.world.setCell(new Vec3(17, 69, 8), "air");
  const reset = ask();
  const resetState = watch(reset);
  await clock.advance(50);
  assert.equal(resetState.over, false, "observing readiness clears the expired position");
  await clock.settle(reset, 4_000);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("no seen, no wait", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = craftingBot({}, false, [], { clock, groundY: null, loadedColumns: [], server: { startAge: 1_000 } });
  const action = createViewCraftingRequirementsAction(bot);
  await clock.settle(action.execute({ items: [{ itemName: "stick", count: 4 }] }, {}), 0);
  assert.equal(clock.now(), 0);
  assert.equal(bot.time.age, 1_000);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("cancelling a waiting plan preserves the reason and the next request can wait for blocks", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { harness, ask } = respawnPlanner(clock);
  const stop = new AbortController();
  const reason = new Error("planning cancelled");
  const pending = ask(stop.signal);
  const rejected = assert.rejects(pending, (error) => error === reason);
  await clock.advance(1_000);
  stop.abort(reason);
  await clock.settle(rejected, 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
  const next = ask();
  const state = watch(next);
  await clock.advance(50);
  assert.equal(state.over, false);
  harness.world.setCell(new Vec3(8, 69, 8), "stone");
  assert.deepEqual((await clock.settle(next, 50)).requirements.plan?.missingMaterials, [{ item: "cobblestone", count: 8 }]);
});
