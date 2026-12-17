import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { countedTurnYield } from "../../../test-support/counted-turn-yield.js";
import { type FakeHarness, createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { serverPacedWallMs } from "../../../world/world-age.js";
import type { Goal } from "../../index.js";
import { HuntTargeting, hunt, type EngagementOutcome, type HuntRequest, type HuntResult, type HuntTarget } from "./hunt-process.js";
import { WaterPursuitAllowance } from "./water-pursuit.js";

/**
 * A bot standing at the origin holding named entities. Every way this loop can
 * misread a route's outcome — walking forever after a mob that keeps its
 * distance, giving up on a species because one of them was behind a fence — is
 * a question a fake answers in a millisecond rather than in a live fixture.
 */
function fakeBot(entities: readonly { id: number; at: Vec3; name?: string }[], feet = new Vec3(0, 64, 0)): FakeHarness {
  return createFakeBot({
    position: feet,
    entities: Object.fromEntries(entities.map((entity) => [entity.id, { name: entity.name ?? "rabbit", position: entity.at }])),
  });
}

function request(overrides: Partial<HuntRequest> = {}): HuntRequest {
  return {
    matches: (entity) => entity.name === "rabbit",
    isSatisfied: () => false,
    movements: {} as HuntRequest["movements"],
    contactRange: 8,
    route: async () => ({ status: "completed", elapsedMs: 0 }),
    engage: async () => ({ kind: "defeated" }),
    ...overrides,
  };
}

/** Which entity a route was aimed at, read from the goal the process handed it. */
function aimedAt(bot: Bot, goal: Goal): number {
  const resolved = goal.resolve({
    position: bot.entity.position,
    entities: new Map(
      Object.values(bot.entities).map((entity) => [entity.id, { id: entity.id, position: entity.position }]),
    ),
  } as never);
  assert.equal(resolved.kind, "active");
  if (resolved.kind !== "active") throw new Error("unreachable");
  const id = /^near:\d+:entity:(\d+):/.exec(resolved.revision)?.[1];
  assert.ok(id, `unexpected goal revision ${resolved.revision}`);
  return Number(id);
}

/** A route that puts the bot beside whichever entity it was aimed at. */
function walkingRoute(bot: Bot): HuntRequest["route"] {
  return async (options) => {
    const target = bot.entities[aimedAt(bot, options.goal)]!;
    bot.entity.position.set(target.position.x - 1, target.position.y, target.position.z);
    return { status: "completed", elapsedMs: 0 };
  };
}

/** Real allowance and packet clock; route/engagement outcomes remain the process's existing injected seam. */
function waterFixture(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, server: { ticksPerSecond: rate, startAge: 0 },
    position: new Vec3(0, 64, 0), cells: { "20,64,0": "water", "30,64,0": "air", "40,64,0": "air" },
    entities: { 7: { name: "rabbit", position: new Vec3(20, 64, 0) },
      8: { name: "rabbit", position: new Vec3(30, 64, 0) },
      9: { name: "rabbit", position: new Vec3(40, 64, 0) } },
  });
  const lifetime = new AbortController();
  const create = () => new WaterPursuitAllowance(harness.bot,
    { limit: () => 60, requestedGain: () => 0, signal: lifetime.signal });
  return { ...harness, lifetime, create, packetMs: 20_000 / rate };
}

