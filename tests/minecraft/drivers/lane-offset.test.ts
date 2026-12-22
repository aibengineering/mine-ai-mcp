/**
 * Every scenario's driver, run on a stand-in server at offset zero and in two lanes: what it asks the runtime and the
 * client's world is the zero run moved by the lane offset, so a YAML written in arena-local coordinates builds, walks
 * and reads in its own lane (plan 2026-10-23-shared-scenario-server T3).
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compileScenario, loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import type { ActionResult } from "@aibengineering/mine-ai-mcp";
import { observeLiveSituation } from "../../../src/actions/view-status/view-status.ts";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { DEFAULT_SURVIVAL_POLICY } from "../../../src/survival/policy/contract.ts";
import { temporaryBotData } from "../../../src/test-support/bot-data.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { policyEditSchema } from "../../../src/survival/policy/contract.ts";
import { listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { run as stanceSurvivesDeath } from "./stance-survives-death.ts";
import { ZERO_ARENA, arenaActionInput, arenaFrame, type ArenaFrame } from "../arena/frame.ts";
import { FRESH_SERVER_GAMERULES } from "../arena/gamerule-defaults.ts";
import { laneOf } from "../arena/lanes.ts";
import { settingsOf } from "../arena/settings.ts";
import { shiftScenario } from "../arena/shift-scenario.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { placeScenario, runsOurClientHost } from "../shared/placement.ts";
import { sidewallCoordinates } from "./sidewall-fall-rescue.ts";
import { plannedDropGazeCoordinates } from "./planned-drop-gaze.ts";
import { huntLootCoordinates } from "./hunt-loot-terrain-policy.ts";
import { stanceShooter } from "./stance-refused-in-reach.ts";
import { run as measureItemAge } from "./item-age-unloaded.ts";

// check-reads: tests/minecraft/scenarios/**/*.yaml, tests/minecraft/templates/**/*.yaml
const MINECRAFT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test("item-age validation releases its logging listener when view distance is missing", async () => {
  const { client: _client, ...scene } = await loadScenario(path.join(MINECRAFT_DIR, "scenarios/drop/item-age-unloaded.yaml"));
  const { bot } = createFakeBot();
  const added = listenersAddedSince(bot);
  const context = scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse(scene), call: async () => { throw new Error("unexpected action"); } });
  await assert.rejects(measureItemAge(context), /server did not send its view distance/u);
  assert.equal(added("messagestr"), 0);
});

for (const ticksPerSecond of [20, 10]) {
  for (const stopped of [false, true]) test(`item-age cancellation releases a pending observation at ${ticksPerSecond} tps (${stopped ? "stopped" : "running"})`, async () => {
    const { client: _client, ...scene } = await loadScenario(path.join(MINECRAFT_DIR, "scenarios/drop/item-age-unloaded.yaml"));
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const harness = createFakeBot({ clock, server: { ticksPerSecond } });
    const { bot } = harness;
    Object.assign(bot.game, { serverViewDistance: 8 });
    const added = listenersAddedSince(bot), commands: string[] = [];
    const controller = new AbortController();
    if (stopped) harness.server.stop();
    bot.chat = command => {
      commands.push(command);
      if (command === "/tick rate 20") bot.emit("messagestr", "Set the target tick rate to 20.0 per second", "system", {} as never);
    };
    const context = { ...scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse(scene), call: async () => { throw new Error("unexpected action"); } }), signal: controller.signal };
    const pending = measureItemAge(context);
    controller.abort(new Error("cancelled observation"));
    await assert.rejects(clock.settle(pending, 1000), /cancelled observation/u);
    if (stopped) await clock.advance(121_000);
    assert.deepEqual(commands, ["/tick query", "/tick rate 20"]);
    assert.equal(added("messagestr"), 0);
  });
}

