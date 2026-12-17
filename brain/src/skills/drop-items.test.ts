// Tests of the drop_item, craft_item and give skills, and of the chest deposit a drop makes.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import { neededItems } from "../inventory-room.ts";
import type { HomeRecord } from "../mind.ts";
import type { CarriedStack, KnownContainer } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime, vanillaItemFamilies } from "../testing.ts";
import { makeRoom } from "./drop-items.ts";
import { contextFor, describeCall, HOUSE_RECIPES, needsOnlyTools } from "./skill-fixtures.test.ts";

const NO_ROOM_CRAFT = "[CRAFT_EXECUTION_FAILED] Mineflayer stopped while executing the selected recipe batch: This crafting execution needs inventory room to store 1 stone_shovel before the next recipe application.";

/** A chest the runtime remembers as the bot's own (`observed_containers`), 6 blocks from the spawn point. */
const OWN_CHEST = { x: 6, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 3 };

/** A drop of 64 cobblestone against a runtime whose bot remembers `containers`, in `dimension`; the tools it then submitted. */
async function dropWithChests(containers: FakeRuntime["containers"], dimension = "minecraft:overworld"): Promise<{ readonly runtime: FakeRuntime; readonly tools: string[] }> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension, inventory: [{ name: "cobblestone", count: 64 }] };
  runtime.containers = containers;
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }] });
  await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(runtime), self: "Ayla" });
  return { runtime, tools: runtime.submitted.map((call) => call.tool) };
}

test("drop_item drops several items in one step, and the single-item form still reads", async () => {
  // Live 2026-10-04: a full inventory took Tom 20 steps of dropping one item each.
  const runtime = new FakeRuntime();
  const step = stepSchema.parse({ skill: "drop_item", items: [{ item: "snowball" }, { item: "granite", count: 10 }] });
  const result = await runStep(step, contextFor(runtime));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.map((call) => [call.input.items, call.input.in_a_hole]), [[[{ item_name: "snowball" }, { item_name: "granite", count: 10 }], true]]);
  assert.equal(stepSchema.safeParse({ skill: "drop_item", item: "dirt" }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "drop_item" }).success, false);
});

test("drop_item names what was really dropped, and says the inventory has room again", async () => {
  // Live 2026-10-10 run 7: every drop was reported "dropped 16 coal, 32 cobblestone" while the action had dropped 0.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 5 }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 32 }] });
  const result = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone", count: 32 }] }), contextFor(runtime));
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /32 cobblestone.*the inventory has room again: 35 of 36 slots free/u);
});

test("a drop that dropped nothing fails with the action's reason, and a water-locked pit falls back to the ground", async () => {
  const runtime = new FakeRuntime();
  runtime.dropOutcomes.push({ status: "failed", error: "[DROP_PICKED_UP] coal came back into the inventory after the toss", dropped: [{ item: "coal", dropped: 0 }] });
  const failed = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "coal" }] }), contextFor(runtime));
  assert.equal(failed.status, "failed");
  assert.match(failed.status === "failed" ? failed.detail : "", /DROP_PICKED_UP/u);
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["drop_item"], "no ground toss after a pit that failed otherwise");

  for (const codeOnly of [false, true]) {
    const water = new FakeRuntime();
    water.walkOnNavigate = true;
    water.dropOutcomes.push(
      { status: "failed", error: "[DROP_HOLE_UNAVAILABLE] No place within 8 blocks", dropped: [] },
      { status: "succeeded", error: null, dropped: [{ item: "coal", dropped: 4 }] },
    );
    const context = contextFor(water);
    if (codeOnly) {
      const act = context.body.act.bind(context.body);
      context.body.act = async (...args) => ({ ...await act(...args), error: "No place within 8 blocks" });
    }
    const ground = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "coal" }] }), context);
    assert.equal(ground.status, "done");
    assert.deepEqual(water.submitted.map((call) => [call.tool, call.input.in_a_hole]), [["drop_item", true], ["drop_item", undefined]], "the action walks off itself, the step does not");
    assert.match(ground.status === "done" ? ground.detail : "", /4 coal/u);
  }
});

test("walking to a crafting table close by sends navigate its coordinates only, never the block's name", async () => {
  const runtime = new FakeRuntime();
  runtime.world.set("3,64,0", "crafting_table");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 4 }] };
  runtime.recipes = { stick: { makes: 4, needs: [{ item: "oak_planks", count: 2 }] } };
  await runStep({ skill: "craft_item", item: "stick", count: 4 }, contextFor(runtime));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "navigate")?.input, { x: 3, y: 64, z: 0, range: 2 });
});

test("drop_item refuses a stack of the light block while the raised light need stands, and drops the stick (plan 2026-12-11-l6-light-at-home-a1 Task 11, test 5)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "torch", count: 24, families: ["light"] }, { name: "stick", count: 22, families: [] }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "stick", dropped: 22 }] });
  const result = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "torch" }, { item: "stick" }] }), { ...contextFor(runtime), needed: (snapshot) => neededItems(snapshot, { lightBlock: "torch" }) });
  assert.equal(JSON.stringify(runtime.submitted.map((call) => call.input.items)), JSON.stringify([[{ item_name: "stick" }]]), "only the stick went to the action");
  const detail = result.status === "done" ? result.detail : "";
  assert.match(detail, /kept all 24 torch: your current work needs them/u);
});

test("drop_item sends the light block when the torch is all that is carried: the need never makes a dead end (plan 2026-12-11-l6-light-at-home-a1 Task 11, test 5, nothing-else case)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "torch", count: 24, families: ["light"] }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "torch", dropped: 24 }] });
  const result = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "torch" }] }), { ...contextFor(runtime), needed: (snapshot) => neededItems(snapshot, { lightBlock: "torch" }) });
  assert.equal(result.status, "done", "everything carried is needed: the drop goes through");
  assert.equal(JSON.stringify(runtime.submitted.map((call) => call.input.items)), JSON.stringify([[{ item_name: "torch" }]]), "the torch went to the action");
});

