// Tests of get_items taking from any known chest before it gathers, and noting a chest beyond the range (plan 2026-12-11-l6-storage-stock-a1 Task 9).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { GAIN_SAMPLE_MS, NO_GAIN_MINUTES, watchGain } from "../gain-watch.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor, HOUSE_RECIPES } from "./skill-fixtures.test.ts";

/** A row of the any-chest read: `x, y, z, block name, item, count`. */
type Row = readonly [number, number, number, string, string, number];

const GET = (count: number) => ({ skill: "get_items" as const, items: [{ item: "oak_log", count }] });

/** A bot at 0 64 0 that knows these chests (the SQL answers every row, whatever the statement); a withdraw puts what it asked in the inventory. */
function chestRuntime(rows: readonly Row[], inventory: FakeRuntime["snapshot"]["inventory"] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.recipes = HOUSE_RECIPES;
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, inventory };
  runtime.queryBotData = async (sql) => {
    runtime.queries.push(sql);
    return rows;
  };
  runtime.succeedEffects.use_container = (input) => {
    if (input.operation !== "withdraw") return;
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, count);
  };
  return runtime;
}

const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const carried = (runtime: FakeRuntime, item: string) => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
const detailOf = (result: { status: string; detail?: string }) => result.detail ?? "";
const moveTo = (runtime: FakeRuntime, x: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z: 0 } }; };

test("a chest 100 blocks away holding the item is withdrawn from: no navigate of its own, no gathering", async () => {
  const runtime = chestRuntime([[100, 64, 0, "chest", "oak_log", 74]]);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["use_container"], "the runtime's own reach walks to the chest");
  assert.deepEqual(calls(runtime, "use_container"), [{ operation: "withdraw", x: 100, y: 64, z: 0, items: [{ item_name: "oak_log", count: 20 }] }]);
  assert.match(detailOf(result), /^took 20 oak_log from the chest at 100 64 0; got 20 oak_log/u);
  assert.match(runtime.queries[0] ?? "", /replace\(dimension, 'minecraft:', ''\) = 'overworld'/u, "the SQL carries the bot's dimension");
  assert.equal(carried(runtime, "oak_log"), 20);
});

test("a barrel is named as it is", async () => {
  const runtime = chestRuntime([[10, 64, 0, "barrel", "oak_log", 74]]);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.match(detailOf(result), /^took 20 oak_log from the barrel at 10 64 0; /u);
});

test("a chest with less than asked is emptied and gathering covers the rest", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 5]]);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container").map((input) => (input.items as { count: number }[])[0]?.count), [5]);
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [15], "gathering asks only for what is still missing");
  assert.match(detailOf(result), /^took 5 oak_log from the chest at 10 64 0; /u);
  assert.equal(carried(runtime, "oak_log"), 20);
});

test("a withdraw that fails is skipped: gathering gets all 20 and no `took` is said", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  runtime.failNext.use_container = { error: "[CONTAINER_TRANSFER_FAILED] Could not withdraw: the chest holds none now" };
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [20]);
  assert.doesNotMatch(detailOf(result), /took/u);
});

test("a partial withdraw counts what it moved", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  runtime.failNext.use_container = { error: "[CONTAINER_TRANSFER_INCOMPLETE] Observed withdraw transfer 3/20.", status: "partial", effect: () => runtime.addItem("oak_log", 3) };
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /^took 3 oak_log from the chest at 10 64 0; /u);
  assert.deepEqual(calls(runtime, "collect_block").map((input) => input.count), [17]);
});

test("the only chest is 1500 blocks away: no withdraw, gathering as today, the detail ends with a note", async () => {
  const runtime = chestRuntime([[1200, 64, 800, "chest", "oak_log", 200]]);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "use_container"), []);
  assert.match(detailOf(result), /; note: you have 200 oak_log in a chest 1442 blocks away at 1200 64 800$/u);
  assert.doesNotMatch(detailOf(result), /took/u);
});

