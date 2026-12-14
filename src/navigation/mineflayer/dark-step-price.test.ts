/**
 * Which cells a walk pays double for, and when (plan 2026-12-11-l5-death-trips-a2 Task 2; owner 2026-12-12 words 3 and 4).
 * Light is written into the fake's columns the way the client holds it (`world/light.test.ts`), so the reader under test is the one that runs live.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { BEDTIME_END_TICK, BEDTIME_START_TICK } from "../../world/daylight.js";
import { watchPlacedLights } from "../../world/placed-lights.js";
import { createFakeBot, type FakeHarness } from "../../test-support/fake-bot/index.js";
import { HORIZONTAL_TICKS_PER_BLOCK } from "../goals/index.js";
import type { DarkStepPrice } from "../step-field.js";
import { createDarkStepPrice } from "./dark-step-price.js";

/** A prismarine column's light writers (the library ships no typings). */
type LightWritingColumn = { setSkyLight(position: Vec3, light: number): void; setBlockLight(position: Vec3, light: number): void };

const NOON = 6_000;
const MIDNIGHT = 18_000;
const FEET = { x: 0, y: -60, z: 0 };
const NEARBY = { x: 3, y: -60, z: 0 };
const PRICE = HORIZONTAL_TICKS_PER_BLOCK;

function sceneAt(timeOfDay: number, options: { dimension?: string; loadedColumns?: readonly (readonly [number, number])[] } = {}): FakeHarness {
  return createFakeBot({ groundY: -61, position: new Vec3(FEET.x + 0.5, FEET.y, FEET.z + 0.5), server: { timeOfDay }, ...options });
}

/** The light the client holds at the cell: both layers written, so the cell's section holds data for each. */
function lightAtCell(bot: FakeHarness["bot"], cell: { x: number; y: number; z: number }, sky: number, block: number): void {
  const column = bot.world.getColumnAt(new Vec3(cell.x, cell.y, cell.z)) as unknown as LightWritingColumn;
  // The column's writers take the chunk-local x and z, as `World.setBlockLight` hands them.
  const local = new Vec3(cell.x & 15, cell.y, cell.z & 15);
  column.setSkyLight(local, sky);
  column.setBlockLight(local, block);
}

/** A goal's estimate far past the careful reach (160 ticks): the merged scale, as every search read before plan a3. */
const FAR_ESTIMATE = 4_000;

function priceFrom(harness: FakeHarness, start = FEET, estimateTicks = FAR_ESTIMATE): DarkStepPrice {
  const price = createDarkStepPrice(harness.bot)(start, estimateTicks);
  assert.ok(price, "the overworld is priced");
  return price;
}

/**
 * Real light sections in every column the 17 x 17 sample reaches (chunks -1 and 0 for a start at x 0, z 0), both layers, at level 0. A section holds
 * data only once a non-zero value is written in it (a zero write creates none, checked by the scratch read of the fake's column), so each chunk gets
 * a marker at its far bottom corner, 8 or more cells outside the sample's reach, lit (sky 1, block 1): it lights nothing the tests read, and each
 * section then holds data, as one the server sent does. Without it a column is the fake's, whose open air reads sky 15 by day and would count as lit.
 */
function holdLightAroundStart(harness: FakeHarness): void {
  for (const chunkX of [-1, 0]) for (const chunkZ of [-1, 0]) {
    const corner = { x: chunkX * 16 + (chunkX === 0 ? 15 : 0), y: -64, z: chunkZ * 16 + (chunkZ === 0 ? 15 : 0) };
    lightAtCell(harness.bot, corner, 1, 1);
  }
}

/** The careful scale's own cases: a dark start at night in a section the server sent light for, the lit cell given as its block light. */
function nightWithLitCell(cell: { x: number; y: number; z: number }, block = 4): FakeHarness {
  const harness = sceneAt(MIDNIGHT);
  holdLightAroundStart(harness);
  lightAtCell(harness.bot, FEET, 0, 0);
  lightAtCell(harness.bot, cell, 0, block);
  return harness;
}

const costAt = (price: DarkStepPrice, cell = NEARBY) => price.costAt(cell.x, cell.y, cell.z);

