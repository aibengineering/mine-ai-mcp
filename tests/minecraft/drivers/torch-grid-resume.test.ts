import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame, arenaActionInput } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { run } from "./torch-grid-resume.ts";

const FRAME = arenaFrame({ x: 64, z: 512 });
const STRUCTURE = {
  blocks: [
    { x: -1, y: -60, z: -1, block_name: "torch" },
    { x: 5, y: -60, z: -3, block_name: "torch" },
    { x: 5, y: -60, z: 1, block_name: "torch" },
    { x: 6, y: -60, z: 4, block_name: "stone" },
  ],
  remove_wrong_blocks: false,
};
const PARAMS = { input: STRUCTURE, firstCellBlock: "torch", firstCellWithinTicks: 400 };
const CANCELLED_BUILD: ScenarioCall = {
  action: "build_structure",
  durationMs: 1,
  result: { kind: "runtime_failure", status: "cancelled", error: "cancelled" },
  summary: "build_structure cancelled",
};
const SUCCEEDED_BUILD: ScenarioCall = { action: "build_structure", durationMs: 1, result: { status: "succeeded" }, summary: "build_structure succeeded" };
/** The cancel's own call: the driver reads only its summary. */
const cancelCall = (action: string): ScenarioCall => ({ action, durationMs: 1, result: { status: "succeeded" }, summary: "cancel" });

/** The fake world's first torch cell, lane-shifted the way the driver reads the structure. */
const FIRST_TORCH = new Vec3(-1 + 64, -60, -1 + 512);
/** The two server rates the driver's wait is tested at (T4): 20 tps and 10 tps. */
const RATES = [20, 10] as const;

/**
 * Run the driver with the first build's torch landing at world-age tick `landAtTicks` (null: never). The first build
 * stays open until the driver cancels it; a second build resolves at once.
 */
async function driveWithTorchAt(tps: number, landAtTicks: number | null) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: tps } });
  const { bot, clock, world } = harness;
  using _clock = clock.install();
  if (landAtTicks !== null) clock.after((landAtTicks * 1000) / tps, () => world.setCell(FIRST_TORCH, "torch"));
  const builds: unknown[] = [];
  const calls: string[] = [];
  let cancelBuild: (() => void) | undefined;
  let torchAtCancel: string | undefined;
  const context = scenarioTestContext({
    scenario: scenarioDefinitionSchema.parse({ params: PARAMS, goal: { kind: "completion" } }),
    arena: FRAME,
    bot,
    call: async (action, input) => {
      calls.push(action);
      if (action === "cancel_foreground_action") {
        torchAtCancel = bot.blockAt(FIRST_TORCH)?.name;
        cancelBuild?.();
        return cancelCall(action);
      }
      builds.push(input);
      if (builds.length > 1) return SUCCEEDED_BUILD;
      return new Promise((resolve) => { cancelBuild = () => resolve(CANCELLED_BUILD); });
    },
  });
  const completion = await clock.settle(run(context), 120_000);
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer of the driver is left pending after the run");
  return { completion, calls, builds, torchAtCancel };
}

for (const tps of RATES) {
  test(`[${tps} tps] the build is cancelled once a cell reads torch, then the same structure is submitted again`, async () => {
    const { completion, calls, builds, torchAtCancel } = await driveWithTorchAt(tps, 10);
    assert.equal(torchAtCancel, "torch", "the cancel comes after the torch reads, not before");
    assert.deepEqual(calls, ["build_structure", "cancel_foreground_action", "build_structure"]);
    assert.deepEqual(builds[0], arenaActionInput(STRUCTURE, FRAME), "the first call is the structure, in the lane");
    assert.deepEqual(builds[1], arenaActionInput(STRUCTURE, FRAME), "the resumed call is the same structure, in the lane");
    assert.equal(completion.status, "succeeded", completion.detail ?? "no detail");
  });

  test(`[${tps} tps] a torch that lands inside the 400-tick bound (380 ticks) still resumes`, async () => {
    const { completion, calls } = await driveWithTorchAt(tps, 380);
    assert.deepEqual(calls, ["build_structure", "cancel_foreground_action", "build_structure"]);
    assert.equal(completion.status, "succeeded", completion.detail ?? "no detail");
  });

  test(`[${tps} tps] a torch that lands past the bound (460 ticks) fails the scenario by the bound`, async () => {
    const { completion, calls } = await driveWithTorchAt(tps, 460);
    assert.deepEqual(calls, ["build_structure", "cancel_foreground_action"]);
    assert.equal(completion.status, "failed");
    assert.match(completion.detail ?? "", /no cell read torch within 400 server ticks/);
  });

  test(`[${tps} tps] no cell reads torch within 400 server ticks: the build is cancelled and the scenario fails by the bound`, async () => {
    const { completion, calls } = await driveWithTorchAt(tps, null);
    assert.deepEqual(calls, ["build_structure", "cancel_foreground_action"]);
    assert.equal(completion.status, "failed");
    assert.match(completion.detail ?? "", /no cell read torch within 400 server ticks/);
  });
}

test("a stopped server clock fails the scenario as stood still, not as a bound", async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }) });
  const { bot, clock, server } = harness;
  using _clock = clock.install();
  server.stop();
  let cancelBuild: (() => void) | undefined;
  const context = scenarioTestContext({
    scenario: scenarioDefinitionSchema.parse({ params: PARAMS, goal: { kind: "completion" } }),
    arena: FRAME,
    bot,
    call: async (action) => {
      if (action === "cancel_foreground_action") {
        cancelBuild?.();
        return cancelCall(action);
      }
      return new Promise((resolve) => { cancelBuild = () => resolve(CANCELLED_BUILD); });
    },
  });
  const completion = await clock.settle(run(context), 120_000);
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer of the driver is left pending after the run");
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /clock stood still/);
});

test("a build that finishes before the cancel fails the scenario, since no resume was tested", async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }) });
  const { bot, clock, world } = harness;
  using _clock = clock.install();
  const calls: string[] = [];
  const context = scenarioTestContext({
    scenario: scenarioDefinitionSchema.parse({ params: PARAMS, goal: { kind: "completion" } }),
    arena: FRAME,
    bot,
    call: async (action) => {
      calls.push(action);
      if (action === "cancel_foreground_action") return cancelCall(action);
      clock.after(200, () => world.setCell(FIRST_TORCH, "torch"));
      return new Promise((resolve) => clock.after(300, () => resolve(SUCCEEDED_BUILD)));
    },
  });
  const completion = await clock.settle(run(context), 120_000);
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer of the driver is left pending after the run");
  assert.deepEqual(calls, ["build_structure", "cancel_foreground_action"]);
  assert.equal(completion.status, "failed");
  assert.match(completion.detail ?? "", /finished before the cancel/);
});
