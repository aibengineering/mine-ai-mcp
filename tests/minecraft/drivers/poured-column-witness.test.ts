// Public navigation-event seam tests: no simulated swimming or mining physics.
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import type { NavigationEvent } from "../../../src/navigation/telemetry/index.ts";
import { arenaFrame, ZERO_ARENA, type ArenaOffset } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";
import { run } from "./poured-column-witness.ts";

/** The observer's public event seam, with an actual shared fake for the body and world-age clock. */
function rig(offset: ArenaOffset = ZERO_ARENA, rate = 20, wait = 0) {
  const clock = createFakeClock({ mode: "mocked" });
  const arena = arenaFrame(offset);
  const world = createFakeBot({ clock, position: new Vec3(...arena.world([0.5, -58, 0.5])), server: { ticksPerSecond: rate } });
  let observer: Parameters<NonNullable<ScenarioContext["onNavigationEvent"]>>[0] | undefined;
  const logs: string[] = [], inputs: Record<string, unknown>[] = [];
  const state = { releases: 0, perform: () => {}, output: {
    action: "collect_block", durationMs: 0, summary: "original success", requestId: 7, result: { status: "succeeded" },
  } as ScenarioCall };
  const context: ScenarioContext = {
    ...scenarioTestContext({ ...world, arena, scenario: scenarioDefinitionSchema.parse({ params: { actions: [
      { action: "collect_block", waitServerTicks: wait, input: { block_name: "crafting_table", x: 1, y: -59, z: 1, scaffold: false } },
    ] }, goal: { kind: "completion" } }), call: async (_action, input) => {
      inputs.push(structuredClone(input)); state.perform(); return state.output;
    } }),
    log: message => logs.push(message),
    onNavigationEvent: callback => { observer = callback; return () => { state.releases++; observer = undefined; }; },
  };
  return { ...world, clock, arena, context, state, logs, inputs,
    emit: (event: NavigationEvent, owner: { requestId: number | null; current: string | null } = { requestId: 7, current: "collect_block" }) => observer?.(event, owner),
    call: () => JSON.parse(logs.findLast(line => line.startsWith("poured_column_call "))!.slice("poured_column_call ".length)),
    records: () => logs.filter(line => line.startsWith("poured_column_witness ")).map(line => JSON.parse(line.slice("poured_column_witness ".length))),
  };
}
type Rig = ReturnType<typeof rig>;

/** Typed production telemetry inputs test the observer, not invented server packets. */
function started(searchId = "run:search:1", runId = "run", reason: "initial" | "segment_continuation" = "initial"): NavigationEvent {
  return { kind: "search_started", atMs: 0, runId, searchId, reason, goal: "table" };
}
function committed(h: Rig, searchId = "run:search:1", runId = "run", startY = -58): NavigationEvent {
  const [x, y, z] = h.arena.world([0, startY, 0]);
  return { kind: "route_committed", atMs: 1, runId, planId: `${searchId}:route:4`, steps: 0,
    plan: { start: { x, y, z }, end: { x: x + 2, y, z: z + 1 }, complete: true, steps: [] } };
}
function finish(result: "complete" | "no_path" = "no_path"): NavigationEvent {
  return { kind: "search_finished", atMs: 1, runId: "run", searchId: "run:search:1", goal: "table", result,
    counts: { visited: 1, generated: 1, farthestVisited: 0, slices: 1, computeMs: 0, queued: 0 },
    exhausted: "frontier", limit: null, interpretation: "one-node column" };
}
function arrival(): NavigationEvent { return { kind: "goal_arrived", atMs: 2, runId: "run", result: "completed" }; }
function route(h: Rig) { h.emit(started()); h.emit(finish("complete")); h.emit(committed(h)); h.emit(arrival()); }