test("item-age restoration failure still removes both message listeners", async () => {
  const { client: _client, ...scene } = await loadScenario(path.join(MINECRAFT_DIR, "scenarios/drop/item-age-unloaded.yaml"));
  const { bot } = createFakeBot();
  Object.assign(bot.game, { serverViewDistance: 8 });
  const added = listenersAddedSince(bot), controller = new AbortController();
  bot.chat = command => {
    if (command === "/tick query") controller.abort(new Error("cancelled observation"));
    if (command === "/tick rate 20") throw new Error("restore failed");
  };
  const context = { ...scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse(scene), call: async () => { throw new Error("unexpected action"); } }), signal: controller.signal };
  await assert.rejects(measureItemAge(context), /restore failed/u);
  assert.equal(added("messagestr"), 0);
});
/** A lane's z offset (`LANE_SPACING` 512) and an x offset no lane has, so a driver that forgets or doubles either axis is seen. */
const SIDEWAYS = arenaFrame({ x: 64, z: 1536 });
/** Physical waits have their own tests (boat cancellation) or real-server scenario (cleanup preemption); coordinates use arenaPoint. */
// poured-column-witness.test.ts: "framed once and initial body snapshot survives movement" owns its offset proof.
// prefer-ranged.test.ts owns the translated target, release geometry and contact observations.
// cave-collection.test.ts owns the input, witness and checkpoint coordinate frame.
// idle-shallow-water.test.ts owns the action-free observation and translated next navigate.
const OWN_TEST = new Set([
  "dragon-cloud-default-radius.ts", // dragon-cloud-default-radius.test.ts checks observed feet and owned cleanup.
  "dragon-perch-reentry.ts", // dragon-perch-reentry.test.ts owns framed commands and cleanup.
  "cancel-mid-ride.ts", "cancel-after-get-off.ts", "life-saving-cleanup.ts", "lava-pool-region.ts", "hostile-boat.ts",
  "combat-margin.ts", "zombie-hit-formula.ts", "pacing-target.ts", "mining-body-edge.ts", "poured-column-witness.ts",
  "stance-survives-death.ts", "prefer-ranged.ts", "cave-collection.ts", "idle-shallow-water.ts",
  "roofed-dive-witness.ts", // roofed-dive-witness.test.ts exercises the framed packets and moving follow-up.
  "sidewall-fall-rescue.ts", // the sidewall lane test below checks its framed coordinates.
  "raised-step-fall-rescue.ts", // raised-step-fall-rescue.test.ts owns this exclusive fixture's framed parser and lifecycle.
  "planned-drop-gaze.ts", // both physical YAMLs use the coordinate reader checked below.
  "supported-staging.ts", // supported-staging.test.ts checks the framed column, crystal and staircase.
  "supported-staging-raised.ts", // supported-staging-raised.test.ts runs the actual helper, both framed requests and native-reply checks.
  "hunt-loot-terrain-policy.ts", // the lane test below checks all wall/pool coordinates and the next action.
  "stance-refused-in-reach.ts", // the lane test below checks its summon coordinate.
  "requested-fight-ranged-a3.ts", // requested-fight-ranged-a3.test.ts runs the framed old-code fixture commands.
  "refused-shaft-cap-a3.ts", // refused-shaft-cap-a3.test.ts runs the driver with a receipt observer (the census gives no survival receipt).
  "spent-ranged-flight-a3.ts", // spent-ranged-flight-a3.test.ts runs the driver with a receipt observer and checks the framed shooter and both walks (the census gives no survival receipt).
  "joined-ranged-cover-a3.ts", // joined-ranged-cover-a3.test.ts runs the driver with a receipt observer (the census gives no survival receipt).
  "craft-late-table.ts", // takes no coordinate: it finds its table and chest in reach (the stand-in has no crafting table).
  "craft-lifetime.ts", // a physical-only driver: it finds its table and chest in reach and parks the real native craft; its one coordinate (the start cell, craft-lifetime-reflex.ts) goes through arenaActionInput.
  "craft-lifetime-edges.ts", // a physical-only driver like craft-lifetime.ts, with no coordinate at all: its table is in reach and its zombie and kills are relative to the actor (@s).
  "crystal-return-contact.ts", // crystal-return-contact.test.ts owns both framed targets and observer lifetime.
  "passing-body.ts", // passing-body.test.ts runs it in a lane: framed input, body, witness, expected and next cells; the stand-in has no tagged body to hold a cell.
  "open-floor-day.ts", "open-floor-night.ts", "cave-only-way-kept.ts", "dark-cost-day.ts", "dark-cost-night.ts", "dark-cost-hunt.ts", "dark-cost-torch-placed.ts", "dark-cost-dark-start.ts",
  "house-floor-day.ts", "house-floor-closed-day.ts", "house-chest-day.ts",
  "walk-up-from-cave-shallow.ts", "walk-up-from-cave-deep.ts", // nav-scene-run.ts reads every cell through the arena frame; nav-scene.test.ts checks each scene's params in a lane (the stand-in has no stone to assert on).
  "bamboo-offset-stance.ts", // its cell follows the lane's absolute coordinates, so no zero run shifts into it; bamboo-offset-stance.test.ts runs it in a lane.
  "footing-cooldown-fight.ts", // takes no coordinate: the pedestal, the landing and the zombie are `~`-relative to the actor (@s) and its params hold none; the stand-in actor holds no starting weapon, which the driver asserts before its first chat.
  "evade-measure.ts", // evade-measure.test.ts runs it in a lane: framed order target and summons, with the resistance effect the stand-in cannot give.
  "player-hit.ts", "fight-player.ts", // both need a second player's entity; player-hit.test.ts and the pvp/ scenarios run them.
  "spectator-unlisted.ts", // a physical-only driver: its second client joins the Actor's own server (the stand-in has no socket); its commands name fixed cells of an exclusive scene, never shifted to a lane.
]);
/** The real-driver framed receipt and command fixture in evade-flight-resume.test.ts owns these physical modes. */
const RESUME_FIXTURE = new Set(["scenarios/combat/evade-stationary-shooter-detour.yaml", "scenarios/combat/evade-stationary-shooter-no-cover.yaml"]);
/** Wall-clock waits of a driver's params, cut to nothing: the census reads what the driver asks, not how long it waits. */
const NO_WAIT_PARAMS = { walkMs: 1, silentMs: 0, cancelAfterMs: 0 };

