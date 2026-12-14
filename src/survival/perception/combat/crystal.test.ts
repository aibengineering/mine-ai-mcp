import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { TestEndCombat as EndCombat, engagingCombat, unexpectedEngage } from "../../../test-support/combat.js";
import { type FakeBotOptions, createFakeBot, createFakeClock, entityBodyOf, itemOf } from "../../../test-support/fake-bot/index.js";
import type { CombatController } from "../../control/combat/contract.js";
import { CrystalObservation } from "./crystal.js";

import { createDestroyEndCrystalAction } from "../../../actions/destroy-end-crystal/index.js";
import { createNavigationRuntime, type NavigationRuntime } from "../../../navigation/index.js";
import { ActionRunner } from "../../../session/action-runner.js";
import { observation as navigationObservation, planningStart } from "../../../test-support/navigation.js";
import type { FootingRecovery } from "../../responses/footing.js";
import { crystalOpeningGoal } from "../../responses/end/crystal-openings.js";

/** The selected crystal #42 above the bot; the scene's blocks and carried items are the test's. */
function fixture(options: Pick<FakeBotOptions, "carried" | "cells" | "groundY" | "slots" | "clock" | "loadedColumns"> = {}) {
  const { bot, clock, combat, entities, server, world } = createFakeBot({
    ...options,
    server: { startAge: 100 },
    entities: { 42: { name: "end_crystal", position: new Vec3(30, 80, 0) } },
  });
  const target = bot.entities[42]!;
  // What the server does on each tick, numbered from the first, before the bot's own tick sees it.
  const script = { ticks: 0, onTick: (_tick: number) => {} };
  clock.onSlice("server", () => script.onTick(++script.ticks));
  const end = new EndCombat(bot, {} as NavigationRuntime, { needed: false } as FootingRecovery);
  const explode = () => bot._client.emit("explosion", { x: 30, y: 80, z: 0 });
  const run = <T>(action: Promise<T>) => clock.settle(action, 60_000);
  return { bot, clock, combat, entities, server, world, target, end, explode, script, run };
}

/** The server announces a dragon's breath cloud (entity 7) where the bot stands. */
function spawnBreathCloud(f: ReturnType<typeof fixture>): void {
  f.entities.spawn({ id: 7, name: "area_effect_cloud", position: f.bot.entity.position.clone(), metadata: { 8: 5, 10: { type: "dragon_breath" } } });
}

for (const change of ["identity", "dimension"] as const) {
  test(`a ${change} change cannot complete or reissue the selected crystal request`, async () => {
    const f = fixture();
    using observation = new CrystalObservation(f.bot, 42);
    observation.released(8);
    if (change === "identity") {
      // The server drops the crystal and announces another under the same number.
      f.entities.remove(42);
      f.entities.spawn({ id: 42, name: "end_crystal", position: f.target.position.clone() });
    } else f.bot.game.dimension = "the_nether";
    f.combat.kill(42);
    f.explode();
    assert.equal(observation.destroyed, false);
    const result = await f.run(f.end.crystal(42, new AbortController().signal, observation));
    assert.equal(result.outcome, "stopped");
    assert.equal(result.attacks, 1);
    assert.match(result.reason ?? "", change === "identity" ? /identity/ : /Dimension changed/);
  });
}

test("crystal removal does not end observation before a delayed explosion receipt", async () => {
  const f = fixture();
  using observation = new CrystalObservation(f.bot, 42);
  observation.released(8);
  f.server.stop();
  f.script.onTick = (tick) => {
    if (tick === 1) {
      f.entities.remove(42);
    }
    // Far beyond the old ten client-tick window, but the server has not advanced.
    if (tick === 35) f.explode();
  };
  const result = await f.run(f.end.crystal(42, new AbortController().signal, observation));
  assert.equal(result.outcome, "crystal_destroyed");
  assert.equal(result.attacks, 1);
  assert.equal(f.script.ticks, 35);
});