/** The chunks the table below spreads over: negative ones, chunk 0, and 16 beside it (one slot of the reader's recent table, `(chunk & 15)`). */
const SPREAD_CHUNKS: readonly (readonly [number, number])[] = [[0, 0], [-1, -1], [-2, -2], [-2, 0], [16, 0], [0, 16], [16, 16]];
/** Sky and block light of each table cell in turn: every pair of 0 and lit, so a wrong cell or layer changes an answer. */
const LIGHT_PAIRS = [[0, 0], [15, 0], [0, 5], [15, 5]] as const;
/** y -64 is the world's floor: the cells sit just either side of the section edges at -48 and -32, and 0 shares a slot with -64 (level & 3). */
const SPREAD_YS = [-64, -49, -48, -33, -32, 0];

test("a cell is dark by the day rule (sky 0 and block 0) or the night rule (block 0 only), in every chunk, level and slot of the reader", () => {
  for (const [timeOfDay, rule] of [
    [NOON, (sky: number, block: number) => sky === 0 && block === 0],
    [MIDNIGHT, (_sky: number, block: number) => block === 0],
  ] as const) {
    const harness = sceneAt(timeOfDay, { loadedColumns: [[0, 0], ...SPREAD_CHUNKS] });
    const cells: { x: number; y: number; z: number; sky: number; block: number }[] = [];
    for (const [chunkX, chunkZ] of SPREAD_CHUNKS) for (const y of SPREAD_YS) {
      const [sky, block] = LIGHT_PAIRS[cells.length % LIGHT_PAIRS.length]!;
      // Local (5, 9): the marker beside it, lit 15 and 15, makes each section hold data in both layers, as one the server sent does.
      const cell = { x: chunkX * 16 + 5, y, z: chunkZ * 16 + 9, sky, block };
      cells.push(cell);
      lightAtCell(harness.bot, { ...cell, x: cell.x + 1 }, 15, 15);
      lightAtCell(harness.bot, cell, sky, block);
    }
    const price = priceFrom(harness);
    // Alternating the cells makes each ask land on the slot another cell filled last.
    for (const cell of [...cells, ...cells.reverse()])
      assert.equal(costAt(price, cell), rule(cell.sky, cell.block) ? PRICE : 0, `at ${timeOfDay}: ${JSON.stringify(cell)}`);
  }
});

test("a layer or a section the client holds no data for adds nothing; a layer with no section at all reads 0", () => {
  const lone = { x: 3, y: -60, z: 0 };
  // Block layer holds a section elsewhere (y -40); this cell's own block section is absent: block null. Sky: this section holds a lit cell, the cell's own sky is 0.
  for (const timeOfDay of [NOON, MIDNIGHT]) {
    const harness = sceneAt(timeOfDay);
    lightAtCell(harness.bot, { x: 4, y: -60, z: 0 }, 15, 0);
    lightAtCell(harness.bot, { x: 3, y: -40, z: 0 }, 0, 7);
    assert.equal(costAt(priceFrom(harness), lone), 0, `at ${timeOfDay}: a block section the server sent none for is no data, not 0`);
  }
  // Sky layer with no section at all (reads 0 by day) beside a block section holding 0 at the cell: dark at both hours.
  for (const timeOfDay of [NOON, MIDNIGHT]) {
    const harness = sceneAt(timeOfDay);
    const column = harness.bot.world.getColumnAt(new Vec3(0, -60, 0)) as unknown as LightWritingColumn;
    column.setBlockLight(new Vec3(4, -60, 0), 7);
    assert.equal(costAt(priceFrom(harness), lone), PRICE, `at ${timeOfDay}: a layer with no section reads 0`);
  }
  const harness = sceneAt(NOON);
  lightAtCell(harness.bot, FEET, 15, 0);
  // y -40 is a section of this column the server sent no light for: both layers read null there, never 0.
  assert.equal(costAt(priceFrom(harness), { x: 3, y: -40, z: 0 }), 0, "no data: not dark");
  const unloaded = createFakeBot({ loadedColumns: [], position: new Vec3(0.5, -60, 0.5) });
  assert.equal(costAt(priceFrom(unloaded), { x: 3, y: -60, z: 0 }), 0, "an unloaded cell reads null too");
});

