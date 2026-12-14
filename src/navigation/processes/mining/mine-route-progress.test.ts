// A collect attempt's route progress state: charges, progress resets, the backstop deadline and every exit.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import type { NavigationSearchSettled } from "../../index.js";
import {
  createMineRouteProgress, MINE_ROUTE_BACKSTOP_MS, MINE_ROUTE_SEARCH_LIMIT,
  type MineRouteProgress, type MineRoutingRefusal,
} from "./mine-route-progress.js";

/** The qualified backstop as a literal, so a changed constant turns the deadline cases red. */
const BACKSTOP_MS = 80_000;
/** Two registry block identities a search could not harvest. */
const STONE = 1;
const ANDESITE = 6;

type Evidence = readonly (readonly [number, number])[];

let searches = 0;

/** A terminal search with its own id; by default a failed one that met three stone cells no carried tool harvests. */
function search(kind: NavigationSearchSettled["kind"] = "failed", evidence: Evidence = [[STONE, 3]]): NavigationSearchSettled {
  searches += 1;
  return { searchId: `run-1:search:${searches}`, kind, unharvestable: new Map(evidence) };
}

function charge(progress: MineRouteProgress, count: number, evidence?: Evidence): void {
  for (let index = 0; index < count; index += 1) progress.searchSettled(search("failed", evidence));
}

interface Expiry {
  /** Milliseconds of clock since the scene began. */
  readonly atMs: number;
  /** World ticks the client had heard of since the scene began. */
  readonly ticks: number;
  readonly refusal: MineRoutingRefusal | null;
}

type Server = 20 | 10 | "stopped";

/**
 * A collection attempt's progress state on the fake clock beside a server of the given pace. Its owner records each
 * backstop expiry and, unless it `defers`, commits the refusal there.
 */
function attempt(options: { readonly server?: Server; readonly defers?: boolean } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const pace = options.server ?? 20;
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: pace === "stopped" ? 20 : pace } });
  if (pace === "stopped") server.stop();
  const startAge = bot.time.age;
  const timersBefore = clock.pendingGlobalTimers();
  const expiries: Expiry[] = [];
  const progress: MineRouteProgress = createMineRouteProgress({
    limit: MINE_ROUTE_SEARCH_LIMIT,
    backstopMs: MINE_ROUTE_BACKSTOP_MS,
    onBackstop: () => {
      const refusal = options.defers ? progress.pending() : progress.commitRefusal();
      expiries.push({ atMs: clock.now(), ticks: bot.time.age - startAge, refusal });
    },
  });
  return {
    clock, progress, expiries,
    /** Backstop timers the state holds now. */
    timers: () => clock.pendingGlobalTimers() - timersBefore,
    /** Move to `atMs` of clock, a second at a time. */
    until: (atMs: number) => clock.advance(atMs - clock.now(), 1_000),
    [Symbol.dispose]() {
      progress.dispose();
      installed[Symbol.dispose]();
    },
  };
}

function refusalOf(count: number, evidence: Evidence): MineRoutingRefusal {
  return { unproductiveSearches: count, limit: 4, unharvestable: new Map(evidence) };
}

test("three unproductive searches stay active and the fourth makes the refusal pending with the interval's evidence", () => {
  using scene = attempt();
  scene.progress.searchSettled(search("partial", [[STONE, 3]]));
  scene.progress.searchSettled(search("failed", [[ANDESITE, 2]]));
  scene.progress.searchSettled(search("partial", [[STONE, 5]]));
  assert.equal(scene.progress.pending(), null, "N-1 searches stay active");
  scene.progress.searchSettled(search("failed", []));
  assert.deepEqual(scene.progress.pending(), refusalOf(4, [[STONE, 8], [ANDESITE, 2]]));
});

test("a search reported twice under one id is charged once", () => {
  using scene = attempt();
  const repeated = search();
  for (let index = 0; index < 4; index += 1) scene.progress.searchSettled(repeated);
  charge(scene.progress, 2);
  assert.equal(scene.progress.pending(), null);
  charge(scene.progress, 1);
  assert.equal(scene.progress.pending()?.unproductiveSearches, 4);
});

