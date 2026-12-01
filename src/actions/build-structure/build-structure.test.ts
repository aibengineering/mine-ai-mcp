import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { structureWorld } from "../../test-support/structure-world.js";
import { buildStructureOutcomes, parseBuildStructureRequest, portalFrameCells, type StructureCell } from "./contract.js";
import { formatBuildStructureResult, buildStructure, beginBuildStructure, createBuildStructureAction, productionPhysics } from "./build-structure.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { packKey } from "../../navigation/index.js";
import { DEFAULT_NAVIGATION_POLICY } from "../../survival/policy/contract.js";
import { readNavigationPolicy, setNavigationPolicyProvider } from "../../survival/state/navigation-policy.js";

function cells(list: [number, number, number][], blockName = "cobblestone"): StructureCell[] {
  return list.map(([x, y, z]) => ({ x, y, z, blockName }));
}

test("the portal preset uses ten obsidian, four corner supports and six interior air cells, and conflicting cells are refused", () => {
  const frame = portalFrameCells({ x: 5, y: 64, z: 0, axis: "x" });
  assert.equal(frame.length, 20);
  assert.equal(frame.filter((cell) => cell.blockName === "obsidian").length, 10);
  assert.equal(frame.filter((cell) => cell.blockName === "cobblestone").length, 4);
  const interior = frame.filter((cell) => cell.blockName === "air");
  assert.equal(interior.length, 6);
  assert.ok(interior.every((cell) => (cell.x === 5 || cell.x === 6) && cell.y >= 64 && cell.y <= 66 && cell.z === 0));
  assert.ok(
    frame.some((cell) => cell.x === 4 && cell.y === 63 && cell.z === 0 && cell.blockName === "cobblestone"),
    "bottom-left corner",
  );
  assert.ok(
    frame.some((cell) => cell.x === 7 && cell.y === 67 && cell.z === 0 && cell.blockName === "cobblestone"),
    "top-right corner",
  );
  assert.ok(
    !frame.some((cell) => cell.x === 5 && cell.y === 64 && cell.blockName === "obsidian"),
    "the interior is not frame",
  );

  const parsed = parseBuildStructureRequest({ portal_frame: { x: 5, y: 64, z: 0 } });
  assert.equal(parsed.cells.length, 20);
  assert.deepEqual(parsed.cells, frame);
  const rotated = parseBuildStructureRequest({
    portal_frame: { x: 0, y: 64, z: 5, axis: "z" },
  });
  assert.deepEqual(
    rotated.cells,
    frame.map((cell) => ({
      ...cell,
      x: cell.z,
      z: cell.x,
    })),
  );
  assert.throws(
    () =>
      parseBuildStructureRequest({
        blocks: [
          { x: 1, y: 64, z: 1, block_name: "stone" },
          { x: 1, y: 64, z: 1, block_name: "dirt" },
        ],
      }),
    /both stone and dirt/,
  );
  assert.deepEqual(
    parseBuildStructureRequest({ blocks: [{ x: 1, y: 64, z: 1, block_name: "oak_door", facing: "south" }] }).cells,
    [{ x: 1, y: 64, z: 1, blockName: "oak_door", facing: "south" }],
  );
  assert.throws(
    () =>
      parseBuildStructureRequest({
        blocks: [
          { x: 1, y: 64, z: 1, block_name: "oak_door", facing: "south" },
          { x: 1, y: 64, z: 1, block_name: "oak_door", facing: "east" },
        ],
      }),
    /both oak_door facing south and oak_door facing east/,
  );
  assert.throws(() => parseBuildStructureRequest({ blocks: [{ x: 1, y: 64, z: 1, block_name: "oak_door", facing: "up" }] }));
  assert.throws(() => parseBuildStructureRequest({}), /needs blocks/);
  assert.throws(() => parseBuildStructureRequest({
    portal_frame: { x: 5, y: 64, z: 0, corner_block: "obsidian" },
  }), /corner_block/);
  const custom = frame.map(({ x, y, z, blockName }) => ({
    x, y, z, block_name: blockName === "cobblestone" ? "obsidian" : blockName,
  }));
  assert.equal(parseBuildStructureRequest({ blocks: custom }).cells.filter(cell => cell.blockName === "obsidian").length, 14);
});

test("a finished structure is reported complete with what was placed", async () => {
  const { bot, physics } = structureWorld();
  const result = await buildStructure(
    bot,
    {
      cells: cells([
        [2, 64, 0],
        [3, 64, 0],
      ]),
      removeWrongBlocks: false,
    },
    {},
    physics,
  );
  assert.equal(result.status, "succeeded");
  assert.ok(result.structure);
  assert.equal(result.structure.placed, 2);
  assert.deepEqual(result.structure.left, []);
  assert.match(formatBuildStructureResult(result), /Every cell of the structure holds its block \(2 cells\)/);
});

