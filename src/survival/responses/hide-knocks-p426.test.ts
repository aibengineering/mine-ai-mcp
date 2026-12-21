// A hide recovers a knock in its centering and shaft dig and goes on with the same build (P4-26 D1).
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, exactBlockGoal } from "../../navigation/index.js";
import { engagingCombat, unexpectedEngage } from "../../test-support/combat.js";
import { DEFAULT_COMBAT_POLICY } from "../policy/combat/contract.js";
import { executeHostileResponse } from "../control/combat/respond.js";
import { completeResponse, encounterReceipt } from "../control/combat/settlement.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { FootingRecovery } from "./footing.js";
import { enclosedInPlace, hideInPlace } from "./hide.js";
import { HIDE_FROM, HIDE_SETTLE_MS, knockedHide, knockedReflexes, knockWhen, steering } from "./hide-knock-fixture.test.js";
import { FoeMarks } from "../state/foe-marks.js";

/** Enough blocks to wall in where the bot stands. */
const RING = { carried: { cobblestone: 32 } };
/** Too few blocks to wall in, so the hide digs its shaft first. */
const SHAFT = { carried: { dirt: 5, iron_pickaxe: 1 } };
/** A body that straddles the cell edge, so the construction has to centre first. */
const OFF_CENTRE = new Vec3(0.8, 64, 0.5);
/** Server ticks the navigate out of an unfinished shaft may take: twice the worst measured span (38 at 20 tps, 19 at 10). */
const LEAVE_SHAFT_TICKS = 76;

for (const rate of [20, 10]) {
  for (const [centring, supplies, dug] of [["the ring", RING, 0], ["the shaft", SHAFT, 3]] as const) {
    test(`a knock while centering for ${centring} stops the steering, recovers and finishes the shell at ${rate} tps`, async () => {
      await using f = knockedHide({ ...supplies, position: OFF_CENTRE, rate });
      const clean = f.leavesNothing();
      knockWhen(f, () => steering(f));
      let steeringAtRecovery: boolean | undefined;
      const recover = f.footingRecovery.recover;
      f.footingRecovery.recover = async (signal, guard) => {
        steeringAtRecovery = steering(f);
        return await recover(signal, guard);
      };
      const result = await f.run();
      assert.deepEqual(f.recoveries, [{ claimed: true }], "the hide recovers its own knock, under its claim");
      assert.equal(steeringAtRecovery, false, "the interrupted effect releases its controls before the recovery");
      assert.equal(result.knocks, 1);
      assert.equal(result.dug, dug);
      assert.equal(result.kind, "recovered", result.error ?? "");
      assert.equal(enclosedInPlace(f.bot), true);
      await clean();
    });
  }

  test(`a knock after walls stand keeps them and the same build finishes the shell at ${rate} tps`, async () => {
    await using f = knockedHide({ ...RING, rate });
    const clean = f.leavesNothing();
    let placements = 0;
    let walledAtKnock = 0;
    const release = f.server.onPacket("block_place", () => {
      // Drift after the third block, so the next pass has to centre inside the partial ring.
      if (++placements === 3) f.clock.after(1, () => { f.bot.entity.position.x = 0.8; });
    });
    knockWhen(f, () => placements >= 3 && steering(f) && (walledAtKnock = placements) > 0);
    const result = await f.run();
    release();
    assert.equal(f.recoveries.length, 1);
    assert.equal(result.knocks, 1);
    assert.equal(result.kind, "recovered", result.error ?? "");
    const spent = 32 - f.bot.inventory.items().reduce((sum, item) => sum + (item.name === "cobblestone" ? item.count : 0), 0);
    assert.equal(result.capped, true);
    assert.equal(result.walled + 1 + result.margin.placed, spent, "walls of both halves are counted once, beside the cap");
    assert.ok(result.walled > walledAtKnock, `walls after the knock are added to the ${walledAtKnock} before it`);
    await clean();
  });

  for (const cell of [1, 2]) {
    test(`a knock in shaft dig ${cell} stops it, recovers and finishes the same shaft at ${rate} tps`, async () => {
      await using f = knockedHide({ ...SHAFT, rate });
      const clean = f.leavesNothing();
      const digs: number[] = [];
      let started = 0;
      const release = f.server.onPacket("block_dig", (data) => {
        const { status } = data as { status: number };
        digs.push(status);
        if (status === 0 && ++started === cell) f.clock.after(150, f.knock);
      });
      let packetsAtRecovery: number[] = [];
      const recover = f.footingRecovery.recover;
      f.footingRecovery.recover = async (signal, guard) => {
        packetsAtRecovery = [...digs];
        return await recover(signal, guard);
      };
      const result = await f.run();
      release();
      assert.equal(f.recoveries.length, 1);
      assert.equal(packetsAtRecovery.at(-1), 1, "the pending dig is cancelled on the server before the recovery");
      assert.equal(result.knocks, 1);
      assert.equal(result.dug, 3, "the shaft goes on: cells dug before the knock count, and no cell is added");
      assert.equal(result.kind, "recovered", result.error ?? "");
      assert.equal(enclosedInPlace(f.bot), true);
      await clean();
    });
  }
}