test("hunt loot policy frames both wall corners, the pool and the next dry walk once", async () => {
  const scene = await loadScenario(path.join(MINECRAFT_DIR, "scenarios/hunt/hunt-loot-terrain-policy.yaml"));
  const params = huntLootCoordinates({ scenario: scene, arena: SIDEWAYS });
  assert.deepEqual(params.wallMin, [67, 65, 1533]);
  assert.deepEqual(params.wallMax, [73, 66, 1539]);
  assert.deepEqual(params.poolMin, [68, 60, 1534]);
  assert.deepEqual(params.poolMax, [72, 63, 1538]);
  assert.deepEqual(arenaActionInput(params.destination, SIDEWAYS),
    { x: 64, y: 65, z: 1546, range: 0, dig: false, scaffold: false });
});

/** These drivers need physical observations or richer action results than the coordinate stand-in supplies. */
const CENSUS_BOUNDARIES: Readonly<Record<string, string>> = {
  "collect-route-refusal.ts": "collect_block",
  "arrow-reservation.ts": "view_status", "ground-first-barter.ts": "view_status",
  "netherrack-bank.ts": "view_blocks", "level-parts.ts": "view_blocks", "preserve-storage.ts": "use_container",
  "workshop.ts": "craft_item", "lava-pool-escape.ts": "view_status", "explore-frontier.ts": "explore_frontier",
  // The drivers read the toss's or the build's result (`drop`, `blocks`), which the stand-in's bare success does not carry.
  "hand-over.ts": "drop_item", "hand-over-walks-off.ts": "drop_item", "toss-rest-distance.ts": "drop_item",
  "template-build.ts": "build_structure",
};
const CHAT_BOUNDARIES = new Set(["death-is-read.ts", "zombie-at-night.ts", "unreachable-shooter-ledge.ts", "killed-mid-action.ts", "flint-from-gravel.ts", "contact-fight-health.ts"]);
const CENSUS_STOP = Symbol("stand-in has no answer");

/** A step of `params.actions` (action-sequence, buried-items-stay-buried): the status it must end with, and the text its error must hold. */
interface ParamsStep {
  readonly expect?: "succeeded" | "failed";
  readonly error_contains?: string;
}

interface Recorded {
  readonly action: string;
  readonly input: Record<string, unknown>;
}

/** Drivers may inject a sleeper so this coordinate census skips fixture pacing (task review, 2026-11-16). */
type CensusRun = (context: ScenarioContext, sleep?: (ms: number) => Promise<void>) => ReturnType<ScenarioRun>;

function yamlFilesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? yamlFilesUnder(file) : file.endsWith(".yaml") ? [file] : [];
  });
}

/** What `view_status` reports of the policy: the defaults, which a driver reads the revision of before it sets an override. */
const POLICY_SNAPSHOT = {
  revision: "r1", defaults: DEFAULT_SURVIVAL_POLICY, effective: DEFAULT_SURVIVAL_POLICY, overrides: [], encounter: null,
  response: null, settling: false, lastChange: "", constraint: null,
};

/** The MCP boundary uses real policy edits; the shared fake supplies the measured death/respawn packets. */
async function standingDriverFixture(frame: ArenaFrame, ticksPerSecond: number, ending = "kept") {
  const { client: _launch, ...scenario } = await loadScenario(path.join(MINECRAFT_DIR, "scenarios/combat/stance-survives-death.yaml"));
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, position: new Vec3(...frame.world([0.5, -60, 0.5])),
    groundY: -61, simulatePhysics: true, server: { ticksPerSecond, startAge: 1_000 } });
  const { bot } = harness;
  const policy = new SurvivalPolicyState(bot, clock.now);
  const cancellation = new AbortController();
  const calls: Recorded[] = [];
  const added = listenersAddedSince(bot), clientAdded = listenersAddedSince(bot._client);
  const reset = () => { void (ending === "lost" ? policy.reset("Old reset") : policy.resetForNewLife("New life")); };
  bot.on("death", reset);
  bot.chat = (command) => {
    if (command.startsWith("/effect give")) {
      if (ending === "stopped") harness.server.stop();
      else if (ending === "abort_respawn") clock.after(0, () => cancellation.abort(new Error("Driver cancelled during respawn")));
      else if (ending === "no_respawn") return;
      else harness.combat.setHealth(0);
    }
    if (command.startsWith("/tellraw @s ")) {
      if (ending === "no_reply") return;
      if (ending === "abort_reply") { clock.after(0, () => cancellation.abort(new Error("Driver cancelled during arrival"))); return; }
      const payload = JSON.parse(command.slice("/tellraw @s ".length));
      const { x, y, z } = bot.entity.position;
      bot.emit("messagestr", `${payload.text}1 ${bot.time.age} [${x}d, ${y}d, ${z}d]`, "system", {} as never);
    }
  };
  const context = { ...scenarioTestContext({ bot, arena: frame, scenario: scenarioDefinitionSchema.parse(scenario),
    call: async (action, input) => {
      calls.push({ action, input });
      if (action === "set_survival_policy") await policy.edit(policyEditSchema.parse(input));
      if (action === "navigate") bot.entity.position.set(Number(input.x) + 0.5, Number(input.y), Number(input.z) + 0.5);
      return { action, durationMs: 0, result: { status: "succeeded" }, summary: action,
        survivalPolicy: ending === "missing" ? undefined : policy.snapshot() };
    } }), signal: cancellation.signal };
  return { clock, bot, server: harness.server, calls, context, clean: () => {
    bot.off("death", reset);
    for (const event of ["death", "spawn", "messagestr"]) assert.equal(added(event), 0, event);
    assert.equal(clientAdded("death_combat_event"), 0);
    assert.equal(getEventListeners(cancellation.signal, "abort").length, 0, "no cancelled observation listener remains");
  } };
}