for (const rate of [20, 10]) {
  for (const stopped of [false, true]) test(`${rate} tps: in-flight water route joins on ${stopped ? "stopped-clock wall" : "server-tick"} expiry`, async () => {
    const f = waterFixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    f.entities.remove(8); f.entities.remove(9);
    const added = listenersAddedSince(f.bot);
    const result = await hunt(f.bot, request({ waterPursuit: allowance, signal: f.lifetime.signal, reconsiderApproach: true,
      route: async (options) => {
        if (stopped) { f.server.stop(); f.bot.physicsEnabled = false; }
        const age = f.bot.time.age;
        await f.clock.advance(stopped ? serverPacedWallMs(60) : 4 * f.packetMs);
        assert.equal(options.stopSignal?.aborted, true, "water expiry must stop the active route");
        assert.equal(f.bot.time.age, stopped ? age : 80);
        return { status: "stopped", reason: String(options.stopSignal?.reason), elapsedMs: 0 };
      },
    }));
    assert.equal(result.status, "unreachable");
    assert.match(result.reason ?? "", /60 active server ticks or 12 s.*water are excluded/);
    assert.match(result.reason ?? "", /20\.0,64\.0,0\.0, 20\.0 blocks away/);
    assert.equal(result.reason?.match(/Water pursuit made/g)?.length, 1, "local stop is explained once");
    assert.equal(result.reason?.match(/the target was last observed/g)?.length, 1);
    assert.equal(f.lifetime.signal.aborted, false);
    for (const event of ["physicsTick", "entityMoved"]) assert.equal(added(event), 0);
    f.world.setCell(new Vec3(20, 64, 0), "air");
    const next = await hunt(f.bot, request({ route: walkingRoute(f.bot) }));
    assert.equal(next.status, "no_targets", "the next independent pursuit can finish");
  });

  test(`${rate} tps: one-stop water id turnover keeps the request allowance`, async () => {
    const f = waterFixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    f.entities.remove(9);
    f.world.setCell(new Vec3(30, 64, 0), "water");
    const visited: number[] = [];
    const result = await hunt(f.bot, request({ waterPursuit: allowance,
      route: async (options) => {
        visited.push(aimedAt(f.bot, options.goal));
        await f.clock.advance(2 * f.packetMs);
        if (visited.length === 2) assert.equal(options.stopSignal?.aborted, true, "second id spends the remaining ticks");
        return { status: "stopped", reason: "one failed approach", elapsedMs: 0 };
      },
    }));
    assert.deepEqual(visited, [7, 8]);
    assert.equal(result.status, "unreachable");
    assert.match(result.reason ?? "", /water are excluded/);
    assert.match(result.reason ?? "", /one failed approach/);
  });

  test(`${rate} tps: resumed targeting preserves exclusion and reason without any local stop`, async () => {
    const f = waterFixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using leg = allowance.start(7, "route");
    await f.clock.advance(4 * f.packetMs);
    leg[Symbol.dispose]();
    f.entities.remove(8); f.entities.remove(9);
    const result = await hunt(f.bot, request({ waterPursuit: allowance,
      route: async () => { throw new Error("excluded water must not be routed"); },
    }));
    assert.equal(result.status, "unreachable");
    assert.match(result.reason ?? "", /60 active server ticks.*20\.0,64\.0,0\.0, 20\.0 blocks away/);
  });

  test(`${rate} tps: a generated fight stop stays distinct from a later ordinary dry failure`, async () => {
    const f = waterFixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    f.entities.remove(9);
    const result = await hunt(f.bot, request({ waterPursuit: allowance, contactRange: 50,
      engage: async (id) => {
        if (id === 7) {
          using leg = allowance.start(id, "fight");
          const remove = leg.observeActivity(() => true);
          try {
            await f.clock.advance(4 * f.packetMs);
            return { kind: "unreachable", reason: leg.reason(), waterStop: true };
          } finally { remove(); }
        }
        assert.equal(allowance.reason().match(/Water pursuit made/g)?.length, 1);
        return { kind: "unreachable", reason: "dry approach refused independently" };
      },
    }));
    assert.equal(result.status, "unreachable");
    assert.equal(result.reason?.match(/Water pursuit made/g)?.length, 1);
    assert.match(result.reason ?? "", /dry approach refused independently/);
  });

  test(`${rate} tps: a water-expired fight whose target moves before its leg ends tells the stop once`, async () => {
    const f = waterFixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    f.entities.remove(8); f.entities.remove(9);
    f.world.setCell(new Vec3(21, 64, 0), "water");
    const result = await hunt(f.bot, request({ waterPursuit: allowance, contactRange: 50, signal: f.lifetime.signal,
      engage: async (id) => {
        using leg = allowance.start(id, "fight");
        const remove = leg.observeActivity(() => true);
        try {
          await f.clock.advance(4 * f.packetMs);
          const reason = leg.reason();
          // The cod moves inside the water after the soft stop read its reason and before the leg is disposed.
          const cod = f.bot.entities[id]!;
          cod.position.set(21, 64, 0);
          f.bot.emit("entityMoved", cod);
          return { kind: "unreachable", reason, waterStop: true };
        } finally { remove(); }
      },
    }));
    assert.equal(result.status, "unreachable");
    assert.equal(result.reason?.match(/Water pursuit made/g)?.length, 1, "the expiry sentence is told once");
    assert.equal(result.reason?.match(/the target was last observed/g)?.length, 1, "the last-seen pair is told once");
    assert.match(result.reason ?? "", /21\.0,64\.0,0\.0, 21\.0 blocks away/);
  });

  test(`${rate} tps: an ordinary fight stop inside an expired allowance is kept as its own context`, async () => {
    const f = waterFixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    f.entities.remove(8); f.entities.remove(9);
    const result = await hunt(f.bot, request({ waterPursuit: allowance, contactRange: 50, signal: f.lifetime.signal,
      engage: async (id) => {
        using leg = allowance.start(id, "fight");
        const remove = leg.observeActivity(() => true);
        try { await f.clock.advance(4 * f.packetMs); } finally { remove(); }
        return { kind: "unreachable", reason: "dry fight refused independently" };
      },
    }));
    assert.equal(result.status, "unreachable");
    assert.equal(result.reason?.match(/Water pursuit made/g)?.length, 1);
    assert.equal(result.reason?.match(/the target was last observed/g)?.length, 1);
    assert.match(result.reason ?? "", /dry fight refused independently/);
  });

  for (const initial of ["air", "void", "formerly wet"] as const) test(`${rate} tps: expired ${initial} fallback uses a fresh route stop and current feet`, async () => {
    const f = waterFixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using first = allowance.start(7, "route");
    allowance.recordStop("ordinary refused approach");
    await f.clock.advance(4 * f.packetMs);
    first[Symbol.dispose]();
    if (initial === "formerly wet") {
      f.world.setCell(new Vec3(20, 64, 0), "air");
      f.entities.remove(8);
    } else f.world.setCell(new Vec3(30, 64, 0), initial);
    const visited: number[] = [];
    let satisfied = false;
    const result = await hunt(f.bot, request({ waterPursuit: allowance, isSatisfied: () => satisfied,
      route: async (options) => {
        const id = aimedAt(f.bot, options.goal);
        visited.push(id);
        assert.equal(options.stopSignal?.aborted, false, "dry fallback never inherits an aborted controller");
        if (id === 8) {
          f.world.setCell(new Vec3(30, 64, 0), "water");
          assert.equal(options.stopSignal?.aborted, true, "post-expiry watcher stops newly observed water");
          const reason = String(options.stopSignal?.reason);
          f.bot.entities[8]!.position.x += 0.5;
          return { status: "stopped", reason, elapsedMs: 0 };
        }
        await f.clock.advance(serverPacedWallMs(60));
        assert.equal(options.stopSignal?.aborted, false, "stationary dry fallback remains eligible");
        return walkingRoute(f.bot)(options);
      },
      engage: async () => { satisfied = true; return { kind: "defeated" }; },
    }));
    assert.equal(result.status, "satisfied");
    assert.deepEqual(visited, initial === "formerly wet" ? [7] : [8, 9]);
    assert.equal(allowance.reason().match(/Water pursuit made/g)?.length, 1);
    assert.equal(allowance.reason().match(/the target was last observed/g)?.length, 1);
    assert.match(allowance.reason(), /ordinary refused approach/);
  });

  for (const exit of ["callback", "throw"] as const) test(`${rate} tps: route charging pauses on ${exit} exit`, async () => {
    const f = waterFixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    f.entities.remove(8); f.entities.remove(9);
    const added = listenersAddedSince(f.bot);
    const failure = new Error("route cleanup failed");
    let satisfied = false;
    const pending = hunt(f.bot, request({ waterPursuit: allowance, reconsiderApproach: true, isSatisfied: () => satisfied,
      route: async (options) => {
        await f.clock.advance(2 * f.packetMs);
        if (exit === "throw") throw failure;
        return walkingRoute(f.bot)(options);
      },
      engage: async () => {
        await f.clock.advance(serverPacedWallMs(60) + 4 * f.packetMs);
        assert.equal(allowance.exhausted(), false, "the process never charges the whole engage callback");
        satisfied = true;
        return { kind: "defeated" };
      },
    }));
    if (exit === "throw") await assert.rejects(pending, (error) => error === failure);
    else assert.equal((await pending).status, "satisfied");
    await f.clock.advance(serverPacedWallMs(60) + 4 * f.packetMs);
    assert.equal(allowance.exhausted(), false, "a joined or thrown route cannot leave its water charge active");
    for (const event of ["physicsTick", "entityMoved"]) assert.equal(added(event), 0);
  });

  for (const race of ["expiry", "wet fallback"] as const) test(`${rate} tps: request abort wins ${race} even if the route returns normally`, async () => {
    const f = waterFixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    if (race === "wet fallback") {
      using _leg = allowance.start(7, "route");
      await f.clock.advance(4 * f.packetMs);
    }
    const cancelled = new Error("request cancelled");
    let satisfied = false;
    await assert.rejects(hunt(f.bot, request({ waterPursuit: allowance, signal: f.lifetime.signal, isSatisfied: () => satisfied,
      route: async () => {
        if (race === "expiry") await f.clock.advance(4 * f.packetMs);
        else f.world.setCell(new Vec3(30, 64, 0), "water");
        satisfied = true;
        f.lifetime.abort(cancelled);
        return { status: "stopped", reason: "local stop joined", elapsedMs: 0 };
      },
    })), (error) => error === cancelled);
  });

}

