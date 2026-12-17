// navigation run: what each search plans with after a movement failure, the step field snapshot and a caged bot.
import { HORIZONTAL_TICKS_PER_BLOCK, exactBlockGoal, nearGoal } from "../goals/index.js";
import type { PlannedStep } from "../movements/movement.js";
import { createMovementPolicy } from "../movements/policy.js";
import { createNavigator } from "./navigator.js";
import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readOpenSections } from "../../diagnostics/freeze-watch-check.js";
import { activeFreezeViews, freezeClockMs, startFreezeWatch } from "../../diagnostics/freeze-watch.js";
import { FakeNavigationBot, flatWorld, observation, onEvent, settle } from "../../test-support/navigation.js";
import { type FakeBot, createFakeBot } from "../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { blockClass, observeMineflayerBlock } from "../mineflayer/world.js";
import { createMovements } from "../runtime.js";
import type { NavigationEvent } from "../telemetry/index.js";
import { MemoryWorld } from "../world/memory-world.js";
import { Vec3 } from "vec3";
import { walking, EARLY_COMMIT, OvershootingBot } from "./navigation-run-fixtures.test.js";

test("physical search resolves its goal and root pose from one fresh observation after taking the hold", async () => {
  for (const x of [0.85, 1.85]) {
    const bot = new FakeNavigationBot();
    bot.holdPosition = () => {
      bot.current = { ...observation(), position: { x, y: 63, z: 0.5 } };
      return () => {};
    };
    let roots = 0;
    const outcome = await settle(createNavigator({ world: flatWorld(), bot }), {
      goal: { resolve: (resolvedAt) => ({
        kind: "active", revision: "fresh-root", heuristic: (node) => Math.abs(3 - node.feet.x),
        isSatisfied: (node) => node.feet.x === 3,
        finish: (_state, _context, _dig, actual) => {
          if (actual) {
            roots++;
            assert.equal(actual, resolvedAt);
            assert.equal(actual.position.x, x);
          }
          return null;
        },
      }) }, policy: walking(),
    });
    assert.equal(outcome.kind, "completed");
    assert.equal(roots, 1);
  }
});

test("plan-ahead never receives an observed pose while its future root matches the moving body", async () => {
  const bot = new FakeNavigationBot();
  bot.current = observation(-5);
  let ahead = false;
  let speculative = 0;
  const goal = nearGoal({ x: 5, y: 63, z: 0 }, 0);
  const outcome = await settle(createNavigator({ world: flatWorld(), bot, telemetry: onEvent((event) => {
    if (event.kind === "search_started") ahead = event.reason === "segment_continuation";
  }) }), { goal: { resolve: (at) => {
    const resolved = goal.resolve(at);
    return resolved.kind === "invalid" ? resolved : { ...resolved, finish: (state, _context, _dig, actual) => {
      if (ahead) {
        bot.current = observation(state.node.feet.x, state.node.feet.y, state.node.feet.z);
        speculative++;
        assert.equal(actual, undefined);
      }
      return null;
    } };
  } }, policy: walking(), searchLimits: EARLY_COMMIT });
  assert.equal(outcome.kind, "completed");
  assert.ok(speculative > 0);
});

// ── Movement that does not go to plan ────────────────────────────────────────

const attempts = (outcome: { evidence: { movementAttempts: Readonly<Partial<Record<string, number>>> } }) =>
  Object.values(outcome.evidence.movementAttempts).reduce((total: number, count) => total + (count ?? 0), 0);

/** A region over a one-cell cage at the origin: dirt walls two high on all eight sides, over a stone floor. */
const CAGE: ProtectedRegion = { regionId: 1, dimension: "overworld", min: { x: -1, y: 62, z: -1 }, max: { x: 1, y: 66, z: 1 }, owner: "Theo", label: "house", heldBy: "Theo", peer: false };

