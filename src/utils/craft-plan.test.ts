import assert from "node:assert/strict";
import test from "node:test";
import { craftingBot, craftingRecipe, craftingRegistry as registry } from "../test-support/crafting.js";
import { Vec3 } from "vec3";
import { SEEN_CAP, seenInWorld } from "../runtime/frontier.js";
import { missingScore, planCraftingFromInventory } from "./craft-plan.js";

test("turns Mineflayer recipes into stable recursive steps and readable trees", () => {
  const { bot } = craftingBot({ oak_log: 1, cobblestone: 3 });
  const target = registry.itemsByName.stone_pickaxe;

  const preparation = planCraftingFromInventory(bot, [{ ...target, count: 1 }]);

  assert.equal(preparation.kind, "ready");
  assert.deepEqual(
    preparation.plan.steps.map((step) => step.item),
    ["oak_planks", "stick", "stone_pickaxe"],
  );
  assert.deepEqual(preparation.plan.requiredMaterials, [
    { item: "cobblestone", count: 3 },
    { item: "oak_log", count: 1 },
  ]);
  assert.equal(preparation.plan.requiresCraftingTable, true);
  assert.match(preparation.plan.tree, /stone_pickaxe x1/);
  assert.match(preparation.plan.tree, /stick x2/);
  assert.match(preparation.plan.tree, /oak_log x1/);
});
test("exposes missing leaves instead of the requested item", () => {
  const { bot } = craftingBot({});
  const target = registry.itemsByName.stone_pickaxe;

  const preparation = planCraftingFromInventory(bot, [{ ...target, count: 1 }]);

  assert.equal(preparation.kind, "missing_materials");
  assert.ok(preparation.plan.missingMaterials.length > 0);
  assert.ok(preparation.plan.missingMaterials.every((material) => material.item !== "stone_pickaxe"));
  assert.match(preparation.plan.tree, /missing/);
  assert.equal(preparation.plan.steps.at(-1)?.item, "stone_pickaxe");
});

test("a shortfall names the wood already carried, not the first wood in registry order", () => {
  // Live 1 October: two oak logs, a table and a wooden pickaxe to make, reported as one missing pale_oak_log.
  const { bot } = craftingBot({ oak_log: 2 }, true, [
    craftingRecipe("pale_oak_planks", 4, { pale_oak_log: 1 }),
    craftingRecipe("stick", 4, { pale_oak_planks: 2 }),
    craftingRecipe("crafting_table", 1, { pale_oak_planks: 4 }),
    craftingRecipe("wooden_pickaxe", 1, { pale_oak_planks: 3, stick: 2 }, true),
    craftingRecipe("wooden_pickaxe", 1, { oak_planks: 3, stick: 2 }, true),
  ]);
  const preparation = planCraftingFromInventory(bot, [
    { ...registry.itemsByName.crafting_table, count: 1 },
    { ...registry.itemsByName.wooden_pickaxe, count: 1 },
  ]);
  assert.equal(preparation.kind, "missing_materials");
  assert.deepEqual(preparation.plan.missingMaterials, [{ item: "oak_log", count: 1 }]);
});

/** Two woods' planks, sticks and table: which wood a shortfall names is the planner's choice. */
const TWO_WOODS = [
  craftingRecipe("pale_oak_planks", 4, { pale_oak_log: 1 }),
  craftingRecipe("birch_planks", 4, { birch_log: 1 }),
  craftingRecipe("stick", 4, { pale_oak_planks: 2 }),
  craftingRecipe("stick", 4, { birch_planks: 2 }),
  craftingRecipe("crafting_table", 1, { pale_oak_planks: 4 }),
  craftingRecipe("crafting_table", 1, { birch_planks: 4 }),
];

test("carrying no wood, a shortfall names the preferred wood (the one growing nearby), not the first in registry order", () => {
  // Live 3 October: carrying nothing, Vex's stone pickaxe needed "3 pale_oak_log" and he walked 900 blocks for them,
  // across an ocean, with oak and birch all around.
  const { bot } = craftingBot({}, true, TWO_WOODS);
  const table = [{ ...registry.itemsByName.crafting_table, count: 1 }];
  assert.deepEqual(planCraftingFromInventory(bot, table).plan.missingMaterials, [{ item: "pale_oak_log", count: 1 }]);
  assert.deepEqual(planCraftingFromInventory(bot, table, { prefer: ["birch_log", "oak_log"] }).plan.missingMaterials, [{ item: "birch_log", count: 1 }]);
  // What is carried still comes first.
  const carrying = craftingBot({ pale_oak_log: 1 }, true, TWO_WOODS).bot;
  assert.equal(planCraftingFromInventory(carrying, table, { prefer: ["birch_log"] }).kind, "ready");
});

