/**
 * The ten navigation scenes of plans 2026-12-11-l5-death-trips-a2 Task 0 and a3 Task 2c, checked without a server: their params read in a
 * lane, the call each leg sends on the old and the new `navigate` contract, the walk witness, and an offline model of each
 * dark-cost scene's light and route costs (the scene must prefer the tunnel before the price and the open way after it).
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { navigateInputSchema } from "../../../src/actions/navigate/contract.ts";
import { HORIZONTAL_TICKS_PER_BLOCK, nearXzGoal } from "../../../src/navigation/goals/index.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { observation, planningStart } from "../../../src/test-support/navigation.ts";
import { ZERO_ARENA, arenaActionInput, arenaFrame } from "../arena/frame.ts";
import { FRESH_SERVER_GAMERULES } from "../arena/gamerule-defaults.ts";
import { settingsOf } from "../arena/settings.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioContext } from "../scenario.ts";
import { OPEN_FLOOR_SUPPORTED, type Point, callInput, countDarkCells, navSceneParams, stateProblem, wayTouched, type NavScene } from "./nav-scene.ts";
import { buildSceneModel, lightOf, routeCosts, solidAt } from "./nav-scene-model.ts";
import { protectScene, runLeg } from "./nav-scene-run.ts";

const MINECRAFT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCENES = {
  "open-floor-day": "day", "open-floor-night": "night", "cave-only-way-kept": "day",
  "dark-cost-day": "day", "dark-cost-night": "night", "dark-cost-hunt": "day", "dark-cost-torch-placed": "night", "dark-cost-dark-start": "night",
  "walk-up-from-cave-shallow": "day", "walk-up-from-cave-deep": "day",
  "house-floor-day": "day", "house-floor-closed-day": "day", "house-chest-day": "day",
} as const;
/** A lane's offset and an x offset no lane has: a driver that forgets or doubles either axis is seen. */
const SIDEWAYS = arenaFrame({ x: 64, z: 1536 });
const file = (name: string) => path.join(MINECRAFT_DIR, `scenarios/navigation/${name}.yaml`);

async function sceneOf(name: string, arena = arenaFrame(ZERO_ARENA)) {
  const scenario = await loadScenario(file(name));
  return { scenario, params: navSceneParams({ scenario, arena }) };
}

test("a walk sends open_floor only to a navigate contract that has the field", () => {
  const leg = { call: { action: "navigate", input: { x: 10, z: 0, near_y: -60, range: 0, dig: false, scaffold: false } }, openFloor: true };
  const sent = callInput(leg);
  assert.equal(OPEN_FLOOR_SUPPORTED, "open_floor" in navigateInputSchema.shape);
  assert.equal("open_floor" in sent, OPEN_FLOOR_SUPPORTED);
  assert.doesNotThrow(() => navigateInputSchema.parse(sent), "the call must parse on the contract of the code under test");
  assert.equal("open_floor" in callInput(leg, false), false, "an old contract: the same call without the field");
  assert.equal(callInput(leg, true).open_floor, true);
  assert.equal("open_floor" in callInput({ ...leg, openFloor: false }, true), false, "a leg that does not ask for it never sends it");
  assert.equal("open_floor" in callInput({ call: { action: "collect_mob_drop", input: { mob_name: "cow", drop_name: "beef" } }, openFloor: true }, true), false, "only navigate has the field");
});

test("the walk witness names each way a sample stood in, edges included", () => {
  const ways = { tunnel: [{ min: [20, -60, -1], max: [60, -59, 1] }], open: [{ min: [20, -60, 12], max: [60, -60, 40] }, { min: [20, -60, -40], max: [60, -60, -12] }] } as const;
  assert.deepEqual(wayTouched([[19.9, -60, 0]], ways), [], "just before the box");
  assert.deepEqual(wayTouched([[20, -60, 0]], ways), ["tunnel"], "the box's low x edge counts");
  assert.deepEqual(wayTouched([[60.99, -60, 1.99]], ways), ["tunnel"], "the cell of the high edge counts up to its far face");
  assert.deepEqual(wayTouched([[61, -60, 0]], ways), [], "the next cell does not");
  assert.deepEqual(wayTouched([[30, -60, -12.5], [31, -60, 13]], ways), ["open"], "two boxes of one way name it once");
  assert.deepEqual(wayTouched([[30, -60, 0], [30, -60, 13]], ways), ["open", "tunnel"], "a mixed walk names both, sorted");
});