function cagedBot(regions: readonly ProtectedRegion[]): FakeBot {
  const { bot } = createFakeBot({ username: "Theo", position: new Vec3(0.5, 63, 0.5), carried: { dirt: 16 } });
  setProtectedRegionsProvider(bot, () => regions);
  return bot;
}

function cageWorld(bot: FakeBot): MemoryWorld {
  const world = new MemoryWorld();
  const Block = blockClass(bot);
  for (let x = -5; x <= 5; x++) for (let z = -5; z <= 5; z++) for (let y = 62; y <= 66; y++) {
    const name = y === 62 ? "stone" : Math.max(Math.abs(x), Math.abs(z)) === 1 && y <= 64 ? "dirt" : "air";
    const block = observeMineflayerBlock(Block.fromStateId(bot.registry.blocksByName[name]!.defaultState, 0));
    if (block.kind !== "loaded") throw new Error(name);
    world.load({ x, y, z }, { stateId: block.stateId, collisionShapes: block.collisionShapes, traits: block.traits });
  }
  return world;
}

/** One run out of the cage. The fake bot cannot dig, so a route that is found still fails to be walked. */
async function leaveCage(bot: FakeBot, policy = createMovements(bot)) {
  const events: NavigationEvent[] = [];
  const navigator = createNavigator({ world: cageWorld(bot), bot: new FakeNavigationBot(), telemetry: onEvent((event) => events.push(event)) });
  const outcome = await settle(navigator, { goal: exactBlockGoal({ x: 4, y: 63, z: 0 }), policy });
  const opened = events.findIndex((event) => event.kind === "own_regions_opened");
  return {
    outcome,
    openings: events.filter((event) => event.kind === "own_regions_opened").length,
    routeAfterOpening: events.slice(Math.max(0, opened)).some((event) => event.kind === "route_committed"),
  };
}

test("a movement failure that reaches a new checkpoint stabilizes through a replacement search", async () => {
  class RecoveringBot extends FakeNavigationBot {
    failedOnce = false;
    override async prepareMovement(step: PlannedStep) {
      this.arrive(step.to);
      if (!this.failedOnce) {
        this.failedOnce = true;
        return {
          kind: "failed",
          observation: "The first movement stopped at its planned cell without settling.",
        } as const;
      }
      return { kind: "completed", arrival: step.to } as const;
    }
  }
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: new RecoveringBot(), createId: () => "recovering-run" }),
    {
      goal: exactBlockGoal({ x: 3, y: 63, z: 0 }),
      policy: walking(),
    },
  );
  assert.equal(outcome.kind, "completed");
  assert.equal(outcome.evidence.searches, 2);
  assert.equal(outcome.evidence.replans, 1);
  assert.equal(attempts(outcome), 3);
});

test("an observed overshoot skips the movement-only edge it already completed", async () => {
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: new OvershootingBot(), createId: () => "overshoot-run" }),
    {
      goal: exactBlockGoal({ x: 3, y: 63, z: 0 }),
      policy: walking(),
    },
  );
  assert.equal(outcome.kind, "completed");
  assert.equal(outcome.evidence.searches, 1);
  assert.equal(outcome.evidence.replans, 0);
  assert.equal(attempts(outcome), 2);
});

test("a calculation that fails after a movement failure reports what it was replanning around", async () => {
  let sealed = false;
  const observation_ = "The route planned to break with iron_pickaxe, which is not in the inventory.";
  class ToollessBot extends FakeNavigationBot {
    override async prepareMovement(step: PlannedStep) {
      this.arrive(step.to);
      sealed = true;
      return { kind: "failed", observation: observation_ } as const;
    }
  }
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: new ToollessBot(), createId: () => "replan-after-failure" }),
    {
      goal: exactBlockGoal({ x: 3, y: 63, z: 0 }),
      // Once the tool is gone, no step is affordable: the replan has nowhere to go.
      policy: createMovementPolicy({
        allowSprinting: false,
        decideStep: () =>
          sealed ? { kind: "prohibited", reason: "sealed in after the failure" } : { kind: "allowed" },
      }),
    },
  );
  assert.equal(outcome.kind, "failed");
  if (outcome.kind !== "failed") return;
  assert.equal(outcome.failure.kind, "no_path");
  if (outcome.failure.kind !== "no_path") return;
  assert.equal(outcome.failure.after?.observation, observation_);
});