test("makeRoom never picks the light block while the raised light need stands, and frees the next junk stack (plan 2026-12-11-l6-light-at-home-a1 Task 11, test 6)", async () => {
  const runtime = new FakeRuntime();
  // One stack each: junkStacks sorts by count, so the torch stack (64) is the first junk kind without the need.
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "torch", count: 64, families: ["light"] }, { name: "stick", count: 22, families: [] }, { name: "dirt", count: 20, families: [] }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "stick", dropped: 22 }] });
  const made = await makeRoom({ ...contextFor(runtime), self: "Ayla", needed: (snapshot) => neededItems(snapshot, { lightBlock: "torch" }) }, new Set());
  assert.equal(made, true, "a slot came free from the stick");
  assert.equal(JSON.stringify(runtime.submitted.map((call) => call.input.items)), JSON.stringify([[{ item_name: "stick", count: 22 }]]), "the stick went, not the torch");
});

test("makeRoom with no light need picks the torch stack first (control for test 6)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "torch", count: 64, families: ["light"] }, { name: "stick", count: 22, families: [] }, { name: "dirt", count: 20, families: [] }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "torch", dropped: 64 }] });
  await makeRoom({ ...contextFor(runtime), self: "Ayla", needed: (snapshot) => neededItems(snapshot, {}) }, new Set());
  assert.equal(JSON.stringify(runtime.submitted.map((call) => call.input.items)), JSON.stringify([[{ item_name: "torch", count: 64 }]]), "without the need the largest junk stack is the torch");
});

test("drop_item keeps the last item of a kept family whatever its name: a sword called obsidian_blade, a bamboo_raft (B6)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "obsidian_blade", count: 1, families: ["sword"] }, { name: "bamboo_raft", count: 1, families: ["boat"] }, { name: "dirt", count: 20, families: [] }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "dirt", dropped: 20 }] });
  const result = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "obsidian_blade" }, { item: "bamboo_raft" }, { item: "dirt" }] }), contextFor(runtime));
  assert.deepEqual(runtime.submitted.map((call) => call.input.items), [[{ item_name: "dirt" }]], "only the dirt went to the action");
  const detail = result.status === "done" ? result.detail : "";
  assert.match(detail, /kept 1 obsidian_blade: your only sword/u);
  assert.match(detail, /kept 1 bamboo_raft: your only boat/u);
});

test("drop_item keeps the last tool of a class, the last bed and the last boat (live 2026-10-10 run 8: pickaxe, axe, shovel, boat and bed dropped)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "stone_pickaxe", count: 1 }, { name: "dirt", count: 20 }, { name: "white_bed", count: 1 }, { name: "oak_boat", count: 1 }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "dirt", dropped: 20 }] });
  const result = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "stone_pickaxe" }, { item: "dirt" }, { item: "white_bed" }, { item: "oak_boat" }] }), contextFor(runtime));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.map((call) => call.input.items), [[{ item_name: "dirt" }]], "only the dirt went to the action");
  const detail = result.status === "done" ? result.detail : "";
  assert.match(detail, /kept 1 stone_pickaxe: your only pickaxe/u);
  assert.match(detail, /kept 1 white_bed: your only bed/u);
  assert.match(detail, /kept 1 oak_boat: your only boat/u);

  const several = new FakeRuntime();
  several.snapshot = { ...several.snapshot, inventory: [{ name: "stone_pickaxe", count: 3 }, { name: "wooden_pickaxe", count: 1 }] };
  several.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "stone_pickaxe", dropped: 2 }] });
  await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "stone_pickaxe", count: 2 }] }), contextFor(several));
  assert.deepEqual(several.submitted.map((call) => call.input.items), [[{ item_name: "stone_pickaxe", count: 2 }]], "two of three is fine");

  // Dropping every pickaxe keeps the best one, not the one named first: the best is the one the runtime reports the larger durability maximum for.
  const tiers = new FakeRuntime();
  tiers.snapshot = { ...tiers.snapshot, inventory: [{ name: "wooden_pickaxe", count: 1, durability: { remaining: 59, maximum: 59 } }, { name: "iron_pickaxe", count: 1, durability: { remaining: 250, maximum: 250 } }] };
  tiers.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "wooden_pickaxe", dropped: 1 }] });
  await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "wooden_pickaxe" }, { item: "iron_pickaxe" }] }), contextFor(tiers));
  assert.deepEqual(tiers.submitted.map((call) => call.input.items), [[{ item_name: "wooden_pickaxe" }]]);

  // A golden pickaxe wears out sooner than a stone one: dropping both keeps the stone one (review 2026-10-18 #9).
  const golden = new FakeRuntime();
  golden.snapshot = { ...golden.snapshot, inventory: [{ name: "golden_pickaxe", count: 1, durability: { remaining: 32, maximum: 32 } }, { name: "stone_pickaxe", count: 1, durability: { remaining: 100, maximum: 131 } }] };
  golden.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "golden_pickaxe", dropped: 1 }] });
  await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "golden_pickaxe" }, { item: "stone_pickaxe" }] }), contextFor(golden));
  assert.deepEqual(golden.submitted.map((call) => call.input.items), [[{ item_name: "golden_pickaxe" }]]);

  const only = new FakeRuntime();
  only.snapshot = { ...only.snapshot, inventory: [{ name: "stone_axe", count: 1 }] };
  const refused = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "stone_axe" }] }), contextFor(only));
  assert.equal(refused.status, "failed");
  assert.match(refused.status === "failed" ? refused.detail : "", /kept 1 stone_axe: your only axe/u);
  assert.deepEqual(only.submitted, []);
});