for (const presence of ["loaded", "gone", "invalid"] as const) {
  test(`a stopped engagement reports the final ${presence} target observation`, async () => {
    const { bot, entities: server } = fakeBot([{ id: 7, at: new Vec3(5, 64, 0) }]);
    bot.entities[7]!.isValid = true;
    const sightings: HuntTarget[] = [];
    const result = await hunt(
      bot,
      request({
        onTargets: (targets) => {
          sightings.push(...targets);
        },
        engage: async () => {
          await Promise.resolve();
          bot.entity.position.set(10, 64, 0);
          bot.entities[7]!.position.set(12, 65, 0);
          if (presence === "gone") server.remove(7);
          // Not on the shared fake: an entity the bot still lists but that is no longer valid (the server's removal deletes it from `bot.entities`, `entities.js` entityGone). Asked of the master: a scene that leaves a listed, invalid entity, or the row dropped.
          if (presence === "invalid") bot.entities[7]!.isValid = false;
          return { kind: "stopped", reason: "guard could not settle" };
        },
      }),
    );
    assert.equal(result.status, "stopped");
    assert.match(result.reason ?? "", presence === "loaded" ? /12,65,0, 2.2 blocks away/ : /5,64,0, 5.0 blocks away/);
    assert.deepEqual(
      sightings.at(-1),
      presence === "loaded"
        ? { id: 7, position: { x: 12, y: 65, z: 0 }, distance: Math.sqrt(5) }
        : { id: 7, position: { x: 5, y: 64, z: 0 }, distance: 5 },
    );
  });
}