test("the audit says why each wrong cell was left, naming the block in the way and the shortfall", async () => {
  const { bot, put, physics } = structureWorld({ carried: { cobblestone: 1 } });
  put(new Vec3(2, 64, 0), "oak_leaves");
  const result = await buildStructure(
    bot,
    {
      cells: cells([
        [2, 64, 0],
        [3, 64, 0],
        [4, 64, 0],
      ]),
      removeWrongBlocks: false,
    },
    {},
    physics,
  );
  if (result.status === "succeeded") assert.fail("leaves are not cobblestone and one block cannot fill two cells");
  assert.ok(result.structure);
  assert.equal(result.structure.placed, 1);
  assert.equal(result.structure.wrong, 2);
  assert.deepEqual(result.structure.left, [
    { reason: "holds_another_block", count: 1, named: [{ x: 2, y: 64, z: 0, holds: "oak_leaves" }] },
    { reason: "block_not_carried", count: 1, named: [{ x: 4, y: 64, z: 0 }] },
  ]);
  assert.deepEqual(result.structure.missing, [{ block: "cobblestone", count: 2 }]);
  assert.match(
    result.error,
    /BUILD_INCOMPLETE\] 2 cells still wrong: 1 hold another block \(oak_leaves at 2,64,0\); 1 need a block the bot does not carry \(4,64,0\); short of 2 cobblestone\./,
  );
  const markdown = formatBuildStructureResult(result);
  assert.match(markdown, /- Left wrong: 1 hold another block \(oak_leaves at 2,64,0\)/);
  assert.match(markdown, /- Missing: 2 cobblestone/);
});

test("a block Minecraft does not have is refused before anything moves", async () => {
  const { bot, physics, placements } = structureWorld();
  const result = await buildStructure(
    bot,
    { cells: cells([[2, 64, 0]], "unobtainium"), removeWrongBlocks: false },
    {},
    physics,
  );
  assert.equal(result.status, "failed");
  assert.match((result as { error: string }).error, /no block named unobtainium/);
  assert.deepEqual(placements, []);
  assert.equal(result.structure, null);
  assert.doesNotMatch(formatBuildStructureResult(result), /Every cell/);
});

test("a structure is refused before any block is touched when a cell lies in a region someone else owns, and built in its own", async () => {
  const { bot, physics } = structureWorld();
  Object.assign(bot, { username: "Ayla" });
  const region = (owner: string) => ({ regionId: 4, dimension: "overworld", min: { x: 3, y: 64, z: 0 }, max: { x: 5, y: 66, z: 2 }, owner, label: "Tom's place", heldBy: "TestBot", peer: false });
  setProtectedRegionsProvider(bot, () => [region("Tom")]);
  const request = { cells: cells([[2, 64, 0], [3, 64, 0], [4, 64, 0]]), removeWrongBlocks: false };
  const refused = await buildStructure(bot, request, {}, physics);
  assert.deepEqual(refused, {
    status: "failed",
    error: "[BUILD_PROTECTED_REGION] 2 cells lie inside protected region #4 'Tom's place' (owner Tom), which this bot does not own; unprotect it or build elsewhere.",
    structure: null,
  });
  assert.equal(bot.blockAt(new Vec3(2, 64, 0))?.name, "air", "nothing was placed");

  setProtectedRegionsProvider(bot, () => [region("ayla")]);
  assert.equal((await buildStructure(bot, request, {}, physics)).status, "succeeded");
});

test("cells may ask a half and an axis, and one cell asked two ways is refused", () => {
  assert.deepEqual(
    parseBuildStructureRequest({ blocks: [
      { x: 1, y: 64, z: 1, block_name: "spruce_stairs", facing: "north", half: "top" },
      { x: 2, y: 64, z: 1, block_name: "oak_log", axis: "x" },
    ] }).cells,
    [
      { x: 1, y: 64, z: 1, blockName: "spruce_stairs", facing: "north", half: "top" },
      { x: 2, y: 64, z: 1, blockName: "oak_log", axis: "x" },
    ],
  );
  assert.throws(() => parseBuildStructureRequest({ blocks: [
    { x: 1, y: 64, z: 1, block_name: "spruce_slab", half: "top" },
    { x: 1, y: 64, z: 1, block_name: "spruce_slab", half: "bottom" },
  ] }), /both spruce_slab top and spruce_slab bottom/);
  assert.throws(() => parseBuildStructureRequest({ blocks: [{ x: 1, y: 64, z: 1, block_name: "oak_log", axis: "w" }] }));
});

