/** Real registered collect, mining and navigation through the runner's submit/retrieve boundary. */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { beginCollectBlock, createCollectBlockAction } from "../actions/collect-block/collect-block.js";
import { collectBlockResultSchema } from "../actions/collect-block/contract.js";
import { createMovements, createNavigationRuntime } from "../navigation/index.js";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeClock } from "../test-support/fake-bot/index.js";
import { caveReader } from "../world/cave.js";
import { armourPoints } from "../world/armour-points.js";
import { createDiscardedItems } from "../world/discarded-items.js";
import { mine } from "../navigation/processes/mining/mine-process.js";
import { ActionRunner } from "./action-runner.js";
import { AsyncActions } from "./async-actions.js";
import type { Continuation } from "./abort.js";

/** A measured two-high dry pocket under a stone roof; one reachable source keeps the witness minimal. */
function collectionFixture(clock: FakeClock, ticksPerSecond: number, block = "oak_log", mineRun = mine) {
  const harness = createFakeBot({ clock, server: { ticksPerSecond }, groundY: 70,
    carried: { wooden_pickaxe: 1, iron_chestplate: 1 },
    cells: { "0,64,0": "air", "0,65,0": "air", "1,66,0": block } });
  harness.server.setDayTime(1_000);
  const navigation = createNavigationRuntime(harness.bot);
  createMovements(harness.bot); // The shared break-plan cache observes inventory for the bot's lifetime.
  caveReader(harness.bot); // Column observers belong to the bot, not to an individual request.
  const runner = new ActionRunner({ clock, worldAge: () => harness.bot.time.age,
    position: () => ({ ...harness.bot.entity.position, dimension: harness.bot.game.dimension }) });
  const tick = () => runner.observePhysicsTick();
  harness.bot.on("physicsTick", tick);
  const service = new AsyncActions(runner, runner.run);
  const action = { ...createCollectBlockAction(harness.bot, navigation),
    begin: (request: Parameters<typeof beginCollectBlock>[2], lifetime: AbortSignal, observe: Parameters<typeof beginCollectBlock>[4]) =>
      beginCollectBlock(harness.bot, navigation, request, createDiscardedItems(), observe, lifetime, { mineRun, random: () => 0 }) };
  const added = listenersAddedSince(harness.bot);
  const clientAdded = listenersAddedSince(harness.bot._client);
  const inventoryAdded = listenersAddedSince(harness.bot.inventory);
  return { ...harness, navigation, runner, service, action, tick, added, clientAdded, inventoryAdded };
}
type Fixture = ReturnType<typeof collectionFixture>;

/** Submit the production action, retaining AsyncActions' actual execution ID. */
function submit(f: Fixture, submission: string, block = "oak_log") {
  const accepted = f.service.submit(f.action,
    { block_name: block, count: 2, max_distance: 8, cave_boldness: "steady" }, { submission_id: submission }, 1);
  if (accepted.state !== "accepted") assert.fail(accepted.error);
  return accepted.actionId;
}

/** Observe the attempt's real progress checkpoint, without sleeping past a server answer. */
async function untilBroken(f: Fixture, count = 1) {
  let stop = () => {};
  const observed = new Promise<void>((resolve) => {
    stop = f.clock.onSlice("physics", () => {
      const checkpoint = f.runner.request()?.evidence?.checkpoint;
      if (checkpoint && typeof checkpoint === "object" && "broken" in checkpoint && checkpoint.broken === count) resolve();
    });
  });
  try { await f.clock.settle(observed, 20_000); }
  finally { stop(); }
  assert.equal(f.world.blockAt(new Vec3(1, 66, 0))?.name, "air");
}

/** Await physical cleanup while always removing the test's ownership observer, including on timeout. */
async function untilTakeover(f: Fixture): Promise<void> {
  let remove = () => {};
  const observed = new Promise<void>((resolve) => {
    remove = f.runner.onOwnershipChange(() => {
      if (f.runner.status().owner === "takeover") resolve();
    });
  });
  try { await f.clock.settle(observed, 5_000); }
  finally { remove(); }
}

