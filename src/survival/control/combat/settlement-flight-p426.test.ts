// What an unseparated flight is remembered as (P4-26 D5): ran out, spent as the second one, or as before.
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
import type { EncounterEvidence, EvadeResponseResult } from "./response-result.js";
import { answeredResponses } from "./scopes/response.js";
import { completeResponse, responseFailure } from "./settlement.js";
import { FoeMarks } from "../../state/foe-marks.js";

/** A settled evade as its responder reports it, admitted under `reason`. */
function flight(reason: string, result: EvadeResponseResult["result"]): EvadeResponseResult {
  const evidence: EncounterEvidence = {
    reason, threats: [], healthBefore: 6, healthAfter: 6, finalPosition: { x: 0, y: 64, z: 0 }, finalDistances: [],
    killedTargetIds: [], attacks: 0, combatStyles: [], weaponsUsed: [], shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0,
  };
  return { ...evidence, response: "evade", elapsedMs: 15_000, elapsedTicks: 300, startPosition: { x: 0, y: 64, z: 0 },
    goalRefreshes: 1, ends: [], result };
}

const why = "Still following";
const FLIGHTS = [
  { name: "ran out of clock", result: { kind: "exhausted", reason: why, endedBy: "clock" }, first: "flight_ran_out" },
  { name: "ran out of route", result: { kind: "exhausted", reason: why, endedBy: "route_completed" }, first: "flight_ran_out" },
  { name: "was stopped short", result: { kind: "exhausted", reason: why, endedBy: "stopped" }, first: "exhausted" },
  { name: "has a legacy result without its end", result: { kind: "exhausted", reason: why }, first: "exhausted" },
  { name: "failed", result: { kind: "failed", reason: why }, first: "failed" },
] as const;

for (const { name, result, first } of FLIGHTS) {
  test(`a first flight that ${name} is remembered as ${first}`, () => {
    const settled = completeResponse(flight("hurt", result), new AbortController().signal);
    assert.deepEqual(responseFailure(settled), { kind: first, why });
  });

  test(`a second flight that ${name} is spent`, () => {
    const settled = completeResponse(flight("second_flight", result), new AbortController().signal);
    assert.deepEqual(responseFailure(settled), { kind: "second_flight_spent", why });
    assert.equal(responseFailure(completeResponse(flight("second_flight", result), AbortSignal.abort("cancelled"))), null,
      "a cancel is no answer");
  });
}

test("a separated flight, first or second, is no failure", () => {
  for (const reason of ["hurt", "second_flight"])
    assert.equal(responseFailure(completeResponse(flight(reason, { kind: "separated" }), new AbortController().signal)), null, reason);
});

/** Fake-clock time of the refusal plus its flight, measured 8 s at 20 tps and 16 s at 10: twice the worst. */
const SHELL_AND_FLIGHT_BOUND_MS = 32_000;

/** A shell the real hide refuses because a blaze stands in it, with the services of its one evade follow-up. */
function occupiedShell(ticksPerSecond: number, navigate: NavigationRuntime["navigate"]) {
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
    // The block between the eyes goes after the refusal, so the follow-up's fresh decision sees the intruder.
    if (scope.response === "hide") harness.world.setCell(new Vec3(1, 65, 0), "air");
    return entry;
  };
  const navigation = { world: new MemoryWorld(), cancel: () => undefined, navigate } as unknown as NavigationRuntime;
  const run = () => clock.settle(executeHostileResponse(bot, navigation, engagingCombat(bot, unexpectedEngage),
    { kind: "hide", reason: "hurt", threats: [{ id: 61, name: "blaze", position: { x: 1.5, y: 64, z: 0.5 }, distance: 1 }] },
    context, bot.health, new AbortController().signal), SHELL_AND_FLIGHT_BOUND_MS);
  return { ...harness, context, perception, remembered, run };
}

const arrives: NavigationRuntime["navigate"] = async () => ({ status: "completed", elapsedMs: 0 });
const outlastsClock: NavigationRuntime["navigate"] = async ({ stopSignal }) => {
  await abortedOrStopped(stopSignal);
  return { status: "stopped", reason: String(stopSignal?.reason), elapsedMs: 0 };
};
const findsNoPath: NavigationRuntime["navigate"] = async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 });

for (const { name, ticksPerSecond, navigate, kind } of [
  { name: "arrives with the intruder in reach", ticksPerSecond: 20, navigate: arrives, kind: "flight_ran_out" },
  { name: "runs out of clock", ticksPerSecond: 20, navigate: outlastsClock, kind: "flight_ran_out" },
  { name: "runs out of clock", ticksPerSecond: 10, navigate: outlastsClock, kind: "flight_ran_out" },
  { name: "finds no path", ticksPerSecond: 20, navigate: findsNoPath, kind: "exhausted" },
]) test(`an occupied shell's follow-up flight that ${name} is remembered as ${kind} at ${ticksPerSecond} tps`, async () => {
  const shell = occupiedShell(ticksPerSecond, navigate);
  using _perception = shell.perception;
  using _timers = shell.clock.install();
  const physical = await shell.run();
  assert.equal(physical.response, "hide");
  assert.equal(physical.response === "hide" ? physical.followUp?.response : null, "evade");
  assert.deepEqual(shell.remembered, [["hide", "enclosure_failed"], ["evade", kind]]);
  assert.equal(answeredResponses(shell.bot, contextPolicy(shell.context), shell.context.survival).has("evade"), true,
    "the answered flight is read as spent by its presence, whatever its kind");
});