test("with kept parts, a later route protects the cells this attempt placed", async () => {
  const { bot, physics, placements, protectedSets } = structureWorld();
  const blocks = [
    { x: 10, y: 64, z: 0, block_name: "cobblestone" },
    { x: 20, y: 64, z: 0, block_name: "cobblestone" },
  ];
  const keep = [{ x: 5, y: 64, z: 0 }, { x: 5, y: 65, z: 0 }];
  const keptKeys = keep.map(({ x, y, z }) => packKey(x, y, z));
  const request = parseBuildStructureRequest({ blocks, keep });
  assert.deepEqual(request.keep, keep);
  assert.equal(parseBuildStructureRequest({ blocks, keep: [] }).keep, undefined);
  assert.throws(() => parseBuildStructureRequest({ blocks, keep: Array.from({ length: 2049 }, (_, x) => ({ x, y: 64, z: 0 })) }));

  let checkedSecondLeg = false;
  const result = await buildStructure(bot, request, {}, {
    ...physics,
    route: (options) => physics.route({
      ...options,
      goal: {
        resolve: (observation) => {
          const goal = options.goal.resolve(observation);
          // The second leg is the route to the one cell left (20,64,0): a reach goal since the build works from the eye.
          if (goal.kind === "active" && /^any\(reach:20,64,0:[\d.]+\)$/.test(goal.revision)) {
            assert.deepEqual(placements, ["10,64,0"]);
            assert.ok(keptKeys.every((key) => protectedSets[0]?.has(key)), "the earlier parts remain protected");
            assert.equal(protectedSets[0]?.has(packKey(10, 64, 0)), true, "the next route protects the cell just placed");
            checkedSecondLeg = true;
          }
          return goal;
        },
      },
    }),
  });
  assert.equal(result.status, "succeeded");
  assert.ok(checkedSecondLeg, "the route evaluated a second leg");
  for (const cells of protectedSets) {
    assert.ok(keptKeys.every((key) => cells.has(key)), "every route keeps the earlier parts");
  }
});

test("the result says how much scaffold the routes placed, took down and left", () => {
  const structure = {
    dimension: "overworld", cells: 2, correct: 2, placed: 2, dug: 0, wrong: 0, left: [], missing: [], passes: 2, complete: true,
    scaffold: { placed: 5, removed: 4, left: [{ x: 9, y: 67, z: 2 }], leftCount: 1 },
  };
  const markdown = formatBuildStructureResult({ status: "succeeded", structure } as never);
  assert.match(markdown, /Scaffold: 5 placed by the routes, 4 taken down, 1 still standing \(9 67 2\)/);
});

// Reflex continuity (spec 2026-10-18, R2): a reflex that takes the body mid-build hands it back, and the build goes on
// from what it already did instead of starting over or leaving its scaffold.
type Physics = ReturnType<typeof structureWorld>["physics"];
const fresh = () => new AbortController();
const aborted = (controller: AbortController, reason: string) => {
  controller.abort(new Error(reason));
  return controller.signal.reason as Error;
};

/** The physics with the `n`th placement cut short by the reflex: the block goes down, then the attempt is aborted. */
function abortingAfterPlacement(physics: Physics, n: number, controller: AbortController, throwFromPlace: boolean): Physics {
  let placed = 0;
  return {
    ...physics,
    place: async (placement) => {
      const result = await physics.place(placement);
      placed += 1;
      if (placed === n) {
        const reason = aborted(controller, "[HUNGER] reflex");
        if (throwFromPlace) throw reason;
      }
      return result;
    },
  };
}

test("a build cut short after two of four cells goes on with the other two, each counted once", async () => {
  const { bot, physics, placements, blocks } = structureWorld();
  const first = fresh();
  const request = { cells: cells([[2, 64, 0], [3, 64, 0], [4, 64, 0], [5, 64, 0]]), removeWrongBlocks: false };
  const run = beginBuildStructure(bot, request, abortingAfterPlacement(physics, 2, first, false), () => {});
  await assert.rejects(run({ signal: first.signal }), /HUNGER/);
  const result = await run({ signal: fresh().signal });
  assert.equal(result.status, "succeeded");
  assert.equal(result.structure!.placed, 4);
  assert.deepEqual([...placements].sort(), ["2,64,0", "3,64,0", "4,64,0", "5,64,0"], "no cell placed twice");
  assert.equal(blocks.get("5,64,0")!.name, "cobblestone");
});

test("a placement that landed just before the abort threw is still counted", async () => {
  const { bot, physics, placements } = structureWorld();
  const first = fresh();
  const request = { cells: cells([[2, 64, 0], [3, 64, 0], [4, 64, 0]]), removeWrongBlocks: false };
  const run = beginBuildStructure(bot, request, abortingAfterPlacement(physics, 2, first, true), () => {});
  await assert.rejects(run({ signal: first.signal }), /HUNGER/);
  const result = await run({ signal: fresh().signal });
  assert.equal(result.structure!.placed, 3, "the block placed by the cut attempt is not lost from the total");
  assert.equal(placements.length, 3);
});

test("a cell built by someone else between the attempts is not placed again nor counted as ours", async () => {
  const { bot, physics, put, placements } = structureWorld();
  const first = fresh();
  const request = { cells: cells([[2, 64, 0], [3, 64, 0], [4, 64, 0]]), removeWrongBlocks: false };
  const run = beginBuildStructure(bot, request, abortingAfterPlacement(physics, 1, first, false), () => {});
  await assert.rejects(run({ signal: first.signal }));
  put(new Vec3(3, 64, 0), "cobblestone");
  const result = await run({ signal: fresh().signal });
  assert.equal(result.status, "succeeded");
  assert.equal(result.structure!.placed, 2);
  assert.deepEqual(placements, ["2,64,0", "4,64,0"]);
});