test("one kill that satisfies the caller settles the hunt", async () => {
  const { bot } = fakeBot([{ id: 7, at: new Vec3(65, 64, 0) }]);
  let killed = false;
  const engaged: number[] = [];

  const result = await hunt(
    bot,
    request({
      isSatisfied: () => killed,
      route: walkingRoute(bot),
      engage: async (targetId) => {
        engaged.push(targetId);
        killed = true;
        return { kind: "defeated" };
      },
    }),
  );

  assert.deepEqual(result, { status: "satisfied", reason: null });
  assert.deepEqual(engaged, [7]);
});

test("nothing left to hunt settles with no targets and no reason, however the quarry went", async () => {
  const nothingMatched = await hunt(fakeBot([{ id: 7, at: new Vec3(3, 64, 0), name: "cow" }]).bot, request());
  assert.deepEqual(nothingMatched, { status: "no_targets", reason: null }, "nothing matching was ever loaded");

  const { bot } = fakeBot([{ id: 7, at: new Vec3(20, 64, 0) }]);
  const vanished = await hunt(
    bot,
    request({
      route: async () => {
        delete bot.entities[7];
        return { status: "stopped", reason: "Entity 7 is not currently observed.", elapsedMs: 1 };
      },
    }),
  );
  assert.deepEqual(vanished, { status: "no_targets", reason: null }, "a target lost during a route is not unreachable");
});

for (const distance of [4, 40]) {
  test(`resource preflight stops before movement or engagement at distance ${distance}`, async () => {
    const { bot } = fakeBot([{ id: 7, at: new Vec3(distance, 64, 0) }]);
    const result = await hunt(
      bot,
      request({
        preflight: () => "[COMBAT_BUILD_MATERIALS_MISSING] No usable building blocks remain.",
        route: async () => {
          throw new Error("must not approach before preflight");
        },
        engage: async () => {
          throw new Error("must not engage before preflight");
        },
      }),
    );
    assert.equal(result.status, "capability_blocked");
    assert.match(result.reason ?? "", /COMBAT_BUILD_MATERIALS_MISSING/);
  });
}