test("each search plans with the scaffold the policy offers when that search starts", async () => {
  const world = flatWorld();
  // A four-block chasm across the whole world: no jump, drop, dig, or detour crosses it, only a bridge.
  for (const x of [1, 2, 3, 4])
    for (let z = -5; z <= 5; z += 1) for (const y of [59, 60, 61, 62]) world.load({ x, y, z }, { stateId: 0 });
  const bot = new FakeNavigationBot();
  bot.current = { ...observation(), inventory: new Map([[2, 4]]) };
  // The production policy reads its scaffold from the live inventory; the run
  // must read it when a search starts, not when the policy was made.
  let offered: { itemType: number; stateId: number; reserve: number } | null = null;
  const policy = Object.freeze({
    ...createMovementPolicy({ allowSprinting: false, allowParkour: false }),
    get scaffold() {
      return offered;
    },
  });
  const plans: (readonly PlannedStep[])[] = [];
  const navigator = createNavigator({
    world,
    bot,
    createId: () => "live-scaffold",
    telemetry: onEvent((event) => {
      if (event.kind === "route_committed") plans.push(event.plan.steps);
    }),
  });
  offered = { itemType: 2, stateId: 1, reserve: 0 };
  await settle(navigator, { goal: exactBlockGoal({ x: 5, y: 63, z: 0 }), policy });
  const placements =
    plans[0]?.flatMap((step) => step.operations.filter((operation) => operation.kind === "place")) ?? [];
  assert.equal(placements.length, 4);
  for (const operation of placements) if (operation.kind === "place") assert.equal(operation.placement.itemType, 2);
});

/** A chasm four blocks wide across the whole world: only a bridge of four crosses it. The bot carries `carried` of item type 2. */
function chasmRun(carried: number, reserve: number) {
  const world = flatWorld();
  for (const x of [1, 2, 3, 4])
    for (let z = -5; z <= 5; z += 1) for (const y of [59, 60, 61, 62]) world.load({ x, y, z }, { stateId: 0 });
  const bot = new FakeNavigationBot();
  bot.current = { ...observation(), inventory: new Map([[2, carried]]) };
  const policy = Object.freeze({
    ...createMovementPolicy({ allowSprinting: false, allowParkour: false }),
    scaffold: { itemType: 2, stateId: 1, reserve },
  });
  const events: NavigationEvent[] = [];
  const navigator = createNavigator({ world, bot, createId: () => "reserve", telemetry: onEvent((event) => events.push(event)) });
  return settle(navigator, { goal: exactBlockGoal({ x: 5, y: 63, z: 0 }), policy }).then((outcome) => ({ outcome, events }));
}

test("the run plans with the carried count less the reserve", async () => {
  // 5 carried, 2 kept back: 3 may be placed, the bridge needs 4.
  const short = await chasmRun(5, 2);
  assert.equal(short.outcome.kind, "failed");
  if (short.outcome.kind === "failed") assert.equal(short.outcome.failure.kind, "no_path");
  assert.equal(short.events.some((event) => event.kind === "route_committed"), false);
  // 5 carried, 1 kept back: 4 may be placed, exactly the bridge.
  const enough = await chasmRun(5, 1);
  const committed = enough.events.flatMap((event) => (event.kind === "route_committed" ? [event.plan] : []));
  assert.equal(committed[0]?.steps.flatMap((step) => step.operations.filter((operation) => operation.kind === "place")).length, 4);
  assert.equal(committed[0]?.complete, true);
  assert.equal(enough.events.some((event) => event.kind === "continuation_abandoned"), false, "the continuation check compares the reduced count with itself");
});