test("a column holding no light section is read through the fake's measured light: a sealed cell is dark at both hours, open sky by day is not", () => {
  const room = { x: 20, y: -50, z: 20 };
  const cells: Record<string, string> = {};
  for (let dx = -1; dx <= 1; dx += 1) for (let dy = -1; dy <= 1; dy += 1) for (let dz = -1; dz <= 1; dz += 1)
    if (dx !== 0 || dy !== 0 || dz !== 0) cells[`${room.x + dx},${room.y + dy},${room.z + dz}`] = "stone";
  for (const timeOfDay of [NOON, MIDNIGHT]) {
    const harness = createFakeBot({ groundY: -61, position: new Vec3(0.5, -60, 0.5), server: { timeOfDay }, cells });
    const price = priceFrom(harness);
    assert.equal(costAt(price, room), PRICE, `at ${timeOfDay}: sky 0, block 0 in a sealed cell`);
  }
  assert.equal(costAt(priceFrom(createFakeBot({ groundY: -61, position: new Vec3(0.5, -60, 0.5), server: { timeOfDay: NOON } })), NEARBY), 0, "open sky, by day: normal");
});

test("the Nether and the End are priced by nothing: the day rule only, and no price at all there", () => {
  for (const dimension of ["the_nether", "the_end"]) {
    const harness = sceneAt(MIDNIGHT, { dimension });
    assert.equal(createDarkStepPrice(harness.bot)(FEET, FAR_ESTIMATE), null, `${dimension}: no price`);
  }
});

test("a search starting in a dark cell scales the goal estimate by 2, one starting in a lit cell by 1", () => {
  const harness = sceneAt(NOON);
  lightAtCell(harness.bot, FEET, 0, 0);
  lightAtCell(harness.bot, NEARBY, 15, 0);
  assert.equal(priceFrom(harness, FEET).heuristicScale, 2);
  assert.equal(priceFrom(harness, NEARBY).heuristicScale, 1);
  const night = sceneAt(MIDNIGHT);
  lightAtCell(night.bot, FEET, 15, 0);
  lightAtCell(night.bot, NEARBY, 0, 4);
  assert.equal(priceFrom(night, FEET).heuristicScale, 2, "at night any cell with block light 0 is dark, the sky open");
  assert.equal(priceFrom(night, NEARBY).heuristicScale, 1);
});

test("the hour and the dimension are read once per search, and each cell's light once per search", () => {
  const harness = sceneAt(NOON);
  lightAtCell(harness.bot, FEET, 15, 0);
  for (let x = 1; x <= 300; x += 1) lightAtCell(harness.bot, { x: x % 12, y: -60, z: Math.floor(x / 12) }, 0, 0);
  const reads = { time: 0, dimension: 0, columns: 0 };
  const timeProperty = Object.getOwnPropertyDescriptor(harness.bot, "time")!;
  Object.defineProperty(harness.bot, "time", { configurable: true, get: () => (reads.time += 1, timeProperty.get!.call(harness.bot)) });
  const game = harness.bot.game;
  Object.defineProperty(harness.bot, "game", { configurable: true, get: () => (reads.dimension += 1, game) });
  const getColumn = harness.bot.world.getColumn.bind(harness.bot.world);
  Object.defineProperty(harness.bot.world, "getColumn", { configurable: true, value: (...args: Parameters<typeof getColumn>) => (reads.columns += 1, getColumn(...args)) });

  const price = priceFrom(harness);
  const afterBuild = { ...reads };
  for (let pass = 0; pass < 2; pass += 1)
    for (let x = 1; x <= 300; x += 1) price.costAt(x % 12, -60, Math.floor(x / 12));
  assert.equal(afterBuild.time, 1, "the hour is read once, building the search's price");
  assert.equal(afterBuild.dimension, 1, "the dimension is read once");
  assert.equal(reads.time, afterBuild.time, "the price reads no hour per cell");
  assert.equal(reads.dimension, afterBuild.dimension, "the price reads no dimension per cell");
  // The 300 cells lie in two sections; the start cell's is already read: one column read, however many cells and passes.
  assert.equal(reads.columns - afterBuild.columns, 1, "a section's column is looked up once for the whole search");
});