test("the announced targets carry every sighting the model needs, nearest first", async () => {
  const { bot } = fakeBot([
    { id: 7, at: new Vec3(65, 64, 3) },
    { id: 8, at: new Vec3(20, 64, 0) },
    { id: 9, at: new Vec3(300, 64, 0) },
  ]);
  const announcements: (readonly HuntTarget[])[] = [];

  const result = await hunt(
    bot,
    request({
      route: async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 }),
      onTargets: (targets) => {
        announcements.push(targets);
      },
    }),
  );

  assert.deepEqual(
    announcements[0]?.map((target) => ({ ...target, distance: Number(target.distance.toFixed(1)) })),
    [
      { id: 8, position: { x: 20, y: 64, z: 0 }, distance: 20 },
      { id: 7, position: { x: 65, y: 64, z: 3 }, distance: 65.1 },
      // A loaded target is a target however far off it is; the client's own
      // view is the bound, and a hunt that refused what the model can already
      // see would be inventing a smaller world than the one it reports.
      { id: 9, position: { x: 300, y: 64, z: 0 }, distance: 300 },
    ],
  );
  assert.equal(result.status, "unreachable");
});

test("enderman ranking keeps terrain priority inside a nearest-relative band for every candidate order", async () => {
  const candidates = [
    { id: 7, at: new Vec3(8, 64, 0) },
    { id: 8, at: new Vec3(10, 64, 0) },
    { id: 9, at: new Vec3(40, 64, 0) },
  ];
  for (const order of [candidates, [candidates[2]!, candidates[0]!, candidates[1]!], candidates.toReversed()]) {
    const { bot } = fakeBot(order);
    let killed = false;
    const engaged: number[] = [];
    await hunt(
      bot,
      request({
        reconsiderApproach: true,
        contactRange: 12,
        isSatisfied: () => killed,
        // Replays supported-ground preference: 9 is best, then 8, then 7.
        compareTargets: (left, right) => right.id - left.id,
        engage: async (id) => {
          engaged.push(id);
          killed = true;
          return { kind: "defeated" };
        },
      }),
    );
    assert.deepEqual(engaged, [8]);
  }
});

test("the nearest-relative band never promotes an explicit hazard tier", async () => {
  const { bot } = fakeBot([
    { id: 7, at: new Vec3(3, 64, 0) },
    { id: 8, at: new Vec3(40, 64, 0) },
  ]);
  let killed = false;
  const engaged: number[] = [];
  await hunt(
    bot,
    request({
      reconsiderApproach: true,
      contactRange: 50,
      isSatisfied: () => killed,
      targetTier: (entity) => (entity.id === 7 ? 1 : 0),
      engage: async (id) => {
        engaged.push(id);
        killed = true;
        return { kind: "defeated" };
      },
    }),
  );
  assert.deepEqual(engaged, [8]);
});

test("a target the pursuit cannot finish is given up on, and the next loaded one is hunted", async () => {
  const rows: {
    readonly name: string;
    readonly firstAt: Vec3;
    readonly stopsRoute?: boolean;
    readonly firstEngagement?: EngagementOutcome;
    readonly attempts: string[];
  }[] = [
    {
      name: "a route that stops",
      firstAt: new Vec3(20, 64, 0),
      stopsRoute: true,
      attempts: ["route:7", "route:8", "engage:8"],
    },
    {
      name: "a fight that cannot reach its target",
      firstAt: new Vec3(5, 64, 0),
      firstEngagement: { kind: "unreachable", reason: "Combat approach stopped: radius limit 32 reached" },
      attempts: ["engage:7", "route:8", "engage:8"],
    },
    {
      name: "a target lost to someone else's kill",
      firstAt: new Vec3(5, 64, 0),
      firstEngagement: { kind: "target_lost" },
      attempts: ["engage:7", "route:8", "engage:8"],
    },
  ];

  for (const row of rows) {
    const { bot } = fakeBot([
      { id: 7, at: row.firstAt },
      { id: 8, at: new Vec3(40, 64, 0) },
    ]);
    const walk = walkingRoute(bot);
    const attempts: string[] = [];
    let killed = false;

    const result = await hunt(
      bot,
      request({
        isSatisfied: () => killed,
        route: async (options) => {
          const id = aimedAt(bot, options.goal);
          attempts.push(`route:${id}`);
          if (row.stopsRoute && id === 7)
            return { status: "stopped", reason: "no path; closest node was 12,64,0", elapsedMs: 0 };
          return walk(options);
        },
        engage: async (targetId) => {
          attempts.push(`engage:${targetId}`);
          if (targetId === 7 && row.firstEngagement) return row.firstEngagement;
          killed = true;
          return { kind: "defeated" };
        },
      }),
    );

    assert.equal(result.status, "satisfied", row.name);
    assert.deepEqual(attempts, row.attempts, row.name);
  }
});