test("searches that met nothing unharvestable never arm the guard or its backstop", async () => {
  using scene = attempt();
  charge(scene.progress, 3, []);
  charge(scene.progress, 3, [[STONE, 0]]);
  assert.equal(scene.progress.pending(), null);
  assert.equal(scene.timers(), 0, "an unarmed interval owns no backstop");
  await scene.until(3 * BACKSTOP_MS);
  assert.deepEqual(scene.expiries, []);
  charge(scene.progress, 1);
  assert.deepEqual(scene.progress.pending(), refusalOf(4, [[STONE, 3]]), "the count stops at the limit");
});

test("a committed refusal is returned once and nothing that arrives later changes it", () => {
  using scene = attempt();
  assert.equal(scene.progress.commitRefusal(), null, "nothing pending commits nothing");
  charge(scene.progress, 4);
  const committed = scene.progress.commitRefusal();
  charge(scene.progress, 4, [[ANDESITE, 40]]);
  scene.progress.progress({ kind: "inventory_gain" });
  assert.deepEqual(committed, refusalOf(4, [[STONE, 12]]));
  assert.equal(scene.progress.commitRefusal(), null);
  assert.equal(scene.progress.pending(), null);
  assert.equal(scene.timers(), 0);
});

test("progress before the commit withdraws a pending refusal and the attempt goes on counting", () => {
  using scene = attempt();
  charge(scene.progress, 4);
  scene.progress.progress({ kind: "confirmed_break" });
  assert.equal(scene.progress.pending(), null);
  assert.equal(scene.progress.commitRefusal(), null);
  charge(scene.progress, 4);
  assert.deepEqual(scene.progress.pending(), refusalOf(4, [[STONE, 12]]));
  scene.progress.searchSettled(search("complete"));
  assert.equal(scene.progress.pending(), null, "a route that reaches a target withdraws it too");
  assert.equal(scene.progress.commitRefusal(), null);
});

interface Source {
  readonly name: string;
  readonly act: (progress: MineRouteProgress) => void;
}

/** Everything that counts as productive progress. An ordinary break and the pinned body's ceiling break report alike. */
const PROGRESS_SOURCES: readonly Source[] = [
  { name: "a confirmed break (route step or overhead pin)", act: (progress) => progress.progress({ kind: "confirmed_break" }) },
  { name: "an inventory gain", act: (progress) => progress.progress({ kind: "inventory_gain" }) },
  { name: "a complete target-reaching search", act: (progress) => progress.searchSettled(search("complete")) },
  { name: "an arrival", act: (progress) => progress.progress({ kind: "arrival" }) },
  {
    name: "a new best target distance",
    act: (progress) => {
      progress.progress({ kind: "target_distance", blocks: 9 });
      progress.progress({ kind: "target_distance", blocks: 8.5 });
    },
  },
];

for (const source of PROGRESS_SOURCES) {
  test(`${source.name} at N-1 resets the count and the interval's evidence`, () => {
    using scene = attempt();
    charge(scene.progress, 3, [[ANDESITE, 7]]);
    source.act(scene.progress);
    charge(scene.progress, 4, []);
    assert.equal(scene.progress.pending(), null, "the earlier evidence no longer arms");
    charge(scene.progress, 1);
    assert.deepEqual(scene.progress.pending(), refusalOf(4, [[STONE, 3]]));
  });
}

test("only a strictly nearer target than the attempt's best is progress", () => {
  using scene = attempt();
  const measure = (blocks: number) => scene.progress.progress({ kind: "target_distance", blocks });
  charge(scene.progress, 3);
  measure(Number.NaN);
  measure(10);
  measure(10);
  measure(14); // the nearest candidate was dropped
  measure(10); // and admitted again
  measure(Number.POSITIVE_INFINITY);
  charge(scene.progress, 1);
  assert.equal(scene.progress.pending()?.unproductiveSearches, 4, "the first measurement is the baseline, not progress");
  measure(9.9);
  assert.equal(scene.progress.pending(), null);
  charge(scene.progress, 3);
  scene.progress.progress({ kind: "confirmed_break" });
  charge(scene.progress, 3);
  measure(9.9);
  charge(scene.progress, 1);
  assert.equal(scene.progress.pending()?.unproductiveSearches, 4, "the best distance survives a reset");
});

/** World ticks heard when the 80 000 ms backstop fires: the packet due in that instant has not arrived yet. */
const FIRST_DEADLINE: readonly { readonly server: Server; readonly ticks: number }[] = [
  { server: 20, ticks: 1_580 }, { server: 10, ticks: 780 }, { server: "stopped", ticks: 0 },
];

