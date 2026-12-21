// What an evade's clock end becomes in the settlement (plan 2026-12-04-combat-a3 Task 3p): a spent wall is no spent game
// budget. `flight_wall_expired` is told apart from `flight_ran_out`; a result with no `clockEnd` keeps P4-26's mapping.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../../navigation/index.js";
import { MemoryWorld } from "../../../navigation/world/memory-world.js";
import { combatTestContext, engagingCombat, unexpectedEngage } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { DEFAULT_COMBAT_POLICY } from "../../policy/combat/contract.js";
import { abortedOrStopped, EVADE_BUDGET_MS } from "../../responses/evade-fixture.test.js";
import { contextPolicy } from "./context.js";
import { executeHostileResponse } from "./respond.js";
import type { ClockEnd, EncounterEvidence, EvadeResponseResult } from "./response-result.js";
import { answeredResponses } from "./scopes/response.js";
import { completeResponse, describeResponse, responseFailure } from "./settlement.js";
import { FoeMarks } from "../../state/foe-marks.js";

const why = "Still following";

/** A settled evade as its responder reports it, admitted under `reason`; `clockEnd` only when the clock ended it. */
function flight(reason: string, endedBy: "clock" | "route_completed" | "stopped" | undefined, clockEnd?: ClockEnd): EvadeResponseResult {
  const evidence: EncounterEvidence = {
    reason, threats: [], healthBefore: 6, healthAfter: 6, finalPosition: { x: 0, y: 64, z: 0 }, finalDistances: [],
    killedTargetIds: [], attacks: 0, combatStyles: [], weaponsUsed: [], shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0,
  };
  return { ...evidence, response: "evade", elapsedMs: 45_000, elapsedTicks: 0, startPosition: { x: 0, y: 64, z: 0 },
    goalRefreshes: 1, ends: [], result: { kind: "exhausted", reason: why, ...(endedBy ? { endedBy } : {}), ...(clockEnd ? { clockEnd } : {}) } };
}

const settle = (physical: EvadeResponseResult) => completeResponse(physical, new AbortController().signal);

for (const { name, physical, kind } of [
  { name: "a clock that spent its ticks", physical: flight("hurt", "clock", "ticks"), kind: "flight_ran_out" },
  { name: "a clock that spent its wall", physical: flight("hurt", "clock", "wall"), kind: "flight_wall_expired" },
  { name: "a clock end with no recorded half (P4-26 receipt)", physical: flight("hurt", "clock"), kind: "flight_ran_out" },
  { name: "a route that arrived", physical: flight("hurt", "route_completed"), kind: "flight_ran_out" },
  { name: "a route that stopped short", physical: flight("hurt", "stopped"), kind: "exhausted" },
  { name: "a legacy receipt with no end", physical: flight("hurt", undefined), kind: "exhausted" },
]) test(`a first flight ended by ${name} is remembered as ${kind}`, () => {
  assert.deepEqual(responseFailure(settle(physical)), { kind, why });
});

test("a second flight is spent whichever way the clock ended it, and a cancel stores no answer", () => {
  for (const clockEnd of ["ticks", "wall"] as const) {
    assert.deepEqual(responseFailure(settle(flight("second_flight", "clock", clockEnd))), { kind: "second_flight_spent", why });
    assert.equal(responseFailure(completeResponse(flight("second_flight", "clock", clockEnd), AbortSignal.abort("cancelled"))), null);
  }
});

test("a wall-ended first flight stores no answer when the caller cancelled or the bot died", () => {
  assert.equal(responseFailure(completeResponse(flight("hurt", "clock", "wall"), AbortSignal.abort("a reflex took the body"))), null);
  assert.equal(responseFailure({ ...settle(flight("hurt", "clock", "wall")), kind: "bot_died", reason: "died" }), null);
});

/** Fake-clock time of the refusal plus its flight (the wall backstop is 9 s here): twice the worst. */
const SHELL_AND_FLIGHT_BOUND_MS = 32_000;

/** A shell the real hide refuses because a blaze stands in it; the server stops once the refusal is told. */
function occupiedShell(ticksPerSecond: number) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }),
    server: { ticksPerSecond, startAge: 1_000 }, position: new Vec3(0.5, 64, 0.5),
    health: 2, carried: { cobblestone: 32, diamond_sword: 1 },
    cells: { "0,63,0": "bedrock", "0,66,0": "stone", "1,65,0": "stone",
      "-1,64,0": "stone", "-1,65,0": "stone", "0,64,1": "stone", "0,65,1": "stone",
      "0,64,-1": "stone", "0,65,-1": "stone" },
    entities: { 61: { name: "blaze", kind: "Hostile mobs", position: new Vec3(1.5, 64, 0.5) } } });
  const { bot, clock } = harness;
  const perception = new CombatPerception(bot, new FoeMarks());
  const context = { ...combatTestContext(bot), perception, attackerIds: new Set([61]),
    policy: { ...DEFAULT_COMBAT_POLICY, evade_timeout_ms: EVADE_BUDGET_MS } };
  const remember = context.survival.answered.remember.bind(context.survival.answered);
  const remembered: string[][] = [];
  context.survival.answered.remember = (scope, failure, temporal) => {
    const entry = remember(scope, failure, temporal);
    remembered.push([scope.response, failure.kind]);
    if (scope.response === "hide") {
      harness.world.setCell(new Vec3(1, 65, 0), "air");
      harness.server.stop();
    }
    return entry;
  };
  const navigate: NavigationRuntime["navigate"] = async ({ stopSignal }) => {
    await abortedOrStopped(stopSignal);
    return { status: "stopped", reason: String(stopSignal?.reason), elapsedMs: 0 };
  };
  const navigation = { world: new MemoryWorld(), cancel: () => undefined, navigate } as unknown as NavigationRuntime;
  const run = () => clock.settle(executeHostileResponse(bot, navigation, engagingCombat(bot, unexpectedEngage),
    { kind: "hide", reason: "hurt", threats: [{ id: 61, name: "blaze", position: { x: 1.5, y: 64, z: 0.5 }, distance: 1 }] },
    context, bot.health, new AbortController().signal), SHELL_AND_FLIGHT_BOUND_MS);
  return { ...harness, context, perception, remembered, run };
}

// The ticks-ended follow-up is `settlement-flight-p426.test.ts`'s (flight_ran_out at 20 and 10 tps); this adds the wall end.
for (const ticksPerSecond of [20, 10]) test(`an occupied shell's follow-up flight under a stopped server keeps its wall end and is remembered as flight_wall_expired at ${ticksPerSecond} tps`, async () => {
  const shell = occupiedShell(ticksPerSecond);
  using _perception = shell.perception;
  using _timers = shell.clock.install();
  const physical = await shell.run();
  assert.equal(physical.response, "hide");
  const followUp = physical.response === "hide" ? physical.followUp : null;
  assert.equal(followUp?.response, "evade");
  const result = followUp?.response === "evade" ? followUp.result : null;
  assert.equal(result?.kind === "exhausted" ? result.clockEnd : null, "wall");
  assert.deepEqual(shell.remembered, [["hide", "enclosure_failed"], ["evade", "flight_wall_expired"]]);
  assert.equal(answeredResponses(shell.bot, contextPolicy(shell.context), shell.context.survival).has("evade"), true,
    "the answered flight is read as spent by its presence, whatever its kind");
  const facts = describeResponse(completeResponse(physical, new AbortController().signal)) as unknown as { followUp: { result: { clockEnd?: string } } };
  assert.equal(facts.followUp.result.clockEnd, "wall", "the receipt keeps the follow-up's clock end");
});
