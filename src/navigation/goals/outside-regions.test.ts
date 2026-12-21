import assert from "node:assert/strict";
import test from "node:test";
import { flatWorld, observation } from "../../test-support/navigation.js";
import type { ProtectedRegion } from "../../world/protected-regions.js";
import { outsideRegionsGoal } from "./outside-regions.js";

const world = flatWorld();

/** Someone's 3×3×3 room, x and z 0 to 2, y 64 to 66, held by Tom. */
const room: ProtectedRegion = {
  regionId: 4, dimension: "overworld", min: { x: 0, y: 64, z: 0 }, max: { x: 2, y: 66, z: 2 },
  owner: "Someone", label: "Tom's house", heldBy: "Tom", peer: true,
};

function resolved(regions: readonly ProtectedRegion[] = [room]) {
  const goal = outsideRegionsGoal(regions, "overworld").resolve(observation(1, 64, 1));
  if (goal.kind !== "active") throw new Error(goal.observation);
  return goal;
}

const node = (x: number, y: number, z: number) => ({ feet: { x, y, z }, remainingScaffolds: 0, overlayId: "" });

test("outside regions: the end is where neither the feet nor the head cell lies in any of the regions", () => {
  const goal = resolved();
  assert.equal(goal.isSatisfied(node(1, 64, 1), world), false, "inside the room");
  assert.equal(goal.isSatisfied(node(3, 64, 1), world), true, "one block out past the wall");
  assert.equal(goal.isSatisfied(node(1, 62, 1), world), true, "feet two below, head one below the floor");
  assert.equal(goal.isSatisfied(node(1, 63, 1), world), false, "feet below the floor, head inside");
  assert.equal(goal.isSatisfied(node(1, 66, 1), world), false, "feet on the top layer, head above it");
});

test("outside regions: a cell in another dimension's region is outside", () => {
  const goal = outsideRegionsGoal([room], "the_nether").resolve(observation(1, 64, 1));
  assert.ok(goal.kind === "active");
  assert.equal(goal.isSatisfied(node(1, 64, 1), world), true);
});

test("outside regions: the heuristic counts the blocks to the nearest face plus one, 0 outside", () => {
  const goal = resolved();
  assert.equal(goal.heuristic(node(3, 64, 1)), 0, "outside");
  assert.equal(goal.heuristic(node(1, 65, 1)), 2, "the centre of the 3-wide box");
  assert.equal(goal.heuristic(node(0, 65, 1)), 1, "at the edge");
  assert.equal(goal.heuristic(node(1, 63, 1)), 1, "head inside the floor layer: one step down leaves it");
});

test("outside regions: of two regions holding the node the heuristic takes the nearer exit", () => {
  const wide: ProtectedRegion = { ...room, regionId: 9, min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 70, z: 10 } };
  assert.equal(resolved([room, wide]).heuristic(node(1, 65, 1)), 2);
});