for (const removed of [false, true])
  test(`settled shot distinguishes a loaded miss from lost observation: ${removed}`, async () => {
    const f = fixture();
    using observation = new CrystalObservation(f.bot, 42);
    observation.released(8);
    // The server removes the crystal once; the ticks after it find it gone.
    f.script.onTick = (tick) => {
      if (removed && tick === 1) f.entities.remove(42);
    };
    const result = await f.run(f.end.crystal(42, new AbortController().signal, observation));
    // The server's 40 ticks of age arrive as two time packets a second apart: 40 client ticks (contract checks
    // world-age-per-second and wait-for-ticks-and-age; the old fake moved the age twice as fast, at 20 ticks).
    assert.equal(f.script.ticks, 40);
    assert.equal(result.outcome, removed ? "stopped" : "shot_missed");
  });

for (const reappears of [false, true]) test(`lost shot revisits the native site before settling; crystal reappears: ${reappears}`, async () => {
  const f = fixture({ groundY: null, cells: { "30,79,0": "bedrock" } });
  using observation = new CrystalObservation(f.bot, 42, "bow");
  observation.released(8);
  observation.shot!.settled = true;
  f.entities.remove(42);
  let visited = false;
  const navigation = { navigate: async () => {
    visited = true;
    f.bot.entity.position.set(10, 64, 0);
    return { status: "completed", elapsedMs: 1 } as const;
  } } as unknown as NavigationRuntime;
  f.script.onTick = () => {
    if (visited && reappears && f.bot.entities[42] === undefined) f.entities.spawn({ id: 42, name: "end_crystal", position: f.target.position.clone() });
  };
  const result = await f.run(new EndCombat(f.bot, navigation, { needed: false } as FootingRecovery).crystal(42, new AbortController().signal, observation));
  assert.equal(visited, true);
  assert.equal(result.outcome, reappears ? "shot_missed" : "crystal_destroyed");
  assert.equal(observation.destroyed, !reappears);
  if (!reappears) assert.match(result.reason!, /verified it empty/);
});

test("a successful dragon takeover resumes the same crystal request and retains a shot's receipts", async () => {
  const f = fixture();
  const runner = new ActionRunner();
  let attempts = 0;
  let first: CrystalObservation | null = null;
  const runEnd: CombatController["runEnd"] = async (request, signal) => {
    assert.equal(request.kind, "crystal");
    if (request.kind !== "crystal") throw new Error("wrong request");
    attempts++;
    if (attempts === 1) {
      first = request.observation;
      first.released(8);
      const cancelled = new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      const claim = runner.claim("dragon_reflex", "Dragon breath", async () => {
        f.entities.remove(42);
        f.explode();
        return { value: null, continuation: { kind: "resume" as const } };
      });
      assert.equal(claim.kind, "claimed");
      await cancelled;
      signal.throwIfAborted();
    }
    assert.equal(request.observation, first);
    return f.end.crystal(42, signal, request.observation);
  };
  const combat = engagingCombat(f.bot, unexpectedEngage, { runEnd });
  const result = await f.run(runner.run(createDestroyEndCrystalAction(f.bot, combat), { entity_id: 42 }));
  assert.equal(result.result.status, "succeeded");
  assert.equal(attempts, 2);
  assert.deepEqual(result.interruptions, ["Dragon breath"]);
  assert.equal(first!.attacks, 1);
  assert.equal(f.bot.listenerCount("entityDead"), 0);
  assert.equal(f.bot.listenerCount("time"), 0);
  assert.equal(f.bot._client.listenerCount("explosion"), 0);
});