/**
 * Live 3 October: `get_items bucket` found the bucket "not craftable". Iron ingots only craft back out of iron nuggets
 * and iron blocks, both made from ingots, so every recipe of the ingot loops to itself and the whole bucket failed.
 * Such an ingredient is a missing material (a furnace makes it), as an item without any recipe is.
 */
/** Minecraft's iron and coal recipes: ingots and coal only craft back out of what is made of them. */
const LOOPING_RECIPES = [
  craftingRecipe("bucket", 1, { iron_ingot: 3 }, true),
  craftingRecipe("iron_pickaxe", 1, { iron_ingot: 3, stick: 2 }, true),
  craftingRecipe("iron_ingot", 1, { iron_nugget: 9 }, true),
  craftingRecipe("iron_nugget", 9, { iron_ingot: 1 }),
  craftingRecipe("iron_block", 1, { iron_ingot: 9 }, true),
  craftingRecipe("iron_ingot", 9, { iron_block: 1 }),
  craftingRecipe("coal_block", 1, { coal: 9 }, true),
  craftingRecipe("coal", 9, { coal_block: 1 }),
];

test("an ingredient whose every recipe loops back to itself is a missing material, not a failed plan", () => {
  const { bot } = craftingBot({ stick: 2 }, true, LOOPING_RECIPES);
  const bucket = planCraftingFromInventory(bot, [{ ...registry.itemsByName.bucket, count: 1 }]);
  assert.equal(bucket.kind, "missing_materials");
  assert.deepEqual(bucket.plan.missingMaterials, [{ item: "iron_ingot", count: 3 }]);
  const pickaxe = planCraftingFromInventory(bot, [{ ...registry.itemsByName.iron_pickaxe, count: 1 }]);
  assert.equal(pickaxe.kind, "missing_materials");
  assert.deepEqual(pickaxe.plan.missingMaterials, [{ item: "iron_ingot", count: 3 }]);
});

test("carrying the requested item never turns it into a round trip through what it is made of", () => {
  // Live 2026-10-03: carrying wheat, `get_items wheat` planned wheat -> hay_block -> wheat and failed for inventory room.
  const { bot } = craftingBot({ wheat: 9 }, true, [
    craftingRecipe("hay_block", 1, { wheat: 9 }, true),
    craftingRecipe("wheat", 9, { hay_block: 1 }),
  ]);
  assert.equal(planCraftingFromInventory(bot, [{ ...registry.itemsByName.wheat, count: 4 }]).kind, "planner_failed");
});

test("a requested item that only crafts back out of itself still cannot be planned", () => {
  // Coal only crafts out of a coal block, made of coal: a player mines it (the gatherer relies on this, live 2 October).
  const { bot } = craftingBot({}, true, LOOPING_RECIPES);
  assert.equal(planCraftingFromInventory(bot, [{ ...registry.itemsByName.coal, count: 1 }]).kind, "planner_failed");
});

test("distinguishes an item with no crafting recipe", () => {
  const { bot } = craftingBot({});

  const preparation = planCraftingFromInventory(bot, [{ ...registry.itemsByName.apple, count: 1 }]);

  assert.equal(preparation.kind, "uncraftable");
  assert.deepEqual(preparation.items, ["apple"]);
  assert.equal(preparation.plan.tree, "apple x1");
});

test("returns executable applications in dependency order", () => {
  const { bot } = craftingBot({ oak_log: 1 });
  const target = registry.itemsByName.stick;
  const preparation = planCraftingFromInventory(bot, [{ ...target, count: 4 }]);
  assert.equal(preparation.kind, "ready");

  assert.deepEqual(
    preparation.applications.map(({ recipe }) => registry.items[recipe.result.id].name),
    ["oak_planks", "stick"],
  );
});