test("a cell is settled by the least light read: by day a lit sky reads no block layer, at night the sky layer is never read", () => {
  for (const [timeOfDay, expected] of [[NOON, { sky: 3, block: 1 }], [MIDNIGHT, { sky: 0, block: 3 }]] as const) {
    const harness = sceneAt(timeOfDay);
    lightAtCell(harness.bot, FEET, 15, 0);
    lightAtCell(harness.bot, NEARBY, 0, 0);
    lightAtCell(harness.bot, { x: 4, y: -60, z: 0 }, 15, 0);
    lightAtCell(harness.bot, { x: 6, y: -60, z: 0 }, 15, 7); // a torch somewhere: the section now holds block light, as the server sends it near one
    const reads = { sky: 0, block: 0 };
    const column = harness.bot.world.getColumnAt(new Vec3(0, -60, 0)) as unknown as Record<"skyLightSections" | "blockLightSections", ({ get(index: number): number } | null)[]>;
    for (const [layer, count] of [["skyLightSections", "sky"], ["blockLightSections", "block"]] as const)
      for (const section of column[layer]) if (section) {
        const get = section.get.bind(section);
        section.get = (index: number) => (reads[count] += 1, get(index));
      }
    const price = priceFrom(harness); // the start cell FEET is asked here
    costAt(price); // NEARBY: sky 0 by day, block 0
    costAt(price, { x: 4, y: -60, z: 0 }); // sky 15 by day: settled by the sky
    costAt(price, { x: 4, y: -60, z: 0 }); // asked twice, read once
    assert.deepEqual(reads, expected, `at ${timeOfDay}`);
  }
});

test("a torch placed after the chunk was sent lights the cells it reaches, by day and at night; beyond its reach, and in a search built before it, they stay dark", () => {
  const TORCH = new Vec3(3, -60, 3); // three steps from NEARBY (11); FAR is in the same chunk, so the same sections hold data
  const FAR = { x: 15, y: -60, z: 15 };
  for (const timeOfDay of [NOON, MIDNIGHT]) {
    const harness = sceneAt(timeOfDay);
    watchPlacedLights(harness.bot);
    lightAtCell(harness.bot, { x: 1, y: -60, z: 5 }, 15, 15); // a marker, so the section holds data in both layers, as one the server sent does
    for (const cell of [FEET, NEARBY, FAR]) lightAtCell(harness.bot, cell, 0, 0);
    const before = priceFrom(harness);
    assert.equal(costAt(before), PRICE, `at ${timeOfDay}: the chunk says dark before the torch`);
    harness.world.setCell(TORCH, "torch");
    const after = priceFrom(harness);
    assert.equal(costAt(after), 0, `at ${timeOfDay}: three cells from the torch (11): lit`);
    assert.equal(costAt(after, FAR), PRICE, `at ${timeOfDay}: 30 steps from it (0): still dark`);
    assert.equal(costAt(before, { x: 4, y: -60, z: 0 }), PRICE, `at ${timeOfDay}: a search built before the torch reads the list it began with`);
    harness.world.setCell(TORCH, "air");
    assert.equal(costAt(priceFrom(harness)), PRICE, `at ${timeOfDay}: the torch broken again`);
  }
});

test("a torch in the next chunk lights the cells of this one within its reach, and not one step past it", () => {
  // Light crosses a chunk border: a torch at x 28 (chunk 1) reaches x 14 (14 steps, light 0: out) and x 15 only through the 13 steps of its own reach (light 1).
  const harness = sceneAt(MIDNIGHT, { loadedColumns: [[0, 0], [1, 0]] });
  watchPlacedLights(harness.bot);
  const reaching = { x: 15, y: -60, z: 0 }; // 13 steps from the torch: light 1
  const beyond = { x: 14, y: -60, z: 0 }; // 14 steps: light 0
  for (const cell of [reaching, beyond]) lightAtCell(harness.bot, cell, 0, 0);
  lightAtCell(harness.bot, { x: 1, y: -60, z: 5 }, 15, 15); // a marker, so the section holds data in both layers
  harness.world.setCell(new Vec3(28, -60, 0), "torch");
  const price = priceFrom(harness);
  assert.equal(costAt(price, reaching), 0, "13 steps: lit");
  assert.equal(costAt(price, beyond), PRICE, "14 steps: dark");
});