test("a failed drop still says which tools it kept (live 2026-10-10 run 9: the kept hoe and pickaxe vanished from the failure text)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_hoe", count: 1 }, { name: "wooden_pickaxe", count: 1 }, { name: "oak_log", count: 4 }] };
  runtime.dropOutcomes.push({ status: "failed", error: "[DROP_INCOMPLETE] 1 of 1 item could not be dropped: oak_log: [DROP_PICKED_UP] oak_log came back", dropped: [{ item: "oak_log", dropped: 0 }] });
  const result = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "oak_log" }, { item: "wooden_hoe" }, { item: "wooden_pickaxe" }] }), contextFor(runtime));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /DROP_PICKED_UP/u);
  assert.match(detail, /kept 1 wooden_pickaxe: your only pickaxe/u);
  assert.match(detail, /kept 1 wooden_hoe: your only hoe/u);
});

test("a drop of her own work keeps what the work needs (the best tool of each class, the house planks; a lesser axe is spare, run 15 N5); an order drops anything", async () => {
  const inventory = [{ name: "stone_pickaxe", count: 1 }, { name: "stone_axe", count: 1 }, { name: "wooden_axe", count: 1 }, { name: "oak_planks", count: 16 }, { name: "snowball", count: 40 }];
  const step = stepSchema.parse({ skill: "drop_item", items: [{ item: "stone_axe" }, { item: "wooden_axe" }, { item: "oak_planks" }, { item: "snowball" }] });
  const own = new FakeRuntime();
  own.snapshot = { ...own.snapshot, inventory };
  own.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "snowball", dropped: 40 }] });
  const result = await runStep(step, { ...contextFor(own), needed: (snapshot) => neededItems(snapshot, { houseBill: ["oak_planks"] }) });
  assert.deepEqual(own.submitted.map((call) => call.input.items), [[{ item_name: "wooden_axe" }, { item_name: "snowball" }]]);
  const detail = result.status === "done" ? result.detail : "";
  assert.match(detail, /kept all 16 oak_planks: your current work needs them/u);
  assert.match(detail, /kept 1 stone_axe: your only axe/u);

  const ordered = new FakeRuntime();
  ordered.snapshot = { ...ordered.snapshot, inventory };
  ordered.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "oak_planks", dropped: 16 }] });
  await runStep(step, contextFor(ordered));
  assert.deepEqual(ordered.submitted.map((call) => call.input.items), [[{ item_name: "wooden_axe" }, { item_name: "oak_planks" }, { item_name: "snowball" }]], "an order drops the planks and the spare axe (the best axe stays anyway)");
});

test("a drop that keeps everything names what may go; with only needed items carried, the needed ones go (run 11: Mira's dead end)", async () => {
  const needed = (snapshot: Parameters<typeof neededItems>[0]) => neededItems(snapshot, { houseBill: ["cobblestone"] });
  const kept = new FakeRuntime();
  kept.snapshot = { ...kept.snapshot, inventory: [{ name: "cobblestone", count: 64 }, { name: "granite", count: 20 }] };
  const refused = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(kept), needed });
  assert.equal(refused.status, "failed");
  assert.match(refused.status === "failed" ? refused.detail : "", /nothing dropped; kept all 64 cobblestone: your current work needs them; .*20 granite/u);
  assert.deepEqual(kept.submitted, []);

  const all = new FakeRuntime();
  all.snapshot = { ...all.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  all.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }] });
  await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(all), needed });
  assert.deepEqual(all.submitted.map((call) => call.input.items), [[{ item_name: "cobblestone" }]]);
});

test("an eat step with the food bar full is tried and the game's answer is reported (golden apples are edible when full)", async () => {
  // Run 12: `[EAT_REJECTED] ... Food is full` for bread; golden_apple / chorus_fruit are accepted by the game when full.
  const rejected = new FakeRuntime();
  rejected.snapshot = { ...rejected.snapshot, food: 20, foods: [{ name: "bread", hunger: 5, count: 2 } as never] };
  rejected.failures.eat_food = "[EAT_REJECTED] Mineflayer could not consume the selected food: Food is full";
  const refused = await runStep({ skill: "eat", food: "bread" }, contextFor(rejected));
  assert.equal(refused.status, "failed");
  assert.match("detail" in refused ? refused.detail : "", /Food is full/u);
  assert.deepEqual(rejected.submitted.map((call) => call.tool), ["eat_food"]);

  const accepted = new FakeRuntime();
  accepted.snapshot = { ...accepted.snapshot, food: 20 };
  const ate = await runStep({ skill: "eat", food: "golden_apple" }, contextFor(accepted));
  assert.equal(ate.status, "done");
  assert.deepEqual(accepted.submitted.map((call) => call.tool), ["eat_food"]);
});

test("an eat step with the food bar not full still eats", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, food: 14 };
  const result = await runStep({ skill: "eat", food: "bread" }, contextFor(runtime));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["eat_food"]);
});

