import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { CarriedCounts } from "../../test-support/carried-counts.js";
import { type FakeHarness, createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { reportNavigationDig } from "../../navigation/index.js";
import { parseNavigateRequest } from "../navigate/contract.js";
import { digCounterOf } from "../navigate/slow-walk.js";
import { parseEndPortalRequest, parseNetherPortalRequest } from "./contract.js";
import { forgetPersonalRespawn, personalRespawnObservation, recordPersonalRespawn } from "./respawn-knowledge.js";
import { portalSupplyWarning } from "./portal-policy.js";
import { beginPortalEntry, endRespawnProblem, enterPortalAction } from "./portal-entry.js";

/** Rewrite how many of `name` the harness's window carries, as the server's slot updates would. */
function carry(harness: FakeHarness, name: string, total: number): void {
  new CarriedCounts(harness.inventory, harness.bot.registry).set(harness.bot.registry.itemsByName[name]!.id, total);
}

test("portal inputs live only on their dedicated actions", () => {
  assert.throws(() => parseNavigateRequest({ x: 1, y: 64, z: 1, destination_dimension: "the_end" }));
  assert.deepEqual(parseNetherPortalRequest({ x: 1, y: 64, z: 1 }), {
    kind: "nether", x: 1, y: 64, z: 1, allowLowSupplies: false, respawnWithin: 128, allowDistantRespawn: false,
  });
  assert.deepEqual(parseEndPortalRequest({ x: 1, y: 64, z: 1 }), {
    kind: "end", x: 1, y: 64, z: 1, allowLowSupplies: false, respawnWithin: 128, allowDistantRespawn: false,
  });
  assert.equal(parseEndPortalRequest({ x: 1, y: 64, z: 1, respawn_within: 32, allow_distant_respawn: true }).respawnWithin, 32);
});

for (const cancel of [false, true, "timeout"] as const) {
  test(`portal entry releases its deadline after ${cancel}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot } = crossingBot({ clock, position: new Vec3(-0.5, 65, 0.5), groundY: 64 });
    const lifetime = new AbortController(), caller = new AbortController();
    clock.after(100, () => {
      bot.entity.position.x = 0.5;
      if (cancel !== "timeout") { bot.game.dimension = "the_end"; bot.emit("forcedMove"); }
    });
    const navigate = async () => { if (cancel === true) caller.abort(new Error("cancelled")); return { status: "completed" as const, elapsedMs: 0 }; };
    const work = enterPortalAction(bot, parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }), { signal: caller.signal }, { createMovements: () => ({}) as never, navigate }, lifetime.signal);
    if (cancel === true) await assert.rejects(work, /cancelled/); else {
      const result = await clock.settle(work, 30_000);
      assert.equal(result.status, cancel === "timeout" ? "failed" : "succeeded");
      assert.match("error" in result ? result.error : "", cancel === "timeout" ? /PORTAL_ENTRY_TIMEOUT/ : /^$/);
    }
    lifetime.abort();
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

/**
 * A bot in open air beside an End portal block at 0,64,0, carrying nothing. `controls` records every control the code
 * sets; `deathListeners` is the harness's own count of `death` listeners (its digging and physics each keep one), the
 * baseline a released request returns to.
 */
function crossingBot(options: Parameters<typeof createFakeBot>[0] = {}) {
  const controls = new Map<string, boolean>();
  const harness = createFakeBot({
    position: new Vec3(-2.5, 65, 0.5),
    groundY: null,
    cells: { "0,64,0": "end_portal" },
    ...options,
  });
  const { bot } = harness;
  const setControlState = bot.setControlState;
  bot.setControlState = (name, value) => {
    controls.set(name, value);
    setControlState(name, value);
  };
  return { bot, controls, harness, deathListeners: bot.listenerCount("death") };
}

test("portal action accepts only a server-positioned destination and releases observation with its lifetime", async () => {
  const { bot, deathListeners } = crossingBot();
  const lifetime = new AbortController();
  const result = await enterPortalAction(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
    {} as never,
    {
      createMovements: () => ({}) as never,
      navigate: async () => {
        bot.game.dimension = "the_end";
        bot.entity.position.set(100.5, 49, 0.5);
        bot.emit("forcedMove");
        return { status: "stopped", reason: "dimension changed", elapsedMs: 7 };
      },
    },
    lifetime.signal,
  );
  assert.equal(result.status, "succeeded");
  assert.equal(result.navigation.endDimension, "the_end");
  assert.equal(result.navigation.remainingDistance, null);
  assert.equal(bot.listenerCount("forcedMove"), 1);
  lifetime.abort();
  assert.equal(bot.listenerCount("forcedMove"), 0);
  assert.equal(bot.listenerCount("death"), deathListeners);
});

test("portal evidence reports missing dig tool families", async () => {
  for (const [slots, expected] of [
    [{ 36: { name: "wooden_pickaxe" } }, ["shovel", "axe"]],
    [{}, ["shovel", "pickaxe", "axe"]],
  ] as const) {
    const { bot } = crossingBot({ slots });
    const lifetime = new AbortController();
    try {
      const result = await enterPortalAction(bot,
        parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
        {} as never,
        { createMovements: () => ({}) as never, navigate: async () => ({ status: "stopped", reason: "no path", elapsedMs: 1 }) },
        lifetime.signal);
      assert.deepEqual(result.navigation.missingDigTools, expected);
    } finally { lifetime.abort(); }
  }
});

test("portal evidence carries the digs of the approach, and its dig counter goes with the lifetime", async () => {
  const { bot } = crossingBot();
  const lifetime = new AbortController();
  const result = await enterPortalAction(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
    {} as never,
    {
      createMovements: () => ({}) as never,
      navigate: async () => {
        reportNavigationDig(bot, { block: "stone", toolType: null, ms: 3000 });
        bot.game.dimension = "the_end";
        bot.entity.position.set(100.5, 49, 0.5);
        bot.emit("forcedMove");
        return { status: "stopped", reason: "dimension changed", elapsedMs: 7 };
      },
    },
    lifetime.signal,
  );
  assert.equal(result.navigation.digs.count, 1);
  assert.equal(result.navigation.digs.byHand, 1);
  lifetime.abort();
  reportNavigationDig(bot, { block: "stone", toolType: null, ms: 3000 });
  assert.equal(digCounterOf(bot, lifetime.signal).facts().count, 1, "a dig after the call settled is not counted");
});

test("portal action preserves caller cancellation and lifetime cleanup", async () => {
  const { bot, deathListeners } = crossingBot();
  const caller = new AbortController();
  const lifetime = new AbortController();
  const pending = enterPortalAction(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
    { signal: caller.signal } as never,
    {
      createMovements: () => ({}) as never,
      navigate: async ({ signal }) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true })),
    },
    lifetime.signal,
  );
  caller.abort(new Error("operator cancelled"));
  await assert.rejects(pending, /operator cancelled/);
  lifetime.abort();
  assert.equal(bot.listenerCount("forcedMove"), 0);
  assert.equal(bot.listenerCount("death"), deathListeners);
});

test("a portal approach settles tool loss before issuing entry and retains navigation resource evidence", async () => {
  const { bot, controls, harness } = crossingBot({ slots: { 36: { name: "diamond_pickaxe" }, 9: { name: "stone_pickaxe" } } });
  const { inventory } = harness;
  // The window's own listeners (the harness follows the held stack through it): the count a released request leaves.
  const updateSlotListeners = inventory.listenerCount("updateSlot");
  const lifetime = new AbortController();
  try {
    const result = await enterPortalAction(bot,
      parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }), {}, {
        createMovements: () => ({}) as never,
        navigate: async ({ onToolSelected, stopSignal }) => {
          onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
          carry(harness, "diamond_pickaxe", 0);
          await Promise.resolve();
          assert.equal(stopSignal?.aborted, true);
          return { status: "stopped", reason: "tool loss", elapsedMs: 1 };
        },
      }, lifetime.signal);
    assert.equal(result.status, "partial");
    assert.match("error" in result ? result.error : "", /TOOL_TIER_LOST.*family: pickaxe; stone_pickaxe remains/);
    assert.equal(controls.size, 0, "No portal entry was issued after the approach stopped.");
    assert.ok(result.navigation.scaffolding.some((stock) => stock.item === "end_stone"));
    assert.deepEqual(result.navigation.bucketDrops, { count: 0, waterRecovered: 0 });
  } finally { lifetime.abort(); }
  assert.equal(inventory.listenerCount("updateSlot"), updateSlotListeners);
});

test("an immediate return while still inside the arrival portal settles truthfully instead of waiting forever", async () => {
  const { bot } = crossingBot();
  bot.game.dimension = "the_end";
  bot.entity.position.set(0.5, 64, 0.5);
  const result = await enterPortalAction(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0 }),
    {} as never,
    { createMovements: () => ({}) as never, navigate: async () => { throw new Error("must not route"); } },
    new AbortController().signal,
  );
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.error : "", /PORTAL_ALREADY_INSIDE/);
});

test("a crossing observed during takeover resumes with its original destination and receipt", async () => {
  const { bot } = crossingBot();
  const lifetime = new AbortController();
  const attempt = new AbortController();
  let routes = 0;
  const resume = beginPortalEntry(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
    {
      createMovements: () => ({}) as never,
      navigate: async () => {
        routes++;
        bot.game.dimension = "the_end";
        bot.entity.position.set(100.5, 49, 0.5);
        bot.emit("forcedMove");
        attempt.abort(new Error("survival takeover"));
        throw attempt.signal.reason;
      },
    },
    lifetime.signal,
  );
  await assert.rejects(resume({ signal: attempt.signal } as never), /survival takeover/);
  const result = await resume({} as never);
  assert.equal(result.status, "succeeded");
  assert.equal(result.navigation.startDimension, "overworld");
  assert.equal(result.navigation.endDimension, "the_end");
  assert.equal(routes, 1, "resumption must not reinterpret the End arrival as an Overworld return");
  assert.equal(bot.listenerCount("forcedMove"), 1, "one request lifetime owns one observer");
  lifetime.abort();
  assert.equal(bot.listenerCount("forcedMove"), 0);
});

test("death makes a resumed portal request terminal instead of routing again or reporting timeout", async () => {
  const { bot } = crossingBot();
  const lifetime = new AbortController();
  const attempt = new AbortController();
  let routes = 0;
  const resume = beginPortalEntry(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
    {
      createMovements: () => ({}) as never,
      navigate: async () => {
        routes++;
        bot.emit("death");
        attempt.abort(new Error("death takeover"));
        throw attempt.signal.reason;
      },
    },
    lifetime.signal,
  );
  await assert.rejects(resume({ signal: attempt.signal } as never), /death takeover/);
  const result = await resume({} as never);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.error : "", /PORTAL_DIED/);
  assert.equal(routes, 1);
  lifetime.abort();
});

test("End guard refuses unknown, distant, and visibly missing bed evidence while allowing the explicit override", () => {
  const { bot, world } = createFakeBot();
  const request = parseEndPortalRequest({ x: 0, y: 64, z: 0 });
  assert.match(endRespawnProblem(bot, request, "the_end")!, /RESPAWN_UNKNOWN/);
  recordPersonalRespawn(bot, { x: 200, y: 64, z: 0 });
  world.setCell(new Vec3(200, 64, 0), "red_bed");
  assert.match(endRespawnProblem(bot, request, "the_end")!, /RESPAWN_DISTANT.*200\.00/);
  world.setCell(new Vec3(200, 64, 0), "air");
  assert.match(endRespawnProblem(bot, request, "the_end")!, /RESPAWN_STALE/);
  const override = parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true });
  assert.equal(endRespawnProblem(bot, override, "the_end"), null);
  assert.equal(endRespawnProblem(bot, request, "overworld"), null, "End return is exempt");
});

test("End guard reads the recorded bed by the beds tag: red_bed at the respawn cell is no stale problem, stone is", () => {
  const { bot, world } = createFakeBot({ version: "1.21.4" });
  const request = parseEndPortalRequest({ x: 0, y: 64, z: 0 });
  recordPersonalRespawn(bot, { x: 0, y: 64, z: 0 });
  world.setCell(new Vec3(0, 64, 0), "red_bed");
  assert.equal(endRespawnProblem(bot, request, "the_end"), null);
  world.setCell(new Vec3(0, 64, 0), "stone");
  assert.match(endRespawnProblem(bot, request, "the_end")!, /END_PORTAL_RESPAWN_STALE/);
});

test("supply thresholds count usable items and exempt return", () => {
  const harness = createFakeBot({ carried: { bread: 16, arrow: 32 } });
  const { bot } = harness;
  assert.equal(portalSupplyWarning(bot, "the_end"), null);
  carry(harness, "bread", 15);
  assert.match(portalSupplyWarning(bot, "the_nether")!, /15\/16/);
  assert.equal(portalSupplyWarning(bot, "overworld"), null);
});

test("B4: portal supplies count tipped and spectral arrows, and no avoided food", () => {
  const harness = createFakeBot({ carried: { bread: 16, arrow: 10, spectral_arrow: 12, tipped_arrow: 10, rotten_flesh: 20 } });
  assert.equal(portalSupplyWarning(harness.bot, "the_end"), null);
  carry(harness, "tipped_arrow", 9);
  assert.match(portalSupplyWarning(harness.bot, "the_end")!, /31\/32 arrows/);
  carry(harness, "tipped_arrow", 10);
  carry(harness, "bread", 4);
  assert.match(portalSupplyWarning(harness.bot, "the_nether")!, /4\/16/);
});

// Review 2026-11-07 S8 (the same pattern at another site): arrows held in the off-hand (slot 45) are carried arrows.
test("portal supplies count arrows held in the off-hand", () => {
  const { bot } = createFakeBot({ carried: { bread: 16, arrow: 20 }, slots: { 45: { name: "arrow", count: 12 } } });
  assert.equal(portalSupplyWarning(bot, "the_end"), null);
});

test("personal respawn knowledge is confirmed separately from world spawn and invalidated by spawnReset", () => {
  const { bot } = createFakeBot();
  bot.spawnPoint = new Vec3(0, 64, 0);
  assert.equal(personalRespawnObservation(bot), null);
  recordPersonalRespawn(bot, { x: 100, y: 65, z: 100 });
  assert.deepEqual(personalRespawnObservation(bot)?.position, { x: 100, y: 65, z: 100 });
  assert.deepEqual(bot.spawnPoint, new Vec3(0, 64, 0));
  bot.emit("spawnReset");
  assert.equal(personalRespawnObservation(bot), null);
});

test("forgetPersonalRespawn clears a record set on the foot (a resumed attempt) and one set on the head; it leaves a record naming another bed", () => {
  const { bot } = createFakeBot();
  const head = { x: 3, y: 64, z: 0 };
  const foot = { x: 2, y: 64, z: 0 };
  const cells = [new Vec3(3, 64, 0), new Vec3(2, 64, 0)];

  recordPersonalRespawn(bot, foot);
  assert.equal(forgetPersonalRespawn(bot, cells), true, "the record on the foot is cleared");
  assert.equal(personalRespawnObservation(bot), null);

  recordPersonalRespawn(bot, head);
  assert.equal(forgetPersonalRespawn(bot, cells), true, "the record on the head is cleared");
  assert.equal(personalRespawnObservation(bot), null);

  // One cell off on each axis from the foot (4,64,0 / 3,65,0 / 3,64,1 in turn): each is a different bed.
  for (const other of [{ x: 4, y: 64, z: 0 }, { x: 3, y: 65, z: 0 }, { x: 3, y: 64, z: 1 }]) {
    recordPersonalRespawn(bot, other);
    assert.equal(forgetPersonalRespawn(bot, cells), false, `a record naming another bed is not cleared: ${JSON.stringify(other)}`);
    assert.deepEqual(personalRespawnObservation(bot)?.position, other);
  }
});

test("portal_entry to the End after the respawn record was forgotten refuses with END_PORTAL_RESPAWN_UNKNOWN", () => {
  const { bot, world } = createFakeBot({ version: "1.21.4" });
  const request = parseEndPortalRequest({ x: 0, y: 64, z: 0 });
  world.setCell(new Vec3(0, 64, 0), "red_bed");
  recordPersonalRespawn(bot, { x: 0, y: 64, z: 0 });
  assert.equal(endRespawnProblem(bot, request, "the_end"), null, "a recorded bed lets the End entry go on");
  forgetPersonalRespawn(bot, [new Vec3(0, 64, 0), new Vec3(1, 64, 0)]);
  assert.match(endRespawnProblem(bot, request, "the_end")!, /END_PORTAL_RESPAWN_UNKNOWN/);
});

// Plan 2026-10-27-p1-monotonic-clock T5: the entry's elapsedMs is a duration, so it counts monotonic time.
for (const row of [
  { name: "a wall step back of 0.8 s in a 200 ms approach reports 200, never negative", legMs: 200, wallStepMs: -800 },
  { name: "a wall step forward of 1.2 s in a 3 s approach reports 3000", legMs: 3_000, wallStepMs: 1_200 },
]) {
  test(`a portal approach that throws reports its elapsedMs on monotonic time: ${row.name}`, async () => {
    const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
    using _installed = clock.install();
    // Live the two clocks read unrelated values (uptime vs epoch): a start taken on the wrong one cannot pass.
    clock.stepWallClock(5_000);
    const { bot } = crossingBot({ clock });
    const lifetime = new AbortController();
    const result = await clock.settle(
      enterPortalAction(
        bot,
        parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
        {} as never,
        {
          createMovements: () => ({}) as never,
          navigate: async () => {
            await clock.sleep(row.legMs / 2);
            clock.stepWallClock(row.wallStepMs);
            await clock.sleep(row.legMs / 2);
            throw new Error("engine fault");
          },
        },
        lifetime.signal,
      ),
      row.legMs + 1_000,
    );
    lifetime.abort();
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /engine fault/);
    assert.equal(result.navigation.elapsedMs, row.legMs);
  });
}
