/**
 * End fight loops that can go round with no wait: a footing recovery that answers at once and leaves the impulse
 * pending is never a tick, so each loop must take its own event-loop turn (plan 2026-12-11-l5-runtime-stall Task 4c).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { ExecutionScope } from "../../../execution/execution-scope.js";
import { createNavigationRuntime, type NavigationRuntime } from "../../../navigation/index.js";
import { combatTestContext } from "../../../test-support/combat.js";
import { countedTurnYield } from "../../../test-support/counted-turn-yield.js";
import { type FakeBot, type FakeBotOptions, type FakeClock, createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { CombatExecution } from "../../control/combat/execution.js";
import { CrystalObservation } from "../../perception/combat/crystal.js";
import { DragonShotObservation } from "../../perception/combat/dragon-shot.js";
import { PerchObservation } from "../../perception/combat/perch.js";
import { DEFAULT_SURVIVAL_POLICY } from "../../policy/contract.js";
import { swingReadiness } from "../../weapons/swing-readiness.js";
import type { FootingRecovery } from "../footing.js";
import { EndCombat } from "./execute.js";
import { perchPassageStairs } from "./perch-passage.js";

/** Rounds of a loop whose every await answers at once: five turn budgets. A loop with no turn takes none at any size. */
const INSTANT_ROUNDS = 40;

function endScene(options: FakeBotOptions) {
  const harness = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }), ...options });
  swingReadiness(harness.bot); // Installed before actions by the connected runtime.
  return harness;
}

/**
 * Run one End operation over a footing that stays owed after each recovery, cancel it at the last round and check the
 * turns it took on the way.
 */
async function assertTurnsWhileFootingStaysOwed(
  { bot, clock }: { readonly bot: FakeBot; readonly clock: FakeClock },
  navigation: NavigationRuntime,
  operation: (end: EndCombat, signal: AbortSignal) => Promise<unknown>,
): Promise<void> {
  const caller = new AbortController();
  let rounds = 0, firstAt = 0, lastAt = 0;
  const footing = { needed: true, recover: async () => {
    lastAt = clock.now();
    if (++rounds === 1) firstAt = lastAt;
    if (rounds === INSTANT_ROUNDS) caller.abort(new Error("rounds seen"));
    return "failed" as const;
  } } as unknown as FootingRecovery;
  const { options, turns } = countedTurnYield();
  const context = { ...combatTestContext(bot), turnYield: options };
  using scope = new ExecutionScope({ bot: bot.username, operation: "end_turns", targetId: 42 });
  const end = new EndCombat(bot, navigation, footing, () => DEFAULT_SURVIVAL_POLICY,
    context.survival, new CombatExecution(scope), context, () => {});
  await assert.rejects(clock.settle(operation(end, caller.signal), 60_000), /rounds seen/);
  assert.equal(rounds, INSTANT_ROUNDS);
  assert.equal(lastAt, firstAt, "no tick passed between the rounds: only a turn lets timers and packets run");
  assert.ok(turns() >= rounds / 8, `${turns()} turns in ${rounds} rounds with no wait`);
}

test("a dragon shot whose draw is interrupted before its first tick still takes event-loop turns", async () => {
  const scene = endScene({ groundY: 63, position: new Vec3(0.5, 64, 0.5), carried: { bow: 1, arrow: 3 },
    entities: { 42: { name: "ender_dragon", position: new Vec3(30, 84, 0), metadata: { 9: 200, 16: 0 } } } });
  using _timers = scene.clock.install();
  using _pace = serverTickPace(scene.bot);
  using observation = new DragonShotObservation(scene.bot, 42);
  await scene.clock.advance(2_000); // The server pace and the dragon's flight are observed, so the aim opens.
  await assertTurnsWhileFootingStaysOwed(scene, {} as NavigationRuntime,
    (end, signal) => end.shootDragon(signal, observation));
});

