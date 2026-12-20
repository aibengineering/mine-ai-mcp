// The hostile reflex's own fight with a marked player (review 2026-12-20 pvp join B1, S1): the real combat controller, reflex and
// driver over the shared fake bot. A dropped mark ends the fight at once, and a player killed in it is answered again after its respawn.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { actionResultSchema, defineAction } from "../../actions/action.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { MineflayerWorldView } from "../../navigation/mineflayer/world.js";
import { ActionRunner } from "../../session/action-runner.js";
import { attackedIds, createTestCombatController } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { ReflexDriver } from "../control/driver.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { FoeMarks } from "../state/foe-marks.js";
import { attachHostileReflex } from "./hostile.js";

/** A bot with a stone sword beside Rival, whom it marked; no route exists, so it fights where it stands. */
async function scene(ticksPerSecond: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({ clock, server: { ticksPerSecond, startAge: 1_000 }, position: new Vec3(0.5, 64, 0.5),
    groundY: 63, carried: { stone_sword: 1 }, health: 20, food: 20 });
  const { bot } = h;
  const rival = h.otherPlayers.join("Rival", bot.entity.position.offset(2, 0, 0));
  const rivalId = rival.entity()!.id;
  const runner = new ActionRunner({ clock, worldAge: () => bot.time.age });
  const driver = new ReflexDriver(bot, runner, { now: clock.now });
  const foes = new FoeMarks();
  const perception = new CombatPerception(bot, foes);
  const navigation = {
    world: new MineflayerWorldView(bot), onEvent: () => () => {}, active: false, cancel: () => undefined,
    navigate: async () => ({ status: "stopped" as const, reason: "no path found", elapsedMs: 0 }),
  } as unknown as NavigationRuntime;
  const controller = createTestCombatController(bot, navigation, perception, undefined, driver);
  const hostile = attachHostileReflex(bot, driver, navigation, controller, perception);
  foes.mark("Rival");
  const swings = () => attackedIds(h.server).length;
  return {
    bot, clock, combat: h.combat, foes, perception, hostile, rival, rivalId, runner, swings,
    rivalHits: () => h.combat.hurtBot(1, rivalId, undefined, "player_attack"),
    /** Rival walks back beside the bot each tick, against the pushes of the hits. */
    async keepInReach(ticks: number): Promise<void> {
      for (let tick = 0; tick < ticks; tick++) {
        if (rival.entity() !== null) rival.moveTo(bot.entity.position.offset(2, 0, 0));
        await clock.advance(50);
      }
    },
    async until(description: string, condition: () => boolean, maxMs = 20_000): Promise<void> {
      for (let passed = 0; !condition() && passed < maxMs; passed += 50) await clock.advance(50);
      assert.ok(condition(), `${description}: not reached within ${maxMs} ms`);
    },
    async [Symbol.asyncDispose]() {
      runner.cancelActive("fixture closes");
      await clock.settle(Promise.resolve(hostile[Symbol.asyncDispose]()), 10_000);
      await driver[Symbol.asyncDispose]();
      controller.releasePolicyObservation?.();
      perception[Symbol.dispose]();
      installed[Symbol.dispose]();
    },
  };
}

const input = z.strictObject({});
const nextAction = defineAction({ name: "next_action", description: "The request after the fight", inputSchema: input,
  resultSchema: actionResultSchema({}), parse: (value) => input.parse(value), formatResult: (result) => result.status,
  execution: { kind: "task" }, execute: async () => ({ status: "succeeded" as const }) });

for (const tps of [20, 10]) {
  test(`dropping the mark ends the reflex's running fight: no further swing at the player in reach, and the next action runs (${tps} tps)`, async () => {
    await using f = await scene(tps);
    f.rivalHits();
    await f.until("the reflex swings at the marked player", () => f.swings() >= 1);
    f.foes.unmark("Rival");
    const swings = f.swings();
    await f.keepInReach(100);
    assert.equal(f.swings(), swings, "no swing after the mark was dropped");
    assert.equal(f.hostile.activeResponse(), null, "the reflex let go of the body");
    const next = await f.clock.settle(f.runner.run(nextAction, {}), 5_000);
    assert.equal(next.result.status, "succeeded");
  });

  test(`a marked player killed by the reflex is answered again when it hits after its respawn under the same id (${tps} tps)`, async () => {
    await using f = await scene(tps);
    f.rivalHits();
    await f.until("the reflex fights", () => f.swings() >= 1);
    f.rival.kill();
    await f.until("the player is dead", () => f.rival.entity() === null);
    await f.until("the player is back", () => f.rival.entity() !== null);
    assert.equal(f.rival.entity()!.id, f.rivalId, "the respawn kept its entity id");
    await f.until("the fight is over", () => f.hostile.activeResponse() === null);
    assert.equal(f.perception.resolvedIds.has(f.rivalId), false, "the living player is not a resolved threat");
    const swings = f.swings();
    f.rival.moveTo(f.bot.entity.position.offset(2, 0, 0));
    await f.clock.advance(1_000);
    f.rivalHits();
    await f.until("the new hit is answered", () => f.swings() > swings);
  });
}
