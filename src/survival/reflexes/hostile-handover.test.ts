// Review 2026-12-13 l6fix S1 (plan 2026-12-13-l6fix-review-fixes Task R5), integration: the real combat controller, hostile
// reflex, driver and settlement, with navigation stubbed at its runtime boundary. The handover below `critical_health` is
// asked per cell: a refused evade is remembered for the cell the bot stood in, so a bot knocked into a new cell is handed
// over once more, its evade fails at once and the fight goes on. The bound the review's 84 probe duels showed: one handover
// and one failed evade per cell, a blow after each failed evade, the interrupted request back to its owner at the end.
// Own file, as `hostile-second-flight-p426.test.ts`: it imports nothing from `hostile.test.ts` (97 s alone), whose fixtures
// stub the fight and so cannot show the decision's own answer.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { actionResultSchema, defineAction } from "../../actions/action.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { MineflayerWorldView } from "../../navigation/mineflayer/world.js";
import { ActionRunner } from "../../session/action-runner.js";
import { attackedIds, createTestCombatController } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, flush } from "../../test-support/fake-bot/index.js";
import { watch } from "../../test-support/pending.js";
import { ReflexDriver } from "../control/driver.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { attachHostileReflex } from "./hostile.js";
import { FoeMarks } from "../state/foe-marks.js";

const ZOMBIE = 7;
/** The cell the bot starts in, and the one a zombie's blow knocks it into (one block east). */
const CELL_A = new Vec3(0.5, 64, 0.5);
const HIT = 3;
const CELL_OF_A = CELL_A.floored().toString();
const CELL_OF_B = CELL_A.offset(1, 0, 0).floored().toString();

type Claim = { response: string; cell: string; health: number };

async function scene(ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  // Health 13 is over `engage_min_health` 12: the contact starts a fight; the zombie outlasts the whole test.
  const h = createFakeBot({ clock, server: { ticksPerSecond, startAge: 1_000 }, username: "HandoverBot", position: CELL_A.clone(),
    groundY: null, carried: { diamond_sword: 1, cobblestone: 32 }, health: 13, food: 20,
    entities: { [ZOMBIE]: { name: "zombie", kind: "Hostile mobs", position: new Vec3(1.5, 64, 0.5) } } });
  const { bot } = h;
  h.combat.updateEntityHealth(ZOMBIE, 100_000);
  const runner = new ActionRunner({ clock, worldAge: () => bot.time.age });
  const driver = new ReflexDriver(bot, runner, { now: clock.now });
  const perception = new CombatPerception(bot, new FoeMarks());
  const routes: { cell: string; response: string }[] = [];
  let hostile!: ReturnType<typeof attachHostileReflex>;
  // Every route is refused, as in a closed room: "no path found" is the evade's failure, remembered for the cell.
  const navigation = {
    world: new MineflayerWorldView(bot), onEvent: () => () => {}, active: false, cancel: () => undefined,
    navigate: async () => {
      routes.push({ cell: bot.entity.position.floored().toString(), response: hostile.activeResponse() ?? "none" });
      return { status: "stopped" as const, reason: "no path found", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  const controller = createTestCombatController(bot, navigation, perception, undefined, driver);
  hostile = attachHostileReflex(bot, driver, navigation, controller, perception);
  await controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { hide: "never", fight_margin: 0 } }, lifetime: { kind: "session" }, reason: "A closed room: no shelter to build; a zombie is fought" });
  const claims: Claim[] = [];
  const outcomes: string[] = [];
  const stopTransitions = driver.onTransition((event) => {
    if (event.kind === "claim") claims.push({ response: (event.evidence as { response: string }).response, cell: bot.entity.position.floored().toString(), health: bot.health });
    if (event.kind === "outcome") outcomes.push(String((event.evidence as { outcome?: { outcome?: string; kind?: string } }).outcome?.outcome
      ?? (event.evidence as { outcome?: { kind?: string } }).outcome?.kind));
  });
  const input = z.strictObject({});
  let attempts = 0;
  const walk = defineAction({ name: "held_walk", description: "A request the fight interrupts", inputSchema: input,
    resultSchema: actionResultSchema({}), parse: (value) => input.parse(value), formatResult: (result) => result.status,
    execution: { kind: "resumable_task" }, begin: () => async ({ signal }) => {
      if (++attempts === 1) {
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        signal!.throwIfAborted();
      }
      return { status: "succeeded" as const };
    } });
  /** Advance the fake clock until the condition holds, bounded in game time that holds at 10 tps too. */
  async function until(description: string, condition: () => boolean, maxMs = 20_000): Promise<void> {
    for (let passed = 0; !condition() && passed < maxMs; passed += 50) await clock.advance(50);
    assert.ok(condition(), `${description}: not reached within ${maxMs} ms; ${JSON.stringify({ claims, outcomes, routes, active: hostile.activeResponse(),
      health: bot.health, at: bot.entity.position.floored().toString() })}`);
  }
  /** The zombie's blow: `HIT` damage, then the bot is knocked `blocks` east and the zombie stays at its side. */
  function blow(blocks: number): void {
    bot.entity.position.x += blocks;
    bot.entities[ZOMBIE]!.position.x = bot.entity.position.x + 1;
    h.combat.hurtBot(HIT, ZOMBIE);
  }
  return { ...h, runner, driver, controller, hostile, routes, claims, outcomes, until, blow, walk, attempts: () => attempts, clock,
    swings: () => attackedIds(h.server).length,
    async [Symbol.asyncDispose]() {
      runner.cancelActive("fixture closes");
      await clock.settle(Promise.resolve(hostile[Symbol.asyncDispose]()), 10_000);
      await driver[Symbol.asyncDispose]();
      stopTransitions(); controller.releasePolicyObservation?.();
      perception[Symbol.dispose]();
      installed[Symbol.dispose]();
    } };
}

