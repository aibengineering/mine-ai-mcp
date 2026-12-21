// Kept claim supports must not become impossible build_structure substitutions.
import assert from "node:assert/strict";
import test from "node:test";
import prismarineBlock from "prismarine-block";
import { parseBuildStructureRequest } from "../../../src/actions/build-structure/contract.ts";
import { siteBreakRequest } from "../../../src/actions/build-structure/build-structure.ts";
import { createMovements, observeMineflayerBlock, packKey } from "../../../src/navigation/index.ts";
import { createFakeBot } from "../../../src/test-support/fake-bot/index.ts";
import { flatWorld } from "../../../src/test-support/navigation.ts";
import { planTemplate } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { buildParts, spareCells } from "./house-parts.ts";
import { builds, contextFor } from "./skill-fixtures.test.ts";

for (const state of ["wrong", "correct", "unloaded", "abort"] as const) test(`a kept claim support is ${state}: the build respects its observed support`, async () => {
  const support = { x: 1, y: 64, z: 2 };
  const runtime = new FakeRuntime();
  runtime.world.set("1,64,2", state === "correct" ? "oak_planks" : "dirt");
  if (state === "unloaded") runtime.unloadedCells.add("1,64,2");
  const controller = new AbortController();
  if (state === "abort") {
    const read = runtime.cellsAt.bind(runtime);
    runtime.cellsAt = async (cells) => { const result = await read(cells); controller.abort(); return result; };
  }
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  let left: number | null = null;
  const context = contextFor(runtime, { signal: controller.signal });
  const result = await buildParts(context, plan, "my house", { reserved: [], keepAlways: [support], leave: (part) => { left = part; }, again: "; resume here", remadeNotes: [] });
  if (state === "correct") {
    assert.equal(result, null);
    assert.equal(left, null);
    assert.ok(runtime.submitted.length > 2);
  } else {
    assert.equal(result?.status, state === "abort" ? "stopped" : "failed");
    if (state !== "abort") assert.match(result?.status === "failed" ? result.detail : "", /claim sign.*support/iu);
    assert.equal(left, 0);
    assert.equal(runtime.submitted.length, 0);
  }
  assert.equal((await runStep({ skill: "go_to", x: 2, y: 64, z: 0 }, { ...context, signal: new AbortController().signal })).status, "done");
});

test("an iron door's upper cell is built with its door: no part sends the cell above as air", async () => {
  const runtime = new FakeRuntime();
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" }, { door: "iron_door" });
  const result = await buildParts(contextFor(runtime), plan, "my house", { reserved: [], leave: () => {}, again: "; resume here", remadeNotes: [] });
  assert.equal(result, null);
  const sent = runtime.submitted.filter((call) => call.tool === "build_structure").flatMap((call) => call.input.blocks as { x: number; y: number; z: number; block_name: string }[]);
  assert.deepEqual(sent.filter((cell) => cell.x === 0 && cell.y === 65 && cell.z === 2), [], "the upper cell of the iron door is never sent as air");
  assert.ok(sent.some((cell) => cell.x === 0 && cell.y === 64 && cell.z === 2 && cell.block_name === "iron_door"), "the iron door is sent");
});

test("kept supports are refused to the movement policy", () => {
  const support = { x: 1, y: 64, z: 2 };
  const request = parseBuildStructureRequest({ blocks: [{ ...support, block_name: "oak_planks" }], keep: [support], remove_wrong_blocks: true });
  const { bot } = createFakeBot({ carried: { wooden_shovel: 1, dirt: 3 } });
  const dirt = observeMineflayerBlock(prismarineBlock(bot.registry).fromStateId(bot.registry.blocksByName.dirt!.defaultState, 0));
  const options = { isRequestedBreak: siteBreakRequest(request), ignoreRegionsOwnedBy: bot.username };
  assert.notEqual(createMovements(bot, options).evaluateBreak(dirt, support, flatWorld()).decision.kind, "prohibited");
  assert.equal(createMovements(bot, { ...options, protectedCells: new Set([packKey(1, 64, 2)]) }).evaluateBreak(dirt, support, flatWorld()).decision.kind, "prohibited", "production policy protects a keep cell even when its replacement is requested");
});

// A house with a region names it in every call and lists no earlier part; with none, every earlier part is listed, as before.
for (const region of [12, undefined] as const) test(`a house ${region === undefined ? "with no region lists every earlier part in its calls, as before" : "with a region names it in every call and lists no earlier part"}`, async () => {
  const support = { x: 1, y: 64, z: 2 };
  const runtime = new FakeRuntime();
  runtime.world.set("1,64,2", "oak_planks");
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const result = await buildParts(contextFor(runtime), plan, "my house", { reserved: [], keepAlways: [support], leave: () => undefined, again: "; resume here", remadeNotes: [], ...(region !== undefined && { region }) });
  assert.equal(result, null);
  const inputs = runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => call.input as { blocks: { x: number; y: number; z: number; block_name: string }[]; keep?: { x: number; y: number; z: number }[]; keep_region?: number });
  assert.ok(inputs.length > 2);
  if (region === undefined) {
    assert.equal(inputs.some((input) => input.keep_region !== undefined), false, "no region, no keep_region");
    const firstPart = inputs[0]!.blocks.filter((cell) => cell.block_name !== "air").map(({ x, y, z }) => ({ x, y, z }));
    assert.deepEqual(inputs[1]!.keep, [support, ...firstPart], "the second part keeps the claim and the first part's built cells");
    return;
  }
  for (const input of inputs) {
    assert.equal(input.keep_region, region);
    assert.deepEqual(input.keep, [support], "only the claim cells are listed: the runtime keeps the earlier parts by the region");
    assert.equal(parseBuildStructureRequest(input).keepRegion, region);
  }
});