test("water the fall reflex left in a cell to build is placed over, and a leftover block is dug when the request says so", async () => {
  const { bot, physics, put, placements } = structureWorld();
  const first = fresh();
  const request = { cells: cells([[2, 64, 0], [3, 64, 0], [4, 64, 0]]), removeWrongBlocks: true };
  const run = beginBuildStructure(bot, request, abortingAfterPlacement(physics, 1, first, false), () => {});
  await assert.rejects(run({ signal: first.signal }));
  put(new Vec3(3, 64, 0), "water");
  put(new Vec3(4, 64, 0), "dirt");
  const result = await run({ signal: fresh().signal });
  assert.equal(result.status, "succeeded");
  assert.equal(result.structure!.dug, 1);
  assert.deepEqual([...placements].sort(), ["2,64,0", "3,64,0", "4,64,0"]);
});

test("a build that already finished answers a second call with the same success and touches nothing", async () => {
  const { bot, physics, placements } = structureWorld();
  const request = { cells: cells([[2, 64, 0], [3, 64, 0]]), removeWrongBlocks: false };
  const run = beginBuildStructure(bot, request, physics, () => {});
  const done = await run({ signal: fresh().signal });
  const again = await run({ signal: fresh().signal });
  assert.equal(again.status, "succeeded");
  assert.equal(again.structure!.placed, done.structure!.placed);
  assert.equal(placements.length, 2);
});

/** A route that, on its first leg, puts scaffold down the way a pillaring route does and reports it. */
function scaffoldingFirstRoute(world: ReturnType<typeof structureWorld>, scaffold: [number, number, number][], afterScaffold?: () => void): Physics {
  let placed = false;
  return {
    ...world.physics,
    route: async (options) => {
      if (!placed) {
        placed = true;
        for (const [x, y, z] of scaffold) {
          world.put(new Vec3(x, y, z), "dirt");
          // The state the world holds there, as the route reads it back after its placement.
          options.onPlacement?.({ position: { x, y, z }, stateId: world.harness.world.getBlockStateId(new Vec3(x, y, z)) });
        }
        afterScaffold?.();
      }
      return world.physics.route(options);
    },
  };
}

test("scaffold standing when the reflex cut the build is taken down by the attempt that finishes it", async () => {
  const world = structureWorld();
  const first = fresh();
  const physics = scaffoldingFirstRoute(world, [[9, 65, 2], [9, 66, 2]], () => { aborted(first, "[FALL] reflex"); });
  const request = { cells: cells([[10, 64, 0], [11, 64, 0]]), removeWrongBlocks: false };
  const run = beginBuildStructure(world.bot, request, physics, () => {});
  await assert.rejects(run({ signal: first.signal }), /FALL/);
  assert.equal(world.blocks.get("9,66,2")!.name, "dirt", "the cut attempt left its scaffold standing");
  const result = await run({ signal: fresh().signal });
  assert.equal(result.status, "succeeded");
  assert.equal(world.blocks.get("9,66,2")!.name, "air");
  assert.equal(world.blocks.get("9,65,2")!.name, "air");
  assert.deepEqual(result.structure!.scaffold, { placed: 2, removed: 2, left: [], leftCount: 0 });
});

test("a build cut while taking its scaffold down resumes into the takedown and leaves none", async () => {
  const world = structureWorld();
  const cut = fresh();
  const physics = scaffoldingFirstRoute(world, [[9, 65, 2], [9, 66, 2], [9, 67, 2]]);
  let broken = 0;
  const run = beginBuildStructure(world.bot, { cells: cells([[10, 64, 0]]), removeWrongBlocks: false }, {
    ...physics,
    breakInPlace: async (options) => {
      const result = await physics.breakInPlace(options);
      broken += 1;
      if (broken === 1) throw aborted(cut, "[HUNGER] reflex");
      return result;
    },
  }, () => {});
  await assert.rejects(run({ signal: cut.signal }), /HUNGER/);
  assert.equal(world.blocks.get("9,67,2")!.name, "air", "the highest block was already down");
  const result = await run({ signal: fresh().signal });
  assert.equal(result.status, "succeeded");
  assert.deepEqual([65, 66, 67].map((y) => world.blocks.get(`9,${y},2`)!.name), ["air", "air", "air"]);
  assert.equal(result.structure!.scaffold!.placed, 3);
  assert.equal(result.structure!.scaffold!.leftCount, 0);
});