test("a gather that fails carries the same note", async () => {
  const runtime = chestRuntime([[1200, 64, 800, "chest", "oak_log", 200]]);
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /; note: you have 200 oak_log in a chest 1442 blocks away at 1200 64 800$/u);
});

test("two short items give two note clauses joined by a comma", async () => {
  const runtime = chestRuntime([[1200, 64, 800, "chest", "oak_log", 200], [-1500, 64, 0, "barrel", "dirt", 40]]);
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 2 }, { item: "dirt", count: 2 }] }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /; note: you have 200 oak_log in a chest 1442 blocks away at 1200 64 800, 40 dirt in a barrel 1500 blocks away at -1500 64 0$/u);
});

test("a chest in range that holds all of it leaves no note even when a farther chest also holds it", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 30], [3000, 64, 0, "chest", "oak_log", 99]]);
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.doesNotMatch(detailOf(result), /note:/u);
});

test("an abort during the withdraw is stopped, with no gathering", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  const controller = new AbortController();
  runtime.durations.use_container = 2;
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    controller.abort();
    return wait(actionId);
  };
  const result = await runStep(GET(20), contextFor(runtime, { signal: controller.signal }));
  assert.equal(result.status, "stopped");
  assert.deepEqual(calls(runtime, "collect_block"), []);
});

test("an abort after the first of two stops is stopped and the second stop is not tried", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 5], [20, 64, 0, "chest", "oak_log", 5]]);
  const controller = new AbortController();
  const first = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    first(input);
    controller.abort();
  };
  const result = await runStep(GET(8), contextFor(runtime, { signal: controller.signal }));
  assert.equal(result.status, "stopped");
  assert.equal(calls(runtime, "use_container").length, 1);
  assert.deepEqual(calls(runtime, "collect_block"), []);
});

test("a bot-data query that throws leaves today's behaviour byte for byte", async () => {
  const plain = chestRuntime([]);
  const expected = await runStep(GET(4), contextFor(plain));
  const broken = chestRuntime([]);
  broken.queryBotData = async () => { throw new Error("bot data is down"); };
  const result = await runStep(GET(4), contextFor(broken));
  assert.deepEqual(result, expected);
  assert.deepEqual(broken.submitted, plain.submitted);
});

test("the walk back after a chest stop that left the bot 400 blocks away is one navigate, with the heading set to the start and cleared", async () => {
  const runtime = chestRuntime([[400, 64, 0, "chest", "oak_log", 74]]);
  const effect = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    effect(input);
    moveTo(runtime, 400);
  };
  const headings: ({ x: number; z: number } | null)[] = [];
  const result = await runStep(GET(20), contextFor(runtime, { heading: (target) => headings.push(target) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  // The walk back keeps the logs it fetched from being laid on the way (`keep_items`).
  assert.deepEqual(calls(runtime, "navigate"), [{ x: 0, y: 64, z: 0, range: 1, keep_items: ["oak_log"] }]);
  assert.deepEqual(headings, [{ x: 400, z: 0 }, null, { x: 0, z: 0 }, null]);
});

test("a chest stop of 5 and a gather of 15 that ends 300 blocks away: one navigate back", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 5]]);
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    const settled = await submit(tool, input, ...rest);
    if (tool === "collect_block") moveTo(runtime, 300);
    return settled;
  };
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime, "navigate"), [{ x: 0, y: 64, z: 0, range: 1, keep_items: ["oak_log"] }]);
});

/** A withdraw leg of 16 polls of 30 simulated seconds (8 minutes), the bot 50 blocks nearer its chest at each, under the no-gain watch. */
async function eightMinuteLeg(withHeading: boolean) {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const runtime = chestRuntime([[800, 64, 0, "chest", "oak_log", 74]]);
  const controller = new AbortController();
  const watch = watchGain(GET(20), runtime.snapshot, controller, { runtime, log: () => undefined, minutes: NO_GAIN_MINUTES, sampleMs: GAIN_SAMPLE_MS });
  runtime.durations.use_container = 16;
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    moveTo(runtime, runtime.snapshot.position.x + 50);
    return wait(actionId);
  };
  const context = contextFor(runtime, { signal: controller.signal, ...(withHeading && { heading: watch.heading }) });
  try {
    const result = await clock.settle(runStep(GET(20), context), 20 * 60_000, GAIN_SAMPLE_MS);
    return { result, stalled: watch.stalled(), runtime };
  } finally {
    watch.stop();
    assert.equal(clock.pendingGlobalTimers(), 0, "the watch's interval is gone with it (T6)");
  }
}