test("a run pushed back to where it began reports no progress after three routes", async () => {
  let executed = 0;
  // Every route walks to its cell and completes, and something moves the bot
  // back before the next observation, as water flow did beside a drop. The
  // inventory changes each time, so this is not the same search twice.
  class PushedBackBot extends FakeNavigationBot {
    override async prepareMovement(step: PlannedStep) {
      executed += 1;
      this.arrive({ x: 0, y: 63, z: 0 }, { ...observation(0, 63, 0), resourceRevision: `pushed:${executed}` });
      return { kind: "completed", arrival: { x: 0, y: 63, z: 0 } } as const;
    }
  }
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: new PushedBackBot(), createId: () => "pushed-back" }),
    {
      goal: exactBlockGoal({ x: 1, y: 63, z: 0 }),
      policy: walking(),
    },
  );
  assert.equal(outcome.kind, "failed");
  if (outcome.kind !== "failed") return;
  assert.equal(outcome.failure.kind, "no_progress");
  if (outcome.failure.kind !== "no_progress") return;
  assert.equal(outcome.failure.reason, "repeated_execution_checkpoint");
  assert.match(outcome.failure.observation, /3 executed routes in a row/);
  assert.equal(executed, 3);
});

test("a timed-out calculation carries its actual search statistics to the caller", async () => {
  const result = await settle(createNavigator({ world: flatWorld(), bot: new FakeNavigationBot() }), {
    goal: exactBlockGoal({ x: 100, y: 63, z: 0 }),
    policy: createMovementPolicy(),
    searchLimits: { failureTimeoutMs: 0 },
  });
  assert.equal(result.kind, "failed");
  if (result.kind !== "failed") return;
  assert.equal(result.failure.kind, "search_limit");
  if (result.failure.kind !== "search_limit") return;
  assert.equal(result.failure.search.visited, 1);
  assert.equal(result.failure.search.generated, 1);
  assert.equal(result.failure.search.slices, 1);
  assert.ok(result.failure.search.computeMs >= 0);
});

// ── The registered step field ────────────────────────────────────────────────

test("each search freezes one step field snapshot, and a request may opt out of the field altogether", async () => {
  // Every search's reads land in the bucket opened when it started, so a
  // snapshot leaking from one search into another shows up as two fingerprints
  // in one bucket.
  const buckets: Array<Set<string>> = [];
  let snapshots = 0;
  const navigator = createNavigator({
    world: flatWorld(),
    bot: new FakeNavigationBot(),
    createId: () => "field-freeze",
    telemetry: onEvent((event) => {
      if (event.kind === "search_started") buckets.push(new Set());
    }),
  });
  navigator.setStepFieldProvider(() => {
    snapshots += 1;
    const fingerprint = `snapshot-${snapshots}`;
    return {
      costAt: () => {
        buckets.at(-1)?.add(fingerprint);
        return 0;
      },
      fingerprint,
    };
  });
  const outcome = await settle(navigator, {
    goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
    policy: walking(),
    searchLimits: EARLY_COMMIT,
  });
  assert.equal(outcome.kind, "completed");
  if (outcome.kind !== "completed") return;
  assert.ok(outcome.evidence.searches > 1, `expected several searches, saw ${outcome.evidence.searches}`);
  // Asked once per search: not once per run, which two live searches would
  // share, and not once per cell, which would let a mob move mid-search.
  assert.equal(snapshots, outcome.evidence.searches);
  for (const [index, used] of buckets.entries()) {
    assert.ok(used.size <= 1, `search ${index} read ${used.size} snapshots: ${[...used].join(", ")}`);
  }

  // What combat's approach, cover, and evade routes say. They walk toward the
  // thing the field prices, so the provider is never consulted for them.
  const asked = snapshots;
  await settle(navigator, { goal: nearGoal({ x: 3, y: 63, z: 0 }, 0), policy: walking(), stepField: null });
  assert.equal(snapshots, asked);
});

