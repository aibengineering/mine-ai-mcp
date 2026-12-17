/** Cancellation receipts cross the real action service, runtime client and body. */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { createCollectBlockAction } from "../../src/actions/collect-block/collect-block.js";
import { collectBlockResultSchema } from "../../src/actions/collect-block/contract.js";
import { createMovements, createNavigationRuntime } from "../../src/navigation/index.js";
import { ActionRunner } from "../../src/session/action-runner.js";
import { AsyncActions } from "../../src/session/async-actions.js";
import type { Continuation } from "../../src/session/abort.js";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeClock } from "../../src/test-support/fake-bot/index.js";
import { armourPoints } from "../../src/world/armour-points.js";
import { caveReader } from "../../src/world/cave.js";
import { Body, type ActOutcome } from "./body.js";
import { McpBotRuntime, type ToolClient } from "./runtime-client.js";

/** Build the real collection service and its runtime-to-Body bridge. */
function collectionBodyFixture(clock: FakeClock, ticksPerSecond: number) {
  const f = createFakeBot({ clock, server: { ticksPerSecond }, groundY: 70,
    carried: { wooden_pickaxe: 1, iron_chestplate: 1 },
    cells: { "0,64,0": "air", "0,65,0": "air", "1,66,0": "oak_log" } });
  f.server.setDayTime(1_000);
  const navigation = createNavigationRuntime(f.bot);
  createMovements(f.bot);
  caveReader(f.bot);
  const runner = new ActionRunner({ clock, worldAge: () => f.bot.time.age,
    position: () => ({ ...f.bot.entity.position, dimension: f.bot.game.dimension }) });
  const tick = () => runner.observePhysicsTick();
  f.bot.on("physicsTick", tick);
  const service = new AsyncActions(runner, runner.run);
  let draws = 0;
  const values = [0, 0.99, 0.1];
  const action = createCollectBlockAction(f.bot, navigation, undefined, () => values[draws++]!);
  const receipts: unknown[] = [];
  const client: ToolClient = { close: async () => {}, callTool: async ({ name, arguments: args = {} }) => {
    let data: unknown;
    if (name === "collect_block") {
      const { submission_id, wait_timeout_ms, rationale: _rationale, response_format: _format, ...input } = args;
      const accepted = service.submit(action, input, { submission_id: String(submission_id) }, 1);
      data = accepted.state === "accepted" ? await service.wait(accepted.actionId, Number(wait_timeout_ms)) : accepted;
    } else if (name === "wait_for_action") data = await service.wait(String(args.action_id), Number(args.timeout_ms));
    else if (name === "cancel_foreground_action") data = service.cancel(String(args.action_id), String(args.reason));
    else throw new Error(`unexpected tool ${name}`);
    if (typeof data === "object" && data !== null && "state" in data && data.state === "settled" && "output" in data) receipts.push(data.output);
    return { structuredContent: { response: { format: "json", data } } };
  } };
  const body = new Body(McpBotRuntime.over(client, "Ayla"), () => {});
  return { ...f, navigation, runner, service, tick, body, receipts, drawCount: () => draws,
    added: listenersAddedSince(f.bot), clientAdded: listenersAddedSince(f.bot._client), inventoryAdded: listenersAddedSince(f.bot.inventory) };
}
type Fixture = ReturnType<typeof collectionBodyFixture>;

/** Wait for the runner to record the requested number of broken blocks. */
async function waitForBrokenCount(f: Fixture, count: number) {
  let remove = () => {};
  const observed = new Promise<void>((resolve) => { remove = f.clock.onSlice("physics", () => {
    const checkpoint = f.runner.request()?.evidence?.checkpoint;
    if (checkpoint && typeof checkpoint === "object" && "broken" in checkpoint && checkpoint.broken === count) resolve();
  }); });
  try { await f.clock.settle(observed, 20_000); } finally { remove(); }
}

/** Wait for physical ownership to pass to the claimed reflex. */
async function waitForTakeover(f: Fixture) {
  let remove = () => {};
  const observed = new Promise<void>((resolve) => { remove = f.runner.onOwnershipChange(() => {
    if (f.runner.status().owner === "takeover") resolve();
  }); });
  try { await f.clock.settle(observed, 5_000); } finally { remove(); }
}