for (const ticksPerSecond of [20, 10]) {
  for (const frame of [arenaFrame(ZERO_ARENA), SIDEWAYS]) test(`standing stance driver navigates after respawn in frame ${frame.offset.x},${frame.offset.z} (${ticksPerSecond} tps)`, async () => {
    const fixture = await standingDriverFixture(frame, ticksPerSecond);
    using _timers = fixture.clock.install();
    try {
      const result = await fixture.clock.settle(stanceSurvivesDeath(fixture.context), 10_000);
      assert.equal(result.status, "succeeded", result.detail ?? result.status);
      assert.deepEqual(fixture.calls.find(({ action }) => action === "navigate")?.input,
        { x: 4 + frame.offset.x, y: -60, z: frame.offset.z, range: 0, dig: false, scaffold: false });
      assert.ok(fixture.server.gameTime > 1_000, "the server advanced through respawn even before its next time packet");
      assert.ok(fixture.bot.time.age <= fixture.server.gameTime);
      fixture.clean();
      const timers = fixture.clock.pendingTimers(), globals = fixture.clock.pendingGlobalTimers();
      await fixture.clock.advance(31_000, 1_000);
      assert.equal(fixture.clock.pendingTimers(), timers);
      assert.equal(fixture.clock.pendingGlobalTimers(), globals);
    } finally { fixture.clean(); }
  });

  for (const ending of ["lost", "stopped", "missing"]) test(`standing stance driver rejects ${ending} evidence before navigation (${ticksPerSecond} tps)`, async () => {
    const fixture = await standingDriverFixture(SIDEWAYS, ticksPerSecond, ending);
    using _timers = fixture.clock.install();
    try {
      await assert.rejects(fixture.clock.settle(stanceSurvivesDeath(fixture.context), 31_000),
        ending === "lost" ? /standing critical_health survives death/ : ending === "stopped" ? /death\/respawn was not observed: stalled/ : /expected object/);
      assert.equal(fixture.calls.some(({ action }) => action === "navigate"), false);
      if (ending === "stopped") assert.equal(fixture.bot.time.age, 1_000, "the stopped server's age never moved");
      fixture.clean();
      await fixture.clock.advance(31_000, 1_000);
      fixture.clean();
    } finally { fixture.clean(); }
  });

  for (const ending of ["abort_respawn", "no_respawn", "abort_reply", "no_reply"]) test(`standing stance driver releases ${ending} observation (${ticksPerSecond} tps)`, async () => {
    const fixture = await standingDriverFixture(SIDEWAYS, ticksPerSecond, ending);
    using _timers = fixture.clock.install();
    let settlements = 0;
    const pending = stanceSurvivesDeath(fixture.context).finally(() => { settlements++; });
    try {
      await assert.rejects(fixture.clock.settle(pending, 31_000), ending.startsWith("abort")
        ? /Driver cancelled during/ : ending === "no_respawn" ? /death\/respawn was not observed: moved/ : /resume probe stance_arrival: moved/);
      assert.equal(settlements, 1);
      const navigations = fixture.calls.filter(({ action }) => action === "navigate").length;
      assert.equal(navigations, ending.endsWith("reply") ? 1 : 0);
      if (ending === "no_respawn") assert.equal(fixture.bot.time.age, 1_220, "the moving server exhausted the 200-tick budget plus packet margin");
      if (ending === "no_reply") assert.ok(fixture.bot.time.age >= 1_040, "the final answer wait exhausted server ticks");
      fixture.clean();
      assert.equal(fixture.clock.pendingGlobalTimers(), 0);
      assert.equal(fixture.clock.pendingTimers(), 0);
      const age = fixture.bot.time.age;
      await fixture.clock.advance(31_000, 1_000);
      assert.ok(fixture.bot.time.age > age, "the server kept running beyond the retired observation bound");
      assert.equal(settlements, 1, "a retired wait cannot settle again");
      assert.equal(fixture.calls.filter(({ action }) => action === "navigate").length, navigations, "failed observation cannot navigate later");
      fixture.clean();
      assert.equal(fixture.clock.pendingGlobalTimers(), 0);
      assert.equal(fixture.clock.pendingTimers(), 0);
    } finally { fixture.clean(); }
  });
}

/** A smelt that made what the scenario asks for, so `smelt-then-navigate` goes on to its navigate. */
function smeltedResult(produced: unknown): ActionResult {
  const smelt = {
    dimension: "overworld", furnace: null, inputItem: "raw_iron", fuelItem: "coal", requested: 1, fuelInserted: 1, outputItem: "iron_ingot",
    produced, inputInventoryBefore: 1, inputInventoryAfter: 0, fuelInventoryBefore: 1, fuelInventoryAfter: 0, rawRecovered: 0,
    fuelRecovered: 0, finalCookProgress: null, finalFuelProgress: null,
  };
  return { status: "succeeded", smelt } as ActionResult;
}

