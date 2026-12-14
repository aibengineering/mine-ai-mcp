// Tests the stay's sampled boundary, life and cross-objective history.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { StayWatch } from "./stay.ts";

const HERE = { x: -144.6, y: 76, z: 96.5 };
const WORLD = "minecraft:overworld";
const attempt = { objective: { text: "get wood", startedAt: 0 }, step: "get_items oak_log", skill: "get_items", outcome: "failed" as const, detail: "[NAVIGATION_DEEP_WATER] No boat carried", inventoryUnchanged: true, life: 0 };

test("the part starts at ten minutes, with a default injected clock and no reading before an anchor", async () => {
  const clock = createFakeClock({ mode: "manual" });
  const watch = new StayWatch(clock.now);
  assert.equal(watch.view(), null);
  watch.observe(null, WORLD, clock.now(), undefined);
  assert.equal(watch.view(), null);
  watch.observe(HERE, WORLD, clock.now(), undefined);
  await clock.advance(599_999, 599_999);
  assert.equal(watch.view(), null);
  await clock.advance(1);
  assert.deepEqual(watch.view(), { ...HERE, minutes: 10, objectives: 0, tried: [] });
});

test("radius sixteen stays, ignoring height and null samples; sixteen point zero one restarts", () => {
  const watch = new StayWatch();
  watch.observe({ x: 0, y: 64, z: 0 }, WORLD, 0, undefined);
  watch.record(attempt);
  watch.observe({ x: 16, y: 100, z: 0 }, WORLD, 600_000, undefined);
  assert.equal(watch.view(600_000)?.objectives, 1);
  watch.observe(null, "minecraft:the_nether", 600_001, "unseen");
  assert.equal(watch.view(600_001)?.objectives, 1);
  watch.observe({ x: 16.01, y: 64, z: 0 }, WORLD, 600_002, undefined);
  assert.equal(watch.view(600_002), null);
  assert.deepEqual(watch.view(1_200_002), { x: 16.01, y: 64, z: 0, minutes: 10, objectives: 0, tried: [] });
});

test("a sampled round trip and a dimension change discard the old stay", () => {
  const watch = new StayWatch();
  watch.observe(HERE, WORLD, 0, undefined);
  watch.record(attempt);
  watch.observe({ ...HERE, z: HERE.z + 17 }, WORLD, 600_000, undefined);
  watch.observe(HERE, WORLD, 600_001, undefined);
  assert.equal(watch.view(600_001), null);
  watch.record(attempt);
  watch.observe(HERE, "minecraft:the_nether", 1_200_001, undefined);
  assert.deepEqual(watch.view(1_800_001)?.tried, []);
});

test("a new death id restarts and drops a late record from the dead life", () => {
  const watch = new StayWatch();
  watch.observe(HERE, WORLD, 0, "first-life");
  const previous = watch.life;
  watch.record({ ...attempt, life: previous });
  watch.observe(HERE, WORLD, 600_000, "next-life");
  assert.equal(watch.view(600_000), null);
  watch.record({ ...attempt, life: previous });
  assert.deepEqual(watch.view(1_200_000)?.tried, []);
  watch.record({ ...attempt, life: watch.life });
  assert.equal(watch.view(1_200_000)?.tried[0]?.count, 1);
});

test("objective identities survive replacement; tries count outcomes, code prefixes and last unchanged result", () => {
  const watch = new StayWatch();
  watch.observe(HERE, WORLD, 0, undefined);
  watch.record(attempt);
  watch.record({ ...attempt, objective: { text: "get wood", startedAt: 1 } });
  watch.record({ ...attempt, objective: { text: "leave shore", startedAt: 1 }, outcome: "done", detail: "found wood", inventoryUnchanged: false });
  watch.record({ ...attempt, step: "explore north", skill: "explore", outcome: "done", detail: "north is water as far as you have seen" });
  watch.record({ ...attempt, step: "explore north", skill: "explore", outcome: "done", detail: "still water" });
  watch.record({ ...attempt, step: "drop_item dirt", skill: "drop_item", outcome: "done", detail: "dropped dirt" });
  watch.record({ ...attempt, step: "go_to", skill: "go_to", outcome: "interrupted", detail: "stopped" });
  const view = watch.view(600_000)!;
  assert.equal(view.objectives, 3);
  assert.deepEqual(view.tried.map(({ step, count }) => [step, count]), [["get_items oak_log", 3], ["explore north", 2], ["drop_item dirt", 1], ["go_to", 1]]);
  assert.deepEqual(view.tried[0], { step: "get_items oak_log", count: 3, done: 1, failed: 2, unchanged: 0, lastUnchangedDetail: null, codes: { NAVIGATION_DEEP_WATER: 2 } });
  assert.deepEqual(view.tried[1], { step: "explore north", count: 2, done: 2, failed: 0, unchanged: 2, lastUnchangedDetail: "still water", codes: {} });
  assert.equal(view.tried[2]?.unchanged, 0, "drop_item never earns unchanged success credit");
  watch.record(attempt);
  assert.equal(view.tried[0]?.count, 3, "a prompt view is a snapshot, not mutable history");
});

test("a done store_items never counts as unchanged, as a done drop_item does not", () => {
  const watch = new StayWatch();
  watch.observe(HERE, WORLD, 0, undefined);
  for (const skill of ["drop_item", "store_items"]) watch.record({ ...attempt, step: `${skill} dirt`, skill, outcome: "done", detail: "kept at home", inventoryUnchanged: true });
  const view = watch.view(600_000)!;
  assert.deepEqual(view.tried.map(({ step, done, unchanged }) => [step, done, unchanged]), [["drop_item dirt", 1, 0], ["store_items dirt", 1, 0]]);
});
