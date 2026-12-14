// Check the collection scenario's pure coordinate frame at zero and sideways offsets.
import assert from "node:assert/strict";
import test from "node:test";
import { loadScenario } from "mine-labs";
import { arenaFrame, ZERO_ARENA } from "../arena/frame.ts";
import { collectionFrame } from "./cave-collection.ts";

const params = {
  control: { block_name: "coal_ore", count: 1, x: 2, y: -48, z: 3 },
  cautious: { block_name: "coal_ore", count: 1, x: -2, y: -48, z: -3, cave_caution: 1 },
  checkpoint: [0, -48, 1], caveCells: [[6, -54, 0], [6, -53, 0]], openCells: [[-14, -48, 0]],
};

test("collection inputs, witness cells and checkpoint are translated once in both axes", async () => {
  const scenario = await loadScenario("tests/minecraft/scenarios/collect/surface-before-cave.yaml");
  for (const [input, expectedControl, expectedCautious, checkpoint, caveCells, openCells] of [
    [params, { ...params.control, x: 66, z: 1539 }, { ...params.cautious, x: 62, z: 1533 },
      [64, -48, 1537], [[70, -54, 1536], [70, -53, 1536]], [[50, -48, 1536]]],
    [scenario.params, scenario.params.control, scenario.params.cautious, [64, -48, 1536],
      [[73, -54, 1535], [73, -54, 1536], [73, -54, 1537], [73, -53, 1535], [73, -53, 1536], [73, -53, 1537]],
      [[50, -48, 1535], [50, -48, 1536], [50, -48, 1537], [50, -47, 1535], [50, -47, 1536], [50, -47, 1537]]],
  ] as const) {
    const zero = collectionFrame(arenaFrame(ZERO_ARENA), input);
    const shifted = collectionFrame(arenaFrame({ x: 64, z: 1536 }), input);
    assert.deepEqual(shifted, { control: expectedControl, cautious: expectedCautious, checkpoint, caveCells, openCells });
    assert.deepEqual(collectionFrame(arenaFrame(ZERO_ARENA), zero), zero);
  }
});