/**
 * A stand-in for the server that answers what the scenario's params expect, so a driver goes on to its later coordinates:
 * `navigate` walks the body to the cell, `view_status` reads the body, step N of `params.actions` ends as its `expect`
 * says, a bucket used on the `refuse` cell is refused, the first navigate of a cancel scenario (`settleWithinMs`) stays
 * pending until `cancel_foreground_action` and reads cancelled, anything else succeeds.
 */
async function recordDriverRun(run: CensusRun, file: string, frame: ArenaFrame, username?: string): Promise<Recorded[]> {
  const { client: _launch, ...scenario } = await loadScenario(file);
  const driver = path.basename(_launch.args.find((arg) => arg.startsWith("drivers/"))!);
  const definition = scenarioDefinitionSchema.parse({ ...scenario, params: withoutWallWaits(scenario.params) });
  const [x, y, z] = frame.world(scenario.players[0]!.pos as [number, number, number]);
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const spawn = definition.params.spawn;
  const entities = definition.params.holdShooter === true && Array.isArray(spawn)
    ? { 2: { name: String(definition.params.mob), position: new Vec3(...frame.world(spawn as [number, number, number])) } } : undefined;
  const { bot } = createFakeBot({ position: new Vec3(x, y, z), health: scenario.players[0]!.health, clock, entities });
  const data = temporaryBotData({ botId: "Actor" });
  const recorded: Recorded[] = [];
  const chat = bot.chat.bind(bot);
  bot.chat = (command) => {
    if (path.basename(file).startsWith("evade-flat-")) {
      const summon = command.match(/^\/summon minecraft:(\w+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)/);
      if (summon) recorded.push({ action: "summon", input: { mob: summon[1], x: Number(summon[2]), y: Number(summon[3]), z: Number(summon[4]) } });
      if (command.startsWith("/attribute ")) recorded.push({ action: "hold", input: { command } });
    }
    if (CHAT_BOUNDARIES.has(driver)) throw CENSUS_STOP;
    chat(command);
  };
  const steps = (definition.params.actions ?? []) as ParamsStep[];
  const refused = definition.params.refuse as { x: number; y: number; z: number } | undefined;
  const [refusedX, refusedY, refusedZ] = refused === undefined ? [] : frame.world([refused.x, refused.y, refused.z]);
  const cancelsFirstNavigate = "settleWithinMs" in definition.params;
  let cancelFirstNavigate: () => void = () => {};
  const firstNavigateCancelled = new Promise<void>((resolve) => void (cancelFirstNavigate = resolve));
  let calls = 0;
  let policy = POLICY_SNAPSHOT;
  const context = scenarioTestContext({
    scenario: definition,
    username,
    arena: frame,
    bot,
    client: {
      body: () => ({ ...bot.entity.position, onGround: false }),
      setCell: async ([cx, cy, cz]) => void recorded.push({ action: "setCell", input: { x: cx, y: cy, z: cz } }),
    },
    call: async (action, input) => {
      recorded.push({ action, input });
      if (CENSUS_BOUNDARIES[driver] === "*" || CENSUS_BOUNDARIES[driver] === action) throw CENSUS_STOP;
      const step = steps[calls++];
      let result: ActionResult = { status: "succeeded" };
      if (step?.expect === "failed") result = { status: "failed", error: step.error_contains ?? "failed" };
      if (action === "use_bucket" && input.x === refusedX && input.y === refusedY && input.z === refusedZ) result = { status: "failed", error: "[BUCKET_NOT_A_SOURCE] refused" };
      if (action === "cancel_foreground_action") cancelFirstNavigate();
      if (action === "navigate" && cancelsFirstNavigate && calls === 1) {
        await firstNavigateCancelled;
        result = { status: "cancelled", error: "cancelled" };
      } else if (action === "navigate") bot.entity.position.set(Number(input.x) + 0.5, Number(input.y), Number(input.z) + 0.5);
      if (action === "smelt_item") result = smeltedResult(definition.params.produced);
      if (action === "read_recent_events") result = { status: "succeeded", events: [], readThroughEventId: 0,
        remainingEventCount: 0, source: { queryIds: ["read_recent_events"] } } as ActionResult;
      if (action === "set_survival_policy") {
        const changes = input.changes as { combat?: Partial<typeof DEFAULT_SURVIVAL_POLICY.combat> };
        policy = { ...policy, effective: { ...policy.effective,
          combat: { ...policy.effective.combat, ...changes.combat } } };
      }
      if (action === "view_status") result = { status: "succeeded", situation: observeLiveSituation(bot, data, () => ({ owner: "idle", activeAction: null })) } as ActionResult;
      return { action, durationMs: 1, result, summary: action, ...(action === "view_status" && { survivalPolicy: policy }) };
    },
  });
  try {
    // The fake clock's sleep: a driver's wait (ground-first-barter's pearl wait) must move the clock, a no-op sleep never ends it.
    const running = run(context, clock.sleep);
    // Advance server packets within Mine Labs' goal budget (trial/run.ts, default 120s), T9 2026-11-15.
    try {
      const completion = await clock.settle(running, (scenario.goal.timeout ?? 120) * 1_000);
      recorded.push({ action: "(completion)", input: { status: completion.status } });
    } catch (error) {
      if (error !== CENSUS_STOP) throw error;
    }
  } finally {
    data.close();
  }
  return recorded;
}