test("caller cancellation while waiting for server progress is final and releases receipts", async () => {
  const f = fixture();
  const caller = new AbortController();
  let attempts = 0;
  const runEnd: CombatController["runEnd"] = async (request, signal) => {
    if (request.kind !== "crystal") throw new Error("wrong request");
    attempts++;
    request.observation.released(8);
    f.script.onTick = () => caller.abort("cancelled by user");
    return f.end.crystal(42, signal, request.observation);
  };
  const combat = engagingCombat(f.bot, unexpectedEngage, { runEnd });
  const result = await f.run(new ActionRunner().run(
    createDestroyEndCrystalAction(f.bot, combat),
    { entity_id: 42 },
    caller.signal,
  ));
  assert.equal(result.result.status, "cancelled");
  assert.ok("combat" in result.result, "Cancellation preserves the released shot's evidence.");
  if ("combat" in result.result) assert.equal(result.result.combat.attacks, 1);
  assert.equal(attempts, 1);
  assert.equal(f.bot._client.listenerCount("explosion"), 0);
});

test("explicit bow refuses before movement when ammunition is unavailable", async () => {
  const f = fixture({ carried: { bow: 1 } });
  let moves = 0;
  const navigation = {
    navigate: async () => {
      moves++;
      return { status: "completed", elapsedMs: 1 } as const;
    },
  } as unknown as NavigationRuntime;
  using observation = new CrystalObservation(f.bot, 42, "bow");
  const result = await f.run(new EndCombat(f.bot, navigation, { needed: false } as FootingRecovery).crystal(
    42,
    new AbortController().signal,
    observation,
  ));
  assert.equal(result.outcome, "weapon_unavailable");
  assert.match(result.reason ?? "", /CRYSTAL_BOW_UNAVAILABLE/);
  assert.equal(result.crystal?.usedWeapon, null);
  assert.equal(moves, 0);
});

// B4 (spec P4-17): any item of the family `arrow` (tag `arrows`) is ammunition, not the item `arrow` alone.
// Review 2026-11-07 S8: arrows held in the off-hand (slot 45) are ammunition too (vanilla shoots them first: unmeasured here).
const AMMUNITION: Record<string, Pick<FakeBotOptions, "carried" | "slots">> = {
  spectral_arrow: { carried: { bow: 1, spectral_arrow: 3 } },
  tipped_arrow: { carried: { bow: 1, tipped_arrow: 3 } },
  "arrow in the off-hand": { carried: { bow: 1 }, slots: { 45: { name: "arrow", count: 4 } } },
};
for (const [ammunition, held] of Object.entries(AMMUNITION)) {
  test(`explicit bow starts its approach with ${ammunition} as the only ammunition`, async () => {
    const f = fixture({ ...held, clock: createFakeClock({ mode: "mocked" }) });
    using _timers = f.clock.install();
    const navigation = {
      navigate: async () => ({ status: "failed", reason: "approach started", elapsedMs: 1 }) as const,
    } as unknown as NavigationRuntime;
    using observation = new CrystalObservation(f.bot, 42, "bow");
    const result = await f.run(new EndCombat(f.bot, navigation, { needed: false } as FootingRecovery).crystal(
      42,
      new AbortController().signal,
      observation,
    ));
    assert.notEqual(result.outcome, "weapon_unavailable");
    assert.equal(result.crystal?.usedWeapon, "bow");
  });
}

test("crystal bow search accepts distant clear shots without preferring a blocked closer stance", async () => {
  // A tower face between the near stance and the crystal; the far stance's ray passes above it.
  const tower = Object.fromEntries([71, 72, 73, 74, 75].flatMap((y) => [-2, -1, 0, 1, 2].map((z) => [`20,${y},${z}`, "obsidian"])));
  const f = fixture({ carried: { bow: 1, arrow: 8 }, groundY: null,
    cells: { ...tower, "10,63,0": "end_stone", "-15,63,0": "end_stone" }, clock: createFakeClock({ mode: "mocked" }) });
  using _timers = f.clock.install();
  f.bot.entity.position.set(10.5, 64, 0.5);
  await using runtime = createNavigationRuntime(f.bot);
  let matcherCalls = 0;
  f.bot.findBlocks = () => { matcherCalls++; return [new Vec3(-15, 63, 0)]; };
  let scores: number[] = [];
  const navigate: NavigationRuntime["navigate"] = async ({ goal }) => {
    const resolved = goal.resolve(navigationObservation(10, 64, 0));
    assert.equal(resolved.kind, "active");
    const near = planningStart(new Vec3(10, 64, 0), 0).node;
    const far = planningStart(new Vec3(-15, 64, 0), 0).node;
    assert.equal(resolved.isSatisfied(near, runtime.world), false);
    assert.equal(resolved.isSatisfied(far, runtime.world), true, "a clear shot over 30 horizontal blocks is eligible");
    scores = [resolved.heuristic(far), resolved.heuristic(near)];
    return { status: "stopped", reason: "search checked", elapsedMs: 1 } as const;
  };
  using observation = new CrystalObservation(f.bot, 42, "bow");
  await f.run(new EndCombat(f.bot, { ...runtime, navigate }, { needed: false } as FootingRecovery)
    .crystal(42, new AbortController().signal, observation));
  assert.equal(matcherCalls, 0, "the synchronous firing matcher never runs");
  assert.deepEqual(scores, [0, 100], "a 25-block approach scores 100 movement ticks");
});

