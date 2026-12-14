/**
 * A body in a cell refuses it, and the build looks at it once more where it would end short (LC4): real navigation and
 * real placements on the shared fake, the body a pig the server spawns and removes.
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import {
  AGE_HEARD_MS,
  createBodyCells,
  FEWEST_LOOK_TICKS,
  idleNow,
  keyOf,
  LEAVES_AFTER_TICKS,
  MOST_LOOK_TICKS,
  NO_WAIT_TICKS,
  passingPig,
} from "../../../test-support/body-cell-pigs.js";
import { setCarriedCount } from "../../../test-support/carried-counts.js";
import { createFakeBot, createFakeClock, type FakeBotOptions } from "../../../test-support/fake-bot/index.js";
import { placeBlock } from "../../../world/index.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../../world/world-age.js";
import { createMovements, createNavigationRuntime } from "../../runtime.js";
import { build, BuildProgress, type BuildCell, type BuildRequest, type BuildResult } from "./build-process.js";

const RATES = [20, 10] as const;
const FEET = new Vec3(0.5, 64, 0.5);
/** The cell a body stands in; B rests on it alone, C stands on the floor by itself. */
const A = new Vec3(2, 64, 0);
const B = new Vec3(2, 65, 0);
const C = new Vec3(0, 64, 2);
/** In the chunk west of the bot's, which `loadedColumns` leaves out, and within reach. */
const UNLOADED = new Vec3(-2, 64, 0);
/** Clock one build may take in a test: two stall bounds and room. */
const BUILD_BOUND_MS = 60_000;
const PLAYER_ID = 305;

const cellsAt = (...positions: Vec3[]): BuildCell[] => positions.map((position) => ({ position, blockName: "cobblestone" }));

/** The shared fake, a real navigation runtime and real placements, with the bodies the server holds. */
async function scene(ticksPerSecond: number, options: FakeBotOptions = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ position: FEET, carried: { cobblestone: 8 }, clock, server: { ticksPerSecond }, ...options });
  const { bot } = harness;
  const timers = clock.install();
  const navigation = createNavigationRuntime(bot);
  await clock.advance(AGE_HEARD_MS);

  const bodies = createBodyCells(harness);
  const request = (cells: BuildCell[], extra: Partial<BuildRequest> = {}): BuildRequest => ({
    cells,
    removeWrongBlocks: false,
    movements: (protectedCells) => createMovements(bot, { protectedCells }),
    route: navigation.navigate,
    breakInPlace: navigation.breakBlockInPlace,
    canSeeDig: () => true,
    place: async (placement) => {
      const cell = new Vec3(placement.expectedCells[0].x, placement.expectedCells[0].y, placement.expectedCells[0].z);
      return bodies.record(cell, () => placeBlock(bot, placement));
    },
    ...extra,
  });
  const run = (cells: BuildRequest, progress?: BuildProgress) => clock.settle(build(bot, cells, false, progress), BUILD_BOUND_MS);
  return {
    ...harness, ...bodies, clock, navigation, request, run,
    async [Symbol.asyncDispose]() {
      await navigation[Symbol.asyncDispose]();
      timers[Symbol.dispose]();
    },
  };
}

const states = (result: BuildResult) => result.cells.map(({ state }) => state.kind === "refused" ? `refused/${state.cause}` : state.kind);