test("a craft step that lacks raw materials says get_items gathers and crafts them", async () => {
  // Run 12: 16 `[CRAFT_MATERIALS_MISSING] Missing leaf materials: birch_log x1 / iron_ingot x3`.
  const runtime = new FakeRuntime();
  runtime.failures.craft_item = "[CRAFT_MATERIALS_MISSING] Missing leaf materials: birch_log x1, oak_log x1.";
  const result = await runStep({ skill: "craft_item", item: "wooden_axe", count: 1 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  const detail = "detail" in result ? result.detail : "";
  assert.match(detail, /CRAFT_MATERIALS_MISSING/u);
  assert.match(detail, /get_items wooden_axe 1/u);
});

test("a craft step failing for another reason gets no get_items hint", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.craft_item = "[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: oak_wooden_axe.";
  const result = await runStep({ skill: "craft_item", item: "oak_wooden_axe", count: 1 }, contextFor(runtime));
  assert.doesNotMatch("detail" in result ? result.detail : "", /get_items/u);
});

test("a craft step that finds no inventory room drops what the work does not need, then crafts again (run 12: bruno, oskar)", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_pickaxe", count: 1 }, { name: "oak_planks", count: 8 }, { name: "dirt", count: 64 }, { name: "gravel", count: 16 }] };
  runtime.failNext.craft_item = { error: NO_ROOM_CRAFT };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "dirt", dropped: 64 }] });
  const result = await runStep({ skill: "craft_item", item: "stick", count: 4 }, { ...contextFor(runtime), needed: needsOnlyTools });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => call.tool).filter((tool) => tool === "craft_item" || tool === "drop_item"), ["craft_item", "drop_item", "craft_item"]);
  const dropped = runtime.submitted.find((call) => call.tool === "drop_item")!.input.items as { item_name: string }[];
  assert.deepEqual(dropped.map((entry) => entry.item_name).sort(), ["dirt"], "one stack, of the kind junkStacks lists first (equal stacks: the biggest count), only until a slot is free");
});

test("a craft of stone tools with a full inventory keeps its cobblestone and drops one stack of junk (run 13 review R8)", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, stone_shovel: { makes: 1, needs: [{ item: "cobblestone", count: 1 }, { item: "stick", count: 2 }] } };
  const filler = Array.from({ length: 29 }, (_, index) => ({ name: `junk_${index}`, count: 50 }));
  const full = [{ name: "wooden_pickaxe", count: 1 }, { name: "cobblestone", count: 64 }, { name: "cobblestone", count: 64 }, { name: "stick", count: 8 }, { name: "dirt", count: 30 }, { name: "gravel", count: 40 }, { name: "dirt", count: 5 }, ...filler];
  assert.equal(full.length, 36);
  runtime.snapshot = { ...runtime.snapshot, inventory: full };
  runtime.failNext.craft_item = { error: NO_ROOM_CRAFT };
  // The drop frees the first stack of dirt.
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "dirt", dropped: 30 }], effect: () => { runtime.snapshot = { ...runtime.snapshot, inventory: runtime.snapshot.inventory.filter((stack) => !(stack.name === "dirt" && stack.count === 30)) }; } });
  const result = await runStep({ skill: "craft_item", item: "stone_shovel", count: 1 }, { ...contextFor(runtime), needed: needsOnlyTools });
  assert.equal(result.status, "done", JSON.stringify(result));
  const drops = runtime.submitted.filter((call) => call.tool === "drop_item");
  assert.equal(drops.length, 1, "one stack is enough for one free slot");
  assert.deepEqual(drops[0]!.input.items, [{ item_name: "dirt", count: 30 }], "the first dirt stack: the stack losing least, never the cobblestone or sticks the shovel takes");
});

test("a craft with a full inventory of one bucket and five dirt stacks drops a dirt stack, never the bucket (run 14 review SF3)", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...HOUSE_RECIPES, stone_shovel: { makes: 1, needs: [{ item: "cobblestone", count: 1 }, { item: "stick", count: 2 }] } };
  const filler = Array.from({ length: 28 }, (_, index) => ({ name: `junk_${index}`, count: 50 }));
  const full = [{ name: "wooden_pickaxe", count: 1 }, { name: "bucket", count: 1 }, ...[30, 10, 20, 5, 40].map((count) => ({ name: "dirt", count })), ...filler, { name: "stick", count: 8 }];
  assert.equal(full.length, 36);
  runtime.snapshot = { ...runtime.snapshot, inventory: full };
  runtime.failNext.craft_item = { error: NO_ROOM_CRAFT };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "dirt", dropped: 30 }], effect: () => { runtime.snapshot = { ...runtime.snapshot, inventory: runtime.snapshot.inventory.filter((stack) => !(stack.name === "dirt" && stack.count === 30)) }; } });
  const result = await runStep({ skill: "craft_item", item: "stone_shovel", count: 1 }, { ...contextFor(runtime), needed: needsOnlyTools });
  assert.equal(result.status, "done", JSON.stringify(result));
  const drops = runtime.submitted.filter((call) => call.tool === "drop_item");
  assert.equal(drops.length, 1);
  assert.deepEqual(drops[0]!.input.items, [{ item_name: "dirt", count: 30 }], "the kind with most stacks, its first stack (a count drops stacks in inventory order); the lone bucket stays");
});

test("a craft step with nothing to spare fails with the original reason (the agent names what to drop)", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_pickaxe", count: 1 }, { name: "oak_planks", count: 8 }] };
  runtime.failNext.craft_item = { error: NO_ROOM_CRAFT };
  const result = await runStep({ skill: "craft_item", item: "stick", count: 4 }, { ...contextFor(runtime), needed: (snapshot) => neededItems(snapshot, { wanted: new Set(["oak_planks"]) }) });
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /needs inventory room/u);
  assert.equal(runtime.submitted.some((call) => call.tool === "drop_item"), false);
});

test("a craft step with no crafting table carried makes one first, then crafts (run 12: bruno's bed, oskar)", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 8 }] };
  runtime.failNext.craft_item = { error: "[WORKSTATION_NOT_CARRIED] No crafting_table is carried for temporary use." };
  const result = await runStep({ skill: "craft_item", item: "oak_door", count: 3 }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "craft_item").map(describeCall), ["craft oak_door", "craft crafting_table", "craft oak_planks at table", "craft oak_door"]);
});

