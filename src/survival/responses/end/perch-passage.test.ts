/** The prepared perch passage stays walkable after the routes that run beside it. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, exactBlockGoal, type MovementPolicy } from "../../../navigation/index.js";
import { TestEndCombat } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { PerchObservation } from "../../perception/combat/perch.js";
import { FootingRecovery } from "../footing.js";
import { perchPassageStairs, perchRouteMovements } from "./perch-passage.js";

// Notch, feet and sitting dragon pose of T25aq attempt 2 trial t00006, call 28
// (reports/2026-11-29-dragon-perch-passage-refusal-analysis.md). There the head route climbed the passage and
// bridged back over it with end_stone at (0,62,-8), (0,62,-7) and (0,62,-6); every later return was refused.
// The terrain around the passage is arranged, not recorded, so that the cut is the short way: the passage's treads
// stand over a drop, the head's side is a floor at feet 63, and the only way there without building is a long
// walkway from the passage's top. Three blocks across the cut are cheaper than that walk.
const NOTCH = new Vec3(0, 60, -6);
const FEET = new Vec3(0.49968263614143116, 60, -5.560222142222567);
const DRAGON = new Vec3(0.061304169843914735, 67.06621708459463, -0.10406110580147043);
const HEAD = new Vec3(1.329391262948747, 66.06621708459463, 6.271043216819528);
const YAW = Math.atan2(HEAD.x - DRAGON.x, HEAD.z - DRAGON.z);
/** The landing centre the passage was chosen from, four above the base of the exit fountain's pillar. */
const LANDING = new Vec3(0.5, 67, 0.5);
/** That fountain: a bedrock pillar and its four rim cells. */
const FOUNTAIN = Object.fromEntries([
  ...[0, 1, 2, 3].map(up => [`0,${63 + up},0`, "bedrock"]),
  ...["3,63,0", "-3,63,0", "0,63,3", "0,63,-3"].map(cell => [cell, "bedrock"]),
]);
/** The cut passage: notch and three stairs going away from the fountain, with the room each step needs. */
const COLUMNS = [
  { z: -6, open: [60, 61, 62] }, { z: -7, open: [61, 62, 63] },
  { z: -8, open: [62, 63, 64] }, { z: -9, open: [63, 64] },
];
const OPEN = COLUMNS.flatMap(({ z, open }) => open.map(y => new Vec3(0, y, z)));
const TREADS = COLUMNS.map(({ z }, step) => new Vec3(0, NOTCH.y + step - 1, z));
const TOP = new Vec3(0, 63, -9);
const key = ({ x, y, z }: Vec3) => `${x},${y},${z}`;
const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const floor = (xs: number[], zs: number[], block: string) =>
  Object.fromEntries(xs.flatMap(x => zs.map(z => [`${x},62,${z}`, block] as const)));
const CELLS = {
  // The head's side, joined to the notch's end of the cut by a ledge level with the passage's top.
  ...floor(span(-2, 2), span(-2, 8), "end_stone"),
  ...floor([0], span(-5, -3), "bedrock"),
  // The walkway: outward from the passage's top, then round to the head's side.
  ...floor([0], span(-18, -10), "end_stone"),
  ...floor(span(1, 6), [-18], "end_stone"),
  ...floor([6], span(-17, -2), "end_stone"),
  ...floor(span(3, 5), [-2], "end_stone"),
  ...FOUNTAIN,
  ...Object.fromEntries(TREADS.map(cell => [key(cell), "end_stone"])),
};

function passageScene(rate: number) {
  const harness = createFakeBot({
    dimension: "the_end", clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    position: FEET.clone(), simulatePhysics: true, groundY: 50, cells: CELLS,
    slots: { 36: { name: "diamond_sword" } }, carried: { end_stone: 64, diamond_pickaxe: 1 },
    entities: { 42: { name: "ender_dragon", position: DRAGON.clone(), yaw: YAW, metadata: { 9: 97, 16: 6 } } },
  });
  const timers = harness.clock.install();
  const runtime = createNavigationRuntime(harness.bot);
  const footing = new FootingRecovery(harness.bot, runtime.world);
  return { ...harness, runtime, footing,
    async [Symbol.asyncDispose]() { footing[Symbol.dispose](); await runtime[Symbol.asyncDispose](); timers[Symbol.dispose](); } };
}
type Scene = ReturnType<typeof passageScene>;

const solid = (scene: Scene, cell: Vec3) => scene.bot.blockAt(cell)!.boundingBox === "block";