test("a column with no light section is read through the chunk's light and the search's own list: a torch placed after the search began changes nothing for it", () => {
  const harness = sceneAt(MIDNIGHT);
  watchPlacedLights(harness.bot);
  // The torch block comes from a second fake and the update is heard by hand: this world holds no torch, so the fake's own measured light of the cell (open air at
  // night: sky 15, block 0) is the chunk's and only the placed list can change the answer.
  const other = sceneAt(MIDNIGHT);
  const torchCell = new Vec3(3, -60, 3);
  other.world.setCell(torchCell, "torch");
  const before = priceFrom(harness);
  harness.bot.emit("blockUpdate", null, other.bot.blockAt(torchCell)!);
  assert.equal(costAt(before), PRICE, "built before the torch, in a section the fake holds no light data for");
  assert.equal(costAt(priceFrom(harness)), 0, "a search begun after it reads the torch");
});

test("a search begun at tick 12541 prices the day, the next at 12542 the night; the first keeps its price", () => {
  assert.equal(BEDTIME_START_TICK, 12_542, "the window is the one sleep and view_status use");
  const harness = sceneAt(BEDTIME_START_TICK - 1);
  lightAtCell(harness.bot, FEET, 15, 0);
  lightAtCell(harness.bot, NEARBY, 15, 0);
  const provider = createDarkStepPrice(harness.bot);
  const first = provider(FEET, FAR_ESTIMATE)!;
  harness.server.setDayTime(BEDTIME_START_TICK);
  const second = provider(FEET, FAR_ESTIMATE)!;
  assert.equal(costAt(first), 0, "tick 12541: day, open sky: normal");
  assert.equal(costAt(second), PRICE, "tick 12542: night, block 0: dark");
  assert.notEqual(first.fingerprint, second.fingerprint, "a repeated question at another hour is a new search");
  harness.server.setDayTime(BEDTIME_END_TICK + 1);
  assert.equal(costAt(provider(FEET, FAR_ESTIMATE)!), 0, "the morning after: day again");
  assert.equal(costAt(first), 0, "a price built earlier is never re-read");
});

// ── The careful scale (plan 2026-12-11-l5-death-trips-a3 Task 2c) ────────────
// A dark start with a lit cell within 8 cells (in x and z) and one cell up or down, and a goal within 160 ticks (40 blocks), takes 1.5 on the
// goal estimate; the progress keeps the merged 2 whatever the estimate.

test("a dark start at night with a torch-lit cell 5 cells away, and a goal 120 ticks off: heuristic 1.5, progress 2 (the merged code: 2 and 2)", () => {
  const price = priceFrom(nightWithLitCell({ x: 5, y: FEET.y, z: 0 }), FEET, 120);
  assert.equal(price.heuristicScale, 1.5);
  assert.equal(price.progressScale, 2);
});

test("the lit cell's reach is 8 cells in x and z and one level up or down; the estimate's bound is 0 < estimate <= 160: each side of each bound", () => {
  // Each row is one lit cell (block light 4, a night start) and the scale it must give: 1.5 inside the reach, 2 just outside it.
  const reach: readonly (readonly [string, { x: number; y: number; z: number }, number])[] = [
    ["8 cells in x", { x: 8, y: FEET.y, z: 0 }, 1.5],
    ["9 cells in x", { x: 9, y: FEET.y, z: 0 }, 2],
    ["8 cells in -x", { x: -8, y: FEET.y, z: 0 }, 1.5],
    ["9 cells in -x", { x: -9, y: FEET.y, z: 0 }, 2],
    ["8 cells in z", { x: 0, y: FEET.y, z: 8 }, 1.5],
    ["9 cells in z", { x: 0, y: FEET.y, z: 9 }, 2],
    ["8 cells in -z", { x: 0, y: FEET.y, z: -8 }, 1.5],
    ["9 cells in -z", { x: 0, y: FEET.y, z: -9 }, 2],
    ["8 in x and 8 in z", { x: 8, y: FEET.y, z: 8 }, 1.5],
    ["-8 in x and -8 in z", { x: -8, y: FEET.y, z: -8 }, 1.5],
    ["one cell up", { x: 0, y: FEET.y + 1, z: 0 }, 1.5],
    ["two cells up", { x: 0, y: FEET.y + 2, z: 0 }, 2],
    ["one cell down", { x: 0, y: FEET.y - 1, z: 0 }, 1.5],
    ["two cells down", { x: 0, y: FEET.y - 2, z: 0 }, 2],
  ];
  for (const [label, cell, scale] of reach) {
    const price = priceFrom(nightWithLitCell(cell), FEET, 120);
    assert.equal(price.heuristicScale, scale, label);
    assert.equal(price.progressScale, 2, `${label}: the progress keeps the merged scale`);
  }
  const lit = { x: 5, y: FEET.y, z: 0 };
  for (const [estimate, scale] of [[-5, 2], [0, 2], [1, 1.5], [160, 1.5], [161, 2]] as const)
    assert.equal(priceFrom(nightWithLitCell(lit), FEET, estimate).heuristicScale, scale, `estimate ${estimate}`);
});