for (const [name, hour] of Object.entries(SCENES)) {
  test(`${name}: params read in a lane are the zero run's moved by the offset, and the hour matches the world's time`, async () => {
    const zero = await sceneOf(name), lane = await sceneOf(name, SIDEWAYS);
    assert.equal(zero.params.hour, hour);
    const move = (p: readonly number[]) => SIDEWAYS.world(p as [number, number, number]);
    assert.deepEqual(lane.params.start, move(zero.params.start));
    assert.deepEqual(lane.params.air, zero.params.air.map(move));
    assert.deepEqual(lane.params.solid, zero.params.solid.map(move));
    assert.deepEqual(lane.params.light.map(({ at }) => at), zero.params.light.map(({ at }) => move(at)));
    assert.deepEqual(lane.params.legs.map((leg) => leg.call.input), zero.params.legs.map((leg) => arenaActionInput(leg.call.input, SIDEWAYS)));
    assert.deepEqual(lane.params.legs.map((leg) => leg.place.map(({ at }) => at)), zero.params.legs.map((leg) => leg.place.map(({ at }) => move(at))));
    assert.deepEqual(lane.params.legs.map((leg) => leg.fills.map(({ from, to }) => [from, to])), zero.params.legs.map((leg) => leg.fills.map(({ from, to }) => [move(from), move(to)])));
    assert.deepEqual(lane.params.legs.map((leg) => leg.staleLight.map(({ at }) => at)), zero.params.legs.map((leg) => leg.staleLight.map(({ at }) => move(at))));
    assert.deepEqual(lane.params.legs.map((leg) => leg.expect.endWithin?.at), zero.params.legs.map((leg) => leg.expect.endWithin && move(leg.expect.endWithin.at)));
    assert.deepEqual(lane.params.entities.map(({ at }) => at), zero.params.entities.map(({ at }) => move(at)));
    assert.deepEqual(lane.params.darkRun && [lane.params.darkRun.from, lane.params.darkRun.to], zero.params.darkRun && [move(zero.params.darkRun.from), move(zero.params.darkRun.to)]);
    assert.deepEqual(Object.values(lane.params.ways).flat().map(({ min, max }) => [min, max]), Object.values(zero.params.ways).flat().map(({ min, max }) => [move(min), move(max)]));
    assert.deepEqual(lane.params.states.map(({ at }) => at), zero.params.states.map(({ at }) => move(at)));
    assert.deepEqual(lane.params.protect && [lane.params.protect.corner_a, lane.params.protect.corner_b].map(({ x, y, z }) => [x, y, z]),
      zero.params.protect && [zero.params.protect.corner_a, zero.params.protect.corner_b].map(({ x, y, z }) => move([x, y, z])));
    const { settings } = settingsOf(zero.scenario, FRESH_SERVER_GAMERULES);
    assert.equal(settings.time, hour === "night" ? "midnight" : "noon", "the YAML's time is the params' hour");
    const { pos } = zero.scenario.players[0]!;
    assert.ok(Array.isArray(pos), "the Actor's position is a point");
    assert.deepEqual(pos.map(Math.floor), zero.params.start, "the Actor starts in the cell the driver expects");
  });

  test(`${name}: every cell the driver expects empty is not a model block and every solid one is`, async () => {
    const { scenario, params } = await sceneOf(name);
    const model = buildSceneModel(scenario, params);
    for (const cell of params.air) assert.equal(solidAt(model, cell), false, `air ${cell}`);
    for (const cell of params.solid) assert.equal(solidAt(model, cell), true, `solid ${cell}`);
    assert.equal(solidAt(model, params.start), false, "the Actor's feet cell is free");
  });
}

test("every light the scene expects is the light the game's rules give (sky and torch light fall by one a cell)", async () => {
  for (const name of Object.keys(SCENES)) {
    const { scenario, params } = await sceneOf(name);
    const model = buildSceneModel(scenario, params);
    for (const rule of params.light) {
      const light = lightOf(model, rule.at);
      if (rule.sky !== undefined) assert.equal(light.sky, rule.sky, `${name} sky at ${rule.at}`);
      if (rule.block !== undefined) assert.equal(light.block, rule.block, `${name} block at ${rule.at}`);
      if (rule.blockMin !== undefined) assert.ok(light.block >= rule.blockMin, `${name} block ${light.block} < ${rule.blockMin} at ${rule.at}`);
    }
    if (params.darkRun) {
      const dark = countDarkCells(params.darkRun, (cell) => lightOf(model, cell));
      assert.ok(dark >= params.darkRun.atLeast, `${name}: ${dark} dark cells on the line, ${params.darkRun.atLeast} wanted`);
    }
  }
});

