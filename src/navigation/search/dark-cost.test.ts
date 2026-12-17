/**
 * The dark price of a walk (plan 2026-12-11-l5-death-trips-a2 Task 2, owner 2026-12-12: "if light is 0 then the path is costlier, like twice").
 * Navigation-layer cases: the price a search is given, what the catalogue charges for it, the route it bends, and the goal weight chosen once
 * at the start. The light reading itself is `mineflayer/dark-step-price.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WELL_FED, flatWorld, observation, planningStart } from "../../test-support/navigation.js";
import { HORIZONTAL_TICKS_PER_BLOCK, exactBlockGoal } from "../goals/index.js";
import { type GeneratedMovement, createMovementCatalogue } from "../movements/catalogue.js";
import { createMovementPolicy } from "../movements/policy.js";
import type { DarkStepPrice } from "../step-field.js";
import { IncrementalSearch, type SearchUpdate } from "./search.js";
import { MemoryWorld } from "../world/memory-world.js";
import type { BlockPosition } from "../world/world.js";

const FEET = { x: -4, y: 63, z: 0 };
const GOAL = { x: 4, y: 63, z: 0 };

/** A dark price over the cells `isDark` names: the owner's factor 2 as the plan states it (one more ordinary sprinted block). */
function darkOver(isDark: (x: number, z: number) => boolean, heuristicScale = 1, progressScale = heuristicScale): DarkStepPrice {
  return {
    costAt: (x, _y, z) => (isDark(x, z) ? HORIZONTAL_TICKS_PER_BLOCK : 0),
    fingerprint: `test:${heuristicScale}:${progressScale}`,
    heuristicScale,
    progressScale,
  };
}

function searchWith(darkPrice: DarkStepPrice | null, goal = GOAL, start = FEET, expansions?: { limitAt: number }, world: MemoryWorld = flatWorld()) {
  const resolved = exactBlockGoal(goal).resolve(observation(start.x, start.y, start.z));
  if (resolved.kind !== "active") throw new Error(resolved.observation);
  let spent = 0;
  const catalogue = createMovementCatalogue();
  return new IncrementalSearch({
    id: "dark-cost",
    start: planningStart(start),
    goal: resolved,
    ...(expansions ? { limits: { failureTimeoutMs: expansions.limitAt - 1 } } : {}),
    now: expansions ? () => spent : () => 0,
    context: {
      world,
      policy: createMovementPolicy(),
      player: WELL_FED,
      catalogue: expansions
        ? { generate: (state, context, digContext, routeFeet) => { spent += 1; return catalogue.generate(state, context, digContext, routeFeet); } }
        : catalogue,
      ...(darkPrice ? { darkPrice } : {}),
    },
  });
}

function routeOf(update: SearchUpdate): readonly BlockPosition[] {
  assert.ok(update.kind === "complete" || update.kind === "segment_ready", `the search ended ${update.kind}`);
  if (update.kind !== "complete" && update.kind !== "segment_ready") return [];
  return update.plan.steps.map((step) => step.to);
}

const BUDGET = { maximumExpansions: 5_000, maximumMilliseconds: Infinity } as const;

/** A goal far off the loaded ground: the search ends on its failure limit (60 ticks of `limitAt`) with a segment toward it. */
const FAR = { x: 400, y: 63, z: 0 };

/** The blocks east of the start that the partial segment toward `FAR` reaches under `darkPrice`. */
function segmentOf(darkPrice: DarkStepPrice | null): number {
  const update = searchWith(darkPrice, FAR, FEET, { limitAt: 60 }).advance({ maximumExpansions: 1_000, maximumMilliseconds: Infinity });
  assert.equal(update.kind, "segment_ready", `the search ended ${update.kind}`);
  return update.kind === "segment_ready" ? update.plan.end.x - FEET.x : -1;
}

function generateInto(darkPrice: DarkStepPrice | null): GeneratedMovement[] {
  return createMovementCatalogue()
    .generate(
      planningStart({ x: 0, y: 63, z: 0 }),
      { world: flatWorld(), policy: createMovementPolicy(), player: WELL_FED, ...(darkPrice ? { darkPrice } : {}) },
      { submergedAtEyes: false, onGround: true, aquaAffinity: false, effects: {} },
    )
    .toArray();
}

const into = (x: number, z: number) => (movement: GeneratedMovement) => movement.step.to.x === x && movement.step.to.z === z && movement.step.to.y === 63;

