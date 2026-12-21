// A footing recovery after a knockback keeps the swing cooldown: it restarts on a strike or a weapon change only
// (plan 2026-12-13-l6fix-fight-health Task 7b; the unconditional restart at the end of the recovery locked a bot on a
// narrow support at 0 blows when the mob's hits came faster than recovery + cooldown).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { flatWorld } from "../../../test-support/navigation.js";
import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { DEFAULT_COMBAT_POLICY } from "../../policy/combat/contract.js";
import { NO_FOES } from "../../state/foe-marks.js";
import { FightMovement } from "./movement.js";
import type { FightScene } from "./scene.js";
import { FightWeapons } from "./weapons.js";

/** The sword's cooldown in server ticks (the 1.21.4 vanilla value the loadout reads). */
const SWORD_COOLDOWN_TICKS = 13;
/** A recovery's landing wait, in client ticks (the trace of the spike: about 9). */
const RECOVERY_CLIENT_TICKS = 9;
const CLIENT_TICK_MS = 50;

async function fixture(t: test.TestContext, rate: number, options: { swapDuringRecovery?: boolean; landing?: "landed" | "failed" } = {}) {
  // `using` in the test body disposes the clock before the suite's leak check (`failIfFakeClockLeftInstalled`).
  const { bot, clock, server } = createFakeBot({
    clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    position: new Vec3(0.5, 63, 0.5), groundY: 62,
    slots: { 36: { name: "iron_sword" }, 37: { name: "cobblestone" } },
    entities: { 7: { name: "zombie", position: new Vec3(0.5, 63, 1.5), metadata: [] } },
  });
  const added = listenersAddedSince(bot);
  const timers = clock.install();
  // The runtime installs the pace observer before the first equip, and it needs measured packet intervals: four seconds
  // of packets first (as swing-readiness.test.ts does).
  const pace = serverTickPace(bot);
  await clock.advance(4_000);
  const controller = new AbortController();
  const target = bot.entities[7]!;
  const scene = {
    bot, target, signal: controller.signal, dead: new Set<number>(), settled: () => false, attacks: 0,
    stylesUsed: new Set<string>(), weaponsUsed: new Set<string>(), position: { plan: null }, movement: "pursue",
    perception: { read: () => [], foes: NO_FOES }, navigation: { world: flatWorld() },
    policy: { combat: { ...DEFAULT_COMBAT_POLICY, melee: true, shield: false, bow: false } },
    execution: { run: <T>(_name: string, fn: () => Promise<T>) => fn() },
    reportDecision: () => {},
    footingRecovery: {
      active: false, needed: false,
      // The landing: the mocked recovery waits its client ticks and may swap the held item (a scaffold placed).
      recover: async (signal: AbortSignal) => {
        if (options.swapDuringRecovery) await bot.equip(bot.inventory.slots[37]!, "hand");
        await waitForPhysicsTicks(bot, RECOVERY_CLIENT_TICKS, signal);
        return options.landing ?? "landed" as const;
      },
    },
  } as unknown as FightScene;
  const weapons = new FightWeapons(scene, { recoverFooting: async () => {}, returnToCover: () => false });
  const movement = new FightMovement(scene, weapons);
  const dispose = () => {
    movement.footing.release(); weapons.readiness[Symbol.dispose](); controller.abort(); pace[Symbol.dispose]();
    // T6: nothing left once the fight's objects are closed: no listener of ours on the bot, no timer on the clock.
    const leaked = bot.eventNames().filter((event) => added(String(event)) !== 0).map(String);
    const pending = clock.pendingGlobalTimers();
    timers[Symbol.dispose]();
    assert.deepEqual(leaked, [], "listeners left on the bot after the fixture closed");
    assert.equal(pending, 0, "timers left on the clock after the fixture closed");
  };
  const loadout = weapons.currentLoadout();
  assert.equal(loadout.kind, "melee", "precondition: the fight carries a sword");
  if (loadout.kind !== "melee") throw new Error("precondition");
  assert.equal(loadout.cooldownTicks, SWORD_COOLDOWN_TICKS, "precondition: the sword's cooldown in server ticks");
  await weapons.equip(loadout);
  // `restart` is spied through: each call is written with the server tick it happened at.
  const restarts: number[] = [];
  const restart = weapons.readiness.restart.bind(weapons.readiness);
  t.mock.method(weapons.readiness, "restart", () => { restarts.push(server.gameTime); restart(); });
  t.mock.method(bot, "attack", () => {});
  /** A recovery, driven by the clock for its landing wait. */
  const recover = async () => {
    const done = movement.recoverFooting();
    await clock.advance(RECOVERY_CLIENT_TICKS * CLIENT_TICK_MS + CLIENT_TICK_MS);
    await done;
  };
  const serverTicksMs = (ticks: number) => ticks * 1000 / rate;
  /** Reaches the swing recovery the loadout needs: ready, `SWORD_COOLDOWN_TICKS` server ticks after the equip. */
  await clock.advance(serverTicksMs(SWORD_COOLDOWN_TICKS) + CLIENT_TICK_MS);
  assert.equal(weapons.readiness.ready(loadout.cooldownTicks), true, `precondition: ready 13 server ticks after the equip (tick ${server.gameTime}, ${rate} tps)`);
  restarts.length = 0;
  return { bot, clock, server, weapons, movement, loadout, target, restarts, recover, serverTicksMs, [Symbol.dispose]: dispose };
}

