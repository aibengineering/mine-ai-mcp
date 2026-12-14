// Verify the risk-curve scenario's lane frame and fixed draw.
import assert from "node:assert/strict";
import test from "node:test";
import { arenaFrame, ZERO_ARENA } from "../arena/frame.ts";
import { assertSelectedCells, insideRegion, riskCurveFrame, scenarioRuntimeOptions, run } from "./driver.ts";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { scenarioDefinitionSchema } from "mine-labs";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "../drivers/server-ticks.ts";

test("translates targets and action inputs exactly once", () => {
  const params = { input: { x: 2, y: -48, z: 3 }, checkpoint: [0, -48, 0], caveCells: [[9, -54, 0]], openCells: [[-14, -48, 0]], caveRegion: [[5, -54, -2], [9, -52, 2]], openRegion: [[-14, -49, -3], [-10, -47, 3]], draw: 0.8, expected: "cave", armor: 20, exposure: 0.24, chance: 0.15 };
  assert.deepEqual(riskCurveFrame(arenaFrame(ZERO_ARENA), params).checkpoint, [0, -48, 0]);
  const shifted = riskCurveFrame(arenaFrame({ x: 64, z: 1536 }), params);
  assert.deepEqual(shifted.input, { x: 66, y: -48, z: 1539 });
  assert.deepEqual(shifted.checkpoint, [64, -48, 1536]);
  assert.deepEqual(shifted.caveCells, [[73, -54, 1536]]);
  assert.deepEqual(shifted.openCells, [[50, -48, 1536]]);
});

test("the fixture supplies exactly one fixed draw", () => {
  const random = scenarioRuntimeOptions({ draw: 0.8 }).collectionRandom!;
  assert.equal(random(), 0.8);
  assert.throws(() => random(), /extra draw/);
  for (const draw of [0, 1 - Number.EPSILON]) assert.equal(scenarioRuntimeOptions({ draw }).collectionRandom!(), draw);
  for (const draw of [-Number.EPSILON, 1]) assert.throws(() => scenarioRuntimeOptions({ draw }));
});

test("the pocket region excludes the approach", () => {
  assert.equal(insideRegion({ x: 4.5, y: -51, z: 0.5 }, [[5, -54, -2], [9, -52, 2]]), false);
  assert.equal(insideRegion({ x: 7.5, y: -53, z: 0.5 }, [[5, -54, -2], [9, -52, 2]]), true);
});

test("a block from the wrong region is rejected", () => {
  assert.throws(() => assertSelectedCells([{ x: -14, y: -48, z: 0 }], [[9, -54, 0]]), /unexpected/);
  assert.doesNotThrow(() => assertSelectedCells([{ x: 9, y: -54, z: 0 }], [[9, -54, 0]]));
});

for (const rate of [20, 10] as const) test(`a stopped ${rate} tps server bounds the equipment handshake`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  await clock.advance(2_000);
  const age = server.age;
  server.stop();
  const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" }, params: {
    input: {}, checkpoint: [0, 0, 0], caveCells: [], openCells: [], caveRegion: [[0, 0, 0], [1, 1, 1]], openRegion: [[0, 0, 0], [1, 1, 1]], draw: 0.8, expected: "cave", armor: 20, exposure: 0.24, chance: 0.15,
  } });
  const context = scenarioTestContext({ bot, scenario, call: async () => assert.fail("no action after a stalled handshake") });
  const result = run(context).then(() => ({ error: undefined }), error => ({ error }));
  const settled = await clock.settle(result, DRIVER_CLOCK_STOPPED_MS + 2_000);
  assert.ok(settled.error instanceof Error);
  assert.match(settled.error.message, /20/u);
  assert.equal(server.age, age);
});