test("the step field's fingerprint is part of a search's identity", async () => {
  const navigator = createNavigator({
    world: flatWorld(),
    bot: new FakeNavigationBot(),
    createId: () => "field-identity",
  });
  navigator.setStepFieldProvider(() => ({ costAt: () => 0, fingerprint: "zombie@2,63,0" }));
  const outcome = await settle(navigator, {
    // A cell outside the loaded world, so the search reports no path, and a
    // process that asks to carry on regardless: the run then plans the very
    // same question a second time, which is the repeat the identity catches.
    goal: exactBlockGoal({ x: 20, y: 63, z: 0 }),
    policy: walking(),
    onCalculationFailure: () => ({ kind: "continue" }),
  });

  assert.equal(outcome.kind, "failed");
  if (outcome.kind !== "failed") return;
  assert.equal(outcome.failure.kind, "no_progress");
  if (outcome.failure.kind !== "no_progress") return;
  assert.equal(outcome.failure.reason, "repeated_search");
  // A field that has moved is a different question, not the run going in
  // circles, so the fingerprint has to be in the identity that says so.
  assert.match(outcome.failure.observation, /\|field:zombie@2,63,0$/);
});

// ── The dark price (plan 2026-12-11-l5-death-trips-a2 Task 2) ────────────────

/** A policy whose dark price is a spy: how often it was built, from which cells, and the fingerprint it gives. */
function darkSpyPolicy(fingerprint = "dark:test") {
  const starts: Array<{ x: number; y: number; z: number }> = [];
  const policy = createMovementPolicy({
    allowSprinting: false,
    darkStepPrice: (start) => {
      starts.push(start);
      return { costAt: () => 0, fingerprint, heuristicScale: 1, progressScale: 1 };
    },
  });
  return { policy, starts };
}

test("each search builds its dark price once, from the cell it starts in; a request may opt out, and an escape is never given one", async () => {
  const { policy, starts } = darkSpyPolicy();
  const navigator = createNavigator({ world: flatWorld(), bot: new FakeNavigationBot(), createId: () => "dark-once" });
  const outcome = await settle(navigator, { goal: nearGoal({ x: 5, y: 63, z: 0 }, 0), policy, searchLimits: EARLY_COMMIT });
  assert.equal(outcome.kind, "completed");
  if (outcome.kind !== "completed") return;
  assert.ok(outcome.evidence.searches > 1, `expected several searches, saw ${outcome.evidence.searches}`);
  assert.equal(starts.length, outcome.evidence.searches, "once per search: not once per run, not once per cell");
  assert.deepEqual(starts[0], { x: 0, y: 63, z: 0 });

  const asked = starts.length;
  const optedOut = await settle(navigator, { goal: nearGoal({ x: 3, y: 63, z: 0 }, 0), policy, darkCost: false });
  assert.equal(optedOut.kind, "completed");
  assert.equal(starts.length, asked, "the request opted out: the hook is never asked");

  const escaping = await settle(navigator, { goal: nearGoal({ x: 3, y: 63, z: 0 }, 0), policy, escape: true });
  assert.equal(escaping.kind, "completed");
  assert.equal(starts.length, asked, "an escape walks at the old prices");
});