for (const rate of [20, 10]) {
  test(`two recoveries in a row on a ready bot leave it ready and the next strike goes at once at ${rate} tps`, async (t) => {
    using harness = await fixture(t, rate);
    const { weapons, loadout, target, recover, server } = harness;
    await recover();
    assert.equal(weapons.readiness.ready(loadout.cooldownTicks), true, `still ready after one recovery (world age ${server.gameTime}, ${rate} tps)`);
    await recover();
    assert.equal(weapons.readiness.ready(loadout.cooldownTicks), true, `still ready after two recoveries (world age ${server.gameTime}, ${rate} tps)`);
    assert.equal(weapons.strike(target, loadout), true, "the next action from the state after a recovery: the strike goes");
  });

  // T13, the failing exit of the same function: a guard (the old code also threw before its restart), not a red proof.
  test(`a recovery that fails to land throws and leaves a ready bot ready at ${rate} tps`, async (t) => {
    using harness = await fixture(t, rate, { landing: "failed" });
    const { clock, weapons, loadout, target, restarts, movement, server } = harness;
    const failing = assert.rejects(movement.recoverFooting(), /could not establish a safe landing/);
    await clock.advance(RECOVERY_CLIENT_TICKS * CLIENT_TICK_MS + CLIENT_TICK_MS);
    await failing;
    assert.deepEqual(restarts, [], `no restart after the failed recovery (world age ${server.gameTime}, ${rate} tps)`);
    assert.equal(weapons.readiness.ready(loadout.cooldownTicks), true, `still ready (world age ${server.gameTime}, ${rate} tps)`);
    assert.equal(weapons.strike(target, loadout), true, "the next action from the state after a failed recovery: the strike goes");
  });

  test(`a recovery in the middle of a swing recovery does not lengthen it at ${rate} tps`, async (t) => {
    using harness = await fixture(t, rate);
    const { clock, weapons, loadout, target, recover, serverTicksMs, server } = harness;
    assert.equal(weapons.strike(target, loadout), true, "precondition: the first strike goes");
    const struckAt = server.gameTime, struckMs = clock.now();
    await clock.advance(serverTicksMs(2));
    await recover();
    // 13 server ticks after the strike: ready, never later. One client tick short of it: not ready.
    const untilReady = struckMs + serverTicksMs(SWORD_COOLDOWN_TICKS);
    await clock.advance(untilReady - clock.now() - CLIENT_TICK_MS);
    assert.equal(weapons.readiness.ready(loadout.cooldownTicks), false,
      `not ready one client tick before the end of the cooldown (${server.gameTime - struckAt} server ticks after the strike, ${rate} tps)`);
    await clock.advance(CLIENT_TICK_MS * 2);
    assert.equal(weapons.readiness.ready(loadout.cooldownTicks), true,
      `ready ${SWORD_COOLDOWN_TICKS} server ticks after the strike, not after the recovery (${server.gameTime - struckAt} server ticks after it, ${rate} tps)`);
  });

  test(`a recovery that changes the held item and puts the sword back restarts the cooldown at ${rate} tps`, async (t) => {
    using harness = await fixture(t, rate, { swapDuringRecovery: true });
    const { clock, weapons, loadout, target, restarts, recover, serverTicksMs, server } = harness;
    await recover();
    assert.equal(weapons.readiness.ready(loadout.cooldownTicks), false,
      `not ready right after the weapon came back (world age ${server.gameTime}, ${rate} tps)`);
    assert.ok(restarts.length >= 1, "the weapon change restarted the cooldown through the held-item observer");
    const backAt = restarts[restarts.length - 1]!;
    await clock.advance(serverTicksMs(SWORD_COOLDOWN_TICKS - (server.gameTime - backAt)) + CLIENT_TICK_MS);
    assert.equal(weapons.readiness.ready(loadout.cooldownTicks), true,
      `ready ${SWORD_COOLDOWN_TICKS} server ticks after the weapon came back (${server.gameTime - backAt} ticks after it, restarts at ${JSON.stringify(restarts)}, ${rate} tps)`);
    assert.equal(weapons.strike(target, loadout), true, "and the strike goes then");
  });
}