test("a drop of 4 of 5 wooden swords drops 4 though the work needs a sword; the last one stays (run 15 N5)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "wooden_sword", count: 5 }, { name: "dirt", count: 3 }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "wooden_sword", dropped: 4 }] });
  const needed = (snapshot: Parameters<typeof neededItems>[0]) => neededItems(snapshot);
  const result = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "wooden_sword", count: 4 }] }), { ...contextFor(runtime), needed });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => call.input.items), [[{ item_name: "wooden_sword", count: 4 }]]);
});

test("a drop with an own chest remembered within 32 blocks deposits there; with none (or a full one) it buries as before (run 15 N5)", async () => {
  const stocked = new FakeRuntime();
  stocked.snapshot = { ...stocked.snapshot, inventory: [{ name: "cobblestone", count: 64 }, { name: "dirt", count: 30 }] };
  stocked.containers = [OWN_CHEST];
  const stored = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(stocked), self: "Ayla" });
  assert.equal(stored.status, "done", JSON.stringify(stored));
  assert.match(stored.status === "done" ? stored.detail : "", /stored 64 cobblestone in your chest at 6 64 0/u);
  assert.deepEqual(stocked.submitted.map((call) => [call.tool, call.input.operation, call.input.x, call.input.y, call.input.z, JSON.stringify(call.input.items)]), [["use_container", "deposit", 6, 64, 0, JSON.stringify([{ item_name: "cobblestone", count: 64 }])]]);

  const none = new FakeRuntime();
  none.snapshot = { ...none.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  none.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }] });
  await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(none), self: "Ayla" });
  assert.deepEqual(none.submitted.map((call) => call.tool), ["drop_item"], "no chest known: buried");

  const full = new FakeRuntime();
  full.snapshot = { ...full.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  full.containers = [{ ...OWN_CHEST, usedSlots: 27 }];
  full.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }] });
  await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(full), self: "Ayla" });
  assert.deepEqual(full.submitted.map((call) => call.tool), ["drop_item"], "a full chest is no room: buried");

  const failing = new FakeRuntime();
  failing.snapshot = { ...failing.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  failing.containers = [OWN_CHEST];
  failing.failures.use_container = "[CONTAINER_UNREACHABLE] Pathfinder could not reach the container";
  failing.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }] });
  await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(failing), self: "Ayla" });
  assert.deepEqual(failing.submitted.map((call) => call.tool), ["use_container", "drop_item"], "a chest that cannot be reached: buried after");
});

test("a drop in the Nether with an overworld chest remembered buries, no use_container (review #8)", async () => {
  const { runtime, tools } = await dropWithChests([OWN_CHEST], "the_nether");
  assert.deepEqual(tools, ["drop_item"]);
  assert.deepEqual(runtime.containerQueries, [{ owner: "Ayla", dimension: "the_nether" }], "the chest question names the dimension the bot is in");
});

test("a chest in the Nether the bot placed there takes the deposit", async () => {
  const { tools } = await dropWithChests([{ ...OWN_CHEST, dimension: "the_nether" }], "the_nether");
  assert.deepEqual(tools, ["use_container"]);
});

test("a placed chest never opened takes the deposit (its room is unknown: the deposit's own answer is the truth)", async () => {
  const { tools } = await dropWithChests([{ ...OWN_CHEST, slotCount: null, usedSlots: 0 }]);
  assert.deepEqual(tools, ["use_container"]);
});

test("a chest another bot placed, which this bot only withdrew from, is not used", async () => {
  const { tools } = await dropWithChests([{ ...OWN_CHEST, placedBy: "Mira" }]);
  assert.deepEqual(tools, ["drop_item"]);
});

// A drop deposits only the kinds the chests in reach do not hold a full stack of (owner 2026-12-12; plan 2026-12-11-l6-storage-stock-a2 Task 13b).
const CHEST_OF_COBBLESTONE = { ...OWN_CHEST, items: [{ item: "cobblestone", count: 64 }] };
const COBBLESTONE_AND_DIRT = stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }, { item: "dirt" }] });

/** A bot carrying 64 cobblestone and 12 dirt, a chest with room in reach holding `chests`' items, one burial that works. */
function carryingBoth(containers: FakeRuntime["containers"]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 64 }, { name: "dirt", count: 12 }] };
  runtime.containers = containers;
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }] });
  return runtime;
}

const droppedStep = (runtime: FakeRuntime, extra: Partial<SkillContext> = {}) => runStep(COBBLESTONE_AND_DIRT, { ...contextFor(runtime), self: "Ayla", ...extra });

test("a drop of a kind the chest holds a full stack of buries it, no deposit (owner 2026-12-12; the 63 side of the stack is the summed case below and `heldKinds`' own test)", async () => {
  const held = new FakeRuntime();
  held.snapshot = { ...held.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  held.containers = [CHEST_OF_COBBLESTONE];
  held.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }] });
  const buried = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(held), self: "Ayla" });
  assert.deepEqual(held.submitted.map((call) => call.tool), ["drop_item"], "64 of 64 held: no use_container");
  assert.equal(buried.status === "done" ? buried.detail : buried.status, "buried 64 cobblestone; the inventory has room again: 35 of 36 slots free");
});

test("a drop of a held and a new kind deposits only the new one, then buries the held one, in one detail", async () => {
  const runtime = carryingBoth([CHEST_OF_COBBLESTONE]);
  const result = await droppedStep(runtime);
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, JSON.stringify(call.input.items), call.input.in_a_hole ?? call.input.operation]), [
    ["use_container", JSON.stringify([{ item_name: "dirt", count: 12 }]), "deposit"],
    ["drop_item", JSON.stringify([{ item_name: "cobblestone" }]), true],
  ]);
  assert.equal(result.status === "done" ? result.detail : result.status, "stored 12 dirt in your chest at 6 64 0; buried 64 cobblestone; the inventory has room again: 34 of 36 slots free");
});

