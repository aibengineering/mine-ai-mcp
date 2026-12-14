import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { parseViewBlocksRequest, viewBlocksReportSchema } from "./contract.js";
import { formatViewBlocksResult, viewBlocks } from "./view-blocks.js";

const key = (x: number, y: number, z: number) => `${x},${y},${z}`;

interface Placed {
  /** A block name, or `"void"` for a cell in a chunk the bot has not loaded. */
  readonly name: string;
  readonly properties?: Record<string, string | number | boolean>;
}

/** One loaded chunk column at the origin holding the named blocks over air. */
function fakeBot(placed: Record<string, Placed>, options: { readonly version?: string } = {}) {
  return createFakeBot({
    version: options.version,
    position: new Vec3(0.5, 64, 0.5),
    groundY: null,
    loadedColumns: [[0, 0]],
    cells: Object.fromEntries(
      Object.entries(placed).map(([cell, block]) => [cell, block.properties ? { name: block.name, properties: block.properties } : block.name]),
    ),
  }).bot;
}

test("a view needs at least one of find, box, or cells, dedupes names, and defaults the limit", () => {
  assert.throws(() => parseViewBlocksRequest({}), /needs find, box, cells, or kinds/);
  const parsed = parseViewBlocksRequest({ find: { block_names: ["Obsidian", "minecraft:obsidian", "lava"] } });
  assert.deepEqual(parsed.find, { blockNames: ["obsidian", "lava"], limit: 12 });
  assert.equal(parsed.box, null);
  assert.deepEqual(parsed.cells, []);
});