/** Retrieve only a settled action-owned result; a runtime failure must never masquerade as zero evidence. */
async function retrieve(f: Fixture, id: string) {
  await f.clock.settle(f.service.settled(), 10_000);
  const retrieved = await f.service.wait(id, 0);
  assert.equal(retrieved.state, "settled");
  if (retrieved.state !== "settled") throw new Error("collect result was not retrieved");
  const result = collectBlockResultSchema.parse(retrieved.output.result);
  assert.deepEqual(await f.service.wait(id, 0), retrieved, "retrieval never adds another receipt");
  return result;
}

/** The next real collection starts with empty counters and every retired deadline stays inert. */
async function assertNextAndCleanup(f: Fixture) {
  assert.deepEqual(f.runner.status(), { busy: false, activeAction: null, owner: "idle" });
  const next = await retrieve(f, submit(f, "next", "birch_log"));
  assert.equal(next.status, "failed");
  assert.deepEqual([next.collected.blocksBroken, next.collected.gained,
    next.collected.caves?.runs.map((run) => [run.brokeCave, run.brokeOpen, run.brokeUnknown])], [0, 0, [[0, 0, 0]]]);
  await f.clock.advance(600_000, 1_000);
  for (const event of ["physicsTick", "heldItemChanged", "entityAttributes", "blockUpdate", "death", "respawn"]) assert.equal(f.added(event), 0, event);
  for (const event of ["map_chunk", "unload_chunk"]) assert.equal(f.clientAdded(event), 0, event);
  assert.equal(f.inventoryAdded("updateSlot"), 0);
  assert.equal(f.clock.pendingGlobalTimers(), 0);
  assert.equal(f.bot.targetDigBlock, null);
  assert.ok(Object.values(f.bot.controlState).every((held) => !held));
}