test("a step into a dark cell costs one ordinary sprinted block more, in the cost and in the hazard", () => {
  const plain = generateInto(null).find(into(1, 0));
  const priced = generateInto(darkOver((x, z) => x === 1 && z === 0)).find(into(1, 0));
  assert.ok(plain && priced);
  assert.equal(priced.cost, plain.cost + HORIZONTAL_TICKS_PER_BLOCK, "the old code charged the step alone");
  assert.equal(priced.step.cost.hazardPenalty, plain.step.cost.hazardPenalty + HORIZONTAL_TICKS_PER_BLOCK);
  const elsewhere = generateInto(darkOver((x, z) => x === 1 && z === 0)).find(into(0, 1));
  assert.equal(elsewhere?.cost, generateInto(null).find(into(0, 1))?.cost, "a lit neighbour costs what it did");
});

test("the way over lit ground wins while it costs less than the dark way doubled", () => {
  // A dark band three cells wide across the line, two cells of lit ground either side of it: seven dark cells straight on,
  // four more cells of walking round. Cost: 7 x 4 extra ticks against about 4 x 4.
  const dark = darkOver((x, z) => x >= -3 && x <= 3 && z >= -1 && z <= 1);
  const way = routeOf(searchWith(dark).advance(BUDGET));
  assert.deepEqual(way.at(-1), GOAL, "the route still arrives");
  assert.equal(way.filter((cell) => cell.x >= -3 && cell.x <= 3 && Math.abs(cell.z) <= 1).length, 0, `the route crossed the dark band: ${JSON.stringify(way)}`);
  const unpriced = routeOf(searchWith(null).advance(BUDGET));
  assert.ok(unpriced.some((cell) => cell.z === 0 && cell.x === 0), "with no price the straight way is taken: the test sees the price bend it");
});

test("the dark way is still taken when the lit way costs more than the dark one doubled (a price, not a ban)", () => {
  // Dark on every row of the world but the last: the lit lane is five rows away on both sides of a 9-cell run.
  const dark = darkOver((x, z) => x >= -3 && x <= 3 && z >= -4 && z <= 4);
  const way = routeOf(searchWith(dark).advance(BUDGET));
  assert.deepEqual(way.at(-1), GOAL);
  assert.ok(way.some((cell) => cell.x === 0 && Math.abs(cell.z) <= 4), `the route did not cross the dark band: ${JSON.stringify(way)}`);
});

test("a search whose start is dark, with the goal estimate scaled by 2, visits about as many nodes as an unpriced one; at 1 it spreads", () => {
  // Open ground, every cell dark: each step costs 8 against the estimate's 4 a block (`goals/index.ts`), so unscaled the estimate under-promises by half.
  const goal = { x: 4, y: 63, z: 4 };
  const start = { x: -4, y: 63, z: -4 };
  const everywhere = (heuristicScale: number) => darkOver(() => true, heuristicScale);
  const visited = (price: DarkStepPrice | null) => {
    const update = searchWith(price, goal, start).advance(BUDGET);
    routeOf(update);
    return update.kind === "complete" ? update.evidence.visited : -1;
  };
  const baseline = visited(null);
  const scaled = visited(everywhere(2));
  const unscaled = visited(everywhere(1));
  assert.ok(unscaled > baseline * 2, `unscaled ${unscaled} nodes against ${baseline} unpriced: the spread the scale exists to remove`);
  assert.ok(scaled <= baseline * 1.25, `scaled ${scaled} nodes against ${baseline} unpriced`);
});

test("a partial route over dark ground is no shorter than over lit ground (every coefficient of the family still reaches)", () => {
  // The goal is far off the loaded ground, so the search ends on its failure limit with a segment toward it. Strict coefficients (1.5, 2) charge a
  // step's cost nearly whole: at 8 ticks a dark block against a 4-tick estimate gain they pick nothing unless the estimate is scaled with the cost.
  const lit = segmentOf(null);
  const dark = segmentOf(darkOver(() => true, 2));
  assert.ok(lit >= 5, `the lit segment is a real one: ${lit} blocks`);
  assert.ok(dark >= lit, `dark segment ${dark} blocks against ${lit} lit`);
  const unscaled = segmentOf(darkOver(() => true, 1));
  assert.ok(unscaled < lit, `without the scale the dark segment is shorter (${unscaled} against ${lit}): the case the scale answers`);
});