test("a second stop on the same target is final, and the reason names its last sighting", async () => {
  const rows: {
    readonly name: string;
    readonly at: Vec3;
    readonly route?: HuntRequest["route"];
    readonly engage?: HuntRequest["engage"];
    readonly attempts: number;
    readonly result: HuntResult;
  }[] = [
    {
      name: "a fight that ends without a verdict stops the hunt where the target stood",
      at: new Vec3(4, 64, 0),
      engage: async () => ({ kind: "stopped", reason: "the bot is too hurt to start this fight" }),
      attempts: 1,
      result: {
        status: "stopped",
        reason: "the bot is too hurt to start this fight; the target was last observed at 4,64,0, 4.0 blocks away",
      },
    },
    {
      name: "two unreachable fights with the same target",
      at: new Vec3(5, 64, 0),
      engage: async () => ({ kind: "unreachable", reason: "Combat approach stopped: radius limit 32 reached" }),
      attempts: 2,
      result: {
        status: "unreachable",
        reason:
          "Combat approach stopped: radius limit 32 reached; the target was last observed at 5,64,0, 5.0 blocks away",
      },
    },
    {
      name: "two stopped routes on the same target",
      at: new Vec3(65, 64, 3),
      route: async () => ({ status: "stopped", reason: "no path; closest node was 12,64,0", elapsedMs: 0 }),
      attempts: 2,
      result: {
        status: "unreachable",
        reason: "no path; closest node was 12,64,0; the target was last observed at 65,64,3, 65.1 blocks away",
      },
    },
  ];

  for (const row of rows) {
    const { bot } = fakeBot([{ id: 7, at: row.at }]);
    const selected: number[] = [];
    let attempts = 0;

    const result = await hunt(
      bot,
      request({
        onTargetChanged: ({ selected: target }) => {
          selected.push(target.id);
        },
        route: async (options) => {
          attempts += 1;
          if (!row.route) throw new Error("a target already inside contact range must not be walked to");
          return row.route(options);
        },
        engage: async (targetId) => {
          attempts += 1;
          if (!row.engage) throw new Error("the fight must not be reached from outside contact range");
          return row.engage(targetId);
        },
      }),
    );

    assert.equal(attempts, row.attempts, row.name);
    assert.deepEqual(selected, [7], `${row.name}: same-target retries are not retargets`);
    assert.deepEqual(result, row.result, row.name);
  }
});

test("a target that keeps its distance ends the pursuit instead of walking forever", async () => {
  const { bot } = fakeBot([{ id: 7, at: new Vec3(40, 64, 0) }]);
  let routes = 0;

  const result = await hunt(
    bot,
    request({
      route: async () => {
        routes += 1;
        // The bot closes ten blocks and the rabbit runs ten more: a route that
        // completes without ever arriving.
        bot.entity.position.translate(10, 0, 0);
        bot.entities[7]!.position.translate(10, 0, 0);
        return { status: "completed", elapsedMs: 0 };
      },
      engage: async () => {
        throw new Error("the fight must not be reached from outside contact range");
      },
    }),
  );

  assert.ok(routes <= 4, `expected the pursuit to end quickly, ran ${routes} routes`);
  assert.equal(result.status, "unreachable");
  assert.match(result.reason ?? "", /route completed without closing.*40\.0 blocks away/);
});