test("shares intermediate surplus across requested targets", () => {
  const { bot } = craftingBot({ oak_log: 1 });

  const preparation = planCraftingFromInventory(bot, [
    { ...registry.itemsByName.stick, count: 4 },
    { ...registry.itemsByName.oak_button, count: 1 },
  ]);

  assert.equal(preparation.kind, "ready");
  assert.deepEqual(preparation.plan.requiredMaterials, [{ item: "oak_log", count: 1 }]);
  assert.match(preparation.plan.tree, /stick x4/);
  assert.match(preparation.plan.tree, /oak_button x1/);
});

test("reserves one shared inventory before declaring a batch ready", () => {
  const { bot } = craftingBot({ oak_log: 1 });

  const preparation = planCraftingFromInventory(bot, [
    { ...registry.itemsByName.stick, count: 4 },
    { ...registry.itemsByName.crafting_table, count: 1 },
  ]);

  assert.equal(preparation.kind, "missing_materials");
  assert.deepEqual(preparation.plan.missingMaterials, [{ item: "oak_log", count: 1 }]);
});

test("a first white bed is planned from wool and planks, never by dyeing a bed of another colour", () => {
  // Live 2026-10-04: the plan for Tom's first bed was "3 black_wool, 1 lily_of_the_valley" (a black bed dyed white).
  // The game's recipes: a white bed from white wool, or any bed dyed white; a black bed from black wool.
  const beds = [
    craftingRecipe("white_bed", 1, { black_bed: 1, white_dye: 1 }),
    craftingRecipe("black_bed", 1, { black_wool: 3, oak_planks: 3 }, true),
    craftingRecipe("white_dye", 1, { lily_of_the_valley: 1 }),
    craftingRecipe("white_bed", 1, { white_wool: 3, oak_planks: 3 }, true),
    // Wool from string too: counted as 12 missing string, it made the dyed bed look cheaper (4 missing).
    craftingRecipe("white_wool", 1, { string: 4 }),
  ];
  const { bot } = craftingBot({ oak_planks: 3 }, true, beds);
  const preparation = planCraftingFromInventory(bot, [{ ...registry.itemsByName.white_bed, count: 1 }]);
  assert.equal(preparation.kind, "missing_materials");
  const missing = preparation.plan.missingMaterials.map((material) => material.item);
  assert.ok(!missing.some((item) => /black|lily|dye/u.test(item)), missing.join(", "));
  assert.ok(missing.some((item) => item === "white_wool" || item === "string"), missing.join(", "));
});

/** What the explored world has: chunks that hold each item's sources, by item name (absent = none seen). */
const seenIn = (chunks: Readonly<Record<string, number>>) => (item: string) => ({ count: chunks[item] ?? 0, nearest: null });

test("carrying nothing, a tie goes to the material the explored world has most of", () => {
  // Run 10: a stone pickaxe planned cobbled_deepslate x3, a block nobody had seen, and Mira dug toward it for 18 minutes.
  const alternatives = [
    craftingRecipe("stone_pickaxe", 1, { cobbled_deepslate: 3, stick: 2 }, true),
    craftingRecipe("stone_pickaxe", 1, { cobblestone: 3, stick: 2 }, true),
  ];
  const { bot } = craftingBot({ oak_planks: 2 }, true, alternatives);
  const pickaxe = [{ ...registry.itemsByName.stone_pickaxe, count: 1 }];
  assert.deepEqual(planCraftingFromInventory(bot, pickaxe).plan.missingMaterials, [{ item: "cobbled_deepslate", count: 3 }]);
  const seen = seenIn({ cobblestone: 40, cobbled_deepslate: 2 });
  assert.deepEqual(planCraftingFromInventory(bot, pickaxe, { seen }).plan.missingMaterials, [{ item: "cobblestone", count: 3 }]);
  // Seen nowhere comes last, even against a material seen in a single chunk.
  const nowhere = seenIn({ cobblestone: 1 });
  assert.deepEqual(planCraftingFromInventory(bot, pickaxe, { seen: nowhere }).plan.missingMaterials, [{ item: "cobblestone", count: 3 }]);
  const counts = (item: string) => item === "cobblestone" ? { count: 63, nearest: 30 } : { count: 62, nearest: 1 };
  assert.deepEqual(planCraftingFromInventory(bot, pickaxe, { seen: counts }).plan.missingMaterials, [{ item: "cobblestone", count: 3 }]);
});