test("an 8-minute withdraw leg that keeps getting nearer its chest is not stopped by the no-gain watch", async () => {
  const { result, stalled, runtime } = await eightMinuteLeg(true);
  assert.equal(stalled, null);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(calls(runtime, "use_container").length, 1, "the leg was the withdraw");
  assert.equal(carried(runtime, "oak_log"), 20);
});

test("the same leg with no heading set is stopped at 5 minutes (red on a build without the heading calls)", async () => {
  const { result, stalled } = await eightMinuteLeg(false);
  assert.match(stalled ?? "", /nothing gained in 5 minutes/u);
  assert.equal(result.status, "stopped");
});

test("what is taken is not scaffolding during the chest leg and the walk back; the list is put back after", async () => {
  const runtime = chestRuntime([[400, 64, 0, "chest", "oak_log", 74]]);
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "oak_log"] } };
  const during: (readonly string[] | undefined)[] = [];
  const effect = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    during.push(runtime.snapshot.policy?.scaffoldBlocks);
    effect(input);
    moveTo(runtime, 400);
  };
  runtime.succeedEffects.navigate = () => { during.push(runtime.snapshot.policy?.scaffoldBlocks); };
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(during, [["dirt"], ["dirt"]], "the chest leg and the walk back");
  assert.deepEqual(runtime.snapshot.policy?.scaffoldBlocks, ["dirt", "oak_log"]);
});

test("a gather that fails after a stop keeps what was taken and says where the bot stands", async () => {
  const runtime = chestRuntime([[900, 64, 0, "chest", "oak_log", 40]]);
  const effect = runtime.succeedEffects.use_container!;
  runtime.succeedEffects.use_container = (input) => {
    effect(input);
    moveTo(runtime, 900);
  };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  const result = await runStep(GET(60), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^took 40 oak_log from the chest at 900 64 0; /u);
  assert.match(detailOf(result), /; you are 900 blocks east from where you started fetching: \{"skill":"go_to","x":0,"y":64,"z":0\} walks back/u);
});

test("a failed withdraw far away and then a failed gather still says how far the bot stands (review: after a stop, taken or not)", async () => {
  const runtime = chestRuntime([[900, 64, 0, "chest", "oak_log", 40]]);
  runtime.failNext.use_container = { error: "[CONTAINER_TRANSFER_FAILED] Could not withdraw: the chest holds none now", effect: () => moveTo(runtime, 900) };
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.";
  const result = await runStep(GET(20), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.doesNotMatch(detailOf(result), /took/u);
  assert.match(detailOf(result), /; you are 900 blocks east from where you started fetching: \{"skill":"go_to","x":0,"y":64,"z":0\} walks back/u);
});

test("an abort during the withdraw clears the heading it set (the watch is not left pointing at the chest)", async () => {
  const runtime = chestRuntime([[10, 64, 0, "chest", "oak_log", 74]]);
  const controller = new AbortController();
  runtime.durations.use_container = 2;
  const wait = runtime.wait.bind(runtime);
  runtime.wait = async (actionId) => {
    controller.abort();
    return wait(actionId);
  };
  const headings: ({ x: number; z: number } | null)[] = [];
  const result = await runStep(GET(20), contextFor(runtime, { signal: controller.signal, heading: (target) => headings.push(target) }));
  assert.equal(result.status, "stopped");
  assert.deepEqual(headings, [{ x: 10, z: 0 }, null]);
});