for (const offset of [ZERO_ARENA, { x: 128, z: -512 }]) test(`framed once and initial body snapshot survives movement at ${JSON.stringify(offset)}`, async () => {
  const h = rig(offset);
  h.state.perform = () => {
    h.emit(started());
    h.bot.entity.position.set(...h.arena.world([5, -60, 5]));
    h.emit(finish("complete")); h.emit(committed(h)); h.emit(arrival());
  };
  assert.equal((await run(h.context)).status, "succeeded");
  assert.deepEqual(h.inputs, [{ block_name: "crafting_table", x: 1 + offset.x, y: -59, z: 1 + offset.z, scaffold: false }]);
  const records = h.records();
  assert.deepEqual(records[0].body.position, { x: 0.5, y: -58, z: 0.5 }, "initial body captured before movement");
  assert.deepEqual(records.find(r => r.event.kind === "goal_arrived").body.position, { x: 5, y: -60, z: 5 });
  assert.deepEqual(records.find(r => r.event.kind === "route_committed").event.plan.start, { x: 0, y: -58, z: 0 });
  assert.equal(h.call().requestId, 7); assert.equal(h.call().firstSearchId, "run:search:1");
  assert.equal(h.call().reproduced, true); assert.equal(h.call().arrived, true); assert.equal(h.state.releases, 1);
});

for (const variant of ["committed-only", "failed-run", "wrong-run", "wrong-search", "foreign", "reflex", "continuation", "outside-first", "missing-request", "missing-owner", "arrival-continue", "wrong-plan-start"])
  test(`nominal success cannot borrow evidence: ${variant}`, async () => {
    const h = rig();
    h.state.perform = () => {
      if (variant === "missing-request") h.state.output = { ...h.state.output, requestId: undefined };
      if (variant === "outside-first") h.bot.entity.position.set(...h.arena.world([1, -58, 0.5]));
      if (variant === "foreign" || variant === "reflex" || variant === "missing-owner") {
        const owner = variant === "foreign" ? { requestId: 8, current: "collect_block" }
          : variant === "reflex" ? { requestId: 7, current: "breath" } : { requestId: null, current: null };
        for (const event of [started(), finish("complete"), committed(h), arrival()]) h.emit(event, owner);
        return;
      }
      h.emit(started("run:search:1", "run", variant === "continuation" ? "segment_continuation" : "initial"));
      h.emit(finish("complete"));
      const plan = committed(h, variant === "wrong-search" ? "run:search:2" : "run:search:1", variant === "wrong-run" ? "other" : "run");
      h.emit(variant === "wrong-plan-start" && plan.kind === "route_committed" ? {
        ...plan, plan: { ...plan.plan, start: { ...plan.plan.start, x: 1 } },
      } : plan);
      if (variant === "failed-run") h.emit({ kind: "run_settled", runId: "run", atMs: 2, outcome: "failed" });
      if (variant === "arrival-continue") h.emit({ kind: "goal_arrived", runId: "run", atMs: 2, result: "continue" });
      else if (!["committed-only", "failed-run"].includes(variant)) h.emit(arrival());
      h.bot.entity.position.set(...h.arena.world([0.5, -58, 0.5]));
      h.emit(started("later:search:1", "later")); h.emit(committed(h, "later:search:1", "later"));
      h.emit({ kind: "goal_arrived", runId: "later", atMs: 3, result: "completed" });
    };
    assert.equal((await run(h.context)).status, "failed", "absent/foreign/out-of-column evidence fails a nominal pass");
    assert.equal(h.state.releases, 1);
  });

// Adjacent values on each admission bound; telemetry is seam input, not fake physics.
for (const [position, accepted] of [
  [[0, -60, 0], true], [[0.999, -57, 0.999], true], [[-0.001, -58, 0], false], [[1, -58, 0], false],
  [[0, -58, -0.001], false], [[0, -58, 1], false], [[0, -60.001, 0], false], [[0, -56.999, 0], false],
] as const) test(`body admission boundary ${position}`, async () => {
  const h = rig(); h.bot.entity.position.set(position[0], position[1], position[2]); h.state.perform = () => route(h);
  assert.equal((await run(h.context)).status, accepted ? "succeeded" : "failed");
});

for (const offset of [ZERO_ARENA, { x: 128, z: -512 }])
  for (const [height, accepted] of [[-61, false], [-60, true], [-59, true], [-58, true], [-57, false]] as const)
    test(`committed plan height ${height} at ${JSON.stringify(offset)}`, async () => {
      const h = rig(offset);
      h.state.perform = () => {
        h.emit(started()); h.emit(finish("complete")); h.emit(committed(h, "run:search:1", "run", height)); h.emit(arrival());
      };
      assert.equal((await run(h.context)).status, accepted ? "succeeded" : "failed", "only the three column plan heights admit nominal success");
      assert.equal(h.call().reproduced, accepted, "plan height controls reproduction independently of the valid body");
      assert.equal(h.call().arrived, accepted, "an out-of-column plan cannot claim arrival");
    });