for (const tps of RATES) {
  test(`a body that leaves its cell after the refusal is looked at again, and the cell resting on it is built (${tps} tps)`, async () => {
    await using world = await scene(tps);
    passingPig(world, A);
    const nothingLeft = idleNow(world);
    const result = await world.run(world.request(cellsAt(A, B)));
    assert.deepEqual([result.status, ...states(result)], ["complete", "correct", "correct"], result.reason ?? "");
    assert.deepEqual(world.tried(), [`${keyOf(A)} entity`, `${keyOf(A)} placed`, `${keyOf(B)} placed`]);
    assert.equal(world.bot.blockAt(B)?.name, "cobblestone");
    await nothingLeft();
  });

  test(`a cell already free where the build would end is tried again with no server tick waited (${tps} tps)`, async () => {
    await using world = await scene(tps);
    world.pigIn(A);
    world.hooks.after = (_cell, result) => { if (result.kind === "failed") world.pigOut(A); };
    const result = await world.run(world.request(cellsAt(A)));
    assert.deepEqual([result.status, ...states(result)], ["complete", "correct"], result.reason ?? "");
    const waited = world.attempts[1]!.askedAt - world.attempts[0]!.tick;
    assert.ok(waited <= NO_WAIT_TICKS, `server ticks from the refusal to the next placement: ${waited}`);
  });

  for (const body of ["pig", "player"] as const) {
    test(`a ${body} that stays gets one look of bounded length; once it leaves only a new build places the cell (${tps} tps)`, async () => {
      await using world = await scene(tps, { players: { Tester: { gamemode: 0 } } });
      if (body === "pig") world.pigIn(A);
      else world.entities.spawn({ id: PLAYER_ID, name: "player", username: "Tester", position: A.offset(0.5, 0, 0.5) });
      const progress = new BuildProgress();
      const gaveUp = await world.run(world.request(cellsAt(A)), progress);
      assert.deepEqual([gaveUp.status, ...states(gaveUp)], ["stopped", "refused/entity"]);
      const waited = world.server.gameTime - world.attempts[0]!.tick;
      assert.ok(waited >= FEWEST_LOOK_TICKS && waited <= MOST_LOOK_TICKS, `server ticks from the refusal to the end: ${waited}`);
      const [state] = gaveUp.cells.map((cell) => cell.state);
      if (body === "player") assert.match(state?.kind === "refused" ? state.reason : "", /overlaps player Tester .*ask Tester to step out/);

      if (body === "pig") world.pigOut(A);
      else world.entities.remove(PLAYER_ID);
      const sameRequest = await world.run(world.request(cellsAt(A)), progress);
      assert.deepEqual([states(sameRequest), world.attempts.length], [["refused/entity"], 1]);
      const fresh = await world.run(world.request(cellsAt(A)));
      assert.equal(fresh.status, "complete");
      assert.equal(world.bot.blockAt(A)?.name, "cobblestone");
    });
  }

  test(`a body back on every retry with no other work earns one look, and the run ends (${tps} tps)`, async () => {
    await using world = await scene(tps);
    world.pigIn(A);
    // It leaves after every refusal and is back for every retry: with no record of the look this never ends.
    world.hooks.after = () => world.afterTicks(LEAVES_AFTER_TICKS, () => world.pigOut(A));
    world.hooks.before = (_cell, triedBefore) => { if (triedBefore > 0) world.pigIn(A); };
    const result = await world.run(world.request(cellsAt(A)));
    assert.deepEqual([result.status, ...states(result)], ["stopped", "refused/entity"]);
    assert.equal(world.attempts.length, 2);
  });

  test(`after other confirmed work a cell a body refused again gets a new look (${tps} tps)`, async () => {
    await using world = await scene(tps);
    world.pigIn(A);
    world.pigIn(C);
    const leaveLater = (cell: Vec3) => world.afterTicks(LEAVES_AFTER_TICKS, () => world.pigOut(cell));
    world.hooks.before = (cell, triedBefore) => {
      // A's body is back for its first retry, and C's leaves then: C is the work done before A's next look.
      if (!cell.equals(A) || triedBefore !== 1) return;
      world.pigIn(A);
      world.pigOut(C);
    };
    world.hooks.after = (cell, result, triedBefore) => {
      if (cell.equals(A) && triedBefore === 0) leaveLater(A);
      if (cell.equals(C) && result.kind === "placed") leaveLater(A);
    };
    const result = await world.run(world.request(cellsAt(A, C)));
    assert.deepEqual([result.status, ...states(result)], ["complete", "correct", "correct"], result.reason ?? "");
    assert.deepEqual(world.tried(), [`${keyOf(A)} entity`, `${keyOf(C)} entity`, `${keyOf(A)} entity`, `${keyOf(C)} placed`, `${keyOf(A)} placed`]);
  });

  test(`a block dug since the last look earns a held cell a new look (${tps} tps)`, async () => {
    await using world = await scene(tps);
    world.pigIn(A);
    world.hooks.before = (_cell, triedBefore) => { if (triedBefore === 1) world.pigIn(A); };
    world.hooks.after = (_cell, result, triedBefore) => {
      if (result.kind !== "failed") return;
      // C fills with dirt while A's body is back: digging it out is the only work between the two looks.
      if (triedBefore === 1) world.world.setCell(C, "dirt");
      world.afterTicks(LEAVES_AFTER_TICKS, () => world.pigOut(A));
    };
    const cells = [...cellsAt(A), { position: C, blockName: "air" }];
    const result = await world.run(world.request(cells, {
      removeWrongBlocks: true,
      breakInPlace: async () => {
        world.world.setCell(C, "air");
        return { status: "broken" };
      },
    }));
    assert.deepEqual([result.status, result.dug, ...states(result)], ["complete", 1, "correct", "correct"], result.reason ?? "");
  });

  test(`a build ending on passes that change nothing looks at the held cell first (${tps} tps)`, async () => {
    await using world = await scene(tps, { loadedColumns: [[0, 0]] });
    passingPig(world, A);
    const result = await world.run(world.request(cellsAt(A, UNLOADED)));
    assert.deepEqual([result.status, ...states(result)], ["stopped", "correct", "unloaded"]);
    assert.match(result.reason ?? "", /passes changed nothing/);
  });

  for (const cut of ["an abort", "the bot's death"] as const) {
    test(`${cut} during the look throws once, leaves nothing behind, and the resumed build completes (${tps} tps)`, async () => {
      await using world = await scene(tps);
      const { bot } = world;
      const controller = new AbortController();
      const reason = new Error(cut);
      if (cut === "the bot's death") bot.once("death", () => controller.abort(reason));
      world.pigIn(A);
      world.hooks.after = (_cell, _result, triedBefore) => {
        if (triedBefore === 0) world.afterTicks(5, () => cut === "an abort" ? controller.abort(reason) : world.combat.setHealth(0));
      };
      const progress = new BuildProgress();
      const nothingLeft = idleNow(world);
      await assert.rejects(world.run(world.request(cellsAt(A), { signal: controller.signal }), progress), (error) => error === reason);
      assert.deepEqual([progress.placed, progress.refused.size, progress.bodyLooks.size, world.attempts.length], [0, 1, 0, 1]);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      await nothingLeft();

      // A death empties the inventory (`player-death-runtime-event`): the next life brings its blocks again.
      if (cut === "the bot's death") setCarriedCount(world.inventory, bot.registry, bot.registry.itemsByName.cobblestone!.id, 8);
      world.afterTicks(LEAVES_AFTER_TICKS, () => world.pigOut(A));
      const resumed = await world.run(world.request(cellsAt(A)), progress);
      assert.deepEqual([resumed.status, resumed.placed], ["complete", 1], resumed.reason ?? "");
    });
  }

  test(`a stop signal during the look ends the build with its reason and records no look (${tps} tps)`, async () => {
    await using world = await scene(tps);
    const stop = new AbortController();
    world.pigIn(A);
    world.hooks.after = () => world.afterTicks(5, () => stop.abort("enough for today"));
    const progress = new BuildProgress();
    const nothingLeft = idleNow(world);
    const result = await world.run(world.request(cellsAt(A), { stopSignal: stop.signal }), progress);
    assert.deepEqual([result.status, result.reason, ...states(result)], ["stopped", "enough for today", "refused/entity"]);
    assert.ok(world.server.gameTime - world.attempts[0]!.tick < FEWEST_LOOK_TICKS);
    assert.deepEqual([progress.bodyLooks.size, world.attempts.length], [0, 1]);
    assert.equal(getEventListeners(stop.signal, "abort").length, 0);
    await nothingLeft();
  });

  test(`a server stopped during the look ends it on the stopped-clock bound, the cell still refused (${tps} tps)`, async () => {
    await using world = await scene(tps);
    let stoppedAtMs = 0;
    world.pigIn(A);
    world.hooks.after = () => {
      world.server.stop();
      stoppedAtMs = world.clock.now();
    };
    const nothingLeft = idleNow(world);
    const result = await world.run(world.request(cellsAt(A)));
    assert.deepEqual([result.status, world.attempts.length, ...states(result)], ["stopped", 1, "refused/entity"]);
    const waited = world.clock.now() - stoppedAtMs;
    assert.ok(waited >= SERVER_CLOCK_STOPPED_MS && waited <= SERVER_CLOCK_STOPPED_MS + 1_000, `ms of stopped clock: ${waited}`);
    await nothingLeft();
  });

  for (const cause of ["placement", "policy", "route"] as const) {
    test(`a cell refused for ${cause} waits no server tick, whatever body stands in it (${tps} tps)`, async () => {
      await using world = await scene(tps);
      let refusedAt = 0;
      const far = new Vec3(20, 64, 0);
      const cell = cause === "route" ? far : A;
      world.pigIn(cell);
      const extra: Partial<BuildRequest> = cause === "route"
        ? { route: async () => { refusedAt = world.server.gameTime; return { status: "stopped", reason: "no path", elapsedMs: 0 }; } }
        : { place: async () => { refusedAt = world.server.gameTime; return { kind: "failed", error: "refused", ...(cause === "policy" && { cause }) }; } };
      const result = await world.run(world.request(cellsAt(cell), extra));
      assert.deepEqual([result.status, ...states(result)], ["stopped", `refused/${cause}`]);
      assert.ok(world.server.gameTime - refusedAt <= NO_WAIT_TICKS, `server ticks waited: ${world.server.gameTime - refusedAt}`);
    });
  }
}
