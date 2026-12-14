// Regression cases for choosing an opening around an alcove wall.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { MemoryWorld } from "../../../navigation/world/memory-world.js";
import { clearPlannedRay, positionWorld, standingCell } from "./geometry.js";
import { exposedBodyFrom, nearestBodyPoint } from "../../../world/entity-geometry.js";
import { MELEE_RANGE } from "../../weapons/equipment.js";
import { findRoofPosition, roofEngagementAvailable, roofLurePath } from "./planner.js";
function alcove(dx = 0, dz = 0, mirror = 1): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++)
    for (let y = -61; y <= -54; y++) world.load({ x: dx + mirror * x, y, z: dz + mirror * z }, { stateId: y === -61 ? 1 : 0 });
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
    if (x >= 0 && z === 0) world.load({ x: dx + mirror * x, y: -58, z: dz + mirror * z }, { stateId: 1 });
    else for (let y = -60; y <= -59; y++) world.load({ x: dx + mirror * x, y, z: dz + mirror * z }, { stateId: 1 });
  }
  return world;
}
for (const [x, z] of [[0.3288763841, -1.3000111648], [0.4561908842, -1.3465095645],
  [0.5109689844, -1.4938632313], [0.2241168950, -1.5304094753]] as const) {
  test(`the alcove admits a reachable melee opening at ${x},${z}`, () => {
    const target = { id: 1, position: new Vec3(x, -60, z), width: 0.6, height: 2.9, attack: "melee" as const };
    const world = alcove();
    const home = new Vec3(0, -60, 0);
    const opening = (at: Vec3) => {
      const eye = at.offset(0.5, 1.62, 0.5);
      return nearestBodyPoint(eye, target).distanceTo(eye) <= MELEE_RANGE && exposedBodyFrom(positionWorld(world), eye, target);
    };
    assert.equal(opening(home), false);
    assert.equal(roofEngagementAvailable(world, home, target, 1.62), true);
    const path = roofLurePath(world, home, target.position, [], opening);
    assert.ok(path.length > 1 && path.length <= 5 && path.some(opening));
    assert.equal(opening(home.offset(1, 0, 0)), false);
    if (x === 0.3288763841) assert.ok(path.at(-1)!.offset(0.5, 0, 0.5).distanceTo(target.position) > home.offset(1.5, 0, 0.5).distanceTo(target.position));
    assert.ok(path[0]!.equals(home) && path.every(at => standingCell(world, at)));
    assert.ok(path.slice(1).every((at, i) => at.distanceTo(path[i]!) === 1));
    assert.ok(path.at(-1)!.offset(0.5, 0, 0.5).distanceTo(target.position) > home.offset(0.5, 0, 0.5).distanceTo(target.position));
  });
}
test("a surveyed gaze opening admits the existing roof", () => {
  const world = alcove();
  const home = new Vec3(0, -60, 0);
  const target = new Vec3(0.3288763841, -60, -1.3000111648);
  const targetEye = target.offset(0, 2.55, 0);
  const sees = (at: Vec3) => clearPlannedRay(world, [], at.offset(0.5, 1.62, 0.5), targetEye);
  assert.equal(sees(home), false);
  assert.ok(findRoofPosition(world, home, target, 0, () => false,
    { kind: "provoke", targetEye, eyeHeight: 1.62 }, [home]).plan);
  assert.ok(roofLurePath(world, home, target, [], sees).some(sees), "the lure itself selects the visible endpoint");
});
test("a translated, reflected alcove admits the same melee opening", () => {
  const world = alcove(20, 30, -1);
  const target = { id: 1, position: new Vec3(20.6711236159, -60, 32.3000111648),
    width: 0.6, height: 2.9, attack: "melee" as const };
  assert.equal(roofEngagementAvailable(world, new Vec3(20, -60, 30), target, 1.62), true);
});
test("a distant quarry retains the distance-ranked fallback", () => {
  const world = alcove();
  const home = new Vec3(0, -60, 0);
  const path = roofLurePath(world, home, new Vec3(20, -60, 0.5), [], () => false);
  assert.deepEqual(path.map(at => at.x), [0, 1, 2, 3, 4]);
  assert.deepEqual(roofLurePath(world, home, new Vec3(20, -60, 0.5)), path);
});
test("the opening search stops at four edges and never selects the origin alone", () => {
  const world = alcove();
  const home = new Vec3(0, -60, 0);
  const target = new Vec3(-10, -60, 0);
  assert.deepEqual(roofLurePath(world, home, target, [], at => at.x === 4).map(at => at.x), [0, 1, 2, 3, 4]);
  assert.equal(roofLurePath(world, home, target, [], at => at.x === 5).length, 0);
  assert.equal(roofLurePath(world, home, target, [], at => at.equals(home)).length, 0);
});
for (const obstruction of ["sealed", "support", "placement"] as const) test(`a ${obstruction} doorway cannot form a lure`, () => {
  const home = new Vec3(0, -60, 0);
  const target = new Vec3(20, -60, 0.5);
    const world = alcove();
    if (obstruction === "sealed") world.load(new Vec3(1, -60, 0), { stateId: 1 });
    if (obstruction === "support") world.load(new Vec3(1, -61, 0), { stateId: 0 });
    const placements = obstruction === "placement" ? [new Vec3(1, -59, 0)] : [];
    assert.deepEqual(roofLurePath(world, home, target, placements, at => at.x === 2), [], obstruction);
});
test("a sealed gaze cannot admit the existing roof with no supplies", () => {
  const world = alcove();
  world.load(new Vec3(1, -60, 0), { stateId: 1 });
  const home = new Vec3(0, -60, 0);
  const target = new Vec3(0.3288763841, -60, -1.3000111648);
  assert.equal(findRoofPosition(world, home, target, 0, () => false,
    { kind: "provoke", targetEye: target.offset(0, 2.55, 0), eyeHeight: 1.62 }, [home]).plan, null);
});
for (const missingY of [-60, -59]) test(`an unloaded doorway at ${missingY} prevents surveying`, () => {
    const world = new MemoryWorld();
    for (let x = 0; x <= 2; x++) for (let y = -61; y <= -59; y++) {
      if (x === 1 && y === missingY) continue;
      world.load({ x, y, z: 0 }, { stateId: y === -61 ? 1 : 0 });
    }
    assert.deepEqual(roofLurePath(world, new Vec3(0, -60, 0), new Vec3(8, -60, 0), [], at => at.x === 2), []);
});
test("an already visible target admits the roof without an origin-only lure", () => {
  const world = alcove();
  const home = new Vec3(0, -60, 0);
  const target = new Vec3(5.5, -60, 0.5);
  const targetEye = target.offset(0, 1.62, 0);
  const plan = findRoofPosition(world, home, target, 0, () => false,
    { kind: "provoke", targetEye, eyeHeight: 1.62 }, [home]).plan;
  assert.ok(plan && plan.cell.equals(home));
  assert.deepEqual(plan.placements, []);
  assert.notDeepEqual(roofLurePath(world, home, target, [], at => at.equals(home)), [home]);
  assert.equal(roofEngagementAvailable(world, home, { id: 1, position: new Vec3(2.5, -60, 0.5), width: 0.6, height: 2.9, attack: "melee" }, 1.62), true);
});