test("the dark price's second argument is the goal's estimate of the search's own start, for the first search and for each continuation", async () => {
  // The goal is exact at x 5 (range 0): its estimate of a start at x is 4 ticks a block, `|5 - x|` blocks (`goals/index.ts`, `ticksToReach`).
  const starts: Array<{ x: number; y: number; z: number }> = [];
  const estimates: number[] = [];
  const policy = createMovementPolicy({
    allowSprinting: false,
    darkStepPrice: (start, estimate) => {
      starts.push(start);
      estimates.push(estimate);
      return { costAt: () => 0, fingerprint: "dark:estimate", heuristicScale: 1, progressScale: 1 };
    },
  });
  const navigator = createNavigator({ world: flatWorld(), bot: new FakeNavigationBot(), createId: () => "dark-estimate" });
  const outcome = await settle(navigator, { goal: nearGoal({ x: 5, y: 63, z: 0 }, 0), policy, searchLimits: EARLY_COMMIT });
  assert.equal(outcome.kind, "completed");
  assert.ok(starts.length > 1, `expected continuations, saw ${starts.length} searches`);
  assert.equal(estimates[0], 20, "the first search: 5 blocks at 4 ticks");
  starts.forEach((start, index) => assert.equal(estimates[index], HORIZONTAL_TICKS_PER_BLOCK * Math.abs(5 - start.x), `search ${index} from x ${start.x}`));
});

/** A sea four deep over stone at y 58, x -6..6, z -4..4, with air above it: a bot on its floor starts a search in water. */
function seaWorld(): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -6; x <= 6; x++)
    for (let z = -4; z <= 4; z++)
      for (let y = 58; y <= 66; y++)
        world.load({ x, y, z }, y === 58 ? { stateId: 1 } : y <= 62
          ? { stateId: 2, traits: { empty: true, liquid: "water", liquidSource: true, safeToBreak: false } } : { stateId: 0 });
  return world;
}

test("a walk on dry ground is priced although its policy carries a dive admission: the admission is on every walk once the air is known", async () => {
  // The dive session adds `dive` to every request whose air supply is known, a dry walk included (`diving.ts:327`), so a policy with one is not a dive.
  const { policy, starts } = darkSpyPolicy();
  const withAdmission = createMovementPolicy({ allowSprinting: false, darkStepPrice: policy.darkStepPrice, dive: { origin: { x: 0, y: 63, z: 0 }, airTicks: 300 } });
  const navigator = createNavigator({ world: flatWorld(), bot: new FakeNavigationBot(), createId: () => "dark-dry-admission" });
  const outcome = await settle(navigator, { goal: nearGoal({ x: 3, y: 63, z: 0 }, 0), policy: withAdmission });
  assert.equal(outcome.kind, "completed");
  assert.deepEqual(starts[0], { x: 0, y: 63, z: 0 }, "the search was given the dark price, asked from its start cell");
});

test("a dive walks at the old prices: a search that starts in water is never given a dark price", async () => {
  const { policy, starts } = darkSpyPolicy();
  const diving = createMovementPolicy({ allowSprinting: false, darkStepPrice: policy.darkStepPrice, dive: { origin: { x: 0, y: 59, z: 0 }, airTicks: 300 } });
  const bot = new FakeNavigationBot();
  bot.current = { ...observation(0, 59, 0), stance: "swimming" };
  const searches: string[] = [];
  const navigator = createNavigator({ world: seaWorld(), bot, createId: () => "dark-dive", telemetry: onEvent((event) => { if (event.kind === "search_started") searches.push(event.searchId); }) });
  await settle(navigator, { goal: nearGoal({ x: 3, y: 59, z: 0 }, 0), policy: diving, searchLimits: EARLY_COMMIT });
  assert.ok(searches.length > 0, "the dive searched");
  assert.equal(starts.length, 0, "a dive is bounded by its air: the old prices");
});