for (const populated of [false, true]) test(populated ? "crystal hints keep 32 openings with stable ties"
  : "a crystal goal with zero hints still accepts and rechecks unsampled support", async () => {
  const cells: Record<string, string> = {};
  if (populated) {
    cells["6,63,0"] = cells["-6,63,0"] = "end_stone";
    for (let i = 0; i < 31; i++) cells[`${Math.floor(i / 7)},63,${i % 7 - 3}`] = "end_stone";
  }
  const { bot, clock, target, world } = fixture({ cells, groundY: null, clock: createFakeClock({ mode: "mocked" }) });
  using _timers = clock.install();
  bot.entity.position.set(0.5, 64, 0.5);
  await using runtime = createNavigationRuntime(bot);
  const active = (await crystalOpeningGoal({ bot, world: runtime.world, target: target.position, revision: "test",
    signal: new AbortController().signal, obsolete: () => false, eligible: () => true }))?.resolve(navigationObservation(0, 64, 0));
  assert.equal(active?.kind, "active");
  const at = (x: number) => planningStart(new Vec3(x, 64, 0), 0).node;
  const supported = (x: number) => active.isSatisfied(at(x), runtime.world);
  if (populated)
    assert.deepEqual([active.heuristic(at(6)), active.heuristic(at(-6)), supported(-6)], [0, 24, true]);
  else {
    assert.deepEqual([active.heuristic(at(0)), active.progress?.(at(0)), supported(0)], [0, 0, false]);
    const floor = new Vec3(0, 63, 0);
    world.setCell(floor, "end_stone");
    assert.equal(supported(0), true);
    world.setCell(floor, "air");
    assert.equal(supported(0), false);
  }
});

test("the timed opening slice abandons a cursor after it has visited an opening", async () => {
  const loadedColumns = Array.from({ length: 81 }, (_, i) => [Math.floor(i / 9) - 4, i % 9 - 4] as const);
  const { bot, clock, target } = fixture({ groundY: 63, loadedColumns });
  await using runtime = createNavigationRuntime(bot);
  const stop = new AbortController();
  let reads = 0, atAbort = 0;
  // Use the real event loop for compute slicing. The shared mocked clock does not advance during a synchronous slice.
  const goal = crystalOpeningGoal({ bot, world: runtime.world, target: target.position, revision: "test",
    signal: stop.signal, obsolete: () => false, eligible: () => {
      if (++reads !== 1) return false;
      setImmediate(() => { atAbort = reads; stop.abort(new Error("cancel during packed scan")); });
      return true;
    } });
  await assert.rejects(goal, /cancel during packed scan/);
  await clock.advance(50);
  assert.ok(atAbort > 0);
  assert.equal(reads, atAbort, "the abandoned cursor never evaluates another candidate");
});