test("sticks name a log the explored world has, not the first wood in registry order", () => {
  const { bot } = craftingBot({}, false, TWO_WOODS);
  const sticks = [{ ...registry.itemsByName.stick, count: 1 }];
  assert.deepEqual(planCraftingFromInventory(bot, sticks).plan.missingMaterials, [{ item: "pale_oak_log", count: 1 }]);
  assert.deepEqual(planCraftingFromInventory(bot, sticks, { seen: seenIn({ birch_log: 6 }) }).plan.missingMaterials, [{ item: "birch_log", count: 1 }]);
});

test("what is carried still wins over what the explored world has", () => {
  const { bot } = craftingBot({ pale_oak_log: 1 }, true, TWO_WOODS);
  const table = [{ ...registry.itemsByName.crafting_table, count: 1 }];
  assert.equal(planCraftingFromInventory(bot, table, { seen: seenIn({ birch_log: 50 }) }).kind, "ready");
});

/**
 * Put the bot in loaded chunk 0, 0 with `blocks` (name -> count) in the cells from (0, 0, 0) on (x, then z, then y), as the
 * seen-in-world scan reads them. The shared fake keeps the cells; a later call takes the earlier call's blocks away.
 * Needs a bot made with `groundY: null` (refused otherwise): the fake's stone ground would count as stone near the bot.
 */
function blocksNear({ bot, world }: ReturnType<typeof craftingBot>["harness"]): (blocks: Record<string, number>) => void {
  bot.entity.position = new Vec3(8, 8, 8);
  assert.equal(bot.blockAt(bot.entity.position)?.name, "air", "a bot with a ground of its own would count its stone");
  let placed: Vec3[] = [];
  return (blocks) => {
    for (const cell of placed) world.setCell(cell, "air");
    placed = [];
    for (const [name, count] of Object.entries(blocks)) {
      for (let index = 0; index < count; index += 1) {
        const cell = placed.length;
        placed.push(new Vec3(cell & 15, cell >> 8, (cell >> 4) & 15));
        world.setCell(placed[cell]!, name);
      }
    }
  };
}

test("the planner follows what is near the bot: stone at the surface, deepslate underground, recorded logs", () => {
  const alternatives = [
    craftingRecipe("stone_pickaxe", 1, { cobbled_deepslate: 3, stick: 2 }, true),
    craftingRecipe("stone_pickaxe", 1, { cobblestone: 3, stick: 2 }, true),
  ];
  const { bot, harness } = craftingBot({ oak_planks: 2 }, true, alternatives, { groundY: null });
  const place = blocksNear(harness);
  const pickaxe = [{ ...registry.itemsByName.stone_pickaxe, count: 1 }];
  const near = (blocks: Record<string, number>) => {
    place(blocks);
    return { seen: seenInWorld(bot, { chunksWithMaterial: () => 0 }) };
  };
  assert.deepEqual(planCraftingFromInventory(bot, pickaxe, near({ stone: 200 })).plan.missingMaterials, [{ item: "cobblestone", count: 3 }]);
  const underground = near({ deepslate: 200 });
  // Both pickaxe recipes tie at nothing seen, and the first listed is the deepslate one: the plan alone cannot tell the scan counted it.
  assert.equal(underground.seen("cobbled_deepslate").count, SEEN_CAP);
  assert.deepEqual(planCraftingFromInventory(bot, pickaxe, underground).plan.missingMaterials, [{ item: "cobbled_deepslate", count: 3 }]);

  const woods = craftingBot({}, false, TWO_WOODS, { groundY: null });
  const sticks = [{ ...registry.itemsByName.stick, count: 1 }];
  blocksNear(woods.harness)({});
  const recorded = seenInWorld(woods.bot, { chunksWithMaterial: (block) => (block === "birch_log" ? 9 : 0) });
  assert.deepEqual(planCraftingFromInventory(woods.bot, sticks, { seen: recorded }).plan.missingMaterials, [{ item: "birch_log", count: 1 }]);

  const carrying = craftingBot({ cobbled_deepslate: 3, oak_planks: 2 }, true, alternatives, { groundY: null });
  blocksNear(carrying.harness)({ cobblestone: 64, cobbled_deepslate: 64 });
  assert.equal(planCraftingFromInventory(carrying.bot, pickaxe, { seen: seenInWorld(carrying.bot, { chunksWithMaterial: () => 0 }) }).kind, "ready");
});