test("an approach switches to a substantially closer quarry on its bounded reconsideration tick", async () => {
  for (const rate of [null, 20, 10]) {
    const f = waterFixture(rate ?? 20);
    const { bot, clock } = f;
    using _timers = clock.install();
    using allowance = rate === null ? undefined : f.create();
    f.entities.remove(9);
    const changes: { id: number; reason: string }[] = [];
    let killed = false;

    const result = await hunt(
      bot,
      request({
        reconsiderApproach: true,
        ...(allowance && { waterPursuit: allowance }),
        isSatisfied: () => killed,
        onTargetChanged: ({ selected, reason }) => changes.push({ id: selected.id, reason }),
        route: async (options) => {
          const id = aimedAt(bot, options.goal);
          if (id === 7) {
            bot.entities[8]!.position.set(6, 64, 0);
            await clock.advance(1_000);
            assert.equal(options.stopSignal?.aborted, true);
            assert.equal(allowance?.exhausted() ?? false, false);
            return { status: "stopped", reason: String(options.stopSignal?.reason), elapsedMs: 1 };
          }
          return walkingRoute(bot)(options);
        },
        engage: async (id) => {
          assert.equal(id, 8);
          killed = true;
          return { kind: "defeated" };
        },
      }),
    );

    assert.equal(result.status, "satisfied");
    assert.deepEqual(changes, [
      { id: 7, reason: "Initial target selection." },
      { id: 8, reason: "closer target during approach" },
    ]);
  }
});

test("reconsideration sees a closer alternative through one retained approach stop", async () => {
  const { bot, clock } = fakeBot([
    { id: 7, at: new Vec3(20, 64, 0) },
    { id: 8, at: new Vec3(5, 64, 0) },
  ]);
  const engaged: number[] = [];
  let killed = false;

  await hunt(
    bot,
    request({
      reconsiderApproach: true,
      isSatisfied: () => killed,
      route: async (options) => {
        const id = aimedAt(bot, options.goal);
        if (id === 7) {
          bot.entities[8]!.position.set(2, 64, 0);
          await clock.advance(1_000);
          assert.equal(options.stopSignal?.aborted, true);
          return { status: "stopped", reason: String(options.stopSignal?.reason), elapsedMs: 1 };
        }
        return walkingRoute(bot)(options);
      },
      engage: async (id) => {
        engaged.push(id);
        if (engaged.length === 1) return { kind: "unreachable", reason: "first approach failed" };
        killed = true;
        return { kind: "defeated" };
      },
    }),
  );

  assert.deepEqual(engaged, [8, 8]);
});

test("reconsideration cannot replace a safe target with a closer hazardous target", async () => {
  const { bot, clock } = fakeBot([
    { id: 7, at: new Vec3(20, 64, 0) },
    { id: 8, at: new Vec3(30, 64, 0) },
  ]);
  const selected: number[] = [];
  let killed = false;

  await hunt(
    bot,
    request({
      reconsiderApproach: true,
      targetTier: (target) => (target.id === 8 ? 1 : 0),
      isSatisfied: () => killed,
      onTargetChanged: ({ selected: target }) => selected.push(target.id),
      route: async (options) => {
        bot.entities[8]!.position.set(4, 64, 0);
        await clock.advance(1_000);
        assert.equal(options.stopSignal?.aborted, false);
        return walkingRoute(bot)(options);
      },
      engage: async (id) => {
        assert.equal(id, 7);
        killed = true;
        return { kind: "defeated" };
      },
    }),
  );

  assert.deepEqual(selected, [7]);
});

test("a selected-target teleport stops its route and reports the distinct retarget reason", async () => {
  const { bot } = fakeBot([
    { id: 7, at: new Vec3(20, 64, 0) },
    { id: 8, at: new Vec3(25, 64, 0) },
  ]);
  const changes: { id: number; reason: string }[] = [];
  let killed = false;

  await hunt(
    bot,
    request({
      reconsiderApproach: true,
      isSatisfied: () => killed,
      onTargetChanged: ({ selected, reason }) => changes.push({ id: selected.id, reason }),
      route: async (options) => {
        if (aimedAt(bot, options.goal) === 7) {
          bot.entities[7]!.position.set(48, 64, 0);
          bot.emit("entityMoved", bot.entities[7]!);
          assert.equal(options.stopSignal?.aborted, true);
          return { status: "stopped", reason: String(options.stopSignal?.reason), elapsedMs: 1 };
        }
        return walkingRoute(bot)(options);
      },
      engage: async () => {
        killed = true;
        return { kind: "defeated" };
      },
    }),
  );

  assert.deepEqual(changes.at(-1), { id: 8, reason: "selected target teleported" });
});