test("scaffold that another bot already took down is skipped, not dug twice", async () => {
  const world = structureWorld();
  const first = fresh();
  const dug: string[] = [];
  const base = scaffoldingFirstRoute(world, [[9, 65, 2], [9, 66, 2]], () => { aborted(first, "[FALL] reflex"); });
  const physics: Physics = {
    ...base,
    breakInPlace: async (options) => {
      dug.push(`${options.position.x},${options.position.y},${options.position.z}`);
      return base.breakInPlace(options);
    },
  };
  const run = beginBuildStructure(world.bot, { cells: cells([[10, 64, 0]]), removeWrongBlocks: false }, physics, () => {});
  await assert.rejects(run({ signal: first.signal }));
  world.put(new Vec3(9, 66, 2), "air");
  const result = await run({ signal: fresh().signal });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(dug, ["9,65,2"]);
});

/** The action as the catalog builds it (a fake world's physics under the real wrapper), run to the end. */
async function buildAsAction(world: ReturnType<typeof structureWorld>, data: ReturnType<typeof temporaryBotData>, list: StructureCell[]) {
  (world.bot as { username: string }).username = "Builder";
  const action = createBuildStructureAction(world.bot, {} as never, data, world.physics);
  const run = action.begin({ cells: list, removeWrongBlocks: false }, new AbortController().signal, () => {});
  return run({ signal: new AbortController().signal });
}
const placedContainers = (data: ReturnType<typeof temporaryBotData>) =>
  data.read("SELECT container_key, block_name, placed_by_bot_id FROM placed_containers ORDER BY container_key");

test("a house's chest placed by build_structure is recorded, and the walls around it are not", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const world = structureWorld({ carried: { chest: 1, cobblestone: 4 } });

  const result = await buildAsAction(world, data, [
    ...cells([[2, 64, 0], [3, 64, 0]]),
    { x: 4, y: 64, z: 0, blockName: "chest" },
  ]);

  assert.equal(result.status, "succeeded");
  assert.deepEqual(placedContainers(data), [
    { container_key: "overworld|4|64|0", block_name: "chest", placed_by_bot_id: "Builder" },
  ]);
});

test("a chest already standing in the plan is not recorded: the bot did not place it", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const world = structureWorld({ carried: { cobblestone: 4 } });
  world.put(new Vec3(4, 64, 0), "chest");

  const result = await buildAsAction(world, data, [{ x: 4, y: 64, z: 0, blockName: "chest" }]);

  assert.equal(result.status, "succeeded");
  assert.deepEqual(placedContainers(data), []);
});

// A cell the route could not reach: the model walked nearer to it for lack of a block to stand on (live 2026-11-10,
// Bruno and Kenji), so the refusal says when the bot carries no scaffold block (plan 2026-11-11 Task 4).
const ROUTE_REFUSAL = "search timed out after 5000 ms; Try a nearer target, or walk part of the way first";

type World = ReturnType<typeof structureWorld>;

/** The physics whose every route is refused by the pathfinder, as a roof out of reach is. */
function unreachingRoutes(world: World): Physics {
  return { ...world.physics, route: async () => ({ status: "stopped", reason: ROUTE_REFUSAL, elapsedMs: 0 }) };
}

/** Stone under each cell, so a cell is placeable once the bot is near it (a route is needed, not a support). */
function supportedCells(world: World, list: [number, number, number][], blockName: string): StructureCell[] {
  for (const [x, y, z] of list) world.put(new Vec3(x, y - 1, z), "stone");
  return cells(list, blockName);
}

async function buildOutOfReach(world: World, request: StructureCell[]): Promise<string> {
  const result = await buildStructure(world.bot, { cells: request, removeWrongBlocks: false }, {}, unreachingRoutes(world));
  if (result.status !== "failed") assert.fail(`the roof is out of reach, the build cannot be ${result.status}`);
  // The Markdown shows the same stop to the model.
  assert.ok(formatBuildStructureResult(result).includes(`**Observed stop:** ${result.error}`));
  return result.error;
}

const NO_SCAFFOLD_CLAUSE = /; no scaffold block carried to stand on \(your movement policy admits ([^)]*)\): carry some to reach the cells out of reach/;

test("a roof the route could not reach, with no scaffold block carried, says so and names what the policy admits", async () => {
  const world = structureWorld({ carried: { oak_planks: 5 } });
  const error = await buildOutOfReach(world, supportedCells(world, [[3, 72, 0]], "oak_planks"));
  const admitted = readNavigationPolicy(world.bot).scaffold_blocks.join(", ");
  assert.match(error, /BUILD_INCOMPLETE\] 1 cell still wrong: 1 were refused/);
  assert.equal(NO_SCAFFOLD_CLAUSE.exec(error)?.[1], admitted);
});

test("reserve_items: absent or empty, none reserved; a sent count reaches the request (the bounds are held by the navigate contract test, the schema is shared)", () => {
  const blocks = [{ x: 0, y: 64, z: 0, block_name: "cobblestone" }];
  assert.equal(parseBuildStructureRequest({ blocks }).reserveItems, undefined, "absent: as before");
  assert.equal(parseBuildStructureRequest({ blocks, reserve_items: [] }).reserveItems, undefined);
  assert.deepEqual([...(parseBuildStructureRequest({ blocks, reserve_items: [{ item: "dirt", count: 4 }] }).reserveItems ?? [])], [["dirt", 4]]);
});