test("find lists the nearest matches across what is loaded, with what is above and below, and counts the rest", () => {
  const bot = fakeBot({
    [key(3, 64, 0)]: { name: "obsidian" },
    [key(3, 65, 0)]: { name: "lava", properties: { level: "0" } },
    [key(3, 63, 0)]: { name: "stone" },
    [key(10, 64, 0)]: { name: "obsidian" },
  });
  const result = viewBlocks(bot, { find: { blockNames: ["obsidian", "lava"], limit: 1 }, box: null, cells: [] });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.blocks.find, [
    {
      name: "obsidian",
      found: 2,
      more: false,
      listed: [{ x: 3, y: 64, z: 0, name: "obsidian", shape: "solid", distance: 3, above: "lava", below: "stone" }],
    },
    {
      name: "lava",
      found: 1,
      more: false,
      listed: [
        { x: 3, y: 65, z: 0, name: "lava", shape: "liquid", level: 0, distance: 3.2, above: "air", below: "obsidian" },
      ],
    },
  ]);
  const markdown = formatViewBlocksResult(result);
  assert.match(markdown, /### obsidian: 2 loaded, nearest 1 listed/);
  assert.match(markdown, /- obsidian at 3, 64, 0, 3 blocks away \(solid\); above lava, below stone/);
  assert.match(markdown, /### lava: 1 loaded\n- lava at 3, 65, 0, 3.2 blocks away \(source\)/);
});

test("a find counts at most a thousand per name, the nearest, and says there are more", () => {
  // Live 2026-10-03: counting every stone loaded kept millions of positions and stalled the runtime past its heartbeat.
  const blocks: Record<string, { name: string }> = {};
  // Four full layers of the one loaded chunk: 1024 stone under the bot.
  for (let y = 60; y <= 63; y += 1) for (let x = 0; x < 16; x += 1) for (let z = 0; z < 16; z += 1) blocks[key(x, y, z)] = { name: "stone" };
  const result = viewBlocks(fakeBot(blocks), { find: { blockNames: ["stone"], limit: 2 }, box: null, cells: [] });
  assert.equal(result.status, "succeeded");
  const [stone] = result.blocks.find!;
  assert.deepEqual([stone!.found, stone!.more, stone!.listed.length], [1000, true, 2]);
  assert.deepEqual([stone!.listed[0]!.x, stone!.listed[0]!.y, stone!.listed[0]!.z], [0, 63, 0]);
  assert.match(formatViewBlocksResult(result), /### stone: 1000\+ loaded, nearest 2 listed/);
});

test("a name Minecraft has no block for fails the view rather than finding nothing", () => {
  const result = viewBlocks(fakeBot({}), { find: { blockNames: ["unobtainium"], limit: 12 }, box: null, cells: [] });
  assert.equal(result.status, "failed");
  assert.match((result as { error: string }).error, /no block named unobtainium/);
});

test("find takes a block tag as it takes a block name: every member of the tag is found", () => {
  const bot = fakeBot({
    [key(3, 64, 0)]: { name: "oak_log" },
    [key(5, 64, 0)]: { name: "birch_log" },
    [key(7, 64, 0)]: { name: "stripped_oak_log" },
    [key(9, 64, 0)]: { name: "oak_planks" },
  });
  const result = viewBlocks(bot, { find: { blockNames: ["overworld_natural_logs"], limit: 12 }, box: null, cells: [] });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.blocks.find![0]!.listed.map((hit) => hit.name), ["oak_log", "birch_log"]);
});

test("find with the singular log fails as an unknown name; logs finds natural logs only", () => {
  const bot = fakeBot({ [key(3, 64, 0)]: { name: "oak_log" }, [key(5, 64, 0)]: { name: "stripped_oak_log" } });
  const singular = viewBlocks(bot, { find: { blockNames: ["log"], limit: 12 }, box: null, cells: [] });
  assert.equal(singular.status, "failed");
  const plural = viewBlocks(bot, { find: { blockNames: ["logs"], limit: 12 }, box: null, cells: [] });
  assert.deepEqual(plural.blocks.find![0]!.listed.map((hit) => hit.name), ["oak_log"]);
});

test("find on a version with no shipped tags knows block names only", () => {
  // The shared fake builds no registry older than 1.19.4 (every version from 1.19.4 has shipped tags): only the version string changes.
  const bot = Object.assign(fakeBot({ [key(3, 64, 0)]: { name: "oak_log" } }), { version: "1.18.2" });
  assert.equal(viewBlocks(bot, { find: { blockNames: ["logs"], limit: 12 }, box: null, cells: [] }).status, "failed");
  assert.equal(viewBlocks(bot, { find: { blockNames: ["oak_log"], limit: 12 }, box: null, cells: [] }).status, "succeeded");
});

test("kinds give each named block's game data, harvest tools cheapest tier first, without reading the world", () => {
  const request = parseViewBlocksRequest({ kinds: ["stone", "iron_ore", "dirt", "minecraft:stone"] });
  assert.deepEqual(request.kinds, ["stone", "iron_ore", "dirt"]);
  const result = viewBlocks(fakeBot({}), request);
  assert.equal(result.status, "succeeded");
  const kinds = result.blocks.kinds!;
  assert.deepEqual({ ...kinds.dirt!, tags: undefined }, { tool: "shovel", solid: true, full_cube: true, falls: false, harvest: null, hardness: 0.5, fluid: false, emit_light: 0, tags: undefined });
  assert.ok(kinds.dirt!.tags.includes("mineable/shovel"));
  assert.ok(kinds.stone!.tags.includes("mineable/pickaxe"));
  assert.equal(kinds.stone!.tool, "pickaxe");
  assert.equal(kinds.stone!.harvest![0], "wooden_pickaxe");
  assert.equal(kinds.iron_ore!.harvest![0], "stone_pickaxe");
  assert.ok(!kinds.iron_ore!.harvest!.includes("wooden_pickaxe"));
  assert.match(formatViewBlocksResult(result), /- dirt: solid, full cube, mined fast with a shovel, drops by hand; tags: [^\n]*mineable\/shovel/);
  const unknown = viewBlocks(fakeBot({}), parseViewBlocksRequest({ kinds: ["unobtainium"] }));
  assert.equal(unknown.status, "failed");
});

test("kinds name the game's block tags, so every wood's log is a log and a pumpkin, mined with an axe too, is not", () => {
  const bot = fakeBot({});
  const kinds = viewBlocks(bot, parseViewBlocksRequest({ kinds: ["spruce_log", "crimson_stem", "pumpkin"] })).blocks.kinds!;
  assert.ok(kinds.spruce_log!.tags.includes("logs"));
  assert.ok(kinds.crimson_stem!.tags.includes("logs"));
  assert.equal(kinds.pumpkin!.tool, "axe");
  assert.ok(!kinds.pumpkin!.tags.includes("logs"));
});

test("a box is drawn top layer first as one grid per layer with a legend", () => {
  const bot = fakeBot({
    [key(4, 63, 4)]: { name: "stone" },
    [key(5, 63, 4)]: { name: "stone" },
    [key(4, 64, 4)]: { name: "water", properties: { level: 0 } },
  });
  const result = viewBlocks(bot, {
    find: null,
    box: { x: 4, y: 64, z: 4, halfWidth: 1, halfHeight: 1 },
    cells: [],
  });
  assert.equal(result.status, "succeeded");
  const layers = result.blocks.box!.layers;
  assert.deepEqual(
    layers.map((layer) => layer.y),
    [65, 64, 63],
  );
  assert.equal(layers[1]!.rows.length, 3);
  assert.deepEqual(layers[1]!.rows[1]!.blocks, ["air", "water", "air"]);
  const markdown = formatViewBlocksResult(result);
  assert.match(markdown, /### Box around 4, 64, 4 \(x 3\.\.5 across, z 3\.\.5 down\)/);
  assert.match(markdown, /y=63\n```\n    3  \. \. \.\n    4  \. A A\n    5  \. \. \.\n```/);
  assert.match(markdown, /Legend: \. air \(24\), A stone \(2\), ~ water \(1\)/);
});

test("cells report shape, liquid level, waterlogging, and whether they hold water (the key is absent, never false)", () => {
  const bot = fakeBot({
    [key(1, 64, 1)]: { name: "water", properties: { level: 0 } },
    [key(2, 64, 1)]: { name: "water", properties: { level: 3 } },
    [key(3, 64, 1)]: { name: "oak_slab", properties: { waterlogged: true, type: "bottom" } },
    [key(4, 64, 1)]: { name: "stone" },
    [key(6, 64, 1)]: { name: "kelp" },
    [key(40, 64, 1)]: { name: "void" },
  });
  const result = viewBlocks(bot, {
    find: null,
    box: null,
    cells: [1, 2, 3, 4, 5, 6, 40].map((x) => ({ x, y: 64, z: 1 })),
  });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(
    result.blocks.cells.map((cell) => [cell.name, cell.shape, cell.level, cell.waterlogged, "holds_water" in cell ? cell.holds_water : "absent"]),
    [
      ["water", "liquid", 0, undefined, true],
      ["water", "liquid", 3, undefined, true],
      ["oak_slab", "solid", undefined, true, true],
      ["stone", "solid", undefined, undefined, "absent"],
      ["air", "open", undefined, undefined, "absent"],
      ["kelp", "open", undefined, undefined, true],
      ["unloaded", "open", undefined, undefined, "absent"],
    ],
  );
  const markdown = formatViewBlocksResult(result);
  assert.match(markdown, /- 1, 64, 1: water \(source\)\n/, "a liquid says it is water already");
  assert.match(markdown, /- 2, 64, 1: water \(flowing level 3\)/);
  assert.match(markdown, /- 3, 64, 1: oak_slab \(solid, waterlogged\)\n/, "waterlogged says it once");
  assert.match(markdown, /- 6, 64, 1: kelp \(open, holds water\)/, "a water plant is no liquid and says so");
});

test("find says a block under water or roofed over so; an open one, and the water itself, have no situation key", () => {
  const bot = fakeBot({
    [key(3, 64, 0)]: { name: "oak_log" },
    [key(3, 65, 0)]: { name: "water", properties: { level: 0 } },
    [key(5, 64, 0)]: { name: "oak_log" },
    [key(5, 66, 0)]: { name: "stone" },
    [key(7, 64, 0)]: { name: "oak_log" },
    [key(9, 64, 0)]: { name: "oak_stairs", properties: { waterlogged: true } },
  });
  const find = (blockName: string) => viewBlocks(bot, { find: { blockNames: [blockName], limit: 12 }, box: null, cells: [] });
  const logs = find("oak_log");
  assert.equal(logs.status, "succeeded");
  assert.deepEqual(
    logs.blocks.find![0]!.listed.map((hit) => [hit.x, "situation" in hit ? hit.situation : "absent"]),
    [[3, "under_water"], [5, "roofed"], [7, "absent"]],
  );
  const markdown = formatViewBlocksResult(logs);
  assert.match(markdown, /- oak_log at 3, 64, 0, 3 blocks away \(solid, under water\); above water/);
  assert.match(markdown, /- oak_log at 5, 64, 0, 5 blocks away \(solid, roofed over\); above air/);
  assert.match(markdown, /- oak_log at 7, 64, 0, 7 blocks away \(solid\); above air/);
  assert.match(formatViewBlocksResult(find("oak_stairs")), /- oak_stairs at 9, 64, 0, 9 blocks away \(solid, waterlogged, under water\)/);
  // The water block is the water, not a block under it: no "under water" on a line that says "source".
  const [water] = find("water").blocks.find![0]!.listed;
  assert.deepEqual([water!.shape, "situation" in water!], ["liquid", false]);
  assert.match(formatViewBlocksResult(find("water")), /- water at 3, 65, 0, 3\.2 blocks away \(source\); above air/);
});

test("kinds say whether a block is a full cube and whether it falls unsupported, from the runtime's own geometry and traits: sand and gravel fall, dirt and stone do not", () => {
  const request = parseViewBlocksRequest({ kinds: ["dirt", "cobblestone", "oak_stairs", "oak_slab", "glass_pane", "oak_door", "sand", "gravel", "stone"] });
  const bot = fakeBot({});
  const kinds = viewBlocks(bot, request).blocks.kinds!;
  assert.equal(kinds.dirt!.full_cube, true);
  assert.equal(kinds.cobblestone!.full_cube, true);
  for (const name of ["oak_stairs", "oak_slab", "glass_pane", "oak_door"]) assert.equal(kinds[name]!.full_cube, false, name);
  assert.equal(kinds.sand!.falls, true);
  assert.equal(kinds.gravel!.falls, true);
  assert.equal(kinds.stone!.falls, false);
  const text = formatViewBlocksResult(viewBlocks(bot, request));
  assert.match(text, /- dirt: solid, full cube,/u);
  assert.match(text, /- oak_stairs: solid, not a full cube,/u);
});

test("box kinds give hardness, fluid, tags and known from game data", () => {
  const bot = fakeBot({
    [key(14, 64, 2)]: { name: "dirt" },
    [key(15, 64, 2)]: { name: "bedrock" },
    [key(14, 64, 1)]: { name: "water", properties: { level: "0" } },
    [key(15, 64, 1)]: { name: "oak_leaves" },
    [key(14, 64, 3)]: { name: "seagrass" },
  });
  const request = parseViewBlocksRequest({ box: { x: 15, y: 64, z: 2, half_width: 1, half_height: 0 } });
  const kinds = viewBlocks(bot, request).blocks.box!.kinds;
  assert.deepEqual([kinds.dirt!.hardness, kinds.dirt!.fluid, kinds.dirt!.known], [0.5, false, true]);
  assert.ok(kinds.dirt!.tags.includes("mineable/shovel"));
  assert.equal(kinds.bedrock!.hardness, null, "unbreakable: hardness -1 in the registry");
  assert.equal(kinds.water!.fluid, true);
  assert.ok(kinds.oak_leaves!.tags.includes("leaves"));
  // seagrass: the runtime's own reading (navigation's holdsWater, a water plant) says it holds water.
  assert.equal(kinds.seagrass!.fluid, true);
  assert.deepEqual(kinds.unloaded, { tool: null, solid: false, full_cube: false, falls: false, harvest: null, hardness: null, fluid: false, emit_light: 0, tags: [], known: false });
  assert.equal(kinds.air!.known, true, "air is a block the registry knows");
});

test("kinds give the light a block emits, from game data: a torch 14, stone 0, and the strict reply schema accepts it", () => {
  const bot = fakeBot({ [key(14, 64, 2)]: { name: "torch" } });
  const request = parseViewBlocksRequest({ kinds: ["torch", "stone"], box: { x: 14, y: 64, z: 2, half_width: 1, half_height: 0 } });
  const report = viewBlocks(bot, request).blocks;
  assert.deepEqual([report.kinds!.torch!.emit_light, report.kinds!.stone!.emit_light], [14, 0]);
  assert.equal(report.box!.kinds.torch!.emit_light, 14);
  assert.equal(viewBlocksReportSchema.safeParse(report).success, true);
});

test("the strict reply schema takes emit_light 0 and 15, and refuses 16 and -1", () => {
  const report = viewBlocks(fakeBot({}), parseViewBlocksRequest({ kinds: ["stone"] })).blocks;
  const withLight = (emit_light: number) => ({ ...report, kinds: { stone: { ...report.kinds!.stone!, emit_light } } });
  assert.deepEqual([0, 15].map((n) => viewBlocksReportSchema.safeParse(withLight(n)).success), [true, true]);
  assert.deepEqual([16, -1].map((n) => viewBlocksReportSchema.safeParse(withLight(n)).success), [false, false]);
});

test("a kinds read gives the registry hardness, and a fluid is told apart by `fluid`", () => {
  const request = parseViewBlocksRequest({ kinds: ["obsidian", "water"] });
  const kinds = viewBlocks(fakeBot({}), request).blocks.kinds!;
  assert.equal(kinds.obsidian!.hardness, 50);
  // The 1.21.4 registry lists water as diggable at hardness 100: not a null hardness.
  assert.equal(kinds.water!.hardness, 100);
  assert.equal(kinds.water!.fluid, true);
});