for (const rate of [20, 10]) for (const body of ["kept the column", "left the column"] as const) {
  test(`a knock as the dig finishes counts exactly the broken cells when the body ${body} at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    // The finish is on the wire when the impulse arrives. Which side wins on a real server is not measured (the same
    // missing contract check as below), so only the count is pinned, whichever the fake answers.
    const release = f.server.onPacket("block_dig", (data) => {
      if ((data as { status: number }).status !== 2) return;
      release();
      f.knock();
    });
    const recover = f.footingRecovery.recover;
    f.footingRecovery.recover = async (signal, guard) => {
      const landed = await recover(signal, guard);
      if (body === "left the column") f.bot.entity.position = new Vec3(3.5, 64, 3.5);
      return landed;
    };
    const broken = new Set<string>();
    // The cap later refills the top cell, so the breaks are counted as they happen.
    const watch = () => {
      for (const at of [0, 3]) for (const y of [60, 61, 62, 63])
        if (f.bot.blockAt(new Vec3(at, y, at))!.name === "air") broken.add(`${at},${y}`);
    };
    f.bot.on("physicsTick", watch);
    const result = await f.run();
    f.bot.off("physicsTick", watch);
    assert.equal(result.knocks, 1);
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.dug, broken.size);
    assert.equal(enclosedInPlace(f.bot), true);
    await clean();
  });
}

for (const rate of [20, 10]) {
  // Stopgap until a contract check measures a cancel that follows a sent finish (asked of the master, 2026-12-05): the
  // server read the finish first and broke the cell, and its air arrives after the client's stop. The shared fake forgets
  // the dig on that cancel, so the test holds the server over the stop and sends the air itself.
  test(`a cell the server broke before the stop reached it is counted at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    let finished: Vec3 | undefined;
    const release = f.server.onPacket("block_dig", (data) => {
      const { status, location } = data as { status: number; location: Vec3 };
      if (status !== 2) return;
      release();
      finished = new Vec3(location.x, location.y, location.z);
      f.server.stop();
      f.knock();
    });
    const recover = f.footingRecovery.recover;
    f.footingRecovery.recover = async (signal, guard) => {
      const at = finished!;
      assert.equal(f.bot.blockAt(at)!.name, "stone", "the stop reached the client before the air");
      f.server.resume();
      f.world.setCell(at, "air");
      f.bot._client.emit("block_change", { location: { x: at.x, y: at.y, z: at.z }, type: 0 });
      return await recover(signal, guard);
    };
    const result = await f.run();
    assert.equal(result.knocks, 1);
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.dug, 3, "the cell broken before the stop is one of the shaft's three");
    assert.equal(f.bot.blockAt(new Vec3(0, 60, 0))?.name, "stone", "no cell is dug beyond the shaft's three");
    await clean();
  });

  test(`a recovery that fails after the shaft cell broke still counts it at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    f.bot._client.once("block_change", f.knock);
    const recover = f.footingRecovery.recover;
    // The real recovery lands the body, so no impulse stays pending; the hide is told it failed.
    f.footingRecovery.recover = async (signal, guard) => { await recover(signal, guard); return "failed"; };
    const result = await f.run();
    assert.equal(result.kind, "failed");
    assert.equal(result.kind === "failed" && result.refusal?.cause, "hazard");
    assert.equal(f.bot.blockAt(new Vec3(0, 63, 0))?.name, "air");
    assert.equal(result.dug, 1);
    await clean();
  });

  for (const cell of [2, 3]) {
    test(`a fresh navigate leaves the shaft a recovery failed in during dig ${cell} at ${rate} tps`, async () => {
      await using f = knockedHide({ ...SHAFT, rate });
      let started = 0;
      const release = f.server.onPacket("block_dig", (data) => {
        if ((data as { status: number }).status === 0 && ++started === cell) f.clock.after(150, f.knock);
      });
      const recover = f.footingRecovery.recover;
      f.footingRecovery.recover = async (signal, guard) => { await recover(signal, guard); return "failed"; };
      const result = await f.run();
      release();
      assert.equal(result.kind, "failed");
      assert.match(result.error ?? "", /footing recovery failed/);
      assert.equal(result.dug, cell - 1);
      assert.equal(f.bot.entity.position.floored().y, 65 - cell, "the hide ends down its own shaft");
      const start = f.server.gameTime;
      let arrivedAt = 0;
      const next = await f.clock.settle(f.navigation.navigate({ movements: createMovements(f.bot), goal: exactBlockGoal({ x: 4, y: 64, z: 3 }) })
        .then((route) => { arrivedAt = f.server.gameTime; return route; }), 60_000);
      assert.equal(next.status, "completed", JSON.stringify(next));
      assert.ok(arrivedAt - start <= LEAVE_SHAFT_TICKS, `left the shaft in ${arrivedAt - start} server ticks`);
    });
  }
}

for (const rate of [20, 10]) test(`an impulse already pending when the centring begins is recovered before any steering at ${rate} tps`, async () => {
  await using f = knockedHide({ ...RING, position: OFF_CENTRE, rate });
  const clean = f.leavesNothing();
  await f.clock.advance(100);
  f.knock();
  let steeredFirst = false;
  const watch = () => { if (f.recoveries.length === 0 && steering(f)) steeredFirst = true; };
  f.bot.on("physicsTick", watch);
  const result = await f.run();
  f.bot.off("physicsTick", watch);
  assert.equal(steeredFirst, false);
  assert.equal(result.knocks, 1);
  assert.equal(result.kind, "recovered", result.error ?? "");
  await clean();
});

const DEADLINE_MS = 3_000;
const DEADLINES = [
  { phase: "centering", rate: 20, server: "running" },
  { phase: "centering", rate: 10, server: "running" },
  { phase: "centering", rate: 20, server: "stopped" },
  { phase: "shaft dig", rate: 20, server: "running" },
  { phase: "shaft dig", rate: 10, server: "running" },
] as const;

for (const { phase, rate, server } of DEADLINES) {
  test(`a ${phase} recovery that outlives the construction deadline ends on it at ${rate} tps, server ${server}`, async () => {
    await using f = knockedHide({ ...(phase === "centering" ? { ...RING, position: OFF_CENTRE } : SHAFT), rate });
    const clean = f.leavesNothing();
    if (phase === "centering") knockWhen(f, () => steering(f));
    else {
      let started = 0;
      f.server.onPacket("block_dig", (data) => {
        if ((data as { status: number }).status === 0 && ++started === 2) f.clock.after(150, f.knock);
      });
    }
    let signal: AbortSignal | undefined;
    f.footingRecovery.recover = async (recovery) => {
      signal = recovery;
      if (server === "stopped") f.server.stop();
      await f.clock.sleep(60_000, recovery);
      assert.fail("the construction deadline must end the recovery");
    };
    const began = f.clock.now();
    let endedAt = 0;
    const result = await f.clock.settle(hideInPlace(f.bot, f.hideOptions({ maximumMs: DEADLINE_MS }))
      .then((settled) => { endedAt = f.clock.now(); return settled; }), HIDE_SETTLE_MS);
    assert.ok(signal, "the deadline must be crossed inside the recovery");
    assert.equal(result.kind, "failed");
    assert.equal(result.kind === "failed" && result.refusal?.cause, "deadline");
    assert.match(result.error ?? "", /^The shelter was not finished within 3 s/);
    assert.equal(endedAt - began, DEADLINE_MS);
    assert.equal(result.knocks, 1);
    assert.equal(result.dug, phase === "shaft dig" ? 1 : 0, "a cell dug before the knock stays counted");
    if (phase === "shaft dig") assert.equal(f.bot.blockAt(new Vec3(0, 63, 0))?.name, "air");
    assert.equal(getEventListeners(signal, "abort").length, 0);
    await clean();
  });
}

// The stubbed recovery ends at once and the knock comes during the client-paced centring: nothing here waits on the server.
for (const exit of ["failed", "throws", "release throws", "cancel", "death"] as const) {
  test(`a ${exit} during the recovery settles the hide once and leaves nothing`, async () => {
    await using f = knockedHide({ ...RING, position: OFF_CENTRE });
    const clean = f.leavesNothing();
    knockWhen(f, () => steering(f));
    const parent = new AbortController();
    const cancelled = new Error("the request was cancelled");
    let signal: AbortSignal | undefined;
    const release = f.bot.deactivateItem;
    f.footingRecovery.recover = async (recovery, guard) => {
      signal = recovery;
      await guard?.();
      if (exit === "failed") return "failed";
      if (exit === "throws") throw new Error("landing refused");
      if (exit === "release throws") {
        let refused = false;
        f.bot.deactivateItem = () => {
          if (refused) return release.call(f.bot);
          refused = true;
          throw new Error("shield release refused");
        };
        return "landed";
      }
      if (exit === "death") {
        f.bot.health = 0;
        f.bot.emit("death");
        throw new Error("The body died during footing recovery.");
      }
      parent.abort(cancelled);
      await f.clock.sleep(60_000, recovery);
      assert.fail("the cancellation must end the recovery");
    };
    let settlements = 0;
    const settled = await f.clock.settle(hideInPlace(f.bot, f.hideOptions({ signal: parent.signal })).then(
      (result) => { settlements++; return { result }; },
      (cause: unknown) => { settlements++; return { cause }; },
    ), HIDE_SETTLE_MS);
    assert.ok(signal, "the tested exit must occur in the recovery");
    if (exit === "cancel") assert.equal("cause" in settled && settled.cause, cancelled, "the caller's cancel keeps its identity");
    else {
      assert.ok("result" in settled);
      assert.equal(settled.result.kind, "failed");
      if (exit === "death") {
        assert.match(settled.result.error ?? "", /died/);
        assert.doesNotMatch(settled.result.error ?? "", /footing recovery failed/);
        assert.equal(settled.result.kind === "failed" && settled.result.refusal, undefined);
      } else {
        assert.match(settled.result.error ?? "", /footing recovery failed: .*Move to solid ground/);
        assert.equal(settled.result.kind === "failed" && settled.result.refusal?.cause, "hazard");
      }
    }
    assert.equal(getEventListeners(signal, "abort").length, 0);
    f.bot.deactivateItem = release;
    await clean();
    assert.equal(settlements, 1);
  });
}

for (const rate of [20, 10]) test(`the shield the recovery raises is lowered before the claim is left at ${rate} tps`, async () => {
  await using f = knockedHide({ ...RING, position: OFF_CENTRE, slots: { 45: { name: "shield" } }, rate });
  const clean = f.leavesNothing();
  knockWhen(f, () => steering(f));
  let raised = false;
  const recover = f.footingRecovery.recover;
  f.footingRecovery.recover = async (signal, guard) => {
    await guard?.();
    raised = f.bot.usingHeldItem;
    return await recover(signal, guard);
  };
  const usingAtLeave: boolean[] = [];
  const leave = f.footingClaim.leave;
  f.footingClaim.leave = () => { if (raised) usingAtLeave.push(f.bot.usingHeldItem); leave(); };
  const result = await f.run();
  assert.equal(raised, true, "the guard must raise the carried shield");
  assert.equal(result.knocks, 1);
  assert.equal(usingAtLeave[0], false);
  await clean();
});

for (const rate of [20, 10]) test(`the hostile receipt carries the hide's knocks at its top level at ${rate} tps`, async () => {
  await using f = knockedHide({ ...RING, position: OFF_CENTRE, rate });
  using perception = new CombatPerception(f.bot, new FoeMarks());
  knockWhen(f, () => steering(f));
  const controller = engagingCombat(f.bot, unexpectedEngage);
  const request = { kind: "hide" as const, reason: "hurt" as const, threats: [] };
  const signal = new AbortController().signal;
  const response = await f.clock.settle(executeHostileResponse(f.bot, f.navigation, controller, request,
    { ...f.context, perception }, f.bot.health, signal), HIDE_SETTLE_MS);
  assert.equal(response.response === "hide" && response.knocks, 1);
  const receipt = encounterReceipt(completeResponse(response, signal));
  assert.equal(Reflect.get(receipt, "knocks"), 1);
  assert.equal(receipt.hide?.knocks, 1);
});