test("a crystal melee approach interrupted at once on every round still takes event-loop turns", async () => {
  const cells: Record<string, string> = { "0,82,0": "bedrock" };
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++)
    if (x * x + z * z <= 5) for (let y = 61; y <= 81; y++) cells[`${x},${y},${z}`] = "obsidian";
  const scene = endScene({ position: new Vec3(2.5, 81, -1.5), groundY: 60, cells, slots: { 36: { name: "iron_sword" } },
    entities: { 42: { name: "end_crystal", position: new Vec3(0.5, 83, 0.5) } } });
  using _timers = scene.clock.install();
  using _pace = serverTickPace(scene.bot);
  using observation = new CrystalObservation(scene.bot, 42, "melee");
  await assertTurnsWhileFootingStaysOwed(scene, {} as NavigationRuntime,
    (end, signal) => end.crystal(42, signal, observation));
});

/**
 * The passage and sitting-dragon pose of `perch-passage.test.ts` (T25aq trial t00006), reduced to the cells a perch
 * request reads before its first dig: the exit fountain, the notch and its three treads, and the ledge beside them.
 */
const NOTCH = new Vec3(0, 60, -6);
const LANDING = new Vec3(0.5, 67, 0.5);
const DRAGON = new Vec3(0.061304169843914735, 67.06621708459463, -0.10406110580147043);
const HEAD = new Vec3(1.329391262948747, 66.06621708459463, 6.271043216819528);
/** The chunks of those cells: the fountain search reads every loaded column, 3 s over the default 329. */
const PASSAGE_CHUNKS: [number, number][] = [[-1, -1], [-1, 0], [0, -1], [0, 0]];
const SITTING_DRAGON = { name: "ender_dragon", position: DRAGON, yaw: Math.atan2(HEAD.x - DRAGON.x, HEAD.z - DRAGON.z),
  metadata: { 9: 97, 16: 6 } };

function passageCells(): Record<string, string> {
  const cells: Record<string, string> = {};
  for (const up of [0, 1, 2, 3]) cells[`0,${63 + up},0`] = "bedrock";
  for (const cell of ["3,63,0", "-3,63,0", "0,63,3", "0,63,-3"]) cells[cell] = "bedrock";
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 8; z++) cells[`${x},62,${z}`] = "end_stone";
  for (let z = -5; z <= -3; z++) cells[`0,62,${z}`] = "bedrock";
  perchPassageStairs(NOTCH, LANDING).forEach(({ x, y, z }) => { cells[`${x},${y - 1},${z}`] = "end_stone"; });
  return cells;
}

test("a perch preparation whose rim dig yields at once still takes event-loop turns", async () => {
  const scene = endScene({ position: new Vec3(0.5, 60, -5.56), groundY: 50, cells: passageCells(),
    loadedColumns: PASSAGE_CHUNKS, carried: { diamond_pickaxe: 1, end_stone: 64 },
    entities: { 42: { name: "ender_dragon", position: new Vec3(0, 100, 0), metadata: { 9: 200, 16: 0 } } } });
  using _timers = scene.clock.install();
  using _pace = serverTickPace(scene.bot);
  await using runtime = createNavigationRuntime(scene.bot);
  using observation = new PerchObservation(scene.bot, 42);
  observation.preparationTarget = NOTCH.clone();
  const navigate: NavigationRuntime["navigate"] = async () => ({ status: "completed", elapsedMs: 0 });
  await assertTurnsWhileFootingStaysOwed(scene, { ...runtime, navigate },
    (end, signal) => end.preparePerch(42, signal, observation));
});

test("a perch window whose sightline dig yields at once still takes event-loop turns", async () => {
  // The head is in sword reach from below, but one block hides it, and the owed footing refuses the dig at once.
  const scene = endScene({ position: new Vec3(1.5, 63, 5.5), groundY: 50, cells: { ...passageCells(), "1,65,5": "end_stone" },
    slots: { 36: { name: "diamond_sword" } }, carried: { diamond_pickaxe: 1 }, entities: { 42: SITTING_DRAGON } });
  using _timers = scene.clock.install();
  using _pace = serverTickPace(scene.bot);
  await using runtime = createNavigationRuntime(scene.bot);
  using observation = new PerchObservation(scene.bot, 42);
  await assertTurnsWhileFootingStaysOwed(scene, runtime, (end, signal) => end.perch(42, signal, observation));
});