test("a held kind the bot does not carry is not buried: the drop reads as today's deposit of what it carries (task review note 3)", async () => {
  const runtime = carryingBoth([CHEST_OF_COBBLESTONE]);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 12 }] };
  const result = await droppedStep(runtime);
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["use_container"], "no burial of cobblestone it does not carry");
  assert.equal(result.status === "done" ? result.detail : result.status, "stored 12 dirt in your chest at 6 64 0; the inventory has room again: 35 of 36 slots free");
});

test("a chest holding nothing known (no items, or an empty list) takes the old deposit of everything, byte for byte (control)", async () => {
  for (const items of [undefined, []]) {
    const runtime = carryingBoth([{ ...OWN_CHEST, ...(items !== undefined && { items }) }]);
    const result = await droppedStep(runtime);
    assert.deepEqual(runtime.submitted.map((call) => call.tool), ["use_container"]);
    assert.equal(result.status === "done" ? result.detail : result.status, "stored 64 cobblestone, 12 dirt in your chest at 6 64 0; the inventory has room again: 34 of 36 slots free");
  }
});

test("the held kinds are summed over every chest in reach, a full one too: the nearer chest with room takes only the new kinds", async () => {
  const near = { ...OWN_CHEST, items: [] };
  const far = { ...OWN_CHEST, x: 20, usedSlots: 27, items: [{ item: "dirt", count: 64 }] };
  const whole = carryingBoth([near, far]);
  await droppedStep(whole, {});
  assert.deepEqual(whole.submitted.map((call) => [call.tool, JSON.stringify(call.input.items), call.input.x]), [
    ["use_container", JSON.stringify([{ item_name: "cobblestone", count: 64 }]), 6],
    ["drop_item", JSON.stringify([{ item_name: "dirt" }]), undefined],
  ], "64 dirt in the full far chest: dirt is held, cobblestone is new");

  const split = carryingBoth([{ ...OWN_CHEST, items: [{ item: "dirt", count: 40 }] }, { ...OWN_CHEST, x: 20, items: [{ item: "dirt", count: 24 }] }]);
  await droppedStep(split);
  assert.deepEqual(split.submitted.map((call) => JSON.stringify(call.input.items)), [JSON.stringify([{ item_name: "cobblestone", count: 64 }]), JSON.stringify([{ item_name: "dirt" }])], "40 + 24 dirt is a full stack");

  const almost = carryingBoth([{ ...OWN_CHEST, items: [{ item: "dirt", count: 40 }] }, { ...OWN_CHEST, x: 20, items: [{ item: "dirt", count: 23 }] }]);
  await droppedStep(almost);
  assert.deepEqual(almost.submitted.map((call) => call.tool), ["use_container"], "40 + 23 dirt is short: both kinds deposited");
});

test("a failed deposit of the new kinds buries everything, as today's burial does (control)", async () => {
  const runtime = carryingBoth([CHEST_OF_COBBLESTONE]);
  runtime.failures.use_container = "[CONTAINER_UNREACHABLE] Pathfinder could not reach the container";
  runtime.dropOutcomes.length = 0;
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }, { item: "dirt", dropped: 12 }] });
  const result = await droppedStep(runtime);
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, JSON.stringify(call.input.items)]), [
    ["use_container", JSON.stringify([{ item_name: "dirt", count: 12 }])],
    ["drop_item", JSON.stringify([{ item_name: "cobblestone" }, { item_name: "dirt" }])],
  ]);
  assert.equal(result.status === "done" ? result.detail : result.status, "buried 64 cobblestone, 12 dirt; the inventory has room again: 34 of 36 slots free");
});

/** The next drop after an interrupted one runs and finishes: a new signal, the same bot. */
async function nextDropFinishes(runtime: FakeRuntime): Promise<void> {
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }] });
  const next = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(runtime), self: "Ayla" });
  assert.equal(next.status, "done", JSON.stringify(next));
}

test("an abort stops the step in the deposit (nothing buried) and in the burial after it (the deposit happened); the next drop runs", async () => {
  for (const site of ["deposit", "burial"] as const) {
    const runtime = carryingBoth([CHEST_OF_COBBLESTONE]);
    const controller = new AbortController();
    runtime.dropOutcomes.length = 0;
    if (site === "deposit") runtime.succeedNext.use_container = { result: {}, effect: () => controller.abort() };
    else runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }], effect: () => controller.abort() });
    const result = await droppedStep(runtime, { signal: controller.signal });
    assert.equal(result.status, "stopped", site);
    assert.deepEqual(runtime.submitted.map((call) => call.tool), site === "deposit" ? ["use_container"] : ["use_container", "drop_item"], site);
    await nextDropFinishes(runtime);
  }
});

test("a reflex taking the body during the burial after a deposit, or a burial that fails, keeps the deposit's head in the detail; the next drop runs", async () => {
  const reflex = carryingBoth([CHEST_OF_COBBLESTONE]);
  const context = { ...contextFor(reflex), self: "Ayla" };
  const act = context.body.act.bind(context.body);
  context.body.act = async (tool, ...rest) => tool === "drop_item" ? { status: "cancelled", error: "cancelled by caller", code: null, preempted: false } : act(tool, ...rest);
  const taken = await runStep(COBBLESTONE_AND_DIRT, context);
  assert.equal(taken.status === "done" ? taken.detail : taken.status, "stored 12 dirt in your chest at 6 64 0; could not bury cobblestone: cancelled by caller");
  await nextDropFinishes(reflex);

  const failing = carryingBoth([CHEST_OF_COBBLESTONE]);
  failing.dropOutcomes.length = 0;
  failing.dropOutcomes.push({ status: "failed", error: "[DROP_PICKED_UP] cobblestone came back into the inventory after the toss", dropped: [{ item: "cobblestone", dropped: 0 }] });
  const failed = await droppedStep(failing);
  assert.equal(failed.status === "done" ? failed.detail : failed.status, "stored 12 dirt in your chest at 6 64 0; could not bury cobblestone: [DROP_PICKED_UP] cobblestone came back into the inventory after the toss");
  await nextDropFinishes(failing);
});