for (const seam of ["observer", "log"]) test(`missing ${seam} seam cannot pass`, async () => {
  const h = rig(); h.state.perform = () => route(h);
  const context = { ...h.context, ...(seam === "observer" ? { onNavigationEvent: undefined } : { log: undefined }) };
  assert.equal((await run(context)).status, "failed");
  assert.equal(h.inputs.length, 1, "evidence collection does not suppress the action");
  assert.equal(h.state.releases, seam === "observer" ? 0 : 1);
});

for (const routed of [false, true]) test(`original refusal retained, routing observed ${routed}`, async () => {
  const h = rig(); const error = routed ? "routing stopped: visited 1 nodes; closest node was 0,-58,0" : "[TARGET_UNMINEABLE] before routing";
  h.state.output = { ...h.state.output, summary: error, result: { status: "failed", error } };
  h.state.perform = () => { if (routed) { h.emit(started()); h.emit(finish()); h.emit({ kind: "calculation_failed", runId: "run", atMs: 2, failure: "no_path", result: "completed" }); } };
  const completion = await run(h.context);
  assert.equal(completion.status, "failed"); assert.ok(completion.detail?.includes(error));
  assert.equal(h.call().error, error); assert.equal(h.call().reproduced, routed); assert.equal(h.call().arrived, false);
  assert.equal(h.call().searchIds.length, routed ? 1 : 0);
});

test("events outside the active call window and mutable owner/event references cannot alter proof", async () => {
  const h = rig();
  h.state.perform = () => {
    const event = started(), owner = { requestId: 7, current: "collect_block" };
    h.emit(event, owner); owner.requestId = 9; Object.assign(event, { searchId: "mutated" });
    h.emit(finish());
  };
  h.state.output = { ...h.state.output, summary: "failed", result: { status: "failed", error: "failed" } };
  await run(h.context); h.emit(started("foreign", "foreign"));
  assert.equal(h.call().reproduced, true); assert.equal(h.call().firstSearchId, "run:search:1");
  assert.equal(h.records().length, 2);
});

for (const exit of ["throw", "cancel", "cleanup-throw"]) test(`partial evidence and cleanup on ${exit}`, async () => {
  const h = rig(); h.state.perform = () => { h.emit(started()); if (exit === "throw") throw new Error("call threw"); };
  if (exit === "cancel") h.state.output = { ...h.state.output, result: { status: "cancelled", error: "cancelled" } };
  const context = exit === "cleanup-throw" ? { ...h.context, onNavigationEvent: (observer: Parameters<NonNullable<ScenarioContext["onNavigationEvent"]>>[0]) => {
    const close = h.context.onNavigationEvent!(observer); return () => { close(); throw new Error("cleanup threw"); };
  } } : h.context;
  if (exit === "cancel") assert.equal((await run(context)).status, "failed");
  else await assert.rejects(run(context), exit === "throw" ? /call threw/ : /cleanup threw/);
  assert.equal(h.state.releases, 1); assert.equal(h.call().status, exit === "throw" ? "threw" : exit === "cancel" ? "cancelled" : "succeeded");
});

for (const rate of [20, 10]) for (const stopped of [false, true]) test(`delegated wait uses world age at ${rate} tps, stopped ${stopped}`, async () => {
  const h = rig(ZERO_ARENA, rate, 20); using _timers = h.clock.install();
  if (stopped) h.server.stop();
  h.state.perform = () => route(h);
  const age = h.bot.time.age;
  const pending = run(h.context);
  const completion = await h.clock.settle(pending, DRIVER_CLOCK_STOPPED_MS + 100);
  assert.equal(completion.status, stopped ? "failed" : "succeeded");
  assert.equal(h.bot.time.age - age, stopped ? 0 : 40);
  assert.equal(h.inputs.length, stopped ? 0 : 1); assert.equal(h.state.releases, 1);
  if (stopped) assert.match(completion.detail!, /clock stood still/);
  const records = h.logs.length; await h.clock.advance(DRIVER_CLOCK_STOPPED_MS + 100);
  assert.equal(h.logs.length, records, "no observations after release");
});
