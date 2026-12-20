// The next action from the two end states of the shaft-cap retry (plan 2026-12-04-combat-a3 T4 step 6): a shaft closed
// by the retry and a shaft still open at the deadline. Each leaves the body through the public navigation runtime and
// ends in its documented result within a bound, not in an unowned digging or held-item state.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { engagingCombat, unexpectedEngage } from "../../test-support/combat.js";
import { executeHostileResponse } from "../control/combat/respond.js";
import { completeResponse, encounterReceipt } from "../control/combat/settlement.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { HIDE_SETTLE_MS, knockedHide, leave, type KnockedHide } from "./hide-knock-fixture.test.js";
import { FoeMarks } from "../state/foe-marks.js";

const SHAFT = { carried: { cobblestone: 5, iron_pickaxe: 1 } };
const CAP = new Vec3(0, 63, 0);
/** Server ticks the navigate out of the shaft may take: twice the worst span measured for leaving an open shaft (38 at 20 tps, 19 at 10; `hide-knocks-p426.test.ts`). */
const LEAVE_SHAFT_TICKS = 76;
/** The deadline of a hide that ends open: more than the three digs and several refusals. */
const OPEN_AT_MS = 20_000;

/** The server's mode change as the measured contract delivers it (`fakeGameActions`): the field, then the packet. */
function setMode(f: KnockedHide, name: "adventure" | "survival"): void {
  f.bot.game.gameMode = name;
  f.bot._client.emit("game_state_change", { reason: "change_game_mode", gameMode: name === "adventure" ? 2 : 0 });
}

/** Adventure from the start; Survival again after `refusals` refused cap placements (never when Infinity); `afterRefusal` runs at each. */
function refuseCap(f: KnockedHide, refusals: number, afterRefusal: () => void = () => {}): void {
  setMode(f, "adventure");
  let refused = 0;
  f.bot._client.on("acknowledge_player_digging", () => {
    if (f.bot.game.gameMode !== "adventure" || f.bot.blockAt(CAP)?.name !== "air") return;
    afterRefusal();
    if (++refused >= refusals) setMode(f, "survival");
  });
}

for (const rate of [20, 10]) {
  test(`after the retry closed the cap a navigate out ends in its documented result, owning no dig or held item, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    refuseCap(f, 1);
    const result = await f.run();
    assert.equal(result.kind, "recovered", result.error ?? "");
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks <= LEAVE_SHAFT_TICKS, `left the capped shaft in ${ticks} server ticks`);
    await clean();
  });

  test(`after the cap stayed refused to the deadline a navigate out leaves the open shaft in its bound at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    refuseCap(f, Infinity);
    const result = await f.run({ maximumMs: OPEN_AT_MS });
    assert.equal(result.kind, "failed");
    assert.equal(f.bot.blockAt(CAP)?.name, "air", "the cap is open and the server's own state says so");
    assert.equal(f.bot.entity.position.floored().y, 61, "the hide ends at the bottom of its own shaft");
    setMode(f, "survival");
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks <= LEAVE_SHAFT_TICKS, `left the open shaft in ${ticks} server ticks`);
    assert.equal(Object.values(f.bot.controlState).some(Boolean), false);
    assert.equal(f.bot.usingHeldItem, false);
  });

  test(`after a shaft geometry failure a navigate out ends in its documented result, owning no dig or held item, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    refuseCap(f, Infinity, () => { f.bot.entity.position = new Vec3(3.5, 64, 3.5); });
    const result = await f.run();
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /shaft geometry changed/);
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks <= LEAVE_SHAFT_TICKS, `left in ${ticks} server ticks`);
    await clean();
  });

  test(`the hostile receipt keeps the first refused placement after the retry closed the shaft at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    using perception = new CombatPerception(f.bot, new FoeMarks());
    refuseCap(f, 1);
    const controller = engagingCombat(f.bot, unexpectedEngage);
    const request = { kind: "hide" as const, reason: "hurt" as const, threats: [] };
    const signal = new AbortController().signal;
    const response = await f.clock.settle(executeHostileResponse(f.bot, f.navigation, controller, request,
      { ...f.context, perception }, f.bot.health, signal), HIDE_SETTLE_MS);
    assert.equal(response.response === "hide" && response.result.kind, "recovered");
    const receipt = encounterReceipt(completeResponse(response, signal));
    assert.deepEqual(receipt.hide?.firstPlacementRefusal?.cell, { x: 0, y: 63, z: 0 });
    assert.match(receipt.hide?.firstPlacementRefusal?.reason ?? "", /still air/);
    assert.equal(receipt.hide?.capped, true);
  });
}