// Plan 2026-12-11-l5-death-trips-a3 Task 2c: the heuristic scale orders the open set, the progress scale chooses the partial route. Already green
// on the search as it stood: these pin what the search does with the two scales.
test("a partial route over dark ground at heuristic 1.5 and progress 2 is as long as at scale 2 and as the unpriced one (9, 9, 9 blocks at 60 expansions)", () => {
  const merged = segmentOf(darkOver(() => true, 2));
  assert.equal(segmentOf(darkOver(() => true, 1.5, 2)), merged, "the careful scale on the open set, the merged progress: the same segment");
  assert.equal(segmentOf(null), merged, "the unpriced search's segment");
  assert.equal(merged, 9, "counted: nine blocks");
});

test("a partial route at heuristic 1.5 with progress 1.5 is the strict-progress one (8 blocks, counted): the progress is what the rule keeps at 2", () => {
  assert.equal(segmentOf(darkOver(() => true, 1.5, 1.5)), 8);
});

/** Open ground x and z from `xMin` to `xMax` and `zMin` to `zMax`, the flat world's layers (the lane geometry needs more room than `flatWorld`'s 11 by 11). */
function wideWorld(xMin: number, xMax: number, zMin: number, zMax: number): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = xMin; x <= xMax; x += 1)
    for (let z = zMin; z <= zMax; z += 1) {
      world.load({ x, y: 62, z }, { stateId: 1 });
      for (const y of [63, 64, 65]) world.load({ x, y, z }, { stateId: 0 });
    }
  return world;
}

const crossesBand = (way: readonly BlockPosition[], xMin: number, xMax: number, zMax: number) =>
  way.filter((cell) => cell.x >= xMin && cell.x <= xMax && Math.abs(cell.z) <= zMax).length;

test("a dark band 40 blocks long and 2 wide with lit ground beside it: heuristic 1.5 and heuristic 2 both take the lit ground, not the band (plan case (a) as written, a lit lane 40 by 6 at 260 against the band's 320, does not split the scales: the lane is cheaper at both)", () => {
  // Plan 2026-12-11-l5-death-trips-a3 Task 2c case (a), run in the geometry the plan names: the band is 40 dark blocks at 8 ticks (320) and the lit
  // ground lies 1 cell beyond its edge (z 3 and -3). Measured: heuristic 2 takes the lit ground too, so the scale does not change this route.
  const world = wideWorld(-6, 46, -10, 10);
  const dark = darkOver((x, z) => x >= -4 && x <= 40 && Math.abs(z) <= 2);
  const goal = { x: 40, y: 63, z: 0 };
  const careful = routeOf(searchWith(darkOver((x, z) => x >= -4 && x <= 40 && Math.abs(z) <= 2, 1.5, 2), goal, FEET, undefined, world).advance(BUDGET));
  const merged = routeOf(searchWith(dark, goal, FEET, undefined, world).advance(BUDGET));
  assert.deepEqual(careful.at(-1), goal, "the careful route arrives");
  assert.deepEqual(merged.at(-1), goal, "the merged route arrives");
  // The goal and its approach lie in the band, so each route keeps a few dark cells at its end (4 at most, measured).
  assert.ok(crossesBand(careful, -3, 39, 2) <= 4, `heuristic 1.5 keeps off the band: ${JSON.stringify(careful)}`);
  assert.ok(crossesBand(merged, -3, 39, 2) <= 4, `heuristic 2 keeps off the band: ${JSON.stringify(merged)}`);
});

test("a dark band 40 blocks long, a lit lane 3 times the length round it: the dark way is still taken at heuristic 1.5 (a price, not a ban)", () => {
  // Plan 2026-12-11-l5-death-trips-a3 Task 2c case (b). The band spans z -40..40, so the lit way round it is about 122 blocks (488 ticks) against
  // the band's 40 dark blocks (320): the dark way is cheaper, and the careful scale must not forbid it.
  const world = wideWorld(-6, 46, -45, 45);
  const goal = { x: 40, y: 63, z: 0 };
  const band = (x: number, z: number) => x >= -4 && x <= 40 && Math.abs(z) <= 40;
  const way = routeOf(searchWith(darkOver(band, 1.5, 2), goal, FEET, undefined, world).advance(BUDGET));
  assert.deepEqual(way.at(-1), goal, "the route arrives");
  assert.ok(crossesBand(way, -3, 39, 0) > 0 && way.some((cell) => cell.z === 0), `the route took the band: ${JSON.stringify(way)}`);
});