test("a dark start with nothing lit within reach scales 2 and 2, a lit start 1 and 1 (already green: the merged scales)", () => {
  const dark = priceFrom(nightWithLitCell({ x: 9, y: FEET.y, z: 0 }, 0), FEET, 120);
  assert.equal(dark.heuristicScale, 2);
  assert.equal(dark.progressScale, 2);
  const harness = sceneAt(MIDNIGHT);
  holdLightAroundStart(harness);
  lightAtCell(harness.bot, FEET, 0, 4);
  const lit = priceFrom(harness, FEET, 120);
  assert.equal(lit.heuristicScale, 1);
  assert.equal(lit.progressScale, 1);
});

test("a lit cell whose block section the client holds no data for does not count: at night 2, by day (sky 15 there) 1.5", () => {
  // The start sits at y -49 (level 0, dark, with its block section); the sample's top row, y -48, is level 1, where the column holds a sky section
  // only: no block section there, so no block light and no data. Night ignores the sky, so the cell is not lit; by day its sky 15 lights it.
  const start = { x: 0, y: -49, z: 0 };
  for (const [timeOfDay, scale] of [[MIDNIGHT, 2], [NOON, 1.5]] as const) {
    const harness = sceneAt(timeOfDay);
    holdLightAroundStart(harness);
    lightAtCell(harness.bot, start, 0, 0);
    const column = harness.bot.world.getColumnAt(new Vec3(start.x, start.y, start.z)) as unknown as LightWritingColumn;
    column.setSkyLight(new Vec3(4, -48, 0), 15);
    assert.equal(priceFrom(harness, start, 120).heuristicScale, scale, `at ${timeOfDay}`);
  }
});

test("a column with no light written at all falls back to the fake's measured light: night with nothing lit 2, by day the open sky lights the start 1", () => {
  // No section is written here, so each layer is read through `chunkLightAt`: at night the start's block light is 0 (dark), and no cell in reach is lit;
  // by day the fake's open sky reads 15, so the start is lit and the scale is the lit start's 1.
  assert.equal(priceFrom(sceneAt(MIDNIGHT), FEET, 120).heuristicScale, 2, "night");
  assert.equal(priceFrom(sceneAt(NOON), FEET, 120).heuristicScale, 1, "day");
});

test("a null column (not loaded) lights nothing: 2", () => {
  const harness = sceneAt(MIDNIGHT, { loadedColumns: [[0, 0]] }); // chunk -1 is not loaded: the sample reads null there
  lightAtCell(harness.bot, FEET, 0, 0);
  assert.equal(priceFrom(harness, FEET, 120).heuristicScale, 2);
});

test("by day a dark start scales 1.5 when a cell 5 away is lit (sky 3), and 2 when that cell is dark (sky 0, block 0)", () => {
  for (const [neighbourSky, scale] of [[3, 1.5], [0, 2]] as const) {
    const harness = sceneAt(NOON);
    holdLightAroundStart(harness);
    lightAtCell(harness.bot, FEET, 0, 0);
    lightAtCell(harness.bot, { x: 5, y: FEET.y, z: 0 }, neighbourSky, 0);
    assert.equal(priceFrom(harness, FEET, 120).heuristicScale, scale, `a cell 5 away with sky ${neighbourSky}`);
  }
});

