// Request-owned water pursuit through the real collect adapter, process and session runner.
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { hunt } from "../../navigation/processes/hunting/hunt-process.js";
import { createMovementPolicy } from "../../navigation/movements/policy.js";
import { createNavigationRuntime } from "../../navigation/runtime.js";
import { ActionRunner } from "../../session/action-runner.js";
import { carriedCountField } from "../../test-support/carried-counts.js";
import { createTestCombatController, disposeCombatTestResources } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { serverPacedWallMs } from "../../world/world-age.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { createNavigateAction } from "../navigate/navigate.js";
import { CombatTactics } from "../../survival/control/combat/tactics.js";
import type { FightScene } from "../../survival/responses/fight/scene.js";
import { FootingRecovery } from "../../survival/responses/footing.js";
import { CombatPerception } from "../../survival/perception/combat/observations.js";
import { SupportedPositionHold } from "../../navigation/index.js";
import { createCollectMobDropAction, huntMobDependencies, type HuntMobDependencies } from "./hunt-mob.js";
import { dependencies, died, fakeCombat, fakeNavigation, outcome } from "./hunt-mob-fixtures.test.js";
import { FoeMarks } from "../../survival/state/foe-marks.js";

/** Reuse the adapter's dependency fixture; only route/physical-effect seams vary per case. */
function fixture(rate: number, x = 20, unknownFallback = false, sharedClock?: ReturnType<typeof createFakeClock>) {
  const clock = sharedClock ?? createFakeClock({ mode: "mocked" });
  const timers = sharedClock ? undefined : clock.install();
  const harness = createFakeBot({ clock, server: { ticksPerSecond: rate, startAge: 0 }, groundY: 63,
    position: new Vec3(0.5, 64, 0.5), simulatePhysics: true, carried: { diamond_sword: 1 },
    entities: { 7: { name: "cow", entityType: minecraftData("1.21.4").entitiesByName.cow.id, position: new Vec3(x, 64, 0.5) } },
    cells: { [`${Math.floor(x)},64,0`]: "water", ...(unknownFallback && { "4,64,0": "void" }) } });
  const inventory = carriedCountField(harness, "beef");
  const otherDrops = carriedCountField(harness, "leather");
  const policy = { ...fakeCombat.policy.combat, quarry_wait_ticks: 60 };
  const base = dependencies(harness.bot, inventory, [died(1, x)]);
  const effects: HuntMobDependencies = { ...base, combatPolicy: () => policy,
    pursue: pursuit => hunt(harness.bot, { ...pursuit, movements: createMovementPolicy(),
      route: async options => {
        await aborted(AbortSignal.any([options.signal!, ...(options.stopSignal ? [options.stopSignal] : [])]));
        options.signal?.throwIfAborted();
        return { status: "stopped", reason: String(options.stopSignal?.reason), elapsedMs: 0 };
      } }) };
  const action = (overrides: Partial<HuntMobDependencies> = {}) => ({
    ...createCollectMobDropAction(harness.bot, fakeNavigation, fakeCombat, createDiscardedItems(), { ...effects, ...overrides }),
    execution: { kind: "resumable_task" as const },
  });
  return { ...harness, inventory, otherDrops, policy, effects, action, packet: 20_000 / rate,
    [Symbol.dispose]() { disposeCombatTestResources(); timers?.[Symbol.dispose](); } };
}

const input = { mob_name: "cow", drop_name: "beef", count: 3 };

/** Join the injected physical operation when either its local stop or owner ends. */
async function aborted(signal: AbortSignal) {
  if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
}

/** All allowance observers disappear at request settlement, including after its old deadline. */
async function assertClean(f: ReturnType<typeof fixture>, added: ReturnType<typeof listenersAddedSince>) {
  for (const event of ["time", "entityMoved", "blockUpdate", "entityDead", "entityGone", "physicsTick", "itemDrop"])
    assert.equal(added(event), 0, event);
  await f.clock.advance(100_000);
  assert.equal(f.clock.pendingGlobalTimers(), 0);
}