test("reserve_items reaches the leg's movements: a reserved scaffold is placed only above its count, the structure's blocks stay protected", () => {
  const world = structureWorld({ carried: { dirt: 5, cobblestone: 9 } });
  const movementsFor = (input: Record<string, unknown>) =>
    productionPhysics(world.bot, {} as NavigationRuntime, parseBuildStructureRequest({ blocks: [{ x: 3, y: 64, z: 0, block_name: "cobblestone" }], ...input })).movements(new Set());
  assert.equal(movementsFor({}).scaffold?.reserve, 0, "no reserve_items: as before");
  const spare = movementsFor({ reserve_items: [{ item: "dirt", count: 4 }] }).scaffold;
  assert.equal(spare?.itemType, world.bot.registry.itemsByName.dirt!.id);
  assert.equal(spare?.reserve, 4);
  // At its reserve dirt is skipped; cobblestone is the structure's own block, never scaffold: nothing is left to place.
  assert.equal(movementsFor({ reserve_items: [{ item: "dirt", count: 5 }] }).scaffold, null);
});

test("a build route never places scaffold in a cell the request puts a block in, built yet or not; its air cells and the world outside stay open", () => {
  const world = structureWorld({ carried: { dirt: 5 } });
  const request = parseBuildStructureRequest({
    blocks: [
      { x: 3, y: 64, z: 0, block_name: "cobblestone" },
      { x: 3, y: 65, z: 0, block_name: "air" },
    ],
  });
  const movements = productionPhysics(world.bot, {} as NavigationRuntime, request).movements(new Set());
  const at = (x: number, y: number, z: number) => movements.decidePlace(x, y, z, {} as never).kind;
  assert.equal(at(3, 64, 0), "prohibited", "a cell of the structure that holds its own block, though still empty");
  assert.equal(at(3, 65, 0), "allowed", "the interior air of the structure stays open to an inside pillar");
  assert.equal(at(4, 64, 0), "allowed", "a cell outside the request");
});

test("a dig is workable from a stance only where the dig itself would be made: a face in view is not enough when the block's centre is past the dig reach", () => {
  // Mine Labs 2026-11-16, template-builds-hanok on the eye reach: the floor's ground digs 4.3 away were chosen by the
  // build (a face seen within 5.1) and refused by the break (centre within 5.1 of the eyes, Mineflayer's `canDigBlock`).
  const world = structureWorld();
  world.put(new Vec3(5, 64, 0), "dirt");
  world.put(new Vec3(4, 64, 0), "dirt");
  const physics = productionPhysics(world.bot, {} as NavigationRuntime, parseBuildStructureRequest({ blocks: [{ x: 5, y: 64, z: 0, block_name: "air" }] }));
  const standing = { x: 0.5, y: 64, z: 0.5 };
  assert.equal(physics.canSeeDig({ x: 4, y: 64, z: 0 }, standing), true, "centre 4.6 from the eyes, its west face in view");
  assert.equal(physics.canSeeDig({ x: 5, y: 64, z: 0 }, standing), false, "centre 5.13 from the eyes, its top face in view: Mineflayer would refuse the dig");
});

const NO_CLAUSE_CASES: { name: string; carried: Record<string, number>; cell: [number, number, number]; onSoulSand?: true; placeRefused?: true }[] = [
  { name: "a scaffold block of the policy is carried", carried: { oak_planks: 5, dirt: 3 }, cell: [3, 72, 0] },
  { name: "the route was refused one block above the feet", carried: { oak_planks: 5 }, cell: [12, 65, 0] },
  // The feet count as navigation counts them (a floor lower than a full block lifts them): 3 above is within reach.
  { name: "the bot stands on soul sand and the cell is 3 above its navigation feet", carried: { oak_planks: 5 }, cell: [12, 67, 0], onSoulSand: true },
  { name: "the cell was refused for its placement, not its route", carried: { oak_planks: 5 }, cell: [2, 64, 0], placeRefused: true },
];

for (const { name, carried, cell, onSoulSand, placeRefused } of NO_CLAUSE_CASES) {
  test(`no scaffold clause when ${name}`, async () => {
    const world = structureWorld({ carried });
    if (onSoulSand) {
      world.put(new Vec3(0, 63, 0), "soul_sand");
      Object.assign(world.bot.entity, { position: new Vec3(0.5, 63.875, 0.5), onGround: true });
    }
    const physics: Physics = placeRefused
      ? { ...world.physics, place: async () => ({ kind: "failed", error: "the server did not take the block" }) }
      : unreachingRoutes(world);
    const request = { cells: placeRefused ? cells([cell], "oak_planks") : supportedCells(world, [cell], "oak_planks"), removeWrongBlocks: false };
    const result = await buildStructure(world.bot, request, {}, physics);
    if (result.status !== "failed") assert.fail(`the cell is refused, the build cannot be ${result.status}`);
    if (placeRefused) assert.match(result.error, /the server did not take the block/);
    assert.doesNotMatch(result.error, /scaffold block/);
  });
}