test("a walk ends on the lit ground past a dark band and the next walk back through the band finishes: the price is no ban", async () => {
  // Dark band x 1..4 (each cell costs a block's ticks more); x 5 and x 0 are lit. A search starting in the band scales its estimate, as the production price does.
  const dark = (x: number) => x >= 1 && x <= 4;
  const policy = createMovementPolicy({
    allowSprinting: false,
    darkStepPrice: (start) => ({ costAt: (x) => (dark(x) ? 4 : 0), fingerprint: "dark:band", heuristicScale: dark(start.x) ? 2 : 1, progressScale: dark(start.x) ? 2 : 1 }),
  });
  const bot = new FakeNavigationBot();
  const navigator = createNavigator({ world: flatWorld(), bot, createId: () => "dark-next-action" });
  const there = await settle(navigator, { goal: nearGoal({ x: 5, y: 63, z: 0 }, 0), policy, searchLimits: EARLY_COMMIT });
  assert.equal(there.kind, "completed");
  assert.equal(bot.current.position.x, 5.5, "the walk ended on the lit ground past the band");
  const back = await settle(navigator, { goal: nearGoal({ x: 0, y: 63, z: 0 }, 0), policy, searchLimits: EARLY_COMMIT });
  assert.equal(back.kind, "completed", "the way back through the dark cells is priced, never refused");
  assert.equal(bot.current.position.x, 0.5);
});

test("the dark price's fingerprint is part of a search's identity", async () => {
  const { policy } = darkSpyPolicy("dark:night");
  const navigator = createNavigator({ world: flatWorld(), bot: new FakeNavigationBot(), createId: () => "dark-identity" });
  const outcome = await settle(navigator, {
    goal: exactBlockGoal({ x: 20, y: 63, z: 0 }),
    policy,
    onCalculationFailure: () => ({ kind: "continue" }),
  });
  assert.equal(outcome.kind, "failed");
  if (outcome.kind !== "failed" || outcome.failure.kind !== "no_progress") throw new Error(`the run ended ${outcome.kind}`);
  assert.equal(outcome.failure.reason, "repeated_search");
  assert.match(outcome.failure.observation, /\|dark:dark:night\|field:none$/, "the same question at another hour is a new search, not a repeat");
});

test("each search slice runs as an open section the freeze file names, closed between slices and after the run", async () => {
  await using dir = await mkdtempDisposable(path.join(os.tmpdir(), "search-sections-"));
  using _watch = startFreezeWatch({ dir: dir.path, botName: "Test", stallMs: 60_000 });
  const openNames = () => readOpenSections(activeFreezeViews()!, freezeClockMs()).map((section) => section.name);
  const expanding: string[][] = [];
  const betweenSlices: string[][] = [];
  const navigator = createNavigator({
    world: flatWorld(),
    bot: new FakeNavigationBot(),
    telemetry: onEvent((event) => {
      if (event.kind === "search_slice") betweenSlices.push(openNames());
    }),
  });
  // The step field is priced while the search expands, so its reads see what a freeze record taken then would hold.
  navigator.setStepFieldProvider(() => ({
    costAt: () => {
      expanding.push(openNames());
      return 0;
    },
    fingerprint: "sections",
  }));
  const outcome = await settle(navigator, { goal: nearGoal({ x: 5, y: 63, z: 0 }, 0), policy: walking() });
  assert.equal(outcome.kind, "completed");
  assert.ok(expanding.length > 0 && betweenSlices.length > 0);
  for (const names of expanding) assert.deepEqual(names, ["navigation search slice"]);
  for (const names of betweenSlices) assert.deepEqual(names, []);
  assert.deepEqual(openNames(), []);
});

// ── The bot is not where the search thought ──────────────────────────────────