test("planning an item from a carried intermediate lists the intermediate in carriedMaterials (get_items reads it to keep house blocks)", () => {
  // Plan 2026-11-12-house-build-fixes Task 4: mud_bricks come from the packed_mud carried before any mud is looked for.
  // The 1.21.4 registry has both items; the recipe is the game's (minecraft-data 1.21.4 `recipes`: a 2x2 of packed_mud makes 4 mud_bricks).
  const { bot } = craftingBot({ packed_mud: 10 }, true, [craftingRecipe("mud_bricks", 4, { packed_mud: 4 })]);
  const preparation = planCraftingFromInventory(bot, [{ ...registry.itemsByName.mud_bricks, count: 8 }]);
  assert.equal(preparation.kind, "ready");
  assert.deepEqual(preparation.plan.carriedMaterials, [{ item: "packed_mud", count: 8 }]);
  assert.deepEqual(preparation.plan.missingMaterials, []);
});

test("capped sources choose the nearer surface or underground material", () => {
  for (const row of [
    { near: "stone", far: "deepslate", farY: -32, first: "cobbled_deepslate", expected: "cobblestone", farCount: 0 },
    { near: "deepslate", far: "stone", farY: 38, first: "cobblestone", expected: "cobbled_deepslate", farCount: SEEN_CAP },
    { near: "stone", far: "deepslate", farY: -20, first: "cobbled_deepslate", expected: "cobblestone", farCount: SEEN_CAP },
  ]) {
    const alternatives = [row.first, row.expected].map((item) => craftingRecipe("stone_pickaxe", 1, { [item]: 3, stick: 2 }, true));
    const { bot, harness } = craftingBot({ oak_planks: 2 }, true, alternatives, { groundY: null });
    blocksNear(harness)({ [row.near]: 200 });
    for (let x = 0; x < 16; x += 1) for (let z = 0; z < 16; z += 1) harness.world.setCell(new Vec3(x, row.farY, z), row.far);
    const seen = seenInWorld(bot, { chunksWithMaterial: () => 0 });
    assert.equal(seen(row.first).count, row.farCount);
    assert.equal(seen(row.expected).count, SEEN_CAP);
    assert.deepEqual(planCraftingFromInventory(bot, [{ ...registry.itemsByName.stone_pickaxe, count: 1 }], { seen }).plan.missingMaterials, [{ item: row.expected, count: 3 }]);
  }
});

test("a batch that splits its stone over two materials takes the nearer one for both", () => {
  const recipes = [
    craftingRecipe("stone_pickaxe", 1, { cobbled_deepslate: 3, stick: 2 }, true),
    craftingRecipe("stone_pickaxe", 1, { cobblestone: 3, stick: 2 }, true),
    craftingRecipe("furnace", 1, { cobbled_deepslate: 8 }, true),
    craftingRecipe("furnace", 1, { cobblestone: 8 }, true),
  ];
  const seen = (item: string) => item === "cobblestone" ? { count: 64, nearest: 2 }
    : item === "cobbled_deepslate" ? { count: 64, nearest: 30 } : { count: 0, nearest: null };
  for (const order of [recipes, [...recipes].reverse()]) {
    const { bot } = craftingBot({ oak_planks: 2 }, true, order);
    const targets = ["stone_pickaxe", "furnace"].map((item) => ({ ...registry.itemsByName[item]!, count: 1 }));
    assert.deepEqual(planCraftingFromInventory(bot, targets, { seen }).plan.missingMaterials, [{ item: "cobblestone", count: 11 }]);
  }
});