const WAY_SCENES: readonly [string, NavScene["hour"]][] = [["dark-cost-day", "day"], ["dark-cost-hunt", "day"], ["dark-cost-night", "night"], ["dark-cost-torch-placed", "night"], ["dark-cost-dark-start", "night"], ["cave-only-way-kept", "day"]];

for (const [name] of WAY_SCENES) {
  test(`${name}: the model's cheapest route takes the way the scene says before the price and after it, by 10 % at least`, async () => {
    const { scenario, params } = await sceneOf(name);
    for (const [index, leg] of params.legs.entries()) {
      const model = buildSceneModel(scenario, params, index);
      const costs = routeCosts(model, params, leg);
      const expected = leg.expect;
      assert.ok(expected.way !== undefined && expected.wayBefore !== undefined, `${name} leg ${index} names its ways`);
      assert.equal(costs.before.best, expected.wayBefore, `${name} leg ${index} before the price`);
      assert.equal(costs.after.best, expected.way, `${name} leg ${index} after the price`);
      for (const phase of ["before", "after"] as const) {
        const [cheap, dear] = [costs[phase].byWay[costs[phase].best]!, Math.min(...Object.entries(costs[phase].byWay).filter(([way]) => way !== costs[phase].best).map(([, cost]) => cost))];
        if (Number.isFinite(dear)) assert.ok(dear >= cheap * 1.1, `${name} leg ${index} ${phase}: the other way costs ${dear}, the best ${cheap}: under 10 % apart`);
      }
      if (params.costs?.[leg.name]) assert.deepEqual(params.costs[leg.name], { before: roundAll(costs.before.byWay), after: roundAll(costs.after.byWay) }, `${name} leg ${index}: the YAML's stated costs are the model's`);
    }
  });
}

test("dark-cost-dark-start: each leg starts dark with a lit cell within 8 cells in x and z (one level), and its goal estimate is 37 blocks at 4 ticks", async () => {
  // Plan 2026-12-11-l5-death-trips-a3 Task 2c: the careful scale applies only inside the reach and the 160-tick bound; the estimate is read from the
  // production navigate goal (`nearXzGoal`, range 1), so the scene is in the window the plan names.
  const { scenario, params } = await sceneOf("dark-cost-dark-start");
  let start: Point = params.start;
  for (const [index, leg] of params.legs.entries()) {
    const input = leg.call.input as { x: number; y: number; z: number; range: number };
    const model = buildSceneModel(scenario, params, index);
    assert.equal(lightOf(model, start).block, 0, `leg ${index}: the start is dark`);
    let lit = false;
    for (const dy of [-1, 0, 1]) for (let dx = -8; dx <= 8; dx += 1) for (let dz = -8; dz <= 8; dz += 1)
      if (lightOf(model, [start[0] + dx, start[1] + dy, start[2] + dz]).block > 0) lit = true;
    assert.ok(lit, `leg ${index}: a lit cell within 8 cells of the start`);
    const goal = nearXzGoal({ x: input.x, z: input.z }, input.range).resolve(observation(start[0], start[1], start[2]));
    assert.equal(goal.kind, "active", `leg ${index}: the goal resolves`);
    const feet = { x: start[0], y: start[1], z: start[2] };
    const estimate = goal.kind === "active" ? goal.heuristic(planningStart(feet).node) : Number.NaN;
    assert.equal(estimate, 37 * HORIZONTAL_TICKS_PER_BLOCK, `leg ${index}: 38 blocks less the range 1, at 4 ticks`);
    start = [input.x, input.y, input.z];
  }
});