test("high cells the audit does not name still bring the clause", async () => {
  const world = structureWorld({ carried: { oak_planks: 30 } });
  const low: [number, number, number][] = [10, 11, 12, 13].map((x) => [x, 64, 0]);
  const high: [number, number, number][] = Array.from({ length: 12 }, (_, index) => [3 + index, 72, 0]);
  const error = await buildOutOfReach(world, supportedCells(world, [...low, ...high], "oak_planks"));
  assert.match(error, /16 cells still wrong/);
  assert.match(error, NO_SCAFFOLD_CLAUSE);
});

// A stop the build process words itself (`[BUILD_STOPPED]`) after route failures says the missing scaffold too (plan
// 2026-11-12-house-build-fixes Task 5): live 2026-11-11 the model read the route's "walk part of the way first".
const STOPPED_NO_SCAFFOLD = /^\[BUILD_STOPPED\] The build stopped: no scaffold block carried to stand on \(your movement policy admits [^)]*\): carry some to reach the cells out of reach; last route: .+\.$/;

async function stoppedBuild(world: World, physics: Physics, request: StructureCell[]): Promise<string> {
  const result = await buildStructure(world.bot, { cells: request, removeWrongBlocks: false }, {}, physics);
  if (result.status !== "failed") assert.fail(`the build is stopped, it cannot be ${result.status}`);
  return result.error;
}

const HIGH_ROOF: [number, number, number][] = [[3, 72, 0], [4, 72, 0], [5, 72, 0], [6, 72, 0]];

// The stop at `build-process.ts` "no target left to refuse" cannot be reached by a run (the targets that made the route
// stop are the ones refuseClosest refuses; refused routes end in BUILD_INCOMPLETE, tested above), so its wording is
// tested here, where `buildAttempt` hands the route's reason and the clause to the outcome.
test("a route stop's reason follows the scaffold clause; without the clause it stands alone", () => {
  const withClause = buildStructureOutcomes.stopped(ROUTE_REFUSAL, { admitted: ["dirt", "cobblestone"] });
  assert.equal(withClause, `[BUILD_STOPPED] The build stopped: no scaffold block carried to stand on (your movement policy admits dirt, cobblestone): carry some to reach the cells out of reach; last route: ${ROUTE_REFUSAL}.`);
  assert.match(withClause, STOPPED_NO_SCAFFOLD);
  assert.equal(buildStructureOutcomes.stopped(ROUTE_REFUSAL), `[BUILD_STOPPED] The build stopped: ${ROUTE_REFUSAL}.`);
  // A policy that admits nothing: the same words as BUILD_INCOMPLETE's, the route's after them.
  assert.equal(
    buildStructureOutcomes.stopped(ROUTE_REFUSAL, { admitted: [] }),
    `[BUILD_STOPPED] The build stopped: no block may be used as scaffold to stand on now: your movement policy admits none besides the blocks being built with; last route: ${ROUTE_REFUSAL}.`,
  );
});

/** The physics whose routes answer "completed" without moving or placing anything: the build's passes change nothing. */
function idleRoutes(world: World): Physics {
  return { ...world.physics, route: async () => ({ status: "completed", elapsedMs: 0 }) };
}

test("the idle-passes stop with high cells still to do says so too: no cell was refused", async () => {
  const world = structureWorld({ carried: { oak_planks: 5 } });
  const error = await stoppedBuild(world, idleRoutes(world), supportedCells(world, HIGH_ROOF, "oak_planks"));
  assert.match(error, STOPPED_NO_SCAFFOLD);
  assert.match(error, /last route: 2 passes changed nothing; last route completed\.$/);
});

test("a step-out stop with roof cells left keeps the plain wording", async () => {
  const world = structureWorld({ carried: { oak_planks: 5 } });
  // The bot stands inside the structure (a cell at its feet), so the first pass steps out; that route is refused.
  const { x, y, z } = world.bot.entity.position.floored();
  const request = [...supportedCells(world, HIGH_ROOF, "oak_planks"), { x, y, z, blockName: "oak_planks" }];
  const error = await stoppedBuild(world, unreachingRoutes(world), request);
  assert.match(error, /^\[BUILD_STOPPED\] The build stopped: could not step out of the structure: /);
  assert.doesNotMatch(error, /scaffold block/);
});

const IDLE_PLAIN = /^\[BUILD_STOPPED\] The build stopped: 2 passes changed nothing; last route completed\.$/;