for (const rate of [20, 10]) test(`a bot knocked into a new cell below critical_health is handed over once per cell, each failed evade is followed by blows, and the walk goes back to its owner (${rate} tps)`, async () => {
  await using f = await scene(rate);
  const walking = f.runner.run(f.walk, {});
  const state = watch(walking);
  await flush();
  await f.until("the contact fight is claimed", () => f.hostile.activeResponse() === "fight");
  assert.equal(f.bot.health, 13);

  // Cell A: health 10 (over the limit, no handover), then 7 (under it): one handover, one failed evade, then blows.
  f.blow(0);
  await f.clock.advance(1_000);
  assert.equal(f.bot.health, 10, "the first blow landed");
  assert.equal(f.routes.length, 0, "health 10 is over critical_health: no evade yet");
  assert.deepEqual(f.outcomes, []);
  f.blow(0);
  await f.clock.advance(50);
  assert.equal(f.bot.health, 7, "the second blow landed");
  await f.until("the evade fails in cell A", () => f.routes.length === 1);
  await f.until("the fight goes on after it", () => f.hostile.activeResponse() === "fight" && f.claims.filter((c) => c.response === "fight").length === 2);
  const swingsAfterA = f.swings();
  await f.until("a blow follows the failed evade in cell A", () => f.swings() > swingsAfterA);
  await f.clock.advance(3_000);
  assert.deepEqual(f.routes.map((r) => r.cell), [CELL_OF_A], "one evade in cell A, none repeated while the bot stays");
  assert.equal(f.outcomes.filter((o) => o === "disengaged").length, 1, "one handover in cell A");
  assert.equal(state.over, false, "the interrupted walk is held through the fight");

  // Cell B: pushed one block, health 4 under the limit: the answer for the new cell is open, so once more, and once only.
  f.blow(1);
  await f.clock.advance(50);
  assert.equal(f.bot.health, 4, "the third blow landed");
  await f.until("the evade fails in cell B", () => f.routes.length === 2);
  assert.deepEqual(f.routes.map((r) => r.cell), [CELL_OF_A, CELL_OF_B]);
  assert.ok(f.routes.every((r) => r.response === "evade"), "each route is the evade's");
  await f.until("the fight goes on after it", () => f.hostile.activeResponse() === "fight" && f.claims.filter((c) => c.response === "fight").length === 3);
  const swingsAfterB = f.swings();
  await f.until("a blow follows the failed evade in cell B", () => f.swings() > swingsAfterB);
  await f.clock.advance(3_000);
  assert.equal(f.routes.length, 2, "no third evade while the bot stays in cell B");
  assert.equal(f.outcomes.filter((o) => o === "disengaged").length, 2, "one handover in cell B, two in all");
  assert.deepEqual(f.claims.map((c) => c.response), ["fight", "evade", "fight", "evade", "fight"]);
  assert.equal(state.over, false);

  // The zombie is gone: the fight ends and the held request goes back to its owner.
  f.entities.remove(ZOMBIE);
  await f.until("the held walk resumes and ends", () => state.over);
  assert.equal((await walking).result.status, "succeeded");
  assert.equal(f.attempts(), 2, "the request ran again once, from its owner");
  assert.equal(f.runner.status().busy, false);
});
