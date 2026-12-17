// `footprintStandsOnCell`: the geometry of a 0.6-wide body over a cell column (plan 2026-11-15-p4-34-cleanup-footprint T1).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { facing } from "../test-support/navigation.js";
import { airborneTravel, footprintStandsOnCell } from "./player-physics.js";

const CELL = { x: 1, y: 64, z: 0 };
const none = () => false;
/** The columns holding a body-carrying block at the cell's height, as "x,z". */
const carrying = (...columns: string[]) => (x: number, _y: number, z: number) => columns.includes(`${x},${z}`);

// Arrival x 2.19 is the nearest end of the cleanup's walk measured on the 16 probe runs (cell x + 1.19, run `uadb` of
// rc-lava/probe-15runs.log); the z positions mirror the x ones (not measured: the probe only walked along x).
for (const [name, feet, carriedBy, stands] of [
  ["centre over the open column beside the step", { x: 0.85, z: 0.5 }, none, true],
  ["centred on the step", { x: 1.5, z: 0.5 }, none, true],
  ["centre over the bank, footprint clear of the step", { x: 2.5, z: 0.5 }, none, false],
  ["the same on z: centre past the step", { x: 1.5, z: -0.15 }, none, true],
  ["the same on z: centre over the bank", { x: 1.5, z: 1.5 }, none, false],
  ["a corner of the step", { x: 0.85, z: -0.15 }, none, true],
  ["a footprint that only touches the boundary", { x: 0.7, z: 0.5 }, none, false],
  ["over the step's edge with a solid neighbour column", { x: 2.19, z: 0.5 }, carrying("2,0"), false],
  ["the same feet with the neighbour column open", { x: 2.19, z: 0.5 }, none, true],
  ["a corner with one of three overlapped columns carrying", { x: 0.85, z: -0.15 }, carrying("0,-1"), false],
  ["a carrying column the footprint does not reach", { x: 1.5, z: 0.5 }, carrying("2,0", "0,0"), true],
] as const) {
  test(`footprintStandsOnCell: ${name} -> ${stands}`, () => {
    assert.equal(footprintStandsOnCell({ ...feet, y: CELL.y + 1 }, CELL, carriedBy), stands);
  });
}

// `airborneTravel` against prismarine-physics' own engine (plan 2026-12-13-l6fix-long-drop Task 1): the body falls in open air
// from a measured second air tick, and the travel it makes until its feet have fallen `height` is what the forecast says.
async function simulatedTravel(startMove: number, pressing: boolean, height: number) {
  const { bot, clock } = createFakeBot({ position: { x: 0.5, y: 120, z: 0.5 }, groundY: 0, simulatePhysics: true });
  bot.entity.onGround = false;
  bot.entity.yaw = facing(1, 0);
  bot.entity.velocity = new Vec3(startMove, 0, 0);
  bot.controlState.forward = pressing;
  const records: { x: number; y: number }[] = [{ x: bot.entity.position.x, y: bot.entity.position.y }];
  bot.on("physicsTick", () => void records.push({ x: bot.entity.position.x, y: bot.entity.position.y }));
  await clock.advance(100); // two air ticks: the last tick's displacement is what the controller's snapshot carries
  assert.equal(records.length, 3, "two ticks ran");
  const [, previous, last] = records as [unknown, { x: number; y: number }, { x: number; y: number }];
  const move = last.x - previous.x;
  const vertical = last.y - previous.y;
  while (last.y - bot.entity.position.y < height) await clock.advance(50);
  return { move, vertical, travel: bot.entity.position.x - last.x };
}

for (const height of [1, 2, 6, 31, 49]) {
  for (const startMove of [0, 0.15, 0.22]) {
    for (const pressing of [true, false]) {
      test(`airborneTravel: ${height} blocks, first move ${startMove}, forward ${pressing} -> the engine's travel within 0.05`, async () => {
        const run = await simulatedTravel(startMove, pressing, height);
        assert.ok(Math.abs(airborneTravel(run.move, run.vertical, height, pressing) - run.travel) <= 0.05, `engine ${run.travel} forecast ${airborneTravel(run.move, run.vertical, height, pressing)} move ${run.move} v ${run.vertical}`);
      });
    }
  }
}

test("airborneTravel: no height left, no travel", () => {
  assert.equal(airborneTravel(0.2, -0.3, 0, true), 0);
  assert.equal(airborneTravel(0.2, -0.3, -1, true), 0);
});