test("explicit melee reports staircase supplies instead of falling back to a carried bow", async () => {
  // "30,76,0": the native core 4 under the crystal that the survey requires (first-entry-64510673-tower.fixture.json -42,85,-1, one radius-3 spike; spikeCells in crystal-staircase.test.ts)
  const f = fixture({ cells: { "30,79,0": "bedrock", "32,76,0": "obsidian", "30,76,0": "obsidian" }, carried: { bow: 1, arrow: 8, cobblestone: 32 } });
  f.target.position.set(30.5, 80, 0.5);
  let moves = 0;
  const navigation = {
    navigate: async () => {
      moves++;
      return { status: "failed", reason: "fixture has no pillar", elapsedMs: 1 } as const;
    },
  } as unknown as NavigationRuntime;
  using observation = new CrystalObservation(f.bot, 42, "melee");
  const result = await f.run(new EndCombat(f.bot, navigation, { needed: false } as FootingRecovery).crystal(
    42,
    new AbortController().signal,
    observation,
  ));
  assert.equal(result.outcome, "stopped");
  assert.equal(result.crystal?.usedWeapon, "melee");
  assert.match(result.reason ?? "", /CRYSTAL_STAIRCASE_SHORTFALL.*end_stone.*carrying 0/);
  assert.equal(observation.shot, null, "explicit melee never enters the bow release path");
  assert.equal(moves, 0, "resource preflight must run before starting the climb");
});

test("melee construction counts bot placements and recovered matching drops, not unrelated world changes", () => {
  const f = fixture();
  using observation = new CrystalObservation(f.bot, 42, "melee");
  observation.beginMelee();
  const air = f.bot.blockAt(new Vec3(2, 64, 0))!;
  f.world.setCell(air.position, "cobblestone");
  const otherStone = f.bot.blockAt(air.position)!;
  assert.equal(observation.scaffoldPlaced, 0, "another actor's observed world update is not our placement");

  f.bot.emit("blockPlaced" as "blockUpdate", air, otherStone);
  f.world.setCell(air.position, "air");
  assert.deepEqual(observation.meleeEvidence(), {
    ...observation.meleeEvidence(),
    scaffoldPlaced: 1,
    scaffoldRecovered: 0,
  });
  const cobblestone = () => itemOf(f.bot.registry, "cobblestone", 1);
  const farDrop = entityBodyOf(70, { name: "item", position: new Vec3(20, 64, 0), getDroppedItem: cobblestone });
  f.bot.emit("playerCollect", f.bot.entity, farDrop);
  assert.equal(observation.scaffoldRecovered, 0, "an unrelated pickup cannot recover the route scaffold");
  const routeDrop = entityBodyOf(71, { name: "item", position: air.position.offset(0.5, 0, 0.5), getDroppedItem: cobblestone });
  f.bot.emit("playerCollect", f.bot.entity, routeDrop);
  assert.equal(observation.scaffoldRecovered, 1);
});

test("cage digging matches a pre-observed iron-bar cell when completion reports replacement air", () => {
  const cage = new Vec3(30, 79, 1);
  const f = fixture({ groundY: null, cells: { "30,79,1": "iron_bars" } });
  using observation = new CrystalObservation(f.bot, 42, "melee");
  observation.beginMelee();
  // The dig's own update comes first, then Mineflayer's completion with the block now in the cell.
  f.world.setCell(cage, "air");
  const replacementAir = f.bot.blockAt(cage)!;
  f.bot.emit("diggingCompleted", replacementAir);
  f.bot.emit("diggingCompleted", replacementAir);
  assert.equal(observation.cageBlocksDug, 1, "one observed cage cell has only one completion receipt");
});

test("melee blast damage requires the selected crystal's damage packet and exact explosion receipt", () => {
  const f = fixture();
  using observation = new CrystalObservation(f.bot, 42, "melee");
  observation.beginMelee();
  f.explode();
  f.bot._client.emit("damage_event", {
    entityId: f.bot.entity.id,
    sourceTypeId: 0,
    sourceCauseId: 8,
    sourceDirectId: 8,
  });
  f.combat.setHealth(17);
  assert.equal(observation.explosionHealthLost, null, "mixed dragon damage remains unattributed");
  f.bot._client.emit("damage_event", {
    entityId: f.bot.entity.id,
    sourceTypeId: 0,
    sourceCauseId: 0,
    sourceDirectId: 43,
  });
  f.combat.setHealth(15);
  assert.equal(observation.explosionHealthLost, 2);
});