test("small distance improvements do not thrash an active approach", async () => {
  const { bot, clock } = fakeBot([
    { id: 7, at: new Vec3(9, 64, 0) },
    { id: 8, at: new Vec3(10, 64, 0) },
  ]);
  const selected: number[] = [];
  let killed = false;

  await hunt(
    bot,
    request({
      reconsiderApproach: true,
      isSatisfied: () => killed,
      onTargetChanged: ({ selected: target }) => selected.push(target.id),
      route: async (options) => {
        bot.entities[8]!.position.set(-8, 64, 0);
        await clock.advance(1_000);
        assert.equal(options.stopSignal?.aborted, false);
        return walkingRoute(bot)(options);
      },
      engage: async () => {
        killed = true;
        return { kind: "defeated" };
      },
    }),
  );

  assert.deepEqual(selected, [7]);
});

test("one failed approach stops penalizing nearby quarry after it materially moves", async () => {
  for (const withWater of [false, true]) for (const distance of [3, 4]) {
    const f = waterFixture(20);
    using _timers = f.clock.install();
    using allowance = withWater ? f.create() : undefined;
    f.entities.remove(9);
    const targeting = new HuntTargeting(f.bot, request({ reconsiderApproach: true,
      ...(allowance && { waterPursuit: allowance }),
    }));
    targeting.stop(targeting.scan()[0]!, "target teleported onto the canopy");
    f.bot.entities[7]!.position.x += distance;
    assert.equal(targeting.scan()[0]?.id, distance === 4 ? 7 : 8,
      "only a material four-block move clears the stopped-approach rank");
  }
});

// Plan 2026-10-27-p1-monotonic-clock T4: the 30 s after which a stopped approach is forgotten counts monotonic time.
for (const row of [
  { name: "29 s of clock with a wall step forward of 1.2 s: the first stop is still held, so a second one is final", elapsedMs: 29_000, wallStepMs: 1_200, remaining: 0 },
  { name: "31 s of clock with a wall step back of 2 s: the first stop is forgotten, so a second one is the first again", elapsedMs: 31_000, wallStepMs: -2_000, remaining: 1 },
]) {
  test(`a stopped approach is forgotten after 30 s of monotonic time: ${row.name}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    const { bot } = createFakeBot({ position: new Vec3(0, 64, 0), clock, entities: { 7: { name: "rabbit", position: new Vec3(5, 64, 0) } } });
    using _timers = clock.install();
    const targeting = new HuntTargeting(bot, request({ reconsiderApproach: true }));
    targeting.stop(targeting.scan()[0]!, "first approach failed");
    await clock.advance(row.elapsedMs);
    clock.stepWallClock(row.wallStepMs);
    targeting.scan();
    targeting.stop({ id: 7, position: { x: 5, y: 64, z: 0 }, distance: 5 }, "second approach failed");
    assert.equal(targeting.scan().length, row.remaining);
  });
}

test("a hunt whose engagements all answer at once takes turns", async () => {
  // Ids away from the bot's own entity id, which a scan leaves out.
  const { bot } = fakeBot(Array.from({ length: 40 }, (_, index) => ({ id: 1_000 + index, at: new Vec3(2, 64, 0) })));
  const yields = countedTurnYield();
  let engagements = 0;
  const result = await hunt(bot, request({
    turnYield: yields.options,
    engage: async () => {
      engagements += 1;
      return { kind: "defeated" };
    },
  }));
  assert.equal(result.status, "no_targets");
  assert.equal(engagements, 40);
  assert.ok(yields.turns() >= 5, `${yields.turns()} turns for 40 iterations`);
});

for (const during of ["cancel", "quantity met"] as const) {
  test(`a ${during} landing during a hunt's turn ends it before the next engagement`, async () => {
    const { bot } = fakeBot([{ id: 1, at: new Vec3(2, 64, 0) }]);
    const cancel = new AbortController();
    let met = false;
    let engagements = 0;
    const turn = async () => {
      if (during === "cancel") cancel.abort(new Error("cancelled during the turn"));
      else met = true;
    };
    const ended = hunt(bot, request({
      signal: cancel.signal,
      isSatisfied: () => met,
      turnYield: { budgetMs: 0, turn },
      engage: async () => {
        engagements += 1;
        return { kind: "defeated" };
      },
    }));
    if (during === "cancel") await assert.rejects(ended, /cancelled during the turn/);
    else assert.equal((await ended).status, "satisfied");
    assert.equal(engagements, 0);
  });
}