/**
 * A scenario with several players is run once as each, so a driver that gives each player its own part is seen in all of
 * them. One after the other: each run installs its own mocked clock, and two installed at once would share the timers.
 */
async function recordEveryPlayer(run: CensusRun, file: string, frame: ArenaFrame): Promise<Recorded[]> {
  const { players } = await loadScenario(file);
  if (players.length < 2) return recordDriverRun(run, file, frame);
  const recorded: Recorded[] = [];
  for (const player of players) recorded.push(...(await recordDriverRun(run, file, frame, player.name)));
  return recorded;
}

test("a driver exception is reported by the census", async () => {
  const file = path.join(MINECRAFT_DIR, "scenarios/pathfinder/movement-course.yaml");
  await assert.rejects(recordDriverRun(async () => { throw new Error("driver failure"); }, file, SIDEWAYS), /driver failure/);
});

/** The params with the wall-clock waits they name (`NO_WAIT_PARAMS`) cut to nothing. */
function withoutWallWaits(params: Record<string, unknown>): Record<string, unknown> {
  return { ...params, ...Object.fromEntries(Object.entries(NO_WAIT_PARAMS).filter(([key]) => key in params)) };
}

const shifted = (calls: readonly Recorded[], frame: ArenaFrame): Recorded[] =>
  calls.map(({ action, input }) => ({ action, input: arenaActionInput(input, frame) }));

/**
 * Each scenario with its driver's `run`, imported here at collection and not in the first test: the drivers import the
 * whole `@aibengineering/mine-ai-mcp` entry (667 exports), 3.8-5.5 s the first time on /mnt/d under 9P (WSL, load 5,
 * 2026-11-07, a timed `await import()` x3) against ~30 ms for the driver itself, so the first test of the file timed out
 * at 5000 ms (7099 ms seen at load 14-18). Loading a file is not under a test's timeout; the test bodies stay 50-190 ms.
 * The cost is in the drivers' own `@aibengineering/mine-ai-mcp` imports (10 drivers); naming `src/actions/*\/contract.ts`
 * there instead would touch them all and is left open.
 */
const loaded = await Promise.all(yamlFilesUnder(path.join(MINECRAFT_DIR, "scenarios"))
  .map(async file => ({ file, scenario: await loadScenario(file) })));
const dedicated = "scenarios/pathfinder/dry-eyed-unknown-air.yaml";
const discovered: string[] = [];
// Classify every entry before importing any driver: the standalone client has no run(context) export.
const framed = loaded.flatMap(({ file, scenario }) => {
  const name = path.relative(MINECRAFT_DIR, file).replaceAll("\\", "/");
  if (name === dedicated) {
    discovered.push(name);
    assert.equal(scenario.client.command, "bun", name);
    assert.deepEqual(scenario.client.args, ["dry-eyed-unknown-air-client.ts"], name);
    assert.ok(scenario.client.cwd, name);
    const resolved = path.resolve(scenario.client.cwd, scenario.client.args[0]!);
    assert.doesNotThrow(() => realpathSync(resolved), name);
    assert.equal(realpathSync(resolved), realpathSync(path.join(MINECRAFT_DIR, "dry-eyed-unknown-air-client.ts")), name);
    const placement = placeScenario(scenario, FRESH_SERVER_GAMERULES);
    assert.equal(placement.kind, "own", name);
    assert.equal(scenario.tags.includes("exclusive"), false, name);
    assert.ok(placement.kind === "own");
    assert.equal(placement.exclusive, undefined, name);
    assert.match(placement.reason, /does not read the arena frame \(MINE_AI_ARENA\): its coordinates would stay at offset zero/u);
    return [];
  }
  assert.equal(runsOurClientHost(scenario), true, `${name}: unrecognized or malformed client entry`);
  const driver = scenario.client.args.find(arg => arg.startsWith("drivers/"));
  assert.ok(driver, `${name}: framed client is missing its driver entry`);
  return [{ file, driver, name, exclusive: scenario.tags.includes("exclusive") }];
});
assert.deepEqual(discovered, [dedicated], "the dedicated client must be present exactly once");
const scenarios = await Promise.all(
  framed.map(async ({ file, driver, name, exclusive }) => {
    const { run, requiresServerViewDistance } = (await import(path.join(MINECRAFT_DIR, driver))) as {
      run: ScenarioRun; requiresServerViewDistance?: boolean;
    };
    return { file, driver, run, name, exclusive, requiresServerViewDistance: requiresServerViewDistance === true };
  }),
);

for (const { name, exclusive } of scenarios.filter(({ requiresServerViewDistance }) => requiresServerViewDistance)) {
  test(`${name}: the driver requiring a real view distance has its own server`, () => {
    assert.equal(exclusive, true);
  });
}

// The drivers' module graphs load here, outside any test's 5 s clock: the first test used to pay the cold import itself
// and timed out in 3 of 6 runs of this file on a loaded machine (5.2-7.6 s against the 5 s default, 2026-11-07).
await Promise.all(
  [...new Set(scenarios.map(({ driver }) => driver))]
    .filter((driver) => !OWN_TEST.has(path.basename(driver)))
    .map((driver) => import(path.join(MINECRAFT_DIR, driver))),
);

/** The drivers that took coordinates from their params in at least one run, so the comparison above was not empty for them. */
const driversThatMoved = new Set<string>();