for (const rate of [20, 10, "stopped"] as const) {
  test(`refilled gravel keeps physical budgets and distinct cave evidence with server ${rate}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const budgets: number[] = [];
    let broken!: () => void;
    const observeMine: typeof mine = (bot, request) => {
      budgets.push(request.maximumBreaks!);
      return mine(bot, { ...request, onBroken: (cell) => { request.onBroken?.(cell); broken(); } });
    };
    const f = collectionFixture(clock, rate === "stopped" ? 20 : rate, "gravel", observeMine);
    try {
      let nextBreak = new Promise<void>((resolve) => { broken = resolve; });
      const accepted = f.service.submit(f.action,
        { block_name: "gravel", count: 2, max_distance: 8, max_breaks: 5, cave_boldness: "steady" },
        { submission_id: "refilled" }, 1);
      if (accepted.state !== "accepted") assert.fail(accepted.error);
      for (const count of [1, 2]) {
        await clock.settle(nextBreak, 20_000);
        assert.equal(f.world.blockAt(new Vec3(1, 66, 0))?.name, "air");
        assert.ok(f.bot.time.age > 24_000, "mining ran against advancing world age");
        const age = f.bot.time.age;
        if (rate === "stopped") f.server.stop();
        let release!: (continuation: Continuation) => void;
        const verdict = new Promise<Continuation>((resolve) => { release = resolve; });
        const claim = f.runner.claim("hostile_reflex", "hostile interrupted collection", async () =>
          ({ value: null, continuation: await verdict }));
        assert.equal(claim.kind, "claimed");
        if (claim.kind !== "claimed") throw new Error("reflex did not claim the body");
        await untilTakeover(f);
        const checkpoint = f.runner.request()?.evidence?.checkpoint;
        assert.ok(checkpoint && typeof checkpoint === "object" && "broken" in checkpoint);
        assert.equal(checkpoint.broken, count);
        if (rate === "stopped") {
          assert.equal(f.bot.time.age, age);
          f.server.resume();
        }
        if (count === 1) f.world.setCell(new Vec3(1, 66, 0), "gravel");
        nextBreak = new Promise<void>((resolve) => { broken = resolve; });
        release({ kind: "resume" });
        await clock.settle(claim.outcome, 5_000);
      }
      const result = await retrieve(f, accepted.actionId);
      assert.equal(result.status, "partial");
      assert.equal(result.collected.blocksBroken, 2);
      assert.equal(result.collected.brokenAt.length, 2);
      assert.deepEqual(budgets, [5, 4, 3]);
      const caves = result.collected.caves!;
      assert.deepEqual([caves.brokeCave, caves.brokeOpen, caves.brokeUnknown], [1, 0, 0]);
      assert.deepEqual(caves.runs.map((run) => [run.brokeCave, run.brokeOpen, run.brokeUnknown]), [[1, 0, 0], [0, 0, 0], [0, 0, 0]]);
      await assertNextAndCleanup(f);
    } finally {
      f.bot.off("physicsTick", f.tick);
      await clock.settle(f.navigation.close(), 10_000);
    }
  });

  for (const ending of ["cancel", "death", "return", "cancel-during-reflex", "resume"] as const) {
    test(`real cave collect ${ending} retains its receipt with server ${rate}`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const f = collectionFixture(clock, rate === "stopped" ? 20 : rate);
      try {
        const id = submit(f, "first");
        await untilBroken(f);
        const age = f.bot.time.age;
        assert.ok(age > 24_000, "mining ran against advancing world age");
        if (rate === "stopped") f.server.stop();
        let reflexSignal: AbortSignal | undefined;
        if (ending === "cancel") f.service.cancel(id, "choose a different source");
        else if (ending === "death") f.runner.cancelActive("bot died", { kind: "death" });
        else {
          let release!: (continuation: Continuation) => void;
          const verdict = new Promise<Continuation>((resolve) => { release = resolve; });
          const claim = f.runner.claim("hostile_reflex", "hostile interrupted collection", async (signal) => {
            reflexSignal = signal;
            return { value: null, continuation: await verdict };
          });
          assert.equal(claim.kind, "claimed");
          if (claim.kind !== "claimed") throw new Error("reflex did not claim the body");
          // Advancing to the owner observes physical cleanup before the reflex can act.
          await untilTakeover(f);
          if (ending === "cancel-during-reflex") {
            f.service.cancel(id, "choose a different source");
            assert.equal(reflexSignal?.aborted, false, "cancelling the request leaves its reflex untouched");
          }
          if (ending === "resume") {
            if (rate === "stopped") f.server.resume();
            const attributes = new Promise<void>((resolve) => f.bot.once("entityAttributes", () => resolve()));
            await clock.settle(Promise.all([attributes, f.bot.equip(f.bot.inventory.items().find((item) => item.name === "iron_chestplate")!, "torso")]), 1_000);
            assert.deepEqual(armourPoints(f.bot), { armor: 6, toughness: 0 });
            // Existing measured world/inventory seams, no synthetic collect result or armour attributes.
            f.world.setCell(new Vec3(1, 65, 0), "oak_log");
            f.entities.spawn({ name: "item", position: f.bot.entity.position.clone(), item: { name: "oak_log", count: 1 } });
          }
          release(ending === "return" ? { kind: "return", reason: "look for another source" } : { kind: "resume" });
          await clock.settle(claim.outcome, 5_000);
          if (ending === "resume") {
            await untilBroken(f, 2);
            f.entities.spawn({ name: "item", position: f.bot.entity.position.clone(), item: { name: "oak_log", count: 1 } });
          }
        }
        const result = await retrieve(f, id);
        assert.equal(result.status, ending === "resume" ? "succeeded" : "cancelled");
        const caves = result.collected.caves!;
        assert.equal(caves.runs.length, ending === "resume" ? 2 : 1, JSON.stringify(result));
        assert.equal(caves.runs[0]!.exposure, 1);
        assert.equal(caves.runs[0]!.effectiveCaution, 1);
        assert.equal(caves.brokeCave, ending === "resume" ? 2 : 1);
        assert.equal(result.collected.blocksBroken, caves.brokeCave);
        if (ending === "resume") {
          assert.equal(caves.runs[1]!.exposure, 0.96);
          assert.equal(caves.runs[1]!.effectiveCaution, 1);
        } else {
          assert.equal(result.collected.gained, 0);
          assert.match("error" in result ? result.error : "", ending === "death" ? /bot died/ : ending === "return" ? /look for another source/
            : ending === "cancel-during-reflex" ? /hostile interrupted collection/ : /choose a different source/);
        }
        if (rate === "stopped" && ending !== "resume") {
          assert.equal(f.bot.time.age, age);
          f.server.resume();
        }
        if (reflexSignal) assert.equal(getEventListeners(reflexSignal, "abort").length, 0);
        await assertNextAndCleanup(f);
      } finally {
        f.bot.off("physicsTick", f.tick);
        await clock.settle(f.navigation.close(), 10_000);
      }
    });
  }
}