const FURNACE_ALTERNATIVES = [
  craftingRecipe("furnace", 1, { cobbled_deepslate: 8 }, true),
  craftingRecipe("furnace", 1, { cobblestone: 8 }, true),
];
test("avoid penalizes missing leaves before preference and evidence", () => {
  const recipes = [craftingRecipe("stone_pickaxe", 1, { cobbled_deepslate: 3, stick: 2 }, true), craftingRecipe("stone_pickaxe", 1, { cobblestone: 3, stick: 2 }, true)];
  const target = [{ ...registry.itemsByName.stone_pickaxe, count: 1 }];
  const seen = () => ({ count: 64, nearest: 1 });
  const options = { prefer: ["cobbled_deepslate"], seen };
  const plan = (carried: Record<string, number>, avoid?: string[]) =>
    planCraftingFromInventory(craftingBot({ stick: 2, ...carried }, true, recipes).bot, target, { ...options, avoid });
  const preferred = plan({});
  assert.deepEqual(preferred.plan.missingMaterials, [{ item: "cobbled_deepslate", count: 3 }]);
  assert.deepEqual(preferred.plan.steps.at(-1)?.ingredients, [{ item: "cobbled_deepslate", count: 3 }, { item: "stick", count: 2 }]);
  const alternative = plan({}, ["cobbled_deepslate"]);
  assert.deepEqual(alternative.plan.missingMaterials, [{ item: "cobblestone", count: 3 }]);
  assert.deepEqual(alternative.plan.steps.at(-1)?.ingredients, [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }]);
  const unseenAlternative = planCraftingFromInventory(craftingBot({ stick: 2 }, true, recipes).bot, target, {
    ...options, avoid: ["cobbled_deepslate"], seen: (item) => ({ count: item === "cobbled_deepslate" ? 64 : 0, nearest: 1 }),
  });
  assert.deepEqual(unseenAlternative.plan.missingMaterials, [{ item: "cobblestone", count: 3 }]);
  assert.deepEqual(unseenAlternative.plan.steps.at(-1)?.ingredients, [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }]);
  assert.deepEqual(plan({}, ["unknown_item", "cobbled_deepslate", "cobbled_deepslate"]).plan, alternative.plan);
  assert.deepEqual(plan({}, []).plan, preferred.plan);
  assert.equal(plan({ cobbled_deepslate: 3 }, ["cobbled_deepslate"]).kind, "ready");
  assert.deepEqual(plan({ cobbled_deepslate: 2 }, ["cobbled_deepslate"]).plan.missingMaterials, [{ item: "cobblestone", count: 3 }]);
  assert.equal(plan({}, ["cobbled_deepslate", "cobblestone"]).kind, "missing_materials");
});

test("avoid selects another wood leaf for sticks", () => {
  const { bot } = craftingBot({}, true, TWO_WOODS);
  const target = [{ ...registry.itemsByName.stick, count: 1 }];
  const options = { prefer: ["birch_log"], seen: () => ({ count: 64, nearest: 1 }) };
  assert.deepEqual(planCraftingFromInventory(bot, target, options).plan.missingMaterials, [{ item: "birch_log", count: 1 }]);
  assert.deepEqual(planCraftingFromInventory(bot, target, { ...options, avoid: ["birch_log"] }).plan.missingMaterials, [{ item: "pale_oak_log", count: 1 }]);
});
const surfaceStone = (item: string) => item === "cobblestone" ? { count: 64, nearest: 2 }
  : item === "cobbled_deepslate" ? { count: 0, nearest: 70 } : { count: 0, nearest: null };

test("partly carried stone seen nowhere gives way to stone seen near, at the surface and underground", () => {
  const underground = (item: string) => item === "cobbled_deepslate" ? { count: 64, nearest: 1 }
    : item === "cobblestone" ? { count: 0, nearest: 36 } : { count: 0, nearest: null };
  for (const row of [
    { label: "surface", carried: "cobbled_deepslate", seen: surfaceStone, expected: "cobblestone" },
    { label: "underground", carried: "cobblestone", seen: underground, expected: "cobbled_deepslate" },
  ]) {
    const { bot } = craftingBot({ [row.carried]: 2 }, true, FURNACE_ALTERNATIVES);
    const result = planCraftingFromInventory(bot, [{ ...registry.itemsByName.furnace, count: 1 }], { seen: row.seen });
    assert.deepEqual(result.plan.missingMaterials, [{ item: row.expected, count: 8 }], row.label);
  }
});

test("a plan that misses nothing still wins", () => {
  const { bot } = craftingBot({ cobbled_deepslate: 8 }, true, FURNACE_ALTERNATIVES);
  const result = planCraftingFromInventory(bot, [{ ...registry.itemsByName.furnace, count: 1 }], { seen: surfaceStone });
  assert.equal(result.kind, "ready");
  assert.deepEqual(result.plan.carriedMaterials, [{ item: "cobbled_deepslate", count: 8 }]);
});