test("a placed torch 14 cells away (emit 14) leaves the start dark and lights the cells 6 to 8 away at night: 1.5", () => {
  // A torch lights a cell at emit minus the steps: 14 at 14 steps is 0 (the start stays dark), 8 at 6 steps and 6 at 8 are lit within the sample.
  const harness = sceneAt(MIDNIGHT);
  watchPlacedLights(harness.bot);
  holdLightAroundStart(harness);
  lightAtCell(harness.bot, FEET, 0, 0);
  harness.world.setCell(new Vec3(14, FEET.y, 0), "torch");
  const price = priceFrom(harness, FEET, 120);
  assert.equal(costAt(price, FEET), PRICE, "the start is dark");
  assert.equal(price.heuristicScale, 1.5);
});

test("the sample runs after the three cheaper checks: a lit start, a goal at 4000 ticks and a dark start in the Nether read only the start's own column", () => {
  const columnsRead = (harness: FakeHarness, estimate: number) => {
    const getColumn = harness.bot.world.getColumn.bind(harness.bot.world);
    let columns = 0;
    Object.defineProperty(harness.bot.world, "getColumn", { configurable: true, value: (...args: Parameters<typeof getColumn>) => (columns += 1, getColumn(...args)) });
    createDarkStepPrice(harness.bot)(FEET, estimate);
    return columns;
  };
  const lit = nightWithLitCell({ x: 5, y: FEET.y, z: 0 });
  lightAtCell(lit.bot, FEET, 0, 4);
  assert.equal(columnsRead(lit, 120), 1, "a lit start: the start's column only");
  assert.equal(columnsRead(nightWithLitCell({ x: 5, y: FEET.y, z: 0 }), 4_000), 1, "a goal at 4000 ticks: the start's column only");
  assert.equal(columnsRead(sceneAt(MIDNIGHT, { dimension: "the_nether" }), 120), 0, "the Nether: no column read");
});

/** Counts every light read of the sections of chunks -1 and 0 (the sample's columns for a start at 0, 0): one per cell a layer is asked of. */
function countLightReads(harness: FakeHarness): { reads: number } {
  const counter = { reads: 0 };
  for (const [chunkX, chunkZ] of [[-1, -1], [-1, 0], [0, -1], [0, 0]] as const) {
    const column = harness.bot.world.getColumn(chunkX, chunkZ) as unknown as Record<"skyLightSections" | "blockLightSections", ({ get(index: number): number } | null)[]>;
    for (const layer of ["skyLightSections", "blockLightSections"] as const)
      for (const section of column[layer]) if (section) {
        const get = section.get.bind(section);
        section.get = (index: number) => (counter.reads += 1, get(index));
      }
  }
  return counter;
}

test("a lit cell in the start's own section stops the sample early: it reads fewer cells than a sample that finds none", () => {
  const sampled = (lit: boolean) => {
    const harness = nightWithLitCell({ x: 1, y: FEET.y, z: 1 }, lit ? 4 : 0);
    const counter = countLightReads(harness);
    createDarkStepPrice(harness.bot)(FEET, 120);
    return counter.reads;
  };
  assert.ok(sampled(true) < sampled(false), `lit ${sampled(true)} reads, none lit ${sampled(false)}`);
});

test("the cells the sample read are answered from its cache: asking the price about every one of them reads no light more", () => {
  // Nothing lit within reach, so the sample reads its whole 17 x 17 x 3 box; a cell it read is never read again.
  const harness = nightWithLitCell({ x: 9, y: FEET.y, z: 0 }, 0);
  const counter = countLightReads(harness);
  const price = priceFrom(harness, FEET, 120);
  const afterSample = counter.reads;
  assert.ok(afterSample > 0, "the sample reads light");
  for (let dx = -8; dx <= 8; dx += 1) for (let dz = -8; dz <= 8; dz += 1) for (const dy of [-1, 0, 1])
    costAt(price, { x: FEET.x + dx, y: FEET.y + dy, z: FEET.z + dz });
  assert.equal(counter.reads - afterSample, 0, "every cell of the sample box was answered from the sample's cache");
});