test("both resume YAMLs are handed to the framed resume fixture", () => {
  assert.deepEqual(scenarios.filter(({ name }) => RESUME_FIXTURE.has(name)).map(({ name }) => name).sort(), [...RESUME_FIXTURE].sort());
});

test("the sidewall rescue shifts the native blast, wall, respawn and action into lane 2", async () => {
  const scene = await loadScenario(path.join(MINECRAFT_DIR, "scenarios/bucket/sidewall-fall-rescue.yaml"));
  const lane = laneOf(2);
  const shifted = shiftScenario(settingsOf(scene, FRESH_SERVER_GAMERULES).scenario, lane);
  assert.ok(shifted.ok);
  const positions = sidewallCoordinates({ scenario: shifted.scenario, arena: arenaFrame(lane.offset) });
  assert.deepEqual(positions.summon, [-2.77, -19, 1024.5]);
  assert.deepEqual(positions.wall, [8, -60, 1024]);
  assert.deepEqual(positions.respawn, [1, -60, 1028]);
  assert.deepEqual(positions.destination, { x: 8, y: -60, z: 1027, range: 0, dig: false, scaffold: false });
  const { setup, snapshot } = compileScenario(shifted.scenario);
  assert.ok(setup.some(command => command.endsWith("setblock 8 -60 1024 obsidian")));
  assert.ok(setup.some(command => command.endsWith("setblock 8 -59 1024 obsidian")));
  assert.ok(snapshot);
});

test("the refused-stance shooter is translated into its lane", async () => {
  const scene = await loadScenario(path.join(MINECRAFT_DIR, "scenarios/combat/stance-refused-in-reach.yaml"));
  assert.deepEqual(stanceShooter({ scenario: scene, arena: SIDEWAYS }), [65.5, -61, 1536.5]);
});

test("only the short roofed dive is handed to its framed witness test", () => {
  assert.deepEqual(scenarios.filter(({ driver }) => path.basename(driver) === "roofed-dive-witness.ts").map(({ name }) => name),
    ["scenarios/pathfinder/roofed-dive-fails-back.yaml"]);
});

test("both planned drops frame their source, queried floor and both navigation destinations", async () => {
  assert.deepEqual(scenarios.filter(({ driver }) => path.basename(driver) === "planned-drop-gaze.ts").map(({ name }) => name).sort(),
    ["scenarios/bucket/planned-drop-gaze-control.yaml", "scenarios/bucket/planned-drop-gaze.yaml"]);
  const scenes = await Promise.all(["planned-drop-gaze", "planned-drop-gaze-control"].map(name =>
    loadScenario(path.join(MINECRAFT_DIR, `scenarios/bucket/${name}.yaml`))));
  for (const scene of scenes) {
    const positions = plannedDropGazeCoordinates({ scenario: scene, arena: SIDEWAYS });
    assert.deepEqual(positions.source, [65, -60, 1536]);
    assert.deepEqual(positions.floor, [65, -61, 1536]);
    assert.deepEqual(positions.destination, { x: 65, y: -60, z: 1536, range: 0, dig: false, scaffold: false });
    assert.deepEqual(positions.nextDestination, { x: 67, y: -60, z: 1536, range: 0, dig: false, scaffold: false });
  }
  const [gaze, control] = scenes;
  const { name: _name, description: _description, setup: _setup, ...gazeResolved } = gaze!;
  const { name: _controlName, description: _controlDescription, setup: controlSetup, ...controlResolved } = control!;
  assert.deepEqual(controlSetup, []);
  assert.deepEqual(_setup, ["summon enderman 1.5 -60 0.5 {NoAI:1b,NoGravity:1b,Silent:1b,Invulnerable:1b,PersistenceRequired:1b}"]);
  assert.deepEqual(gazeResolved, controlResolved);
  assert.deepEqual(settingsOf(gaze!, FRESH_SERVER_GAMERULES).settings, settingsOf(control!, FRESH_SERVER_GAMERULES).settings);
});

for (const { file, driver, run, name } of scenarios.filter(({ driver, name, requiresServerViewDistance }) => !OWN_TEST.has(path.basename(driver)) && !RESUME_FIXTURE.has(name) && !requiresServerViewDistance)) {
  test(`${name}: ${path.basename(driver)} asks for the zero run's cells moved into the lane`, async () => {
    const atZero = await recordEveryPlayer(run, file, arenaFrame(ZERO_ARENA));
    const inLane = await recordEveryPlayer(run, file, SIDEWAYS);
    assert.deepEqual(inLane, shifted(atZero, SIDEWAYS));
    if (name === "scenarios/combat/evade-flat-skeleton-held-cover.yaml") {
      assert.deepEqual(inLane.find(({ action }) => action === "summon"),
        { action: "summon", input: { mob: "skeleton", x: 58, y: -60, z: 1536 } });
      assert.ok(inLane.some(({ action, input }) => action === "hold" && String(input.command).includes("@e[type=minecraft:skeleton,limit=1,sort=nearest]")));
      assert.ok(inLane.some(({ action }) => action === "read_recent_events"));
    }
    if (JSON.stringify(inLane) !== JSON.stringify(atZero)) driversThatMoved.add(path.basename(driver));
  });
}