test("items no block drops weigh the same on every candidate", () => {
  const recipes = [...FURNACE_ALTERNATIVES, craftingRecipe("iron_pickaxe", 1, { iron_ingot: 3, stick: 2 }, true)];
  const { bot } = craftingBot({ oak_planks: 2 }, true, recipes);
  const targets = ["iron_pickaxe", "furnace"].map((item) => ({ ...registry.itemsByName[item]!, count: 1 }));
  assert.deepEqual(planCraftingFromInventory(bot, targets, { seen: surfaceStone }).plan.missingMaterials, [
    { item: "cobblestone", count: 8 }, { item: "iron_ingot", count: 3 },
  ]);
});

test("a carried wood seen nowhere gives way to a seen wood", () => {
  const recipes = [craftingRecipe("chest", 1, { oak_planks: 8 }, true), craftingRecipe("chest", 1, { birch_planks: 8 }, true),
    craftingRecipe("oak_planks", 4, { oak_log: 1 }), craftingRecipe("birch_planks", 4, { birch_log: 1 })];
  const { bot } = craftingBot({ birch_planks: 4 }, true, recipes);
  const seen = (item: string) => item === "oak_log" ? { count: 10, nearest: 4 } : { count: 0, nearest: null };
  assert.deepEqual(planCraftingFromInventory(bot, [{ ...registry.itemsByName.chest, count: 1 }], { seen }).plan.missingMaterials, [{ item: "oak_log", count: 2 }]);
});

test("a carried charcoal seen nowhere gives way to coal seen near", () => {
  const recipes = [craftingRecipe("torch", 4, { coal: 1, stick: 1 }), craftingRecipe("torch", 4, { charcoal: 1, stick: 1 })];
  const { bot } = craftingBot({ charcoal: 1, stick: 2 }, true, recipes);
  const seen = (item: string) => item === "coal" ? { count: 64, nearest: 5 } : { count: 0, nearest: null };
  assert.deepEqual(planCraftingFromInventory(bot, [{ ...registry.itemsByName.torch, count: 8 }], { seen }).plan.missingMaterials, [{ item: "coal", count: 2 }]);
});

test("loaded sources and preference win before distance in either recipe order", () => {
  const recipes = [craftingRecipe("stone_pickaxe", 1, { cobbled_deepslate: 3, stick: 2 }, true), craftingRecipe("stone_pickaxe", 1, { cobblestone: 3, stick: 2 }, true)];
  for (const order of [recipes, [...recipes].reverse()]) {
    const { bot } = craftingBot({ stick: 2 }, true, order);
    const target = [{ ...registry.itemsByName.stone_pickaxe, count: 1 }];
    const loaded = (item: string) => ({ count: 64, nearest: item === "cobblestone" ? 30 : null });
    assert.deepEqual(planCraftingFromInventory(bot, target, { seen: loaded }).plan.missingMaterials, [{ item: "cobblestone", count: 3 }]);
    const seen = (item: string) => ({ count: 64, nearest: item === "cobblestone" ? 30 : 1 });
    assert.deepEqual(planCraftingFromInventory(bot, target, { seen, prefer: ["cobblestone"] }).plan.missingMaterials, [{ item: "cobblestone", count: 3 }]);
  }
});

test("equal evidence falls to fewer crafts in either recipe order", () => {
  const recipes = [craftingRecipe("white_dye", 1, { bone_meal: 1 }), craftingRecipe("white_dye", 1, { lily_of_the_valley: 1 }), craftingRecipe("bone_meal", 3, { bone: 1 })];
  for (const order of [recipes, [...recipes].reverse()]) {
    const { bot } = craftingBot({}, true, order);
    const result = planCraftingFromInventory(bot, [{ ...registry.itemsByName.white_dye, count: 1 }], { seen: () => ({ count: 64, nearest: 5 }) });
    assert.deepEqual(result.plan.missingMaterials, [{ item: "lily_of_the_valley", count: 1 }]);
  }
});

test("equal evidence falls to fewer missing kinds", () => {
  const state = { available: new Map(), craftedSurplus: new Map(), required: new Map(), carried: new Map(), applications: [], prefer: new Map(), seen: null };
  const one = missingScore({ ...state, missing: new Map([[1, 2]]) });
  const two = missingScore({ ...state, missing: new Map([[1, 1], [2, 1]]) });
  assert.deepEqual(one.slice(0, 8), two.slice(0, 8));
  assert.ok(one[8]! < two[8]!);
});
