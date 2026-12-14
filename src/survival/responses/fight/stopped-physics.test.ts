// Each one-tick wait of a fight ends when physics stops, instead of holding the body until an abort.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeEntitySpec } from "../../../test-support/fake-bot/index.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { waitForEngagementTick } from "../../control/combat/mob.js";
import { DEFAULT_SURVIVAL_POLICY } from "../../policy/contract.js";
import { drawUntilFull } from "../../weapons/draw-progress.js";
import { CombatItemUse } from "../../weapons/item-use.js";
import { BlastDefence } from "./blast.js";
import { retreatFromCreepers } from "./creeper-retreat.js";
import { EndermanFight } from "./enderman.js";
import type { FightMovement } from "./movement.js";
import type { FightScene } from "./scene.js";
import { assertWaitEnds } from "./stopped-physics-fixtures.test.js";
import type { FightWeapons } from "./weapons.js";

/** A bot on a mocked clock, and the parts of a fight scene every effect reads. */
function waitScene(entities: Record<number, FakeEntitySpec> = {}, carried: Record<string, number> = {}) {
  const { bot, clock } = createFakeBot({
    clock: createFakeClock({ mode: "mocked" }), position: new Vec3(0, 64, 0), entities, carried,
  });
  const signal = new AbortController().signal;
  const scene = (parts: object) => ({ bot, signal,
    execution: { run: async (_phase: string, effect: () => Promise<unknown>) => effect() }, ...parts }) as unknown as FightScene;
  return { bot, clock, signal, scene };
}

test("a braced blast ends when physics stops", async () => {
  const f = waitScene({ 7: { name: "zombie", position: new Vec3(2, 64, 0) } });
  using _timers = f.clock.install();
  const scene = f.scene({ target: f.bot.entities[7]!, policy: DEFAULT_SURVIVAL_POLICY,
    perception: { tick: 0, resolvedIds: new Set(), creeperClearance: { observe: () => [] } } });
  const weapons = { equip: async () => {}, faceGuard: async () => {},
    itemUse: { shieldRaised: false, activateShield() {} } } as unknown as FightWeapons;
  assert.equal(await assertWaitEnds(f.bot, f.clock, () => new BlastDefence(scene, weapons).brace()), null);
});

test("a creeper retreat ends when physics stops and releases its controls", async () => {
  const f = waitScene({ 7: { name: "creeper", position: new Vec3(3, 64, 0) } });
  using _timers = f.clock.install();
  const controls = new Map<string, boolean>();
  const setControlState = f.bot.setControlState.bind(f.bot);
  f.bot.setControlState = (control, value) => { controls.set(control, value); setControlState(control, value); };
  const released = () => {
    assert.equal(controls.get("forward"), false);
    assert.equal(controls.get("sprint"), false);
  };
  // 90 ticks of no progress: 4.5 s of clock.
  const next = await assertWaitEnds(f.bot, f.clock, () => retreatFromCreepers(f.bot, f.signal, () => false),
    { before: released, nextMs: 5_000 });
  assert.equal(next, "expired");
  released();
});

test("an enderman stare ends when physics stops", async () => {
  const f = waitScene({ 7: { name: "enderman", position: new Vec3(3, 64, 0) } });
  using _timers = f.clock.install();
  const scene = f.scene({ requestedTarget: f.bot.entities[7]! });
  const weapons = { face: async () => {} } as unknown as FightWeapons;
  const fight = new EndermanFight(scene, weapons, {} as FightMovement) as unknown as
    { stare(guarded: boolean): Promise<unknown> };
  assert.deepEqual(await assertWaitEnds(f.bot, f.clock, () => fight.stare(false)), { kind: "continue" });
});

test("a height-limited hold ends when physics stops", async () => {
  const f = waitScene({ 7: { name: "enderman", position: new Vec3(10, 64, 0) } });
  using _timers = f.clock.install();
  const scene = f.scene({ heightLimitedTarget: true, movement: "hold", targetId: 7, target: f.bot.entities[7]!,
    endermanProgress: { open: () => ({ exhausted: false }), close() {}, ticks: () => 0 } });
  const weapons = { faceGuard: async () => {} } as unknown as FightWeapons;
  const fight = new EndermanFight(scene, weapons, {} as FightMovement);
  fight.state = { kind: "committed", cell: new Vec3(0, 64, 0), hits: 0,
    budget: { exhausted: false, remaining: 290, [Symbol.dispose]() {} } as never };
  assert.deepEqual(await assertWaitEnds(f.bot, f.clock, () => fight.prepare(false)), { kind: "continue" });
});

test("a bow draw's default tick wait ends when physics stops", async () => {
  const f = waitScene({}, { bow: 1, arrow: 4 });
  using _timers = f.clock.install();
  using _pace = serverTickPace(f.bot);
  const use = new CombatItemUse(f.bot, async () => {});
  const shot = async () => {
    using draw = use.drawBow();
    return await drawUntilFull(f.bot, draw, async () => "continue", f.signal);
  };
  // A full draw takes 20 server ticks.
  assert.equal(await assertWaitEnds(f.bot, f.clock, shot, { nextMs: 5_000 }), "full");
});

test("an engagement's idle wait ends when physics stops", async () => {
  const f = waitScene();
  using _timers = f.clock.install();
  await assertWaitEnds(f.bot, f.clock, () => waitForEngagementTick(f.bot, f.signal));
});