test("makeRoom buries a junk kind the chest already holds a full stack of, and frees the slot as before", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 64 }, { name: "oak_planks", count: 8 }] };
  runtime.containers = [{ ...OWN_CHEST, items: [{ item: "dirt", count: 64 }] }];
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "dirt", dropped: 64 }] });
  const made = await makeRoom({ ...contextFor(runtime), self: "Ayla", needed: (snapshot) => neededItems(snapshot, { wanted: new Set(["oak_planks"]) }) }, new Set());
  assert.equal(made, true);
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, JSON.stringify(call.input.items)]), [["drop_item", JSON.stringify([{ item_name: "dirt", count: 64 }])]], "buried, never deposited");
});

// A home 140 blocks from the bot, its box around the door: the refusal of a drop names the store clause (plan 2026-12-11-l6-storage-stock Task 4).
const HOME_DOOR = { x: 140, y: 64, z: 0 };
const HOME_RECORD: HomeRecord = {
  name: "your home", door: HOME_DOOR, facing: "south", dimension: "overworld", min: { x: 138, y: 63, z: -4 }, max: { x: 142, y: 68, z: 1 },
  house: { size: "small", style: "medieval", door: HOME_DOOR, facing: "south", materials: {}, dimension: "overworld" },
};
const HOME_CHEST = { x: 139, y: 64, z: -2, blockName: "chest", slotCount: 27, usedSlots: 3 };
const STORE_WORDS = /keep them at home first with one store_items step, without counts \(\{"skill":"store_items","items":\[\{"item":"granite"\}\]\}\) \(your home is 140 blocks away\)/u;
const NO_CHEST_WORDS = /; store_items keeps them at home once a chest is there or carried \(get_items chest\)$/u;

/** A drop of cobblestone the work needs, with granite to spare, from a bot 140 blocks from `home`; the refusal's text. */
async function refusalWith(options: { home?: HomeRecord | null; containers?: FakeRuntime["containers"]; carried?: CarriedStack[]; noFreeCellKept?: (chests: readonly KnownContainer[]) => boolean } = {}): Promise<string> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, chestItem: "chest", inventory: [{ name: "cobblestone", count: 64 }, { name: "granite", count: 20 }, ...(options.carried ?? [])] };
  runtime.containers = options.containers ?? [];
  const needed = (snapshot: Parameters<typeof neededItems>[0]) => neededItems(snapshot, { houseBill: ["cobblestone"] });
  const home = options.home === undefined ? HOME_RECORD : options.home;
  const refused = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(runtime), self: "Ayla", needed, home: () => home, ...(options.noFreeCellKept !== undefined && { noFreeCellKept: options.noFreeCellKept }) });
  assert.equal(refused.status, "failed");
  assert.deepEqual(runtime.submitted, [], "a refusal acts on nothing");
  return refused.status === "failed" ? refused.detail : "";
}

test("a refused drop with a home whose chest has room says to store first, with the home's distance (the chest is read at the home, not near the bot)", async () => {
  const detail = await refusalWith({ containers: [HOME_CHEST] });
  assert.match(detail, /^nothing dropped; kept all 64 cobblestone: your current work needs them; your inventory is full: nothing you are doing needs 20 granite \(1 slot\)/u);
  assert.match(detail, STORE_WORDS);
  assert.match(detail, /drop_item buries them only when you cannot store$/u);
});

test("a refused drop names how storing becomes possible when no inside chest has room, and treats a chest outside the box as none", async () => {
  assert.match(await refusalWith({ containers: [{ ...HOME_CHEST, usedSlots: 27 }, { ...HOME_CHEST, x: 160, usedSlots: 1 }] }), NO_CHEST_WORDS);
  assert.match(await refusalWith({ containers: [] }), NO_CHEST_WORDS);
});

test("a refused drop counts a carried storage container as room, whatever the home's chests are", async () => {
  const carried: CarriedStack[] = [{ name: "chest", count: 1, families: vanillaItemFamilies("chest") }];
  assert.match(await refusalWith({ carried }), STORE_WORDS);
});

// Review 2026-12-12 storage F1: the carried chest cannot be placed at this home (a store_items said so): it is no room, the refusal says why and the drop is the answer.
test("a refused drop at a home with no free cell counts a carried container as no room, says why, and a chest of the home with room still counts", async () => {
  const carried: CarriedStack[] = [{ name: "chest", count: 1, families: vanillaItemFamilies("chest") }];
  const seen: KnownContainer[][] = [];
  const noFreeCellKept = (chests: readonly KnownContainer[]) => { seen.push([...chests]); return true; };
  const detail = await refusalWith({ carried, containers: [{ ...HOME_CHEST, usedSlots: 27 }], noFreeCellKept });
  assert.match(detail, /drop them all in one drop_item step.*; your home has no free cell for the chest you carry: empty a chest there/u, "its sentence is asserted whole in inventory-room.test.ts");
  assert.doesNotMatch(detail, /store_items/u, "never store_items with a carried chest");
  assert.deepEqual(seen.map((chests) => chests.length), [1], "asked with the chests read at the home");
  const noChest = await refusalWith({ carried, containers: [], noFreeCellKept });
  assert.match(noChest, /no free cell for the chest you carry: clear a floor cell before you store$/u, "a home with no chest has none to empty");
  assert.doesNotMatch(noChest, /empty a chest/u);
  assert.match(await refusalWith({ carried, containers: [HOME_CHEST], noFreeCellKept }), STORE_WORDS, "a chest with room counts");
  assert.match(await refusalWith({ carried, containers: [{ ...HOME_CHEST, usedSlots: 27 }], noFreeCellKept: () => false }), STORE_WORDS, "not kept: the carried chest is room as before");
});

