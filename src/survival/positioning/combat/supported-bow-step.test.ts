// Which cells the protected handover goal admits, and what its revision answers for.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../../navigation/index.js";
import { createFakeBot, type FakeCell } from "../../../test-support/fake-bot/index.js";
import { observation } from "../../../test-support/navigation.js";
import { supportedBowStepGoal } from "./supported-bow-step.js";

const EAST = new Vec3(1, 64, 0), WEST = new Vec3(-1, 64, 0), SOUTH = new Vec3(0, 64, 1), NORTH = new Vec3(0, 64, -1);
const yawBetween = (from: Vec3, to: Vec3) => Math.atan2(from.x - to.x, from.z - to.z);

/** A level floor, a quarry to the east and every heading permitted unless the case says otherwise. */
function bowStep(options: { cells?: Record<string, FakeCell>; position?: Vec3; loadedColumns?: [number, number][];
  permits?: (yaw: number) => boolean } = {}) {
  const position = options.position ?? new Vec3(0.5, 64, 0.5);
  const fixture = createFakeBot({ position, cells: options.cells, loadedColumns: options.loadedColumns,
    entities: { 7: { name: "zombie", position: new Vec3(8.5, 64, 0.5) } } });
  const asked: number[] = [];
  let permits = options.permits ?? (() => true);
  const goal = supportedBowStepGoal(fixture.bot, 7, yaw => { asked.push(yaw); return permits(yaw); });
  const resolve = () => {
    const resolved = goal.resolve(observation(0, 64, 0));
    assert.equal(resolved.kind, "active");
    return resolved;
  };
  return { ...fixture, goal, asked, resolve, permit: (next: (yaw: number) => boolean) => { permits = next; } };
}

type Resolved = ReturnType<ReturnType<typeof bowStep>["resolve"]>;
const admits = (resolved: Resolved, world: Parameters<Resolved["isSatisfied"]>[1], feet: Vec3) =>
  resolved.isSatisfied({ feet, remainingScaffolds: 0, overlayId: "0" }, world);
/** Only headings within 45 degrees of the given one: one cardinal of the four. */
const towards = (cell: Vec3) => (yaw: number) =>
  Math.cos(yaw - yawBetween(new Vec3(0.5, 64, 0.5), cell.offset(0.5, 0, 0.5))) > Math.SQRT1_2;

test("only a cardinal, same-height neighbour of the start is an arrival, with or without a clear shot", async () => {
  // The screen stands between every nearby cell and the quarry.
  const { bot, resolve } = bowStep({ cells: { "3,65,0": "stone" } });
  await using runtime = createNavigationRuntime(bot);
  const resolved = resolve();
  for (const cell of [EAST, WEST, SOUTH, NORTH]) assert.equal(admits(resolved, runtime.world, cell), true, String(cell));
  const refused = { origin: new Vec3(0, 64, 0), diagonal: new Vec3(1, 64, 1), "two cells": new Vec3(2, 64, 0),
    "step up": EAST.offset(0, 1, 0), "step down": EAST.offset(0, -1, 0) };
  for (const [name, cell] of Object.entries(refused)) assert.equal(admits(resolved, runtime.world, cell), false, name);
});

test("the start is never an arrival, even after the bot moved to a cell with a clear shot", async () => {
  const { bot, resolve } = bowStep();
  await using runtime = createNavigationRuntime(bot);
  bot.entity.position.set(1.5, 64, 0.5);
  const resolved = resolve();
  assert.equal(admits(resolved, runtime.world, new Vec3(0, 64, 0)), false);
  assert.equal(admits(resolved, runtime.world, EAST), true, "the start is read once");
  assert.equal(admits(resolved, runtime.world, new Vec3(2, 64, 0)), false, "no chain of steps from the new pose");
});

for (const [name, scene] of Object.entries<Parameters<typeof bowStep>[0] & { refused?: Vec3; admitted?: Vec3 }>({
  "without support": { cells: { "1,63,0": "air" } }, "over an unsafe floor": { cells: { "1,63,0": "magma_block" } },
  "with blocked feet": { cells: { "1,64,0": "stone" } }, "with blocked head": { cells: { "1,65,0": "stone" } },
  "in a chunk the server never sent": { position: new Vec3(15.5, 64, 0.5), loadedColumns: [[0, 0]],
    refused: new Vec3(16, 64, 0), admitted: new Vec3(14, 64, 0) },
}))
test(`a permitted neighbour ${name} is no arrival`, async () => {
  const { bot, resolve } = bowStep(scene);
  await using runtime = createNavigationRuntime(bot);
  const resolved = resolve();
  assert.equal(admits(resolved, runtime.world, scene.refused ?? EAST), false);
  assert.equal(admits(resolved, runtime.world, scene.admitted ?? WEST), true);
});

test("headings run from the actual start pose to each cell centre, once per neighbour per resolve", async () => {
  const start = new Vec3(0.9, 64, 0.1);
  const { bot, asked, resolve } = bowStep({ position: start });
  await using runtime = createNavigationRuntime(bot);
  bot.entity.position.set(0.2, 64, 0.8);
  const resolved = resolve();
  const sorted = (yaws: number[]) => [...yaws].sort((a, b) => a - b);
  assert.deepEqual(sorted(asked),
    sorted([EAST, WEST, SOUTH, NORTH].map(cell => yawBetween(start, cell.offset(0.5, 0, 0.5)))));
  for (const cell of [EAST, WEST, SOUTH, NORTH]) admits(resolved, runtime.world, cell);
  assert.equal(asked.length, 4, "arrival never reads the live defence");
});

test("a changed permitted set changes the revision and leaves an earlier resolve's answers", async () => {
  const { bot, resolve, permit } = bowStep({ permits: towards(EAST) });
  await using runtime = createNavigationRuntime(bot);
  const east = resolve();
  assert.equal(resolve().revision, east.revision, "the same answers keep the revision");
  permit(towards(WEST));
  const west = resolve();
  assert.notEqual(west.revision, east.revision);
  assert.deepEqual([east, west].map(goal => [EAST, WEST].map(cell => admits(goal, runtime.world, cell))),
    [[true, false], [false, true]]);
  permit(() => false);
  const none = resolve();
  assert.notEqual(none.revision, west.revision);
  assert.deepEqual([EAST, WEST, SOUTH, NORTH].filter(cell => admits(none, runtime.world, cell)), []);
  permit(towards(WEST));
  bot.entities[7]!.position.set(9.5, 64, 0.5);
  assert.notEqual(resolve().revision, west.revision, "the revision names the quarry's observed cell");
});

test("an unobserved quarry makes the goal invalid", () => {
  const { goal, entities } = bowStep();
  entities.remove(7);
  assert.deepEqual(goal.resolve(observation(0, 64, 0)), { kind: "invalid", observation: "Entity 7 is not currently observed." });
});