/** The cells every build_structure input of a run lists, in order, with the spare cells left out. */
async function sentCells(spare: readonly { x: number; y: number; z: number }[]): Promise<{ x: number; y: number; z: number; block_name: string }[]> {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const runtime = new FakeRuntime();
  await buildParts(contextFor(runtime), plan, "my house", { reserved: [], leave: () => {}, again: "; resume here", remadeNotes: [], spare });
  return builds(runtime).flatMap((call) => call.blocks);
}

const sameAt = (left: { x: number; y: number; z: number }, right: { x: number; y: number; z: number }) => left.x === right.x && left.y === right.y && left.z === right.z;

test("a spared air cell is left out of every part and the final check: a chest stands there", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const spared = plan.batches.flat().find((cell) => cell.block === "air")!;
  const unspared = await sentCells([]);
  assert.ok(unspared.some((cell) => sameAt(cell, spared)), "precondition: the cell is built without a spare");
  assert.deepEqual(await sentCells([spared]), unspared.filter((cell) => !sameAt(cell, spared)), "every other cell is still listed, in its order");
});

test("a spare cell that is not air is still built: only air cells are spared", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const wall = plan.batches.flat().find((cell) => cell.block !== "air")!;
  assert.deepEqual(await sentCells([wall]), await sentCells([]));
});

test("spareCells reads nothing without the bot's name or the house's dimension, and reads its chests inside the box otherwise", async () => {
  const box = { min: { x: -5, y: 60, z: -5 }, max: { x: 5, y: 70, z: 5 } };
  const door = { x: 0, y: 64, z: 2 };
  const runtime = new FakeRuntime();
  runtime.containers = [{ x: 0, y: 65, z: 1, blockName: "minecraft:chest", slotCount: 27, usedSlots: 0 }, { x: 50, y: 64, z: 50, blockName: "minecraft:chest", slotCount: 27, usedSlots: 0 }];
  assert.deepEqual(await spareCells(contextFor(runtime), box, door, "minecraft:overworld"), [], "no bot name: nothing read");
  assert.deepEqual(await spareCells(contextFor(runtime, { self: "Ayla" }), box, door, undefined), [], "no dimension: nothing read");
  assert.deepEqual(runtime.containerQueries, []);
  assert.deepEqual(await spareCells(contextFor(runtime, { self: "Ayla" }), box, door, "minecraft:overworld"), [{ x: 0, y: 65, z: 1 }], "only the chest inside the box");
});

/** The cells every build_structure input lists for a house whose world holds `world` (name by `x,y,z`), with the bot's runtime as `setup` left it. */
async function sentWith(world: Readonly<Record<string, string>>, setup: (runtime: FakeRuntime) => void = () => {}): Promise<{ x: number; y: number; z: number; block_name: string }[]> {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const runtime = new FakeRuntime();
  for (const [key, name] of Object.entries(world)) runtime.world.set(key, name);
  setup(runtime);
  await buildParts(contextFor(runtime), plan, "my house", { reserved: [], leave: () => {}, again: "; resume here", remadeNotes: [] });
  return builds(runtime).flatMap((call) => call.blocks);
}

test("a light block in a planned air cell is left out of every part and the final check: the torch stays", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const unlit = await sentWith({});
  assert.ok(unlit.some((sent) => sameAt(sent, cell)), "precondition: the cell is built without a torch");
  assert.deepEqual(await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: "torch" }), unlit.filter((sent) => !sameAt(sent, cell)), "every other cell is still listed, in its order");
});

test("a block with no light in a planned air cell is still listed: only light is kept", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const stone = await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: "stone" });
  assert.ok(stone.some((sent) => sameAt(sent, cell)), "the cell holding stone is still listed");
  assert.deepEqual(stone, await sentWith({}));
});

test("a failed light read sends the parts as today: the torch cell is listed", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const failing = (runtime: FakeRuntime) => { runtime.blocksIn = async () => { throw new Error("view_blocks failed"); }; };
  assert.deepEqual(await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: "torch" }, failing), await sentWith({}));
});

for (const liquidOrFire of ["lava", "fire"] as const) test(`${liquidOrFire} in a planned air cell is still listed and built over: a replaceable block is no light to keep`, async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const listed = await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: liquidOrFire });
  assert.ok(listed.some((sent) => sameAt(sent, cell)), "the cell is listed in the part and the final check");
  assert.deepEqual(listed, await sentWith({}), "every input is the same as with no block in the cell");
});

test("lava whose kind in the read carries no replaceable tag (a 1.19.4 read) is still listed and built over", async () => {
  const plan = planTemplate(templateFor("medieval-small")!, { door: { x: 0, y: 64, z: 2 }, facing: "north" });
  const cell = plan.batches.flat().find((planned) => planned.block === "air")!;
  const listed = await sentWith({ [`${cell.x},${cell.y},${cell.z}`]: "lava" }, (runtime) => { runtime.blockTags = { ...runtime.blockTags, lava: [] }; });
  assert.ok(listed.some((sent) => sameAt(sent, cell)), "the cell is listed although the read's lava kind has no tag");
  assert.deepEqual(listed, await sentWith({}), "every input is the same as with no block in the cell");
});