for (const displacement of ["airborne", "different_cell", "within_cell"] as const) {
  test(`stationary search revalidates its start after ${displacement} motion`, async () => {
    const bot = new FakeNavigationBot();
    let searches = 0;
    let stabilized = 0;
    const starts: number[] = [];
    bot.stabilize = async () => {
      stabilized++;
      bot.current = observation();
      return { kind: "stable" };
    };
    const navigator = createNavigator({
      world: flatWorld(),
      bot,
      telemetry: onEvent((event) => {
        if (event.kind === "search_started" && ++searches === 1) {
          bot.current =
            displacement === "airborne"
              ? { ...observation(), stance: "airborne" }
              : displacement === "different_cell"
                ? observation(1)
                : { ...observation(), position: { x: 0.8, y: 63, z: 0.5 } };
        }
        if (event.kind === "route_committed") {
          assert.notEqual(bot.current.stance, "airborne");
          assert.equal(event.plan.start.x, Math.floor(bot.current.position.x));
          starts.push(event.plan.start.x);
        }
      }),
    });
    const outcome = await settle(navigator, {
      goal: nearGoal({ x: 4, y: 63, z: 0 }, 0),
      policy: createMovementPolicy(),
    });
    assert.equal(outcome.kind, "completed");
    assert.equal(stabilized, displacement === "airborne" ? 1 : 0);
    assert.equal(searches, displacement === "within_cell" ? 1 : 2);
    assert.deepEqual(starts, [displacement === "different_cell" ? 1 : 0]);
  });
}

for (const displacement of ["airborne", "different_cell"] as const) {
  test(`a continuation rechecks ${displacement} after waiting for its search`, async () => {
    const bot = new FakeNavigationBot();
    bot.current = observation(-5);
    bot.stabilize = async () => {
      bot.current = { ...bot.current, stance: "supported" };
      return { kind: "stable" };
    };
    let continuation: string | null = null;
    let displaced = false;
    const navigator = createNavigator({
      world: flatWorld(),
      bot,
      telemetry: onEvent((event) => {
        if (event.kind === "search_started" && event.reason === "segment_continuation" && !continuation)
          continuation = event.searchId;
        if (event.kind === "search_slice" && event.searchId === continuation && !displaced) {
          displaced = true;
          bot.current =
            displacement === "airborne"
              ? { ...bot.current, stance: "airborne" }
              : observation(Math.floor(bot.current.position.x) + 1);
        }
        if (event.kind === "route_committed") {
          assert.notEqual(bot.current.stance, "airborne");
          assert.equal(
            event.plan.start.x,
            Math.floor(bot.current.position.x),
            "committed start must still match after waiting",
          );
        }
      }),
    });
    const outcome = await settle(navigator, {
      goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
      policy: walking(),
      searchLimits: EARLY_COMMIT,
    });
    assert.equal(outcome.kind, "completed");
    assert.equal(displaced, true);
  });
}

test("a bot shut in inside its own protected region opens its own regions once, and a route follows", async () => {
  const run = await leaveCage(cagedBot([CAGE]));
  assert.equal(run.openings, 1);
  assert.ok(run.routeAfterOpening);
});

test("a region another player owns is never opened: the run fails without a route", async () => {
  const run = await leaveCage(cagedBot([{ ...CAGE, owner: "Tester" }]));
  assert.equal(run.openings, 0);
  assert.equal(run.routeAfterOpening, false);
  assert.equal(run.outcome.kind, "failed");
});

test("a bot whose own regions lie elsewhere digs out without opening them", async () => {
  const run = await leaveCage(cagedBot([{ ...CAGE, min: { x: 20, y: 62, z: 20 }, max: { x: 22, y: 66, z: 22 } }]));
  assert.equal(run.openings, 0);
  assert.ok(run.routeAfterOpening);
});

test("the opening lasts one run: the same policy refuses its own region again, and a second run opens it again", async () => {
  const bot = cagedBot([CAGE]);
  const policy = createMovements(bot);
  const world = cageWorld(bot);
  const wall = { x: 1, y: 63, z: 0 };
  const refuses = () => policy.evaluateBreak(world.blockAt(wall.x, wall.y, wall.z), wall, world).decision.kind === "prohibited";
  assert.ok(refuses(), "refused before");
  assert.equal((await leaveCage(bot, policy)).openings, 1);
  assert.ok(refuses(), "refused again after the run");
  assert.equal((await leaveCage(bot, policy)).openings, 1, "opened again by the second run");
});