/** One head approach of the real perch window, ended as soon as the head route has settled. */
async function approachHeadOnce(scene: Scene) {
  const caller = new AbortController(), settled = new Error("head route observed");
  const results: unknown[] = [];
  const end = new TestEndCombat(scene.bot, scene.runtime, scene.footing, facts => {
    const record = facts as { reason?: string; details?: unknown };
    if (record.reason !== "head_route_result") return;
    results.push(record.details);
    caller.abort(settled);
  });
  using observation = new PerchObservation(scene.bot, 42);
  observation.preparationTarget = NOTCH.clone();
  observation.passage = perchPassageStairs(NOTCH, LANDING);
  observation.preparedPosition = FEET.clone();
  await scene.clock.settle(end.perch(42, caller.signal, observation), 60_000)
    .catch(error => { if (error !== settled) throw error; });
  return results;
}

/** The return the perch window runs in flight: walking only, nothing dug or placed. */
function walkTo(scene: Scene, cell: Vec3) {
  return scene.clock.settle(scene.runtime.navigate({ goal: exactBlockGoal(cell), signal: new AbortController().signal,
    movements: { ...createMovements(scene.bot, { allowParkour: false, allowSprinting: false, allowDigging: false }),
      allowPlacing: false, scaffold: null } }), 60_000);
}

/** Placement answers of the route policy for a notch on each side of the fountain; `out` is the step away from it. */
const SIDES = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] } as const;
for (const [side, [dx, dz]] of Object.entries(SIDES)) test(`a perch route may not place in the ${side} passage's room`, async () => {
  await using scene = passageScene(20);
  const notch = new Vec3(6 * dx, 60, 6 * dz);
  const at = (step: number, up: number, aside = 0) => notch.offset(dx * step + dz * aside, up, dz * step + dx * aside);
  const base = createMovements(scene.bot);
  const decide = (policy: MovementPolicy, cell: Vec3) => policy.decidePlace(cell.x, cell.y, cell.z, scene.runtime.world).kind;
  const stairs = perchPassageStairs(notch, LANDING);
  const route = (passage: Vec3[] | null, over = base) =>
    perchRouteMovements(scene.bot, over, { passage, scaffoldNames: ["end_stone"], scaffolding: true });
  const room = [...[0, 1, 2].flatMap(step => [at(step, step), at(step, step + 1), at(step, step + 2)]), at(3, 3), at(3, 4)];
  assert.deepEqual(room.map(cell => decide(route(stairs), cell)), room.map(() => "prohibited"));
  // One cell past each edge of the room stays buildable: every tread (so a route can repair one), above each
  // column, one beside each stair, beyond the top and on the fountain's side of the notch.
  const outside = [...[0, 1, 2, 3].flatMap(step => [at(step, step - 1), at(step, step, 1), at(step, step, -1)]),
    ...[0, 1, 2].map(step => at(step, step + 3)), at(3, 5), at(4, 4), at(-1, 0)];
  assert.deepEqual(outside.map(cell => decide(route(stairs), cell)), outside.map(() => "allowed"));
});

test("a perch route keeps the base placement answers outside a prepared passage", async () => {
  await using scene = passageScene(20);
  const base = createMovements(scene.bot);
  const route = (passage: Vec3[] | null, over = base) =>
    perchRouteMovements(scene.bot, over, { passage, scaffoldNames: ["end_stone"], scaffolding: true });
  assert.equal(route(null).decidePlace(NOTCH.x, NOTCH.y, NOTCH.z, scene.runtime.world).kind, "allowed", "nothing prepared, nothing kept");
  const refusing = { ...base, decidePlace: () => ({ kind: "prohibited" as const, reason: "a protected region" }) };
  assert.deepEqual(route(perchPassageStairs(NOTCH, LANDING), refusing).decidePlace(4, 64, -10, scene.runtime.world),
    { kind: "prohibited", reason: "a protected region" }, "the route's own refusals stand");
});

for (const rate of [20, 10]) test(`a head approach leaves the prepared passage walkable for the return at ${rate} tps`, async () => {
  await using scene = passageScene(rate);
  assert.deepEqual(OPEN.filter(cell => solid(scene, cell)), [], "the arranged passage starts open");
  const routes = await approachHeadOnce(scene);
  assert.deepEqual(routes.map(route => (route as { result: string }).result), ["arrived"], "the real head route reached its stance");
  assert.ok(scene.bot.entity.position.distanceTo(HEAD) < FEET.distanceTo(HEAD) / 2, "the approach left the notch for the head");
  // The next action from the state the approach leaves: the in-flight return, to the notch, its top and back.
  for (const destination of [NOTCH, TOP, NOTCH]) {
    const walked = await walkTo(scene, destination);
    assert.equal(walked.status, "completed", walked.status === "completed" ? "" : walked.reason);
  }
  assert.deepEqual(OPEN.filter(cell => solid(scene, cell)).map(String), [], "no block was put into the passage");
  assert.deepEqual(TREADS.filter(cell => !solid(scene, cell)).map(String), [], "no tread was dug away");
});
