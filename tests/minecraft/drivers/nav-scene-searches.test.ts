/**
 * The search log of a navigation scene (the cause hunt of the two reds of plan 2026-12-11-l5-death-trips-a2 Task 2): what each
 * search of a leg began from, what the client's light said then, how it ended and the route it committed. Pure: events in, records out.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationEvent } from "../../../src/navigation/telemetry/index.ts";
import { createSearchLog, type SearchStart } from "./nav-scene-searches.ts";

const START: SearchStart = { feet: [-3, -60, 0], light: { sky: 15, block: 0 }, darkCells: 36, unknownCells: 0 };
const stamp = { runId: "run:1", atMs: 0 } as const;
const started = (searchId: string, reason: "initial" | "segment_continuation", atMs: number): NavigationEvent =>
  ({ ...stamp, kind: "search_started", searchId, reason, goal: "g1", atMs });
const finished = (searchId: string, result: "complete" | "segment_ready" | "limit" | "no_path", atMs: number, exhausted: "compute_time" | null = null): NavigationEvent =>
  ({ ...stamp, kind: "search_finished", searchId, atMs, goal: "g1", result, exhausted, limit: null, interpretation: "",
    counts: { queued: 3, visited: 120, farthestVisited: 20, generated: 400, slices: 2, computeMs: 41 } });
const step = (total: number) => ({ cost: { expectedTicks: total, breakPenalty: 0, placementPenalty: 0, hazardPenalty: 0, total } }) as never;
const committed = (steps: number[], complete: boolean): NavigationEvent =>
  ({ ...stamp, kind: "route_committed", planId: "plan:1", steps: steps.length,
    plan: { start: { x: -3, y: -60, z: 0 }, end: { x: 40, y: -60, z: 0 }, steps: steps.map(step), complete } });

test("a search keeps what it began from, how it ended and the route it committed", () => {
  const log = createSearchLog(() => START);
  log.observe(started("run:1:search:1", "initial", 1000));
  log.observe(finished("run:1:search:1", "complete", 1250));
  log.observe(committed([4, 4, 8], true));
  assert.deepEqual(log.records(), [{
    searchId: "run:1:search:1", reason: "initial", start: START, wallMs: 250, result: "complete", exhausted: null,
    visited: 120, generated: 400, computeMs: 41, route: { steps: 3, complete: true, cost: 16, end: [40, -60, 0] },
  }]);
});

test("a search cut by its time limit says so, with the partial route that followed", () => {
  const log = createSearchLog(() => START);
  log.observe(started("run:1:search:1", "initial", 0));
  log.observe(finished("run:1:search:1", "segment_ready", 2000, "compute_time"));
  log.observe(committed([5, 5], false));
  const [record] = log.records();
  assert.equal(record?.exhausted, "compute_time");
  assert.equal(record?.route?.complete, false);
});

test("each search is its own record, and a route belongs to the search before it", () => {
  const log = createSearchLog(() => START);
  log.observe(started("run:1:search:1", "initial", 0));
  log.observe(finished("run:1:search:1", "segment_ready", 10));
  log.observe(committed([4], false));
  log.observe(started("run:1:search:2", "segment_continuation", 500));
  log.observe(finished("run:1:search:2", "no_path", 530));
  const records = log.records();
  assert.deepEqual(records.map((record) => [record.searchId, record.result, record.route?.steps ?? null]), [
    ["run:1:search:1", "segment_ready", 1],
    ["run:1:search:2", "no_path", null],
  ]);
});

test("an event with no search open, and events that are not about a search, change nothing", () => {
  const log = createSearchLog(() => START);
  log.observe(committed([4], true));
  log.observe(finished("run:1:search:9", "complete", 10));
  log.observe({ ...stamp, kind: "run_started" });
  assert.deepEqual(log.records(), []);
});

test("the probe is asked once per search, when it starts", () => {
  let asked = 0;
  const log = createSearchLog(() => { asked++; return START; });
  log.observe(started("run:1:search:1", "initial", 0));
  log.observe(finished("run:1:search:1", "complete", 5));
  log.observe(committed([4], true));
  assert.equal(asked, 1);
});