for (const { server, ticks } of FIRST_DEADLINE) {
  test(`the backstop runs from the first armed search and settles once (server ${server})`, async () => {
    using scene = attempt({ server });
    charge(scene.progress, 1);
    await scene.until(60_000);
    charge(scene.progress, 1);
    await scene.clock.advance(BACKSTOP_MS - 60_000 - 1, 1_000);
    assert.deepEqual(scene.expiries, []);
    await scene.clock.advance(1);
    assert.deepEqual(scene.expiries, [{ atMs: 80_000, ticks, refusal: refusalOf(2, [[STONE, 6]]) }]);
    await scene.until(3 * BACKSTOP_MS);
    assert.equal(scene.expiries.length, 1);
    assert.equal(scene.timers(), 0);
  });
}

interface Retirement {
  readonly name: string;
  /** Called at 60 000 ms, with the interval armed at 0 still running. */
  readonly retire: (progress: MineRouteProgress) => void;
  /** Where the fresh interval begins, and the world ticks heard when it ends, per server pace. */
  readonly freshFromMs: number;
  readonly ticks: Readonly<Record<Server, number>>;
}

/** After a reset the next armed search (70 000 ms) starts the fresh interval. */
const AFTER_NEXT_SEARCH = { freshFromMs: 70_000, ticks: { 20: 2_980, 10: 1_480, stopped: 0 } } as const;
/** A resume (60 000 ms) starts the fresh interval itself. */
const AT_RESUME = { freshFromMs: 60_000, ticks: { 20: 2_780, 10: 1_380, stopped: 0 } } as const;

const RETIREMENTS: readonly Retirement[] = [
  ...PROGRESS_SOURCES.map((source) => ({ name: source.name, retire: source.act, ...AFTER_NEXT_SEARCH })),
  { name: "a resume after a suspension", retire: (progress) => { progress.suspend(); progress.resume(); }, ...AT_RESUME },
];

for (const retirement of RETIREMENTS) {
  for (const server of [20, 10, "stopped"] as const) {
    test(`${retirement.name} retires the old deadline and one fresh interval settles once (server ${server})`, async () => {
      using scene = attempt({ server });
      charge(scene.progress, 1);
      await scene.until(60_000);
      retirement.retire(scene.progress);
      if (retirement.freshFromMs === 70_000) {
        assert.equal(scene.timers(), 0, "a reset leaves no timer until the next armed search");
        await scene.until(70_000);
        charge(scene.progress, 1);
      }
      await scene.until(100_000);
      charge(scene.progress, 1);
      const deadline = retirement.freshFromMs + BACKSTOP_MS;
      await scene.until(deadline - 1);
      assert.deepEqual(scene.expiries, [], "nothing at the old 80 000 ms deadline, nothing before the fresh one");
      await scene.clock.advance(1);
      assert.deepEqual(scene.expiries, [{ atMs: deadline, ticks: retirement.ticks[server], refusal: refusalOf(2, [[STONE, 6]]) }]);
      await scene.until(deadline + 2 * BACKSTOP_MS);
      assert.equal(scene.expiries.length, 1);
      assert.equal(scene.timers(), 0);
    });
  }
}

test("a backstop refusal stays provisional: it takes no more charges, and progress before the commit withdraws it", async () => {
  using scene = attempt({ defers: true });
  charge(scene.progress, 1);
  await scene.until(BACKSTOP_MS);
  charge(scene.progress, 2, [[ANDESITE, 40]]);
  assert.deepEqual(scene.progress.pending(), refusalOf(1, [[STONE, 3]]));
  scene.progress.progress({ kind: "confirmed_break" });
  assert.equal(scene.progress.pending(), null);
  assert.equal(scene.progress.commitRefusal(), null);
  charge(scene.progress, 1);
  await scene.until(2 * BACKSTOP_MS - 1);
  assert.equal(scene.expiries.length, 1);
  await scene.clock.advance(1);
  assert.equal(scene.expiries.length, 2, "the fresh interval expires on its own deadline");
});