/**
 * Drivers that ask for no coordinate of their own, each with the reason. Every other driver must be seen asking for a
 * moved one: a new driver reading coordinates is held to the frame without an edit here, and a driver the stand-in
 * stops early (it answers from the params' expectations, not from craft receipts) fails this test instead of passing blind.
 */
const NO_COORDINATE_DRIVERS: Readonly<Record<string, string>> = {
  "collect-route-refusal.ts": "collects by selector without coordinates; the census stops before reading the physical D2 receipt",
  "contact-fight-health.ts": "summons the zombie by chat at ~2 ~ ~ from the actor (@s) and damages @s; its only call is the policy, with no coordinate; the census stops at its first chat",
  "flint-from-gravel.ts": "collects by selector and reads this actor's server inventory; its input has no coordinates",
  "arrow-reservation.ts": "runs single-action.ts; the scenario's action input holds no x or z",
  "burning-far-from-water.ts": "teleports by chat using arenaPoint; the action reads events without coordinates",
  "death-is-read.ts": "no action; the death is made by a chat command on the actor itself (@s)",
  "explore-frontier.ts": "a heading and a chunk count",
  "ground-first-barter.ts": "barter by the nearest piglin, no coordinate",
  "hand-over-walks-off.ts": "BLIND: its receiver walks off only once view_status shows the toss on the ground, which the stand-in never shows; the walk_to cell is read by the lane run of the scenario",
  "hovering-blaze-contact.ts": "summons the probe blaze by chat using arenaPoint; the collect_mob_drop input holds no x or z",
  "idle-then-breathe.ts": "no action, reads the air",
  "lava-pool-escape.ts": "asks only view_status; the teleport is a chat command built from the params' pool floor through arenaPoint",
  "partial-cell-dig-out.ts": "BLIND: it checks that the body stands in a two-high stalk before its navigate, which the stand-in's empty world never shows; the navigate target is read by the lane runs of the scenarios (partial-cell-dig-out, partial-cell-no-dig-fails)",
  "toss-to-ledge-measure.ts": "BLIND: the giver ends at once without a receiver in the stand-in; its walk-off cell is the bot's own cell shifted, read from the bot, never from params",
  "toss-rest-distance.ts": "drop_item to a player and pick_up_items around the spot the toss reported: the cells it asks for are the server's answer",
  "sleep-until-morning.ts": "one sleep action with no input; the bed is set up in the scenario's own commands (an exclusive scene, never shifted to a lane)",
  "sleep-walk-back.ts": "two sleep actions with no input; it moves the actor by offsets from where it stands (@s), never to a coordinate",
  "unreachable-shooter-ledge.ts": "teleports by chat using arenaPoint; action inputs read claim identities without coordinates",
  "workshop.ts": "BLIND: its first call is a craft whose receipt the stand-in does not model, so it ends before the table and furnace cells",
  "zombie-at-night.ts": "no action; the zombie is summoned by a chat command relative to the actor (@s), and its position is never compared",
};

test("every driver but the listed ones was compared on a run that used coordinates", () => {
  const drivers = new Set(scenarios.filter(({ driver, requiresServerViewDistance }) => !OWN_TEST.has(path.basename(driver)) && !requiresServerViewDistance).map(({ driver }) => path.basename(driver)));
  assert.deepEqual([...drivers].filter((driver) => !driversThatMoved.has(driver) && !(driver in NO_COORDINATE_DRIVERS)), []);
  assert.deepEqual(Object.keys(NO_COORDINATE_DRIVERS).filter((driver) => driversThatMoved.has(driver)), [], "a listed driver moved: take it off the list");
});

test("at offset zero the params reach the runtime as written (a plain mine-labs run changes nothing)", async () => {
  const route = path.join(MINECRAFT_DIR, "scenarios/pathfinder/movement-course.yaml");
  const { params } = await loadScenario(route);
  const [{ target: [x, y, z], range }] = (params as { legs: { target: number[]; range: number }[] }).legs as [{ target: number[]; range: number }];
  const { run: runRoute } = (await import("./navigate-route.ts")) as { run: ScenarioRun };
  const [firstLeg] = await recordDriverRun(runRoute, route, arenaFrame(ZERO_ARENA));
  assert.deepEqual(firstLeg, { action: "navigate", input: { x, y, z, range, dig: false, scaffold: false } });

  const single = path.join(MINECRAFT_DIR, "scenarios/pathfinder/vine-chasm-parkour.yaml");
  const { params: singleParams } = await loadScenario(single);
  const { run: runSingle } = (await import("./single-action.ts")) as { run: ScenarioRun };
  const [only] = await recordDriverRun(runSingle, single, arenaFrame(ZERO_ARENA));
  assert.deepEqual(only, { action: singleParams.action, input: singleParams.input });

  const room = path.join(MINECRAFT_DIR, "scenarios/collect/cobweb-in-sealed-room.yaml");
  const { params: roomParams } = await loadScenario(room);
  const { run: runRoom } = await import("./collect-route-refusal.ts");
  for (const frame of [arenaFrame(ZERO_ARENA), SIDEWAYS]) {
    assert.deepEqual(await recordDriverRun(runRoom, room, frame),
      [{ action: roomParams.action, input: roomParams.input }]);
  }
});
