import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { Item } from "prismarine-item";
import { MemoryWorld } from "../../../navigation/world/memory-world.js";
import { type FakeClock, createFakeBot, createFakeClock, listenersAddedSince, flush } from "../../../test-support/fake-bot/index.js";
import { EndermanFight } from "./enderman.js";
import type { FightScene } from "./scene.js";
import type { FightMovement } from "./movement.js";
import { FightWeapons } from "./weapons.js";
import { selectMeleeLoadout } from "../../weapons/equipment.js";
import { familyIndexOf } from "../../../world/item-families.js";
import { gearDataFor } from "../../../world/gear-rank.js";
import { EndermanProgress } from "../../control/combat/enderman-progress.js";
import { Budgets } from "../../state/budgets.js";
import { DEFAULT_SURVIVAL_POLICY } from "../../policy/contract.js";
import { NO_FOES } from "../../state/foe-marks.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { swingReadiness } from "../../weapons/swing-readiness.js";

for (const rate of [20, 10]) test(`a diamond axe's full swings are 20 server ticks apart at ${rate} tps`, async () => {
  const { bot, clock, server } = createFakeBot({
    clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    carried: { diamond_axe: 1 },
    entities: { 7: { name: "zombie", position: new Vec3(0.5, 64, 2.5) } },
  });
  using _timers = clock.install();
  using _pace = serverTickPace(bot);
  using _readiness = swingReadiness(bot);
  await clock.advance(4_000);
  const scene = {
    bot, target: bot.entities[7]!, policy: DEFAULT_SURVIVAL_POLICY,
    signal: new AbortController().signal, movement: "pursue", position: { plan: null },
    perception: { read: () => [], resolvedIds: new Set(), attackerIds: new Set(), foes: NO_FOES },
    dead: new Set(), attacks: 0, stylesUsed: new Set(), weaponsUsed: new Set(),
    settled: () => false,
  } as unknown as FightScene;
  const added = listenersAddedSince(bot);
  const interruptions = { recoverFooting: async () => {}, returnToCover: () => false };
  const weapons = new FightWeapons(scene, interruptions);
  const loadout = weapons.currentLoadout();
  assert.equal(loadout.kind, "melee");
  if (loadout.kind !== "melee") throw new Error("the axe must select melee");
  const started = server.gameTime;
  assert.equal(weapons.strike(scene.target, loadout), true);
  await clock.advance(19 * 1_000 / rate);
  assert.equal(server.gameTime - started, 19);
  assert.equal(weapons.strike(scene.target, loadout), false);
  await clock.advance(1_000 / rate);
  assert.equal(server.gameTime - started, 20);
  scene.target.position.set(0.5, 64, 2.5);
  assert.equal(weapons.strike(scene.target, loadout), true);
  await clock.advance(100);
  const healthKey = bot.registry.entitiesByName.zombie!.metadataKeys!.indexOf("health");
  assert.equal(scene.target.metadata[healthKey], 2, "two full axe hits cost 9 health each");
  const next = new FightWeapons(scene, interruptions);
  assert.equal(next.strike(scene.target, loadout), false, "the next engagement retains the connection's recovery");
  scene.target.position.set(0.5, 64, 2.5);
  await clock.advance(20 * 1_000 / rate - 100);
  assert.equal(next.strike(scene.target, loadout), true);
  await clock.advance(10_000);
  assert.equal(scene.target.isValid, false, "the next engagement finishes the target");
  assert.equal(added("physicsTick"), 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

/** Run `action` while the clock turns one physics tick at a time, until it settles; its outcome is returned as it came. */
async function drive<T>(clock: FakeClock, action: Promise<T>): Promise<T> {
  let settled = false;
  action.then(() => { settled = true; }, () => { settled = true; });
  await flush();
  for (let tick = 0; tick < 2_000 && !settled; tick++) await clock.advance(50);
  return action;
}

for (const terrain of ["level", "late", "stationary", "gap", "blocked", "hold", "unshielded", "cancel", "knockback"] as const)
  test(`roof bait returns to the centre and respects ${terrain}`, async () => {
    using endermanProgress = new EndermanProgress(new Budgets(), 300);
    const { bot, clock } = createFakeBot({ position: new Vec3(0.5, 0, 0.5), entities: { 7: { name: "enderman", position: new Vec3(10, 0, 0.5) } } });
    const world = new MemoryWorld();
    for (let x = -1; x <= 5; x++)
      for (let y = -1; y <= 2; y++) world.load({ x, y, z: 0 }, { stateId: y === -1 ? 1 : 0 });
    if (terrain === "gap") world.load({ x: 1, y: -1, z: 0 }, { stateId: 0 });
    if (terrain === "blocked") world.load({ x: 1, y: 0, z: 0 }, { stateId: 1 });
    let controller = new AbortController();
    const controls = { forward: false, back: false, left: false, right: false };
    const setControlState = bot.setControlState.bind(bot);
    bot.setControlState = (key, value) => { if (key in controls) Reflect.set(controls, key, value); setControlState(key, value); };
    let stopped = 0, resumed = 0, maximumX = 0.5, ticks = 0;
    const scene = { bot, target: bot.entities[7]!, endermanProgress,
      targetId: 7, movement: terrain === "hold" ? "hold" : "pursue", navigation: { world },
      signal: controller.signal, settled: () => false,
      elapsedTicks: 20, position: { hasHeightProtection: () => true, at: () => bot.entity.position.distanceTo(new Vec3(0.5, 0, 0.5)) < 0.2 },
      execution: { run: async (_phase: string, effect: () => Promise<void>) => effect() }, reportDecision: () => {},
    } as unknown as FightScene;
    Reflect.set(scene, "requestedTarget", scene.target);
    const weapons = { contact: () => null, maintainGuard: async () => {}, currentLoadout: () => ({ shield: terrain === "unshielded" ? null : {} }), raiseGuard: async () => {}, faceGuard: async () => {} } as unknown as FightWeapons;
    const movement = { footing: { stop: async () => { stopped++; }, start: () => { resumed++; } },
      positionEffect: async (effect: (signal: AbortSignal) => Promise<void>) => ({ kind: "completed", value: await effect(controller.signal) }),
    } as unknown as FightMovement;
    const fight = new EndermanFight(scene, weapons, movement);
    const budget = { remaining: 290, [Symbol.dispose]() {} };
    fight.state = { kind: "committed", cell: new Vec3(0, 0, 0), hits: 0,
      budget: budget as never };
    // Registered before any wait on a tick, so the body moves first in each tick, as the old 1 ms timer did.
    const onTick = () => {
      bot.entity.position.x += (Number(controls.right) - Number(controls.left)) * 0.1;
      scene.elapsedTicks++;
      if (terrain !== "stationary" && bot.entity.position.x > (terrain === "late" ? 3 : 2))
        scene.target.position.z = 1;
      maximumX = Math.max(maximumX, bot.entity.position.x);
      if (++ticks === 3 && (terrain === "cancel" || terrain === "knockback")) controller.abort(new Error("takeover"));
    };
    bot.on("physicsTick", onTick);
    try {
      if ((terrain === "cancel" || terrain === "knockback")) await drive(clock, assert.rejects(fight.baitRoof(), /takeover/));
      else await drive(clock, fight.baitRoof());
      assert.equal(stopped, ["level", "late", "stationary", "unshielded", "cancel", "knockback"].includes(terrain) ? 1 : 0);
      assert.equal(resumed, stopped);
      assert.deepEqual(controls, { forward: false, back: false, left: false, right: false });
      if (["level", "late", "stationary", "unshielded"].includes(terrain)) {
        assert.ok(maximumX > 2, "leave the old 0.8-block jitter and reach beyond the eave");
        if (terrain === "late") assert.ok(maximumX > 3 && maximumX < 3.3, "observed motion reverses the walk");
        if (terrain === "stationary") assert.ok(maximumX <= 4.6, "an unresponsive quarry cannot cause an unbounded chase");
        if (terrain === "level" || terrain === "unshielded") assert.ok(maximumX < 2.3, "return as soon as the quarry moves");
        assert.ok(bot.entity.position.distanceTo(new Vec3(0.5, 0, 0.5)) < 0.2);
      }
      if ((terrain === "cancel" || terrain === "knockback")) {
        controller = new AbortController();
        if (terrain === "knockback") bot.entity.position.x = 5.5;
        await drive(clock, fight.maintain());
        if (terrain === "knockback") {
          assert.equal(bot.entity.position.x, 5.5, "do not steer across terrain outside the saved return corridor");
          assert.equal(fight.state.kind, "unprepared");
        } else assert.ok(bot.entity.position.distanceTo(new Vec3(0.5, 0, 0.5)) < 0.2, "resume the saved return after a tactical interruption");
        assert.equal(resumed, 2);
      }
      assert.equal(budget.remaining, 290, "bait does not renew confirmed-hit progress");
    } finally { bot.off("physicsTick", onTick); }
  });

for (const ticksPerSecond of [20, 10]) test(`a shielded lure lands ready shared strikes before returning home without waiting out cooldowns at ${ticksPerSecond} tps`, async () => {
  const { bot, clock, inventory, server } = createFakeBot({ position: new Vec3(0.5, 0, 0.5), carried: { iron_sword: 1, shield: 1 },
    slots: { 45: { name: "shield" } }, entities: { 7: { name: "enderman", position: new Vec3(10, 0, 0.5) } },
    server: { ticksPerSecond }, clock: createFakeClock({ mode: "mocked" }) });
  using _timers = clock.install();
  const target = bot.entities[7]!;
  const world = new MemoryWorld();
  for (let x = -1; x <= 5; x++) for (let y = -1; y <= 2; y++)
    world.load({ x, y, z: 0 }, { stateId: y === -1 ? 1 : 0 });
  const controls = { forward: false, back: false, left: false, right: false };
  const setControlState = bot.setControlState.bind(bot);
  bot.setControlState = (key, value) => { if (key in controls) Reflect.set(controls, key, value); setControlState(key, value); };
  // The cooldown is the server's: a hit's gap is counted in server ticks (`gameTime`, exact; the client's age moves in 20s), so 10 tps gets the same game time as 20.
  const hits: { x: number; serverTick: number; guarded: boolean }[] = [];
  const scene = { bot, target, requestedTarget: target, targetId: 7, movement: "pursue", navigation: { world },
    signal: new AbortController().signal, settled: () => false, roofTargetHostile: () => true,
    elapsedTicks: 20, attacks: 0, stylesUsed: new Set(), weaponsUsed: new Set(), dead: new Set(),
    policy: { combat: { melee: true, shield: true } }, perception: { read: () => [], attackerIds: new Set<number>(), resolvedIds: new Set<number>(), foes: NO_FOES },
    position: { hasHeightProtection: () => true, at: () => bot.entity.position.x < 0.7 },
    execution: { run: async (_phase: string, effect: () => Promise<void>) => effect() }, reportDecision: () => {},
  } as unknown as FightScene;
  const weapons = new FightWeapons(scene, { recoverFooting: async () => {}, returnToCover: () => false });
  const loadout = selectMeleeLoadout(familyIndexOf(bot), bot.inventory.items(), gearDataFor(bot.version));
  await bot.equip(loadout.weapon!, "hand");
  Reflect.set(weapons, "currentLoadout", () => loadout);
  // The lure starts with a readied guard, as its admission normally establishes.
  weapons.itemUse.activateShield();
  bot.attack = () => hits.push({ x: bot.entity.position.x, serverTick: server.gameTime, guarded: bot.usingHeldItem });
  const movement = { footing: { stop: async () => {}, start: () => {} },
    positionEffect: async (effect: (signal: AbortSignal) => Promise<void>) => ({ kind: "completed", value: await effect(scene.signal) }),
  } as unknown as FightMovement;
  const fight = new EndermanFight(scene, weapons, movement);
  fight.state = { kind: "committed", cell: new Vec3(0, 0, 0), hits: 0, budget: { remaining: 290 } as never };
  const onTick = () => {
    bot.entity.position.x += (Number(controls.right) - Number(controls.left)) * 0.1;
    if (bot.entity.position.x > 2) target.position.x = 3.5;
    scene.elapsedTicks++;
  };
  bot.on("physicsTick", onTick);
  try {
    await drive(clock, fight.baitRoof());
    assert.ok(hits.length > 0);
    assert.ok(hits[0]!.x > 1.5, "take the opening outside the centre, before retreat completes");
    assert.ok(hits.every((hit) => hit.guarded), "a moving sword hit must not lower the shield");
    for (let i = 1; i < hits.length; i++) assert.ok(hits[i]!.serverTick - hits[i - 1]!.serverTick >= loadout.cooldownTicks);
    assert.ok(bot.entity.position.distanceTo(new Vec3(0.5, 0, 0.5)) < 0.2);
    assert.equal(scene.attacks, hits.length);
    scene.elapsedTicks += loadout.cooldownTicks;
    (inventory.updateSlot as (slot: number, item: Item | null) => void).call(inventory, 36 + bot.quickBarSlot, null);
    assert.equal(weapons.strike(target, loadout), false, "a newly selected loadout is not proof that it is equipped");
    assert.equal(scene.attacks, hits.length);
  } finally { bot.off("physicsTick", onTick); }
});
