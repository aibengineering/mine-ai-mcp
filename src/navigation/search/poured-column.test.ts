// Physical swimming starts, their next search, and unchanged ordinary-water routes.
import assert from "node:assert/strict";
import test from "node:test";
import { WELL_FED, observation, planningStart } from "../../test-support/navigation.js";
import { exactBlockGoal } from "../goals/index.js";
import { createMovementCatalogue } from "../movements/catalogue.js";
import { createMovementPolicy } from "../movements/policy.js";
import { MemoryWorld } from "../world/memory-world.js";
import { waterOccupancy } from "../world/water.js";
import type { BlockPosition } from "../world/world.js";
import { pouredColumn } from "./fixtures/poured-column.js";
import { IncrementalSearch } from "./search.js";

const BANK = { x: 6, y: 67, z: 0 };

/** Run today's public search API with a physical swimming start unless planning ahead. */
function route(world: MemoryWorld, start: BlockPosition, target = BANK, dive = false, physical = true) {
  const observedStart = { ...observation(start.x, start.y + 0.3, start.z), stance: "swimming" as const };
  const goal = exactBlockGoal(target).resolve(observedStart);
  if (goal.kind !== "active") throw new Error(goal.observation);
  return new IncrementalSearch({
    id: "poured-column", start: planningStart(start), goal, now: () => 0,
    ...(physical ? { observedStart } : {}),
    context: {
      world, player: WELL_FED, catalogue: createMovementCatalogue(),
      policy: createMovementPolicy({ allowPlacing: false,
        ...(dive ? { dive: { origin: { x: start.x + 0.5, y: start.y + 0.3, z: start.z + 0.5 }, airTicks: 300 } } : {}),
      }),
    },
  }).advance({ maximumExpansions: 50_000, maximumMilliseconds: 5_000 });
}

test("from the source at y67 the route leaves the poured column", () => {
  const world = pouredColumn();
  const update = route(world, { x: 0, y: 67, z: 0 });
  assert.equal(update.kind, "complete");
  if (update.kind !== "complete") return;
  const first = update.plan.steps[0]!;
  assert.equal(first.kind, "swim");
  assert.ok(first.to.y === 67 && Math.abs(first.to.x) + Math.abs(first.to.z) === 1);
  assert.ok(update.plan.steps.slice(1).some(({ to }) => {
    const block = world.blockAt(to.x, to.y, to.z);
    return waterOccupancy(world.blockAt.bind(world), to.x, to.y, to.z) !== "unavailable" ||
      (block.kind === "loaded" && block.traits.liquid === null);
  }));
  assert.ok(update.evidence.visited > 2);
});

for (const y of [66, 65]) test(`root y${y} with a dive budget leaves the column`, () => {
  assert.equal(route(pouredColumn(), { x: 0, y, z: 0 }, BANK, true).kind, "complete");
});

test("root y65 without a dive budget stays a one-node search", () => {
  const update = route(pouredColumn(), { x: 0, y: 65, z: 0 });
  assert.equal(update.kind, "no_path");
  assert.equal(update.evidence.visited, 1);
});

test("the table top plans from y67", () => {
  assert.equal(route(pouredColumn(), { x: 0, y: 67, z: 0 }, { x: 1, y: 67, z: 1 }).kind, "complete");
});

for (const y of [67, 66, 65]) test(`the workstation's east working cell plans from the column y${y}`, () => {
  assert.equal(route(pouredColumn(), { x: 0, y, z: 0 }, { x: 2, y: 66, z: 1 }, y < 67).kind, "complete");
});

test("a plan-ahead search gets no region", () => {
  assert.equal(route(pouredColumn(), { x: 0, y: 67, z: 0 }, BANK, false, false).kind, "no_path");
});

test("next action from a cell inside the region", () => {
  const world = pouredColumn();
  const first = route(world, { x: 0, y: 67, z: 0 });
  assert.equal(first.kind, "complete");
  if (first.kind !== "complete") return;
  assert.equal(route(world, first.plan.steps[0]!.to).kind, "complete");
});

/** Four-deep water between banks, with an optional roof matching swim-out.test.ts. */
function channel(source: boolean, floor = 62, surface = 66, shore = 8, roof = false): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -6; x <= shore + 3; x++)
    for (let z = -4; z <= 4; z++)
      for (let y = floor; y <= surface + 3; y++) {
        const solid = y === floor || ((x >= shore || (!source && Math.abs(z) >= 2)) && y <= surface + (source ? 0 : 1)) ||
          (roof && x >= -1 && x <= 1 && y === 62);
        world.load({ x, y, z }, solid ? { stateId: 1 } : y <= surface ? {
          stateId: source ? 2 : 3, traits: { empty: true, liquid: "water", liquidSource: source, safeToBreak: false },
        } : { stateId: 0 });
      }
  return world;
}

test("a start in a deep flowing river plans to a bank", () => {
  assert.equal(route(channel(false, 62, 66, 20), { x: 0, y: 66, z: 0 }, { x: 0, y: 68, z: 2 }).kind, "complete");
});

for (const dive of [false, true]) test(`an open still pool keeps its route with dive=${dive}`, () => {
  const update = route(channel(true), { x: 0, y: 66, z: 0 }, { x: 9, y: 67, z: 0 }, dive);
  assert.equal(update.kind, "complete");
  if (update.kind !== "complete") return;
  assert.equal(update.plan.totalCost, dive ? 124 : 82);
  assert.deepEqual(update.plan.steps.map(s => s.kind), [
    "swim", "swim", "swim", "swim", "swim", "swim", "swim", "step_up", "sprint",
  ]);
});

test("the sea floor under an overhang keeps its route", () => {
  const update = route(channel(true, 58, 66, 20, true), { x: 0, y: 59, z: 0 }, { x: 21, y: 67, z: 0 }, true);
  assert.equal(update.kind, "complete");
  if (update.kind !== "complete") return;
  assert.equal(update.plan.totalCost, 386);
  assert.deepEqual(update.plan.steps.map(s => s.kind), [...Array(26).fill("swim"), "step_up", "sprint"]);
});