for (const rate of [20, 10, "stopped"] as const) for (const ending of ["cancel", "death", "resume"] as const) {
  test(`Body forwards real collect receipt after ${ending} at ${rate}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const f = collectionBodyFixture(clock, rate === "stopped" ? 20 : rate);
    const outcomes: (ActOutcome | null)[] = [];
    f.body.onAction = (_tool, _input, _ms, outcome) => outcomes.push(outcome);
    const controller = new AbortController();
    try {
      const first = f.body.act("collect_block", { block_name: "oak_log", count: 2, max_distance: 8, cave_boldness: "steady" }, "test", { signal: controller.signal });
      await waitForBrokenCount(f, 1);
      const age = f.bot.time.age;
      assert.ok(age > 24_000);
      if (rate === "stopped") f.server.stop();
      let reflexSignal: AbortSignal | undefined;
      if (ending === "cancel") controller.abort();
      else if (ending === "death") f.runner.cancelActive("bot died", { kind: "death" });
      else {
        let release!: (value: Continuation) => void;
        const verdict = new Promise<Continuation>((resolve) => { release = resolve; });
        const claim = f.runner.claim("hostile_reflex", "hostile interrupted collection", async (signal) => {
          reflexSignal = signal;
          return { value: null, continuation: await verdict };
        });
        assert.equal(claim.kind, "claimed");
        if (claim.kind !== "claimed") throw new Error("reflex did not claim the body");
        await waitForTakeover(f);
        if (rate === "stopped") f.server.resume();
        const attributes = new Promise<void>((resolve) => f.bot.once("entityAttributes", () => resolve()));
        await clock.settle(Promise.all([attributes, f.bot.equip(f.bot.inventory.items().find((item) => item.name === "iron_chestplate")!, "torso")]), 1_000);
        assert.deepEqual(armourPoints(f.bot), { armor: 6, toughness: 0 });
        f.world.setCell(new Vec3(1, 65, 0), "oak_log");
        f.entities.spawn({ name: "item", position: f.bot.entity.position.clone(), item: { name: "oak_log", count: 1 } });
        release({ kind: "resume" });
        await clock.settle(claim.outcome, 5_000);
        await waitForBrokenCount(f, 2);
        f.entities.spawn({ name: "item", position: f.bot.entity.position.clone(), item: { name: "oak_log", count: 1 } });
      }
      const outcome = await clock.settle(first, 10_000);
      assert.equal(outcomes.length, 1);
      assert.deepEqual(outcomes[0], outcome);
      assert.ok(f.receipts.length >= 1);
      for (const receipt of f.receipts) assert.deepEqual(outcome.result, (receipt as { result: unknown }).result);
      const result = collectBlockResultSchema.parse(outcome.result);
      assert.equal(result.status, ending === "resume" ? "succeeded" : "cancelled");
      assert.equal(result.collected.blocksBroken, ending === "resume" ? 2 : 1);
      assert.equal(result.collected.caves?.runs.length, ending === "resume" ? 2 : 1);
      assert.equal(result.collected.caves?.runs[0]?.exposure, 1);
      assert.equal(result.collected.caves?.runs[0]?.effectiveCaution, 1);
      assert.equal(result.collected.caves?.runs[0]?.risk?.chance, 0.9);
      assert.equal(result.collected.caves?.runs[0]?.risk?.draw, 0);
      if (ending === "resume") {
        assert.equal(result.collected.caves?.runs[1]?.exposure, 0.96);
        assert.equal(result.collected.caves!.runs[1]!.effectiveCaution, 0);
        assert.equal(result.collected.caves!.runs[1]!.risk?.chance, 0.845454545);
        assert.equal(result.collected.caves!.runs[1]!.risk?.draw, 0.99);
      }
      assert.equal(f.drawCount(), ending === "resume" ? 2 : 1);
      if (rate === "stopped" && ending !== "resume") { assert.equal(f.bot.time.age, age); f.server.resume(); }
      if (reflexSignal) assert.equal(getEventListeners(reflexSignal, "abort").length, 0);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
      for (const event of ["block_change", "multi_block_change"]) assert.equal(f.clientAdded(event), 0, event);
      const next = await clock.settle(f.body.act("collect_block", { block_name: "birch_log", count: 2, max_distance: 8, cave_boldness: "steady" }, "next"), 10_000);
      const nextResult = collectBlockResultSchema.parse(next.result);
      assert.deepEqual([nextResult.collected.blocksBroken, nextResult.collected.gained,
        nextResult.collected.caves?.runs.map((run) => [run.brokeCave, run.brokeOpen, run.brokeUnknown])], [0, 0, [[0, 0, 0]]]);
      assert.equal(nextResult.collected.caves?.runs[0]?.exposure, ending === "resume" ? 0.96 : 1);
      assert.equal(nextResult.collected.caves?.runs[0]?.risk?.chance, ending === "resume" ? 0.845454545 : 0.9);
      assert.equal(nextResult.collected.caves?.runs[0]?.risk?.draw, ending === "resume" ? 0.1 : 0.99);
      assert.equal(f.drawCount(), ending === "resume" ? 3 : 2);
      assert.equal(outcomes.length, 2);
      assert.equal(clock.pendingGlobalTimers(), 0);
      const completedOutcomes = [...outcomes];
      const retrievedReceipts = f.receipts.length;
      await clock.advance(600_000, 1_000);
      assert.deepEqual(outcomes, completedOutcomes);
      assert.equal(f.receipts.length, retrievedReceipts);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      for (const event of ["physicsTick", "heldItemChanged", "entityAttributes", "blockUpdate", "death", "respawn"]) assert.equal(f.added(event), 0, event);
      for (const event of ["map_chunk", "unload_chunk", "block_change", "multi_block_change"]) assert.equal(f.clientAdded(event), 0, event);
      assert.equal(f.inventoryAdded("updateSlot"), 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
      assert.equal(f.bot.targetDigBlock, null);
      assert.ok(Object.values(f.bot.controlState).every((held) => !held));
    } finally {
      f.bot.off("physicsTick", f.tick);
      await clock.settle(f.navigation.close(), 10_000);
    }
  });
}