for (const rate of [20, 10]) {
  for (const stopped of [false, true]) test(`${rate} tps: collect water expiry joins the route and retains its reason (${stopped ? "stopped" : "packets"})`, async () => {
    using f = fixture(rate);
    const added = listenersAddedSince(f.bot);
    const runner = new ActionRunner();
    const pending = runner.run(f.action(), input);
    let returned: unknown;
    void pending.then(value => { returned = value; });
    await f.clock.advance(0);
    if (stopped) { f.server.stop(); f.bot.physicsEnabled = false; }
    const duration = stopped ? serverPacedWallMs(60) : 4 * f.packet;
    await f.clock.advance(duration - 50);
    assert.ok(runner.request(), JSON.stringify(returned));
    await f.clock.advance(50);
    if (runner.request()) runner.cancelActive("fixture: water stop was ignored");
    const output = await f.clock.settle(pending, 100);
    assert.equal(output.result.status, "failed");
    assert.ok("termination" in output.result);
    assert.equal(output.result.termination, "targets_unreachable");
    assert.match(output.result.error ?? "", /HUNT_APPROACH_STOPPED.*60 active server ticks or 12 s.*water are excluded.*20\.0,64\.0,0\.5/s);
    assert.equal(f.bot.time.age, stopped ? 0 : 80);
    await assertClean(f, added);
  });

  test(`${rate} tps: reflex holds the body beyond the wall bound and resumes the same spent allowance on a new id`, async () => {
    using f = fixture(rate);
    const runner = new ActionRunner();
    const seen: unknown[] = [];
    const pending = runner.run(f.action({ pursue: pursuit => {
      seen.push(pursuit.waterPursuit);
      return f.effects.pursue(pursuit);
    } }), input);
    await f.clock.advance(2 * f.packet);
    let reflexDone = false;
    assert.equal(runner.claim("hunger_reflex", "eating", async () => {
      await new Promise<void>(resolve => f.clock.after(serverPacedWallMs(60) + f.packet, resolve));
      f.entities.remove(7);
      f.entities.spawn({ id: 8, name: "cow", entityType: f.bot.registry.entitiesByName.cow!.id, position: new Vec3(20, 64, 0.5) });
      reflexDone = true;
      return { value: null, continuation: { kind: "resume" as const } };
    }).kind, "claimed");
    await f.clock.advance(serverPacedWallMs(60) + f.packet);
    assert.equal(reflexDone, true);
    await f.clock.advance(3 * f.packet - 50);
    assert.ok(runner.request(), "only the remaining forty active ticks are charged");
    await f.clock.advance(50);
    if (runner.request()) runner.cancelActive("fixture: resumed water stop was ignored");
    const result = await f.clock.settle(pending, 100);
    assert.equal(result.result.status, "failed");
    assert.equal(seen.length, 2);
    assert.ok(seen[0], "the adapter supplies a request allowance");
    assert.equal(seen[0], seen[1], "resumption must retain the allowance object");
  });

  for (const gain of [false, true]) for (const seam of ["before fight", "lost fight", "death pickup", "other sweep"] as const)
    test(`${rate} tps: nested ${seam} pauses both clocks in the collect adapter (gain ${gain})`, async () => {
      using f = fixture(rate);
      let held = false, fights = 0, resumedRoutes = 0;
      const hold = async () => {
        held = true;
        await f.clock.advance(serverPacedWallMs(60) + 2 * f.packet);
        if (gain) f.inventory.count = 1;
        else if (seam === "other sweep") f.otherDrops.count = 1;
        f.bot.entity.position.set(0.5, 64, 0.5);
        f.entities.remove(7);
        f.world.setCell(new Vec3(30, 64, 0), "water");
        f.entities.spawn({ id: 8, name: "cow", entityType: f.bot.registry.entitiesByName.cow!.id, position: new Vec3(30, 64, 0.5) });
      };
      const result = await new ActionRunner().run(f.action({
        pursue: pursuit => hunt(f.bot, { ...pursuit, movements: createMovementPolicy(), route: async options => {
          if (!held) {
            await f.clock.advance(2 * f.packet);
            f.bot.entity.position.set(18, 64, 0.5);
            return { status: "completed", elapsedMs: 0 };
          }
          resumedRoutes++;
          await f.clock.advance((gain ? 4 : 3) * f.packet - 50);
          assert.equal(options.stopSignal?.aborted, false, `${seam} spent no pursuit allowance`);
          await f.clock.advance(50);
          assert.equal(options.stopSignal?.aborted, true, "resume spends only the remaining ticks");
          return { status: "stopped", reason: String(options.stopSignal?.reason), elapsedMs: 0 };
        } }),
        gatherLoadedDrops: async () => {
          if (seam === "before fight" && f.bot.entity.position.x === 18 && !held) await hold();
          if (seam === "lost fight" && fights === 1 && !held) await hold();
          return 0;
        },
        engageTarget: async () => {
          fights++;
          if (held) { f.bot.entity.position.set(0.5, 64, 0.5); return { outcome: outcome("unreachable", 0), deathPosition: null }; }
          return seam === "lost fight" ? { outcome: outcome("target_lost", 0), deathPosition: null } : died(1, 20);
        },
        collectDropAfterDeath: async () => { if (seam === "death pickup") await hold(); return { kind: "not_observed" }; },
        sweepDropsAfterDeath: async () => { if (seam === "other sweep") await hold(); return 0; },
        finish: async signal => fakeCombat.finish(signal),
      }), input);
      assert.equal(held, true, "the actual nested pickup seam ran");
      assert.equal(resumedRoutes, 1, "pickup pauses must leave active water work to resume");
      assert.equal(result.result.status, gain || seam === "death pickup" || seam === "other sweep" ? "partial" : "failed");
      assert.match(result.result.error ?? "", /water are excluded/);
    });

  test(`${rate} tps: an interrupted terminal handoff resumes finishing without another pursuit`, async () => {
    using f = fixture(rate);
    const runner = new ActionRunner();
    let pursuits = 0, finishes = 0;
    const pending = runner.run(f.action({ pursue: pursuit => { pursuits++; return f.effects.pursue(pursuit); },
      finish: async signal => {
        if (++finishes === 1) { await aborted(signal); signal.throwIfAborted(); }
        return fakeCombat.finish(signal);
      } }), input);
    await f.clock.advance(4 * f.packet);
    if (finishes === 0) runner.cancelActive("fixture: water stop was ignored");
    assert.equal(finishes, 1);
    assert.equal(runner.claim("hunger_reflex", "eating", async () => ({ value: null, continuation: { kind: "resume" as const } })).kind, "claimed");
    const output = await f.clock.settle(pending, 100);
    assert.equal(output.result.status, "failed");
    assert.equal(finishes, 2);
    assert.equal(pursuits, 1);
  });

  test(`${rate} tps: new requests and bots receive independent full allowances`, async () => {
    using f = fixture(rate);
    const runner = new ActionRunner();
    for (let request = 0; request < 2; request++) {
      const pending = runner.run(f.action(), input);
      await f.clock.advance(4 * f.packet - 50);
      assert.ok(runner.request(), "a new request gets all sixty ticks");
      await f.clock.advance(50);
      if (runner.request()) runner.cancelActive("fixture: water stop was ignored");
      const output = await f.clock.settle(pending, 100);
      assert.match("error" in output.result ? output.result.error : "", /water are excluded/);
    }
    using other = fixture(rate, 20, false, f.clock);
    const secondRunner = new ActionRunner();
    const pending = runner.run(f.action(), input);
    await f.clock.advance(2 * f.packet);
    const independent = secondRunner.run(other.action(), input);
    await f.clock.advance(2 * f.packet);
    assert.equal((await pending).result.status, "failed");
    assert.ok(secondRunner.request(), "another bot keeps its own remaining allowance");
    assert.equal((await f.clock.settle(independent, 2 * f.packet + 100)).result.status, "failed");
  });

  test(`${rate} tps: expired water stays excluded across interruption before a fresh land selection`, async () => {
    using f = fixture(rate);
    const runner = new ActionRunner();
    let runs = 0;
    const pending = runner.run(f.action({ pursue: async pursuit => {
      if (runs > 0) assert.equal(pursuit.waterPursuit?.exhausted(), true, "resumption retains water exclusion");
      const result = await f.effects.pursue(pursuit);
      if (++runs === 1) { await aborted(pursuit.signal!); pursuit.signal!.throwIfAborted(); }
      return result;
    }, engageTarget: async target => { assert.equal(target.id, 8); f.inventory.count = 3; return died(1, 2); } }), input);
    await f.clock.advance(4 * f.packet);
    assert.equal(runs, 1);
    assert.equal(runner.claim("hunger_reflex", "eating", async () => {
      f.entities.spawn({ id: 8, name: "cow", entityType: f.bot.registry.entitiesByName.cow!.id, position: new Vec3(2, 64, 0.5) });
      return { value: null, continuation: { kind: "resume" as const } };
    }).kind, "claimed");
    assert.equal((await f.clock.settle(pending, 100)).result.status, "succeeded");
    assert.equal(runs, 2);
  });

  test(`${rate} tps: requested net-gain high water refreshes an in-flight route but lose/regain does not`, async () => {
    using f = fixture(rate);
    f.inventory.count = 4;
    const runner = new ActionRunner();
    const pending = runner.run(f.action(), input);
    await f.clock.advance(2 * f.packet);
    f.inventory.count = 5;
    await f.clock.advance(2 * f.packet);
    f.inventory.count = 4;
    await f.clock.advance(f.packet);
    f.inventory.count = 5;
    await f.clock.advance(f.packet - 50);
    assert.ok(runner.request(), "one confirmed gain grants a full new allowance");
    const result = await f.clock.settle(pending, 100);
    assert.equal(result.result.status, "partial");
    assert.ok("hunt" in result.result);
    assert.equal(result.result.hunt.inventoryBefore, 4);
    assert.equal(result.result.hunt.gained, 1);
    assert.match(result.result.error ?? "", /water are excluded/);
  });

  for (const phase of ["route", "fight", "handoff"] as const)
    for (const stop of (phase === "route" ? ["request", "active", "death", "disconnect"] as const : ["request", "active", "death", "disconnect", "throw"] as const))
      test(`${rate} tps: ${stop} during ${phase} settles and cleans the request`, async () => {
        using f = fixture(rate, phase === "fight" ? 2 : 20);
        const added = listenersAddedSince(f.bot);
        const runner = new ActionRunner();
        let entered = false;
        const wait = async (signal: AbortSignal) => {
          entered = true;
          await aborted(signal);
          if (stop === "throw") throw new Error("physical cleanup failed deliberately");
          signal.throwIfAborted();
        };
        const pending = runner.run(f.action({
          engageTarget: async (_target, context) => { await wait(context.signal!); return died(0, 2); },
          pursue: phase === "handoff" ? async () => ({ status: "unreachable", reason: "water excluded" }) : async pursuit => {
            if (phase === "route") entered = true;
            return f.effects.pursue(pursuit);
          },
          finish: phase === "handoff" ? async signal => { await wait(signal); return fakeCombat.finish(signal); } : f.effects.finish,
        }), input);
        await f.clock.advance(f.packet);
        assert.equal(entered, true);
        if (stop === "request") runner.cancelRequest(runner.request()!.id, "request cancelled");
        else if (stop === "disconnect") runner.disconnect("connection ended");
        else runner.cancelActive(stop === "death" ? "bot died" : "active cancelled", stop === "death" ? { kind: "death" } : undefined);
        const output = await f.clock.settle(pending, 200);
        assert.notEqual(output.result.status, "succeeded");
        assert.equal(runner.request(), null);
        await assertClean(f, added);
      });

  for (const mode of ["plain", "guard", "recovery", "footing", "blast", "footing cancel", "blast cancel", "cancel", "damage", "wet fallback", "unknown fallback", "moved"] as const)
    test(`${rate} tps: real combat ${mode} keeps its owner through water expiry and releases before fallback`, async t => {
      using f = fixture(rate, 2.5, mode === "unknown fallback");
      const { bot, clock } = f;
      const navigation = createNavigationRuntime(bot);
      const perception = new CombatPerception(bot, new FoeMarks());
      const footing = new FootingRecovery(bot, navigation.world);
      const combat = createTestCombatController(bot, navigation, perception, footing);
      const concrete = huntMobDependencies(bot, navigation, combat);
      const added = listenersAddedSince(bot), packets = listenersAddedSince(bot._client);
      if (mode === "plain") f.world.setCell(new Vec3(0, 64, 0), "water");
      const runner = new ActionRunner();
      let scene: FightScene | undefined, held = false, releaseSeen = false;
      let clear: (() => void) | undefined;
      const observe = CombatTactics.prototype.observe;
      t.mock.method(CombatTactics.prototype, "observe", function(this: CombatTactics, current, weapons) {
        scene = current;
        if (current.targetId === 8 && !bot.entities[9]) {
          f.entities.spawn({ id: 9, name: "cow", entityType: bot.registry.entitiesByName.cow!.id, position: new Vec3(6, 64, 0.5) });
          f.world.setCell(new Vec3(4, 64, 0), "water");
        }
        if (mode === "guard" || mode === "recovery") {
          Object.assign(weapons, { projectileDefence: () => held ? null : ({ projectiles: [], windingUp: [], windupForecasts: [], coversAll: true, aligned: true }),
            guardIncoming: () => current.execution.run("guard", async () => { await new Promise<void>(resolve => { clear = resolve; }); held = true; return true; }) });
          if (mode === "recovery") {
            // Same physical execution activity as combat's health recovery, without changing its policy.
            Object.assign(weapons, { guardIncoming: () => current.execution.run("recover", async () => {
              await new Promise<void>(resolve => { clear = resolve; }); held = true; return true;
            }) });
          }
          return { kind: held ? "act" : "guard" };
        }
        return observe.call(this, current, weapons);
      });
      t.mock.method(bot, "attack", () => {});
      const holdStop = SupportedPositionHold.prototype.stop;
      t.mock.method(SupportedPositionHold.prototype, "stop", async function(this: SupportedPositionHold, signal) {
        if (scene?.execution.snapshot(scene.attacks).phase === "release") {
          assert.equal(signal?.aborted, false, "physical release retains the live owner");
          releaseSeen = true;
        }
        return holdStop.call(this, signal);
      });
      const engaged: number[] = [];
      const pending = runner.run(f.action({ ...concrete, combatPolicy: () => f.policy, pursue: f.effects.pursue,
        engageTarget: async (target, context, satisfied, pursuit) => {
          engaged.push(target.id);
          if (target.id === 8) {
            assert.equal(releaseSeen, true, "fallback waits for safe physical release");
            return concrete.engageTarget(target, context, satisfied, pursuit);
          }
          if (target.id === 9) { f.inventory.count = 3; return died(1, 6); }
          // The quarry moves to another wet cell inside the abort that ends its leg, before the fight returns.
          if (mode === "moved" && target.id === 7) pursuit!.signal.addEventListener("abort", () => {
            f.world.setCell(new Vec3(3, 64, 0), "water");
            const cow = bot.entities[7]!;
            cow.position = new Vec3(3, 64, 0.5);
            bot.emit("entityMoved", cow);
          }, { once: true });
          return concrete.engageTarget(target, context, satisfied, pursuit);
        },
        gatherLoadedDrops: async () => 0,
      }), input);
      try {
        await clock.advance(50);
        assert.ok(scene, "the physical controller received the adapter control");
        if (mode === "guard" || mode === "recovery") {
          await clock.advance(serverPacedWallMs(60) + f.packet);
          assert.equal(scene.parentSignal.aborted, false);
          assert.equal(combat.activeEngagement()?.targetId, 7);
          clear!();
          await clock.advance(50);
        }
        if (mode.startsWith("footing") || mode.startsWith("blast")) {
          await clock.advance(2 * f.packet);
          held = true;
          if (mode.startsWith("footing")) Object.defineProperty(footing, "needed", { get: () => held });
          else Object.defineProperty(perception.creeperClearance, "pending", { get: () => held });
          if (mode.startsWith("footing")) t.mock.method(footing, "recover", async signal => {
            assert.equal(signal?.aborted, false); await new Promise<void>(resolve => { clear = resolve; }); held = false; return "landed";
          });
          // Policy shrink latches a stop on already-spent work while physical safety remains owned.
          f.policy.quarry_wait_ticks = 1;
          await clock.advance(4 * f.packet);
          assert.equal(releaseSeen, false);
          if (mode.endsWith("cancel")) runner.cancelActive("request cancellation wins water expiry");
          held = false; clear?.();
        }
        if (mode === "damage") {
          await clock.advance(2 * f.packet);
          bot._client.emit("damage_event", { entityId: 7, sourceCauseId: bot.entity.id + 1 });
          await clock.advance(2 * f.packet);
          assert.equal(releaseSeen, false, "attributed quarry damage refreshed the allowance");
        }
        if (mode === "wet fallback" || mode === "unknown fallback") {
          f.entities.spawn({ id: 8, name: "cow", entityType: bot.registry.entitiesByName.cow!.id, position: new Vec3(4, 64, 0.5) });
        }
        if (mode === "cancel") f.clock.after(4 * f.packet - 50, () => runner.cancelActive("request cancellation wins water expiry"));
        const bound = mode === "damage" ? 4 * f.packet : serverPacedWallMs(60) + 10_000;
        const cancelIgnored = clock.after(bound, () => runner.cancelActive("fixture: water soft stop ignored"));
        const output = await clock.settle(pending, bound + 100);
        cancelIgnored();
        if (mode === "wet fallback" || mode === "unknown fallback") {
          assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
          assert.deepEqual(engaged, [7, 8, 9]);
        } else if (mode.endsWith("cancel")) assert.match("error" in output.result ? output.result.error : "", /request cancellation wins/);
        else assert.match("error" in output.result ? output.result.error : "", /water are excluded/);
        if (mode === "moved") {
          // The generated expiry is told once even though the quarry moved after it was generated.
          const error = "error" in output.result ? output.result.error : "";
          assert.equal(error.match(/Water pursuit made/g)?.length, 1, error);
          assert.equal(error.match(/the target was last observed/g)?.length, 1, error);
        }
        assert.equal(combat.activeEngagement(), null);
        if (mode === "plain") assert.equal(Reflect.get(bot.entity, "isInWater"), true, "the next action starts from the wet expiry state");
        // A real navigation action uses the same runner/body after the safe join.
        t.mock.restoreAll();
        const next = await clock.settle(runner.run(createNavigateAction(bot, navigation), { x: 1, y: 64, z: 0, range: 0.5 }), 20_000);
        assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
        await assertClean(f, added);
        for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
      } finally {
        runner.cancelActive("fixture closes"); clear?.(); held = false;
        await clock.settle(combat.stop("fixture closes"), 10_000);
        combat.releasePolicyObservation?.(); footing[Symbol.dispose](); perception[Symbol.dispose]();
        await clock.settle(navigation.close(), 5_000);
      }
    });
}