test("a suspended attempt owns no timer, charges no search and has nothing pending; resume keeps its count", async () => {
  using scene = attempt();
  charge(scene.progress, 3);
  scene.progress.suspend();
  assert.equal(scene.timers(), 0);
  charge(scene.progress, 2, [[ANDESITE, 40]]);
  assert.equal(scene.progress.pending(), null);
  await scene.until(3 * BACKSTOP_MS);
  assert.deepEqual(scene.expiries, []);
  scene.progress.resume();
  assert.equal(scene.progress.pending(), null, "searches during the suspension were not charged");
  charge(scene.progress, 1);
  assert.deepEqual(scene.progress.pending(), refusalOf(4, [[STONE, 12]]));
  scene.progress.suspend();
  assert.equal(scene.progress.pending(), null, "a reflex holding the body defers the stop");
  assert.equal(scene.progress.commitRefusal(), null);
  scene.progress.resume();
  assert.deepEqual(scene.progress.pending(), refusalOf(4, [[STONE, 12]]));
});

test("a backstop that expired before a suspension does not come back stale on resume", async () => {
  using scene = attempt({ defers: true });
  charge(scene.progress, 1);
  await scene.until(BACKSTOP_MS);
  scene.progress.suspend();
  scene.progress.resume();
  assert.equal(scene.progress.pending(), null);
  await scene.until(2 * BACKSTOP_MS);
  assert.equal(scene.expiries.length, 2);
  assert.equal(scene.expiries[1]?.atMs, 160_000);
});

test("a resume without a suspension leaves the running deadline where it was", async () => {
  using scene = attempt();
  charge(scene.progress, 1);
  await scene.until(40_000);
  scene.progress.resume();
  await scene.until(BACKSTOP_MS);
  assert.deepEqual(scene.expiries.map((expiry) => expiry.atMs), [80_000]);
});

const SUSPENDED_PROGRESS: readonly Source[] = [
  { name: "an inventory gain", act: (progress) => progress.progress({ kind: "inventory_gain" }) },
  { name: "a complete search", act: (progress) => progress.searchSettled(search("complete")) },
];

for (const source of SUSPENDED_PROGRESS) {
  test(`${source.name} during a suspension resets the count and resume arms nothing`, async () => {
    using scene = attempt();
    charge(scene.progress, 3);
    scene.progress.suspend();
    source.act(scene.progress);
    scene.progress.resume();
    assert.equal(scene.timers(), 0);
    await scene.until(3 * BACKSTOP_MS);
    assert.deepEqual(scene.expiries, []);
  });
}

interface Exit {
  readonly name: string;
  /** Settlements the exit itself produces. */
  readonly settlements: number;
  readonly leave: (scene: ReturnType<typeof attempt>) => Promise<void>;
}

const EXITS: readonly Exit[] = [
  {
    name: "success", settlements: 0,
    leave: async ({ progress }) => { charge(progress, 3); progress.progress({ kind: "inventory_gain" }); progress.dispose(); },
  },
  {
    name: "a refusal committed on the count", settlements: 0,
    leave: async ({ progress }) => { charge(progress, 4); assert.notEqual(progress.commitRefusal(), null); },
  },
  {
    name: "a refusal committed by the backstop", settlements: 1,
    leave: async (scene) => { charge(scene.progress, 1); await scene.until(BACKSTOP_MS); },
  },
  {
    // A throwing cleanup's `finally` can dispose a second time.
    name: "a cancellation, disposed again by a throwing cleanup", settlements: 0,
    leave: async ({ progress }) => { charge(progress, 3); progress.dispose(); progress.dispose(); },
  },
  {
    name: "a cancellation while a reflex holds the body", settlements: 0,
    leave: async ({ progress }) => { charge(progress, 3); progress.suspend(); progress.dispose(); },
  },
];

for (const exit of EXITS) {
  test(`after ${exit.name} no deadline is left and late calls settle nothing`, async () => {
    using scene = attempt();
    await exit.leave(scene);
    assert.equal(scene.timers(), 0);
    charge(scene.progress, 4);
    scene.progress.progress({ kind: "arrival" });
    scene.progress.suspend();
    scene.progress.resume();
    charge(scene.progress, 1);
    assert.equal(scene.timers(), 0);
    assert.equal(scene.progress.pending(), null);
    assert.equal(scene.progress.commitRefusal(), null);
    await scene.until(scene.clock.now() + 3 * BACKSTOP_MS);
    assert.equal(scene.expiries.length, exit.settlements);
  });
}