test("an idle-passes stop keeps the plain wording when a scaffold block of the policy is carried", async () => {
  const world = structureWorld({ carried: { oak_planks: 5, dirt: 3 } });
  assert.match(await stoppedBuild(world, idleRoutes(world), supportedCells(world, HIGH_ROOF, "oak_planks")), IDLE_PLAIN);
});

// The cell out of reach is wrong for another reason (it holds stone and the request leaves it): no scaffold would help it.
test("an idle-passes stop keeps the plain wording when the high cell is blocked, not still to do", async () => {
  const world = structureWorld({ carried: { oak_planks: 5 } });
  world.put(new Vec3(3, 70, 0), "stone");
  const low = supportedCells(world, [10, 11, 12, 13].map((x): [number, number, number] => [x, 64, 0]), "oak_planks");
  assert.match(await stoppedBuild(world, idleRoutes(world), [...cells([[3, 72, 0]], "oak_planks"), ...low]), IDLE_PLAIN);
});

test("a cobblestone structure is not told to be scaffolded with cobblestone", async () => {
  const world = structureWorld({ carried: { cobblestone: 5 } });
  const error = await buildOutOfReach(world, supportedCells(world, [[3, 72, 0]], "cobblestone"));
  const admitted = NO_SCAFFOLD_CLAUSE.exec(error)?.[1];
  assert.ok(admitted !== undefined, "the clause is there: the cobblestone is the house's, not scaffold");
  assert.doesNotMatch(admitted, /cobblestone/);
  assert.notEqual(admitted, "", "the other admitted blocks are still named");
});

test("a policy that admits no scaffold block says no block may be used, without a list", async () => {
  const world = structureWorld({ carried: { oak_planks: 5 } });
  setNavigationPolicyProvider(world.bot, () => ({ ...DEFAULT_NAVIGATION_POLICY, scaffold_blocks: [] }));
  const error = await buildOutOfReach(world, supportedCells(world, [[3, 72, 0]], "oak_planks"));
  assert.match(error, /; no block may be used as scaffold to stand on now: your movement policy admits none besides the blocks being built with\.$/);
  assert.doesNotMatch(error, /carry some/);
});

test("cells may ask a door's hinge, an open state and a double slab, and the parse keeps them", () => {
  assert.deepEqual(
    parseBuildStructureRequest({ blocks: [
      { x: 1, y: 64, z: 1, block_name: "oak_door", facing: "south", hinge: "right", open: false },
      { x: 2, y: 64, z: 1, block_name: "oak_trapdoor", open: true },
      { x: 3, y: 64, z: 1, block_name: "spruce_slab", half: "double" },
    ] }).cells,
    [
      { x: 1, y: 64, z: 1, blockName: "oak_door", facing: "south", hinge: "right", open: false },
      { x: 2, y: 64, z: 1, blockName: "oak_trapdoor", open: true },
      { x: 3, y: 64, z: 1, blockName: "spruce_slab", half: "double" },
    ],
  );
});

test("a hinge needs the door's facing, and a hinge other than left or right is refused at parse", () => {
  assert.throws(() => parseBuildStructureRequest({ blocks: [{ x: 1, y: 64, z: 1, block_name: "oak_door", hinge: "right" }] }), /a hinge needs the door's facing/);
  assert.throws(() => parseBuildStructureRequest({ blocks: [{ x: 1, y: 64, z: 1, block_name: "oak_door", facing: "south", hinge: "middle" }] }));
});

test("a state the block lacks in its registry is refused before any block is touched: a stair has no double half, a slab and a trapdoor do", async () => {
  const { bot, physics, placements } = structureWorld();
  const stairs = await buildStructure(bot, { cells: [{ x: 2, y: 64, z: 0, blockName: "spruce_stairs", half: "double" }], removeWrongBlocks: false }, {}, physics);
  assert.deepEqual(stairs, {
    status: "failed",
    error: "[BUILD_UNKNOWN_STATE] spruce_stairs has no half double.",
    structure: null,
  });
  assert.deepEqual(placements, []);
  for (const cell of [
    { x: 3, y: 64, z: 0, blockName: "spruce_slab", half: "double" },
    { x: 4, y: 64, z: 0, blockName: "oak_trapdoor", open: true },
    { x: 5, y: 64, z: 0, blockName: "oak_door", open: false },
  ] as StructureCell[]) {
    const result = await buildStructure(bot, { cells: [cell], removeWrongBlocks: false }, {}, physics);
    assert.doesNotMatch(JSON.stringify(result), /BUILD_UNKNOWN_STATE/, `${cell.blockName} asks a state it has`);
  }
});

test("a hinge and an open state are asked per cell: cells differing only in hinge are refused as asked both ways", () => {
  assert.throws(() => parseBuildStructureRequest({ blocks: [
    { x: 1, y: 64, z: 1, block_name: "oak_door", facing: "south", hinge: "left" },
    { x: 1, y: 64, z: 1, block_name: "oak_door", facing: "south", hinge: "right" },
  ] }), /both oak_door facing south hinge left and oak_door facing south hinge right/);
});