for (const rate of [20, 10]) for (const phase of ["centering", "shaft dig"] as const) for (const exit of ["hidden", "fire", "death"] as const) {
  test(`real hostile and footing reflexes keep the ${phase} claim through the guard until ${exit} at ${rate} tps`, async () => {
    await using f = knockedHide({ ...(phase === "centering" ? { ...RING, position: OFF_CENTRE } : SHAFT), health: 6, food: 4,
      slots: { 45: { name: "shield" } }, entities: HIDE_FROM, rate });
    await using reflexes = await knockedReflexes(f);
    let guarded = 0;
    f.footingRecovery.recover = async (signal, protect) => {
      if (!f.footingClaim.owned()) return await FootingRecovery.prototype.recover.call(f.footingRecovery, signal, protect);
      guarded++;
      await protect?.();
      await f.clock.sleep(100, signal);
      assert.equal(f.footingClaim.owned(), true, "the claim stays across an asynchronous shield guard");
      assert.equal((reflexes.driver.snapshot().find((reflex) => reflex.name === "recover_footing")!.decision as { kind: string }).kind, "handled");
      if (exit === "fire") { reflexes.setFire(); await f.clock.sleep(100, signal); }
      else if (exit === "death") { f.bot.health = 0; f.bot.emit("death"); }
      return await FootingRecovery.prototype.recover.call(f.footingRecovery, signal, protect);
    };
    if (phase === "centering") knockWhen(f, () => steering(f));
    else {
      const release = f.server.onPacket("block_dig", (data) => {
        if ((data as { status: number }).status !== 0) return;
        release();
        f.clock.after(150, f.knock);
      });
    }
    await reflexes.until(() => guarded > 0, "the real hide executor must recover its own knock");
    // The threat leaves, so a protective hold in the finished shell ends.
    if (exit === "hidden") {
      await reflexes.until(() => enclosedInPlace(f.bot), "the shell must stand");
      f.bot.entities[7]!.position.x = -80;
    }
    await reflexes.until(() => reflexes.outcomes().length > 0, "the hide must settle");
    assert.equal(reflexes.outcomes().length, 1, JSON.stringify(reflexes.outcomes()));
    const outcome = reflexes.outcomes()[0]!;
    assert.equal(outcome.response, "hide");
    assert.equal(outcome.outcome, exit === "hidden" ? "hidden" : exit === "fire" ? "cancelled" : "bot_died", JSON.stringify(outcome));
    if (exit === "hidden") assert.equal(outcome.knocks, 1);
    assert.equal(reflexes.driver.answered.snapshot().filter((entry) => entry.response === "hide").length, 0,
      "a cancel, a death or a finished shelter remembers no hide failure");
    assert.equal(f.footingClaim.owned(), false);
    // Past the hide's wall bound (the policy's `recovery_timeout_ms`, armed by `abortAt` at `shelter-build.ts:144`, the same
    // at 20 and 10 tps) plus one 50 ms slice; the reflex driver stays live through it. Measured with planted faults
    // (plan 2026-12-06-survival-test-speed T3): leaving that timer uncleared turned no case red under this advance alone, so
    // the bound is a margin, not a size a fault needs; an uncleared timer is caught by the pending-timer assert after the
    // reflex close below (planted in the driver's dispose: 12 of 50 red). A footing claim left owned turned the same 44 cases red at both.
    await f.clock.advance(DEFAULT_COMBAT_POLICY.recovery_timeout_ms + 50);
    assert.equal(reflexes.outcomes().length, 1, "one settlement");
    assert.equal(guarded, 1);
    assert.equal(f.bot.usingHeldItem, false);
    await reflexes[Symbol.asyncDispose]();
    assert.equal(f.clock.pendingGlobalTimers(), 0, "no deadline outlives the close");
  });
}