/**
 * A bow shot at the crystal with dragon breath arriving at tick 5: counts the draw's releases and the escapes, and
 * runs `onTick` (the crystal's fate) beside the server's own steps. The release is followed by the crystal's loss at
 * the next tick and its explosion two ticks after.
 */
async function shootThroughBreath(f: ReturnType<typeof fixture>, onTick: (ticks: number) => void) {
  const seen = { drawing: false, releases: 0, escapes: 0 };
  let releaseTick = -1;
  f.bot.activateItem = () => {
    seen.drawing = true;
  };
  const selectSlot = f.bot.setQuickBarSlot;
  f.bot.setQuickBarSlot = (slot) => {
    seen.drawing = false;
    selectSlot(slot);
  };
  f.bot.deactivateItem = () => {
    if (seen.drawing) {
      seen.releases++;
      releaseTick = f.script.ticks;
    }
    seen.drawing = false;
  };
  f.script.onTick = (ticks) => {
    onTick(ticks);
    if (ticks === 5) spawnBreathCloud(f);
    if (releaseTick >= 0 && ticks === releaseTick + 1) {
      f.entities.remove(42);
    }
    if (releaseTick >= 0 && ticks === releaseTick + 3) f.explode();
  };
  const navigation = {
    navigate: async () => {
      seen.escapes++;
      assert.equal(seen.drawing, false, "escape must not release a partial arrow");
      assert.equal(seen.releases, 0);
      f.entities.remove(7);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  using observation = new CrystalObservation(f.bot, 42);
  const result = await f.run(new EndCombat(f.bot, navigation, { needed: false } as FootingRecovery).crystal(
    42,
    new AbortController().signal,
    observation,
  ));
  return { ...seen, result };
}

test("breath cancels only the bow draw, escapes, then destroys the same crystal with one arrow", async () => {
  const f = fixture({ carried: { bow: 1, arrow: 3 }, clock: createFakeClock({ mode: "mocked" }) });
  using _timers = f.clock.install();
  const { escapes, releases, result } = await shootThroughBreath(f, () => undefined);
  assert.equal(escapes, 1);
  assert.equal(releases, 1);
  assert.equal(result.outcome, "crystal_destroyed");
  assert.equal(result.attacks, 1);
});

test("a crystal destroyed during the resumed draw cancels the draw without firing at its old position", async () => {
  const f = fixture({ carried: { bow: 1, arrow: 3 }, clock: createFakeClock({ mode: "mocked" }) });
  using _timers = f.clock.install();
  const { escapes, releases, result } = await shootThroughBreath(f, (ticks) => {
    if (ticks !== 15) return;
    f.entities.remove(42);
    f.explode();
  });
  assert.equal(escapes, 1);
  assert.equal(releases, 0);
  assert.equal(result.outcome, "crystal_destroyed");
  assert.equal(result.attacks, 0);
});

test("crystal request timing counts monotonic time: a 0.8 s wall step back leaves a 3000 ms first swing and a 2000 ms return", async () => {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  const { bot } = createFakeBot({ clock, entities: { 42: { name: "end_crystal", position: new Vec3(30, 80, 0) } } });
  using _installed = clock.install();
  // Live the two clocks read unrelated values (uptime vs epoch): a start taken on the wrong one cannot pass.
  clock.stepWallClock(5_000);
  using observation = new CrystalObservation(bot, 42);
  await clock.advance(3_000);
  clock.stepWallClock(-800);
  observation.recordSwing(true, 3, { cover: null, exposure: 0, damage: 0 });
  observation.beginReturn();
  await clock.advance(2_000);
  clock.stepWallClock(-800);
  observation.finishReturn(true);
  assert.deepEqual([observation.timeToFirstSwingMs, observation.returnTimeMs], [3_000, 2_000]);
});