// Red on the old code: the family container counted a carried hopper as room to store in (D3.6: a hopper is junk, not storage).
test("a refused drop does not count a carried hopper as room: it is no storage container", async () => {
  const carried: CarriedStack[] = [{ name: "hopper", count: 1, families: vanillaItemFamilies("hopper") }];
  assert.match(await refusalWith({ carried, containers: [] }), NO_CHEST_WORDS);
});

// The next action from the hopper end state (a carried hopper is junk): drop_item buries it, with no chest to deposit in. A control, not a red proof: the old code also drops an asked-for hopper (test-writing T9).
test("drop_item buries a carried hopper: it is junk, not a storage container, so no deposit", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "hopper", count: 1, families: vanillaItemFamilies("hopper") }] };
  runtime.containers = [];
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "hopper", dropped: 1 }] });
  const result = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "hopper" }] }), { ...contextFor(runtime), self: "Ayla" });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => call.input.items), [[{ item_name: "hopper" }]], "the burial only, no deposit");
});

test("a refused drop whose home chest holds a full stack of a carried junk kind drops that kind at once; a stack short of full still says store first (owner 2026-12-12)", async () => {
  const dropGranite = /your inventory is full: nothing you are doing needs 20 granite \(1 slot\): drop them all in one drop_item step, without counts \(\{"skill":"drop_item","items":\[\{"item":"granite"\}\]\}\)$/u;
  assert.match(await refusalWith({ containers: [{ ...HOME_CHEST, items: [{ item: "granite", count: 64 }] }] }), dropGranite);
  assert.match(await refusalWith({ containers: [{ ...HOME_CHEST, items: [{ item: "granite", count: 63 }] }] }), STORE_WORDS, "63 of 64 is not held");
  const dirt: CarriedStack[] = [{ name: "dirt", count: 5, families: [] }];
  assert.match(await refusalWith({ carried: dirt, containers: [{ ...HOME_CHEST, items: [{ item: "granite", count: 64 }] }] }), /your inventory is full: nothing you are doing needs 20 granite \(1 slot\), 5 dirt \(1 slot\): keep dirt at home first with one store_items step, without counts \(\{"skill":"store_items","items":\[\{"item":"dirt"\}\]\}\) \(your home is 140 blocks away\); your home chests already hold granite, so drop it with one drop_item step, without counts \(\{"skill":"drop_item","items":\[\{"item":"granite"\}\]\}\)$/u, "the held granite is dropped, the dirt stored");
});

test("a refused drop with no home, or a home in another dimension, keeps today's text", async () => {
  const today = /nothing dropped; kept all 64 cobblestone: your current work needs them; your inventory is full: nothing you are doing needs 20 granite \(1 slot\): drop them all in one drop_item step, without counts \(\{"skill":"drop_item","items":\[\{"item":"granite"\}\]\}\)$/u;
  assert.match(await refusalWith({ home: null, containers: [HOME_CHEST] }), today);
  assert.match(await refusalWith({ home: { ...HOME_RECORD, dimension: "the_nether" }, containers: [HOME_CHEST] }), today);
});

test("a refused drop whose home chests cannot be read keeps today's text: it never claims there is no chest (review 2026-12-12 item 2)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, chestItem: "chest", inventory: [{ name: "cobblestone", count: 64 }, { name: "granite", count: 20 }] };
  runtime.knownContainers = () => Promise.reject(new Error("the bot data is unreadable"));
  const needed = (snapshot: Parameters<typeof neededItems>[0]) => neededItems(snapshot, { houseBill: ["cobblestone"] });
  const refused = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(runtime), self: "Ayla", needed, home: () => HOME_RECORD });
  assert.equal(refused.status, "failed");
  const detail = refused.status === "failed" ? refused.detail : "";
  assert.match(detail, /drop them all in one drop_item step, without counts \(\{"skill":"drop_item","items":\[\{"item":"granite"\}\]\}\)$/u);
  assert.doesNotMatch(detail, /store_items/u);
});

test("a drop that names only the carried chest, with nothing else carried, still drops it as an order; with other items it is kept", async () => {
  const chest: CarriedStack = { name: "chest", count: 1, families: vanillaItemFamilies("chest") };
  const needed = (snapshot: Parameters<typeof neededItems>[0]) => neededItems(snapshot);
  const alone = new FakeRuntime();
  alone.snapshot = { ...alone.snapshot, inventory: [chest] };
  alone.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "chest", dropped: 1 }] });
  await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "chest" }] }), { ...contextFor(alone), needed });
  assert.deepEqual(alone.submitted.map((call) => call.input.items), [[{ item_name: "chest" }]]);

  const withJunk = new FakeRuntime();
  withJunk.snapshot = { ...withJunk.snapshot, inventory: [chest, { name: "dirt", count: 5 }] };
  const refused = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "chest" }] }), { ...contextFor(withJunk), needed });
  assert.equal(refused.status, "failed");
  assert.match(refused.status === "failed" ? refused.detail : "", /^nothing dropped; kept all 1 chest: your current work needs them; /u);
  assert.deepEqual(withJunk.submitted, []);
});

test("makeRoom for a craft drops the junk and never the carried chest", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "chest", count: 9, families: vanillaItemFamilies("chest") }, { name: "dirt", count: 5 }] };
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "dirt", dropped: 5 }] });
  const made = await makeRoom({ ...contextFor(runtime), needed: (snapshot) => neededItems(snapshot) }, new Set());
  assert.equal(made, true);
  assert.deepEqual(runtime.submitted.map((call) => call.input.items), [[{ item_name: "dirt", count: 5 }]]);
});