/** A leg on the shared fake: the scene's own blocks are not in the fake's world, so only the driver's own bounds and cleanup are exercised. */
async function legRig(name: string, options: { ticksPerSecond?: number; call?: ScenarioContext["call"] } = {}) {
  const { client: _client, ...scene } = await loadScenario(file(name));
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, server: { ticksPerSecond: options.ticksPerSecond ?? 20 } });
  const call: ScenarioContext["call"] = options.call ?? (async (action) => ({ action, durationMs: 0, result: { status: "succeeded" }, summary: "ok" }));
  const context = scenarioTestContext({ bot: harness.bot, scenario: scenarioDefinitionSchema.parse(scene), call });
  const params = navSceneParams({ scenario: scene as never, arena: context.arena });
  return { clock, harness, context, params, leg: params.legs[0]!, added: listenersAddedSince(harness.bot) };
}

test("a walk that returns and a walk that throws both release the position sampler", async () => {
  const rig = await legRig("open-floor-day");
  const outcome = await runLeg(rig.context, rig.params, rig.leg);
  assert.equal(outcome.ok, false, "the fake's bot never ends on the top floor");
  assert.equal(rig.added("physicsTick"), 0);
  const failing = await legRig("open-floor-day", { call: async () => { throw new Error("connection ended"); } });
  await assert.rejects(runLeg(failing.context, failing.params, failing.leg), /connection ended/u);
  assert.equal(failing.added("physicsTick"), 0);
});

for (const ticksPerSecond of [20, 10]) {
  test(`blocks the server never builds end the leg on a bounded precondition at ${ticksPerSecond} tps, and a stopped server ends it on its clock`, async () => {
    for (const stopped of [false, true]) {
      const rig = await legRig("dark-cost-torch-placed", { ticksPerSecond });
      using _timers = rig.clock.install();
      if (stopped) rig.harness.server.stop();
      const age = rig.context.bot.time.age;
      const outcome = await rig.clock.settle(runLeg(rig.context, rig.params, rig.leg), 31_000);
      const message = JSON.stringify(outcome.detail);
      assert.equal(outcome.ok, false);
      if (stopped) {
        assert.match(message, /the server's clock stood still/u);
        assert.equal(rig.context.bot.time.age, age, "the stopped server's age never moved");
      } else {
        assert.match(message, /is not torch yet/u);
        assert.ok(rig.context.bot.time.age - age >= rig.params.settleTicks, "the wait lasted the scene's settle ticks of server time");
      }
      assert.equal(rig.added("physicsTick"), 0);
      assert.equal(rig.clock.pendingGlobalTimers(), 0);
    }
  });
}

test("a block state the scene expects is read as the game's property, whatever type the reader gives it, and a missing one is named", () => {
  const rule: NavScene["states"][number] = { at: [4, -60, -1], name: "open", value: "true" };
  assert.equal(stateProblem({ open: true }, rule), null, "a boolean property");
  assert.equal(stateProblem({ open: "true" }, rule), null, "a text property");
  assert.match(stateProblem({ open: false }, rule) ?? "", /4,-60,-1 has open=false, wanted true/u);
  assert.match(stateProblem({ half: "lower" }, rule) ?? "", /has no open state/u);
  assert.match(stateProblem(undefined, rule) ?? "", /has no open state/u);
});

test("house-floor-day protects its house region before the first leg, and a refused region fails the scene by its own text", async () => {
  const sent: { action: string; input: Record<string, unknown> }[] = [];
  const answer = (status: "succeeded" | "failed"): ScenarioContext["call"] => async (action, input) => {
    sent.push({ action, input: input as Record<string, unknown> });
    const result = status === "failed" ? { status, error: "refused: too big" } as const : { status } as const;
    return { action, durationMs: 0, result, summary: status === "failed" ? "refused: too big" : "ok" };
  };
  const rig = await legRig("house-floor-day", { call: answer("succeeded") });
  assert.equal(await protectScene(rig.context, rig.params), null);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.action, "protect_region");
  const refused = await legRig("house-floor-day", { call: answer("failed") });
  assert.match(await protectScene(refused.context, refused.params) ?? "", /protect_region failed: refused: too big/u);
  const none = await legRig("open-floor-day", { call: answer("succeeded") });
  sent.length = 0;
  assert.equal(await protectScene(none.context, none.params), null, "a scene with no region sends nothing");
  assert.equal(sent.length, 0);
});

function roundAll(costs: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(costs).filter(([, cost]) => Number.isFinite(cost)).map(([way, cost]) => [way, Math.round(cost)]));
}
