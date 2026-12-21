import type { Bot, BotEvents } from "mineflayer";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { afterEach, beforeEach } from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../../navigation/index.js";
import { MemoryWorld as GoalTestWorld } from "../../../navigation/world/memory-world.js";
import {
  TestCombatPosition as CombatPosition,
  combatResourceRefusalForTest as combatResourceRefusal,
  createTestCombatController as createCombatController,
  disposeCombatTestResources,
} from "../../../test-support/combat.js";
import { ScriptedBlaze } from "../../../test-support/scripted-blaze.js";
import { DEFAULT_COMBAT_POLICY } from "../../policy/combat/contract.js";
import { type CombatDecision } from "./contract.js";

import { MemoryWorld } from "../../../navigation/world/memory-world.js";
import { observation } from "../../../test-support/navigation.js";
import { CREEPER_CLEARANCE } from "../../perception/combat/creepers.js";
import { positionWorld } from "../../positioning/combat/geometry.js";
import { findCombatPosition } from "../../positioning/combat/planner.js";
import { CombatPosition as RuntimeCombatPosition } from "../../positioning/combat/position.js";
import { combatResourceRefusal as priceBlazeAdmission } from "./preparation.js";
import { retreatFromCreepers } from "../../responses/fight/creeper-retreat.js";
import { guardRetreatProjectiles } from "../../weapons/projectile-guard.js";

import { SupportedPositionHold } from "../../../navigation/index.js";
import { CombatPerception, positionThreat } from "../../perception/combat/observations.js";
import { FoeMarks } from "../../state/foe-marks.js";
import { incomingShieldProjectiles } from "../../perception/combat/shield-projectiles.js";
import { FootingRecovery } from "../../responses/footing.js";
import { type FakeClock, type FakeHarness, type FakeInventory, type FakeWorld, createFakeBot, createFakeClock, createFakeWorld, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { setCarriedCount } from "../../../test-support/carried-counts.js";
import { foreignRegionAt, setProtectedRegionsProvider } from "../../../world/protected-regions.js";
import { protectedRegion } from "../../../test-support/protected-region.js";
import { PerchObservation } from "../../perception/combat/perch.js";
import { FightMovement } from "../../responses/fight/movement.js";
import { projectileShieldFacing, shieldFacing } from "../../weapons/shield-facing.js";
import { monotonicNow } from "../../../utils/index.js";
import { survivalResources } from "../../state/resources.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { BodyAbort } from "../../../session/abort.js";
import { ActionRunner } from "../../../session/action-runner.js";
import { started, stubAction } from "../../../session/action-runner-fixtures.test.js";
import { serverPacedWallMs } from "../../../world/world-age.js";

const goalTestWorld = new GoalTestWorld();
const fixtureClocks = new Set<() => void>();
let fightClock: FakeClock;
let fightTimers: Disposable;
beforeEach(() => {
  fightClock = createFakeClock({ mode: "mocked" });
  fightTimers = fightClock.install();
});
afterEach(() => {
  for (const stop of fixtureClocks) stop();
  fixtureClocks.clear();
  fightTimers[Symbol.dispose]();
});

test("revoking raw food releases an End perch bite before policy settlement", async () => {
  const { bot, clock } = createFakeBot({
    carried: { beef: 2 },
    food: 6, health: 20,
    entities: { 42: { name: "ender_dragon", position: new Vec3(0, 95, 0), metadata: { 9: 200, 16: 0 } } },
  });
  using observation = new PerchObservation(bot, 42);
  const controller = createCombatController(bot, navigationFixture());
  const perch = controller.runEnd({ kind: "perch", targetId: 42, observation }, new AbortController().signal);
  const cancelled = assert.rejects(perch, /Combat policy changed/);
  // The server starts the bite once the controller has put the beef in hand and used it.
  for (let waited = 0; !bot.usingHeldItem && waited < 2_000; waited += 50) await clock.advance(50);
  assert.equal(bot.usingHeldItem, true, "the bite began");
  await clock.settle(controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
    changes: { food: { raw: { allow: "never" } } }, lifetime: { kind: "session" }, reason: "cook the meat" }), 5_000);
  await clock.settle(cancelled, 5_000);
  assert.equal(bot.usingHeldItem, false);
  assert.equal(controller.activeEngagement(), null);
  assert.equal(controller.policy.settling, false);
  assert.equal(bot.inventory.items()[0]?.count, 2);
});

test("shield-only defence observes target death before requesting another guard", async () => {
  const fixture = combatFixture(["shield"]);
  const controller = createCombatController(fixture.bot, navigationFixture());
  await controller.policy.edit({
    operation: "set",
    expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { melee: false, bow: false } },
    lifetime: { kind: "session" },
    reason: "test",
  });
  fixture.script.onWait = () => fixture.combat.kill(fixture.target.id);
  const result = await controller.engage(7, new AbortController().signal, "hold");
  assert.equal(result.kind, "died");
  assert.equal(result.attacks, 0);
  assert.equal(controller.activeEngagement(), null);
});

/** The session's combat policy stops the bot from recovering by itself: a pursuit under the engage bar is refused. */
async function forbidRecovery(controller: ReturnType<typeof createCombatController>): Promise<void> {
  await controller.policy.edit({
    operation: "set",
    expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { recover: "never" } },
    lifetime: { kind: "session" },
    reason: "test",
  });
}

test("the shared controller enforces policy health before any deliberate combat effect", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.target.kind = "Hostile mobs";
  fixture.combat.setHealth(9);
  fixture.bot.equip = async () => assert.fail("No equipment effect before admission");
  const controller = createCombatController(fixture.bot, navigationFixture());
  await forbidRecovery(controller);
  const result = await controller.engage(7, new AbortController().signal, "pursue");
  assert.equal(result.kind, "capability_blocked");
  assert.equal(result.attacks, 0);
});

test("the shared controller releases an unprotected pursuit when health falls", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.target.kind = "Hostile mobs";
  fixture.script.onWait = () => {
    fixture.combat.setHealth(7);
  };
  const controller = createCombatController(fixture.bot, navigationFixture());
  await forbidRecovery(controller);
  const result = await controller.engage(7, new AbortController().signal, "pursue");
  assert.equal(result.kind, "capability_blocked");
  assert.equal(fixture.bot.listenerCount("health"), 0);
});

test("a creeper blast at contact costs the health the policy refuses to go on fighting with", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.target.kind = "Hostile mobs";
  let blasted = false;
  fixture.script.onWait = () => {
    if (blasted) return;
    blasted = true;
    // A creeper two blocks from her blows up (`explosion-knockback`: about 13 of 20 on easy, her push with it).
    fixture.combat.explode(fixture.bot.entity.position.offset(2, 0, 0));
  };
  const controller = createCombatController(fixture.bot, navigationFixture());
  await forbidRecovery(controller);
  const result = await controller.engage(7, new AbortController().signal, "pursue");
  assert.equal(result.kind, "capability_blocked");
  assert.ok(fixture.bot.health < 12, `the blast left her ${fixture.bot.health}, under the engage bar of 12`);
  assert.equal(fixture.bot.listenerCount("health"), 0);
});

/** Fill the cells of the box x, z in -8..8 and y in `fromY`..`toY` that `inside` accepts with `block`. */
function fillCells(world: FakeWorld, block: string, fromY: number, toY: number, inside: (cell: Vec3) => boolean): void {
  for (let x = -8; x <= 8; x++)
    for (let y = fromY; y <= toY; y++)
      for (let z = -8; z <= 8; z++) if (inside(new Vec3(x, y, z))) world.setCell(new Vec3(x, y, z), block);
}

/**
 * The bot's block reads answer stone where `solid` says (and below the flat ground) while its rays still run on its own
 * open world: the escape checks of these fixtures read blocks (a wall at the bot's back), their sight checks rays (the
 * creeper in view). One world cannot be solid for the first and clear for the second; the fixtures predate the shared
 * fake and keep the split, at the point the caller asks for (a wall edge falls inside a cell).
 * Stopgap until the master adds a wall that is stone for the block reads and open for the rays: a wall of real cells
 * entombs the bot in the `() => true` fixtures and hides the creepers the sight checks must see (tried in T3b-X1b: 8 tests red).
 */
function readBlocksFrom(bot: Bot, solid: (point: Vec3) => boolean): void {
  const rock = createFakeWorld(bot.version, { groundY: 200 });
  const flat = createFakeWorld(bot.version, { groundY: 63 });
  bot.blockAt = (point) => (solid(point) ? rock : flat).blockAt(point);
}

/** The server drops a creature from the bot's view; a script that runs every tick may ask again, which does nothing. */
function dropFromView(fixture: { readonly bot: Bot; readonly entities: FakeHarness["entities"] }, id: number): void {
  if (fixture.bot.entities[id] !== undefined) fixture.entities.remove(id);
}

type CombatScript = {
  onWait?: (ticks: number) => void;
  /** The swing the controller just wrote, after the fake took it: what else happens at that tick (a creature dies, a body moves). */
  onAttack?: (target: Entity) => void;
  onShot?: () => void;
};

type Entity = Parameters<Bot["attack"]>[0];

/** These defense fixtures use target #7; a real bot-directed hit authorizes
 * their guard. Anger metadata alone also covers Endermen fighting the dragon. */
function controllerAfterObservedHit(fixture: { readonly bot: Bot; readonly combat: FakeHarness["combat"] }, navigation: NavigationRuntime) {
  const perception = new CombatPerception(fixture.bot, new FoeMarks());
  const controller = createCombatController(fixture.bot, navigation, perception);
  fixture.combat.hurtBot(1, 7);
  return {
    ...controller,
    async engage(...args: Parameters<typeof controller.engage>) {
      try {
        return await controller.engage(...args);
      } finally {
        perception[Symbol.dispose]();
      }
    },
  };
}

function blazePreflightFixture(items: readonly string[]) {
  const fixture = combatFixture(items);
  fixture.bot.entity.position.set(0.5, 64, 0.5);
  fixture.target.name = "blaze";
  fixture.target.kind = "Hostile mobs";
  fixture.target.position.set(0.5, 64, -8);
  const world = new MemoryWorld();
  for (let x = -12; x <= 12; x++)
    for (let z = -12; z <= 12; z++)
      for (let y = 63; y <= 72; y++) world.load({ x, y, z }, { stateId: y === 63 ? 1 : 0 });
  const navigation = { ...navigationFixture(), world };
  return { ...fixture, world, navigation };
}

for (const blocks of [0, 1]) {
  test(`skeleton crossfire with ${blocks} building blocks keeps guarded combat available`, async () => {
    const fixture = blazePreflightFixture(["iron_sword", "shield", "cobblestone"]);
    const { bot, target } = fixture;
    target.name = "skeleton";
    armWithBow(target);
    bot.inventory.items().find((item) => item.name === "cobblestone")!.count = blocks;
    armWithBow(fixture.entities.spawn({ id: 8, name: "skeleton", position: new Vec3(0.5, 64, 8.5) }));
    assert.equal(new CombatPosition(bot, fixture.navigation, target, new Set()).planCover().kind, "materials_missing");
    let approaches = 0;
    const navigation = {
      ...fixture.navigation,
      navigate: async () => {
        approaches++;
        bot.entity.position = target.position.offset(0, 0, 2);
        return { status: "completed", elapsedMs: 1 };
      },
    } as NavigationRuntime;
    bot.placeBlock = async () => assert.fail("Unaffordable cover must not start construction");
    Object.assign(bot, { _placeBlockWithOptions: async () => assert.fail("Unaffordable cover must not start construction") });
    fixture.script.onAttack = () => fixture.combat.kill(target.id);
    const result = await createCombatController(bot, navigation).engage(7, new AbortController().signal, "pursue");
    assert.equal(result.kind, "died");
    assert.ok(approaches > 0);
    assert.ok(fixture.timeline.includes("shield-up"));
  });
}

test("blaze admission prices the whole cover before any aim, equipment or movement", () => {
  const fixture = blazePreflightFixture(["iron_sword", "cobblestone"]);
  const { bot, target, navigation } = fixture;
  const blocks = bot.inventory.items().find((item) => item.name === "cobblestone")!;
  blocks.count = 64;
  const planned = new CombatPosition(bot, navigation, target, new Set()).planCover();
  assert.equal(planned.kind, "ready");
  if (planned.kind !== "ready") return;
  const required = planned.plan.placements.length;
  assert.ok(required > 1);
  for (const available of [0, required - 1]) {
    blocks.count = available;
    assert.equal(
      combatResourceRefusal(bot, navigation, target),
      `[COMBAT_BUILD_MATERIALS_MISSING] Defensive cover construction needs ${required} usable building blocks at the selected position; ${available} carried.`,
    );
  }
  blocks.count = required;
  assert.equal(combatResourceRefusal(bot, navigation, target), null);
  assert.deepEqual(fixture.timeline, []);
  assert.deepEqual(fixture.controls, []);
  assert.deepEqual(fixture.equipped, []);
  assert.equal(fixture.clock.tick, 0);
});

test("blaze admission prices no cover for a blaze whose protected wait ended without damage", () => {
  const fixture = blazePreflightFixture(["iron_sword", "cobblestone"]);
  const { bot, target, navigation } = fixture;
  bot.inventory.items().find((item) => item.name === "cobblestone")!.count = 0;
  const survival = survivalResources();
  using perception = new CombatPerception(bot, new FoeMarks());
  const price = () => priceBlazeAdmission(bot, navigation, target, DEFAULT_COMBAT_POLICY, perception, survival.answered);
  assert.match(price() ?? "", /COMBAT_BUILD_MATERIALS_MISSING/, "with no answer the missing blocks refuse admission");
  // The admission price reads the runtime's answers (`controller.ts` passes `survival.answered`): with cover spent for
  // this target no cover is priced, so the blocks it would need are not an admission failure; the approach goes on.
  new RuntimeCombatPosition(bot, navigation, target, new Set(), perception, () => DEFAULT_COMBAT_POLICY, survival.answered)
    .rejectCoverWait("protected wait ended");
  assert.equal(price(), null);
});

test("combat cover never plans a placement inside another owner's protected region (plan 06a T5a)", () => {
  const { bot, target, navigation } = blazePreflightFixture(["iron_sword", "cobblestone"]);
  bot.inventory.items().find((item) => item.name === "cobblestone")!.count = 64;
  const free = new CombatPosition(bot, navigation, target, new Set()).planCover();
  assert.equal(free.kind, "ready");
  if (free.kind !== "ready") return;
  const first = free.plan.placements[0]!;
  // A build of Tom's around the first cell the free plan would fill.
  setProtectedRegionsProvider(bot, () => [
    protectedRegion({ regionId: 2, dimension: "overworld", min: { x: first.x, y: first.y, z: first.z }, max: { x: first.x, y: first.y, z: first.z }, owner: "Tom", label: "Tom's place" }),
  ]);
  const planned = new CombatPosition(bot, navigation, target, new Set()).planCover();
  assert.equal(planned.kind, "ready", "open ground offers another cover");
  if (planned.kind === "ready") assert.ok(planned.plan.placements.every((cell) => foreignRegionAt(bot, cell) === null), "no foreign cell in the plan");
});

test("combat cover uses navigation's standing cell on a lowered soul-sand floor", () => {
  const { bot, target, navigation, world } = blazePreflightFixture(["iron_sword", "cobblestone"]);
  bot.inventory.items().find((item) => item.name === "cobblestone")!.count = 64;
  bot.entity.position.y = 63.875;
  const stateId = bot.registry.blocksByName.soul_sand!.defaultState;
  for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) world.load({ x, y: 63, z }, { stateId });
  const planned = new CombatPosition(bot, navigation, target, new Set()).planCover();
  assert.equal(planned.kind, "ready");
  if (planned.kind === "ready") assert.equal(planned.plan.protected.y, 64);
});

test("roof admission avoids passable twisting vines before provoking an Enderman", () => {
  const { bot, target, navigation, world } = blazePreflightFixture(["iron_sword", "cobblestone"]);
  target.name = "enderman";
  target.height = 2.9;
  bot.inventory.items().find((item) => item.name === "cobblestone")!.count = 64;
  const vines = new Vec3(0, 66, 0);
  world.load(vines, {
    stateId: bot.registry.blocksByName.twisting_vines_plant!.defaultState,
    collisionShapes: [],
    traits: { empty: true },
  });
  const planned = new CombatPosition(bot, navigation, target, new Set()).planRoof({ kind: "protection" });
  assert.equal(planned.kind, "ready");
  if (planned.kind !== "ready") return;
  assert.equal(
    planned.plan.placements.some((cell) => cell.equals(vines)),
    false,
  );
  assert.equal(planned.plan.cell.equals(bot.entity.position.floored()), false);
});

test("a refused cover search cannot renew its construction attempt without changed material", async () => {
  const fixture = blazePreflightFixture(["iron_sword", "cobblestone"]);
  const { bot, target } = fixture;
  bot.inventory.items().find((item) => item.name === "cobblestone")!.count = 64;
  const navigation: NavigationRuntime = {
    ...fixture.navigation,
    world: new MemoryWorld(),
    navigate: async () =>
      ({ status: "stopped", reason: "no reachable cover" }) as Awaited<ReturnType<NavigationRuntime["navigate"]>>,
  };
  const position = new CombatPosition(bot, navigation, target, new Set());
  const footing = new SupportedPositionHold(bot, navigation.world);
  try {
    assert.equal(position.canEstablish, true);
    assert.match((await position.establish(new AbortController().signal, footing))?.reason ?? "", /no reachable cover/);
    assert.equal(position.canEstablish, false, "the same unchanged refusal must not spin");
  } finally {
    footing.release();
  }
});

test("a shield admits one blaze without blocks, but does not admit opposing crossfire", () => {
  const { bot, target, navigation, entities } = blazePreflightFixture(["iron_sword", "shield"]);
  assert.equal(combatResourceRefusal(bot, navigation, target), null);
  const other = entities.spawn({ id: 8, name: "blaze", position: new Vec3(0.5, 64, 8) });
  assert.match(combatResourceRefusal(bot, navigation, target) ?? "", /COMBAT_BUILD_MATERIALS_MISSING/);
  other.position.set(1.5, 64, -8);
  assert.equal(combatResourceRefusal(bot, navigation, target), null, "one shield can cover aligned shooters");
});

test("existing blaze cover needs no carried blocks, and unavailable geometry is not a material shortage", () => {
  const { bot, target, navigation, world } = blazePreflightFixture(["iron_sword", "cobblestone"]);
  const blocks = bot.inventory.items().find((item) => item.name === "cobblestone")!;
  blocks.count = 64;
  const planned = new CombatPosition(bot, navigation, target, new Set()).planCover();
  assert.equal(planned.kind, "ready");
  if (planned.kind !== "ready") return;
  for (const cell of planned.plan.placements) world.load(cell, { stateId: 1 });
  blocks.count = 0;
  assert.equal(combatResourceRefusal(bot, navigation, target), null);
  assert.equal(
    combatResourceRefusal(bot, { ...navigation, world: new MemoryWorld() }, target),
    null,
    "unknown local geometry is left to the physical cover approach",
  );
});

for (const angry of [false, true]) {
  test(`contact defence distinguishes an ${angry ? "angry" : "unprovoked"} enderman from its neutral-capable species`, async () => {
    const fixture = combatFixture(["iron_sword", "iron_axe", "shield"]);
    const enderman = fixture.entities.spawn({
      id: 8,
      name: "enderman",
      kind: "Hostile mobs",
      height: 2.9,
      metadata: [],
      position: new Vec3(0.8, 64, 0),
    });
    Reflect.set(
      enderman.metadata,
      fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy"),
      angry,
    );
    const attacked: number[] = [];
    const attack = fixture.bot.attack;
    fixture.bot.attack = (entity) => {
      attacked.push(entity.id);
      attack(entity);
    };
    fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
    await createCombatController(fixture.bot, navigationFixture()).engage(
      fixture.target.id,
      new AbortController().signal,
      "hold",
    );
    assert.deepEqual(attacked, [fixture.target.id], "anger does not identify this bot as the victim");
  });
}

test("a refused roof emits its result even when it completes between physics ticks", async () => {
  const fixture = combatFixture(["iron_sword"]);
  fixture.target.name = "enderman";
  fixture.target.metadata = [];
  fixture.target.position.set(1, 64, 0);
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const controller = createCombatController(fixture.bot, navigationFixture());
  const decisions: CombatDecision[] = [];
  const remove = controller.onDecision((event) => decisions.push(event));
  let removedCalls = 0;
  controller.onDecision(() => removedCalls++)();
  const result = await controller.engage(fixture.target.id, new AbortController().signal, "pursue");
  const repeated = await controller.engage(fixture.target.id, new AbortController().signal, "pursue");
  remove();
  assert.equal(result.kind, "capability_blocked");
  assert.equal(result.attacks, 0, "do not provoke a neutral enderman after protection was refused");
  assert.equal(removedCalls, 0);
  const roof = decisions.find((event) => event.kind === "roof_prepared");
  assert.ok(roof);
  assert.match(roof.stopped ?? "", /COMBAT_BUILD_MATERIALS_MISSING/);
  assert.equal(repeated.kind, "capability_blocked", "a new engagement preserves the settled material refusal");
  assert.equal(repeated.attacks, 0);
  assert.equal(
    decisions.filter((event) => event.kind === "roof_prepared").length,
    1,
    "unchanged failure premises cannot start another roof preparation",
  );
});

for (const clearsFlag of [false, true]) {
  test(`a refused roof preserves defence against an angry enderman (flag clears during preparation: ${clearsFlag})`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"]);
    fixture.target.name = "enderman";
    fixture.target.position.set(1, 64, 0);
    fixture.target.metadata = [];
    fixture.target.kind = "Hostile mobs";
    const creepy = fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy");
    Reflect.set(fixture.target.metadata, creepy, true);
    if (clearsFlag) fixture.script.onWait = () => Reflect.set(fixture.target.metadata, creepy, false);
    fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
    const result = await controllerAfterObservedHit(fixture, navigationFixture()).engage(
      fixture.target.id,
      new AbortController().signal,
      "pursue",
    );
    assert.equal(result.kind, "died");
    assert.equal(result.attacks, 1);
  });
}

test("an unprotected defensive hold keeps its guard while an angry enderman returns from a teleport", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 8 });
  fixture.target.name = "enderman";
  fixture.target.kind = "Hostile mobs";
  fixture.target.metadata = [];
  Reflect.set(
    fixture.target.metadata,
    fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy"),
    true,
  );
  fixture.script.onWait = () => {
    if (fixture.clock.tick >= 40) fixture.target.position.set(1, 64, 0);
  };
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const outcome = await controllerAfterObservedHit(fixture, navigationFixture()).engage(
    fixture.target.id,
    new AbortController().signal,
    "hold",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 1);
  assert.ok(fixture.clock.tick >= 40);
});

function protectedEndermanFixture(items: readonly string[] = ["iron_sword", "shield"], options: { readonly roof?: boolean; readonly ticksPerSecond?: number } = {}) {
  const fixture = combatFixture(items, { targetDistance: 8, ticksPerSecond: options.ticksPerSecond });
  fixture.target.name = "enderman";
  fixture.target.height = 2.9;
  fixture.target.kind = "Hostile mobs";
  fixture.target.metadata = [];
  Reflect.set(
    fixture.target.metadata,
    fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy"),
    true,
  );
  fixture.bot.entity.position.set(0.5, 64, 0.5);
  const navigation = navigationFixture();
  // A stone roof, three by three, over the bot.
  if (options.roof !== false)
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) fixture.world.setCell(new Vec3(x, 66, z), "stone");
  return { ...fixture, navigation };
}

for (const ticksPerSecond of [20, 10]) {
  for (const renews of [false, true]) {
    test(`Enderman roof progress survives a fireball every 120 fight ticks (${ticksPerSecond} tps, confirmed hit: ${renews})`, async () => {
      const fixture = protectedEndermanFixture(undefined, { ticksPerSecond });
      const { bot, combat, script } = fixture;
      const survival = survivalResources();
      using perception = new CombatPerception(bot, new FoeMarks());
      perception.attackerIds.add(7);
      using footing = new FootingRecovery(bot, fixture.navigation.world);
      const controller = createCombatController(bot, fixture.navigation, perception, footing, survival);
      const decisions: CombatDecision[] = [];
      controller.onDecision(event => decisions.push(event));
      const stop = new AbortController();
      let fightTicks = 0;
      let hitAt = 0;
      let hitAge: number | null = null;
      const samples: { age: number; spent: number }[] = [];
      const added = listenersAddedSince(bot);
      const packetsAdded = listenersAddedSince(bot._client);
      script.onAttack = entity => {
        if (entity.name === "fireball") fixture.entities.remove(entity.id);
      };
      const damage = (packet: { entityId: number; sourceCauseId: number }) => {
        if (packet.entityId === 7 && packet.sourceCauseId === bot.entity.id + 1) {
          hitAt = fightTicks;
          hitAge = bot.time.age;
        }
      };
      bot._client.on("damage_event", damage);
      script.onWait = () => {
        const window = survival.budgets.snapshot().find(window => window.name === "enderman_roof");
        if (!window) return;
        samples.push({ age: bot.time.age, spent: window.spent });
        fightTicks++;
        if (renews && fightTicks === 250) fixture.target.position.set(2, 64, 0.5);
        if (hitAt) fixture.target.position.set(8, 64, 0.5);
        if (fightTicks % 120 === 0)
          combat.launchFireball(bot.entity.position.offset(6, 1, 0), new Vec3(-0.3, 0, 0));
        if (fightTicks >= 1_200) stop.abort("No unreachable settlement after 1200 fight ticks.");
      };
      try {
        const outcome = await controller.engage(7, stop.signal, "pursue");
        assert.equal(outcome.kind, "unreachable", JSON.stringify({ outcome, fightTicks,
          roofs: decisions.filter(event => event.kind === "roof_engagement") }));
        assert.match("observation" in outcome ? outcome.observation : "", /300 server ticks or 48 s from the roof/);
        const waits = decisions.filter((event): event is Extract<CombatDecision, { kind: "roof_engagement" }> =>
          event.kind === "roof_engagement" && event.state === "waiting");
        assert.ok(waits.length >= 3);
        for (let index = 1; index < waits.length; index++) {
          const previous = waits[index - 1]!;
          const current = waits[index]!;
          assert.equal(current.targetId, previous.targetId);
          assert.deepEqual(current.cell, previous.cell);
          const between = decisions.slice(decisions.indexOf(previous) + 1, decisions.indexOf(current));
          const ended = between.findIndex(event => event.kind === "engagement" && event.state === "ended" && event.outcome === "response_required");
          const deflect = between.findIndex(event => event.kind === "response" &&
            (event.evidence as { decision?: { kind?: string } } | null)?.decision?.kind === "deflect");
          assert.ok(ended >= 0 && deflect > ended, "response_required -> selected deflect -> reopened roof");
          if (!between.some(event => event.kind === "roof_engagement" && event.state === "hit"))
            assert.ok(current.noProgressTicks > previous.noProgressTicks, JSON.stringify({ previous, current }));
        }
        const stopped = decisions.findLast((event): event is Extract<CombatDecision, { kind: "roof_engagement" }> =>
          event.kind === "roof_engagement" && event.state === "stopped");
        assert.equal(stopped?.noProgressTicks, 300, "deflections retain the same 300 credited server ticks");
        for (let index = 1; index < samples.length; index++) {
          const previous = samples[index - 1]!, current = samples[index]!;
          if (current.spent > previous.spent)
            assert.ok(current.spent - previous.spent <= current.age - previous.age,
              `only forward world age earns credit: ${JSON.stringify({ previous, current })}`);
        }
        assert.ok(samples.length > 0);
        assert.ok(bot.time.age - (hitAge ?? samples[0]!.age) >= 300, "the final window receives full server time");
        if (renews) assert.ok(hitAt >= 250 && hitAt < 270, `confirmed damage at ${hitAt}`);
        assert.equal(bot.time.age, 24_000 + Math.floor(fixture.clock.tick * ticksPerSecond / 400) * 20,
          `fake ${fixture.clock.tick * 50} ms; world age packet at ${ticksPerSecond} tps`);
        assert.deepEqual(survival.budgets.snapshot(), []);
        assert.equal(controller.activeEngagement(), null);
      } finally {
        bot._client.off("damage_event", damage);
        assert.equal(added("physicsTick"), 0);
        assert.equal(packetsAdded("damage_event"), 0);
      }
    });
  }

  // 150 is the largest quarry flip interval (fake ticks) tried that still fails with `prepare`'s `heldTarget?.exhausted`
  // guard deleted (2026-11-18 sweep, both rates); each case took 12.8-18.1 s flipping every tick, 0.27-0.61 s now.
  const QUARRY_MOVE_EVERY_TICKS = 150;
  test(`a refused Enderman roof cannot bypass the defensive return window and the waiting walk finishes (${ticksPerSecond} tps)`, async () => {
    const fixture = protectedEndermanFixture(["iron_sword", "shield", "cobblestone"], { roof: false, ticksPerSecond });
    fixture.inventory.slots[9 + 2]!.count = 64;
    const navigation = { ...fixture.navigation, navigate: async () => ({ status: "stopped" as const,
      reason: "No reachable supporting face", elapsedMs: 0 }) };
    const controller = controllerAfterObservedHit(fixture, navigation);
    const decisions: CombatDecision[] = [];
    controller.onDecision(event => decisions.push(event));
    const stop = new AbortController();
    fixture.script.onWait = () => {
      // A moving quarry reopens geometry, as the failed construction in t00027 did.
      fixture.target.position.set(Math.floor(fixture.clock.tick / QUARRY_MOVE_EVERY_TICKS) % 2 ? 8 : -8, 64, 0.5);
      if (fixture.clock.tick >= 1_200) stop.abort("Roof preparation retried past 1200 ticks.");
    };
    const runner = new ActionRunner();
    const runs = { count: 0 };
    const walk = runner.run(stubAction(async (_request, context) => {
      if (++runs.count === 1) {
        await new Promise<void>(resolve => context.signal!.addEventListener("abort", () => resolve(), { once: true }));
        return { status: "cancelled", error: "interrupted" };
      }
      fixture.bot.entity.position.set(12.5, 64, 0.5);
      return { status: "succeeded" };
    }, { kind: "resumable_task" }), { block_name: "stone" });
    await started(runs, 1);
    const startedAge = fixture.bot.time.age;
    const claim = runner.claim("hostile_reflex", "Enderman contact", async () => ({
      value: await controller.engage(7, stop.signal, "hold"), continuation: { kind: "resume" },
    }));
    assert.equal(claim.kind, "claimed");
    if (claim.kind !== "claimed") return;
    const outcome = await claim.outcome;
    assert.equal(outcome.kind, "unreachable", JSON.stringify({ outcome,
      preparations: decisions.filter(event => event.kind === "roof_prepared").slice(-3), tick: fixture.clock.tick }));
    assert.match("observation" in outcome ? outcome.observation : "", /300 server ticks or 48 s during defensive hold/);
    assert.ok(decisions.some(event => event.kind === "roof_prepared" && event.stopped?.includes("No reachable supporting face")),
      JSON.stringify(decisions.filter(event => event.kind === "roof_prepared")));
    const elapsedAge = fixture.bot.time.age - startedAge;
    assert.ok(elapsedAge >= 300 && elapsedAge <= 340,
      `300 server ticks plus the discarded packet interval; age +${elapsedAge}, fake ${fightClock.now()} ms`);
    assert.equal(controller.activeEngagement(), null);
    assert.equal((await walk).result.status, "succeeded", "the suspended walk resumes after the body is released");
    assert.equal(runs.count, 2);
    assert.equal(fixture.bot.entity.position.x, 12.5);
  });
}

test("an existing roof admits melee provocation when the target's eyes are occluded", async () => {
  const fixture = protectedEndermanFixture();
  fixture.target.metadata = [];
  fixture.target.position.set(2, 64, 0.5);
  assert.equal(combatResourceRefusal(fixture.bot, fixture.navigation, fixture.target), null);
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const controller = createCombatController(fixture.bot, fixture.navigation);
  const decisions: CombatDecision[] = [];
  controller.onDecision((event) => decisions.push(event));
  const result = await controller.engage(7, new AbortController().signal, "pursue");
  assert.equal(result.kind, "died");
  assert.equal(result.attacks, 1);
  assert.equal(
    decisions.some((event) => event.kind === "roof_provoked"),
    false,
  );
});

test("an explicitly requested angry Enderman can commit its roof without head-gaze attribution", async () => {
  const fixture = protectedEndermanFixture();
  // The elevated quarry's angry flag is observed, but its quantized head look
  // does not intersect this bot. That cannot authorize an automatic attack.
  using perception = new CombatPerception(fixture.bot, new FoeMarks());
  assert.equal(perception.attackerIds.has(7), false);
  fixture.script.onWait = () => {
    if (fixture.clock.tick > 20) fixture.target.position.set(2, 64, 0.5);
  };
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const controller = createCombatController(fixture.bot, fixture.navigation, perception);
  const decisions: CombatDecision[] = [];
  controller.onDecision((event) => decisions.push(event));
  const result = await controller.engage(7, new AbortController().signal, "pursue");
  assert.equal(result.kind, "died");
  assert.equal(result.attacks, 1);
  assert.ok(decisions.some((event) => event.kind === "roof_engagement" && event.state === "waiting"));
  assert.ok(fixture.clock.tick < 100, "an observed angry quarry must not spend the neutral provocation window");
});

test("an explicitly pursued angry Enderman in reach is guarded and hit before searching for landing room", async () => {
  const fixture = protectedEndermanFixture(undefined, { roof: false });
  fixture.target.position.set(2, 64, 0.5);
  const world = fixture.navigation.world as MemoryWorld;
  world.load({ x: -1, y: 63, z: 0 }, { stateId: 0 });
  using perception = new CombatPerception(fixture.bot, new FoeMarks());
  assert.equal(perception.attackerIds.has(7), false, "the quarry's angry flag is not automatic attack attribution");
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const outcome = await createCombatController(fixture.bot, fixture.navigation, perception).engage(
    7, new AbortController().signal, "pursue",
  );
  assert.equal(outcome.kind, "died", "reachable angry contact must not attempt an unsupported stance search");
  assert.equal(outcome.attacks, 1);
  assert.ok(fixture.itemUse.includes(true), "guard before the exposed contact hit");
});

test("a roof preparation failure stays local when knockback changes the occupied cell", () => {
  const { bot, target, navigation, combat } = protectedEndermanFixture();
  const position = new CombatPosition(bot, navigation, target, new Set());
  position.rejectRoofPreparation(position.cell, "The body left the roof construction cell.");
  assert.ok(position.roofPreparationFailure());
  combat.setHealth(bot.health - 1);
  assert.ok(position.roofPreparationFailure(), "damage alone cannot renew construction");
  bot.entity.position.x += 1;
  assert.equal(position.roofPreparationFailure(), null, "the new cell was never attempted");
  bot.entity.position.x -= 1;
  assert.ok(position.roofPreparationFailure(), "the old failed site remains answered");
  target.position.x += 1;
  assert.equal(position.roofPreparationFailure(), null, "changed target occupation reopens the geometry");
  position.answered.clear();
});

test("an unprotected enderman defence releases an unproductive teleport wait", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 8 });
  fixture.target.name = "enderman";
  fixture.target.height = 2.9;
  fixture.target.kind = "Hostile mobs";
  fixture.target.metadata = [];
  Reflect.set(
    fixture.target.metadata,
    fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy"),
    true,
  );
  const result = await controllerAfterObservedHit(fixture, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "hold",
  );
  assert.equal(result.kind, "unreachable");
  assert.equal(result.attacks, 0);
  assert.ok(fixture.clock.tick >= 300 && fixture.clock.tick < 330);
  disposeCombatTestResources();
  assert.equal(fixture.bot.listenerCount("physicsTick"), 0);
});

test("defending contact postpones roof preparation until the enderman teleports away", async () => {
  const fixture = protectedEndermanFixture();
  const roof = (block: "stone" | "air") => fillCells(fixture.world, block, 66, 66, (cell) => Math.abs(cell.x) <= 1 && Math.abs(cell.z) <= 1);
  let swings = 0;
  let swungAt = 0;
  fixture.target.position.set(2, 64, 0.5);
  roof("air"); // the roof stands only from the first swing
  fixture.script.onAttack = () => {
    swings++;
    if (swings === 1) {
      roof("stone");
      swungAt = fixture.clock.tick;
    } else fixture.combat.kill(fixture.target.id);
  };
  fixture.script.onWait = () => {
    // The enderman teleports away once the server has answered the first hit (the real hit confirms the damage).
    if (swings === 1 && fixture.clock.tick >= swungAt + 2) fixture.target.position.set(fixture.clock.tick >= 60 ? 2 : 8, 64, 0.5);
  };
  const outcome = await controllerAfterObservedHit(fixture, fixture.navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(swings, 2);
});

test("a protected enderman that never approaches ends the fight without chasing or resetting on teleports", async () => {
  const fixture = protectedEndermanFixture();
  const decisions: CombatDecision[] = [];
  fixture.script.onWait = () => {
    fixture.target.position.set(fixture.clock.tick % 2 ? 8 : -8, 64, 0);
    fixture.combat.swing(fixture.target.id);
  };
  const controller = controllerAfterObservedHit(fixture, fixture.navigation);
  controller.onDecision((event) => decisions.push(event));
  const outcome = await controller.engage(7, new AbortController().signal, "pursue");
  assert.equal(outcome.kind, "unreachable", JSON.stringify(outcome));
  assert.equal(outcome.attacks, 0);
  assert.ok(fixture.clock.tick >= 300 && fixture.clock.tick < 330);
  assert.ok(decisions.some((event) => event.kind === "roof_engagement" && event.state === "waiting"));
  assert.ok(decisions.some((event) => event.kind === "roof_engagement" && event.state === "stopped"));
  assert.equal(fixture.bot._client.listenerCount("damage_event"), 0);
});

test("contact reached during roof reposition does not inherit the old roof's expired wait", async () => {
  const fixture = protectedEndermanFixture(["iron_sword", "shield", "cobblestone"]);
  const { bot } = fixture;
  const navigation = { ...fixture.navigation };
  bot.inventory.items().find((item) => item.name === "cobblestone")!.count = 64;
  const world = navigation.world as MemoryWorld;
  for (let x = -10; x <= 10; x++)
    for (let z = -10; z <= 10; z++)
      for (let y = 63; y <= 70; y++) world.load({ x, y, z }, { stateId: y === 63 ? 1 : 0 });
  let routes = 0;
  navigation.navigate = async (request) => {
    routes++;
    bot.entity.position.set(6.5, 64, 0.5);
    bot.emit("physicsTick");
    assert.equal(request.stopSignal?.aborted, true);
    return { status: "stopped", reason: "attacker reached the new stance" } as Awaited<
      ReturnType<NavigationRuntime["navigate"]>
    >;
  };
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const outcome = await controllerAfterObservedHit(fixture, navigation).engage(7, new AbortController().signal, "pursue");
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 1);
  assert.equal(routes, 1);
  assert.ok(fixture.clock.tick >= 300);
});

test("only confirmed damage renews a roof engagement while a teleporting target returns", async () => {
  const fixture = protectedEndermanFixture();
  let firstHit = 0;
  fixture.script.onWait = () => {
    if ((!firstHit && fixture.clock.tick >= 120) || (firstHit && fixture.clock.tick - firstHit >= 240))
      fixture.target.position.set(2, 64, 0.5);
    // The enderman teleports away once the server has answered the first hit (the real hit confirms the damage).
    else if (firstHit && fixture.clock.tick === firstHit + 2) fixture.target.position.set(8, 64, 0.5);
  };
  fixture.script.onAttack = () => {
    if (firstHit) fixture.combat.kill(fixture.target.id);
    else firstHit = fixture.clock.tick;
  };
  const outcome = await controllerAfterObservedHit(fixture, fixture.navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 2);
  assert.ok(fixture.clock.tick > 300);
});

for (const blockedAfter of [0, 40]) {
  test(`a roof lure without another usable position stops when the eye ray is blocked after ${blockedAfter} ticks`, async () => {
    const fixture = protectedEndermanFixture();
    await fixture.warm();
    Reflect.set(
      fixture.target.metadata,
      fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy"),
      false,
    );
    // A stone screen between the bot and the enderman, standing from the test's tick.
    const screen = () => fillCells(fixture.world, "stone", 64, 67, (cell) => cell.x === 4 && Math.abs(cell.z) <= 2);
    if (blockedAfter === 0) screen();
    else
      fixture.script.onWait = () => {
        if (fixture.clock.tick === blockedAfter) screen();
      };
    const outcome = await createCombatController(fixture.bot, fixture.navigation).engage(
      7,
      new AbortController().signal,
      "pursue",
    );
    assert.equal(outcome.kind, blockedAfter === 0 ? "capability_blocked" : "unreachable");
    if (outcome.kind !== "unreachable" && outcome.kind !== "capability_blocked")
      throw new Error("Expected an obstructed lure.");
    assert.match(
      outcome.observation,
      blockedAfter === 0 ? /COMBAT_BUILD_MATERIALS_MISSING/ : /Enderman lure obstructed/,
    );
    assert.equal(outcome.attacks, 0);
    assert.ok(fixture.clock.tick >= blockedAfter && fixture.clock.tick < blockedAfter + 20);
    disposeCombatTestResources();
    assert.equal(fixture.bot.listenerCount("physicsTick"), 0);
    assert.equal(fixture.bot._client.listenerCount("damage_event"), 0);
  });
}

test("an angry enderman behind a wall keeps its protected return wait", async () => {
  const fixture = protectedEndermanFixture();
  fixture.target.kind = "Hostile mobs";
  Reflect.set(
    fixture.target.metadata,
    fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy"),
    true,
  );
  fillCells(fixture.world, "stone", 64, 67, (cell) => cell.x === 4 && Math.abs(cell.z) <= 2);
  const outcome = await controllerAfterObservedHit(fixture, fixture.navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(outcome.kind, "unreachable");
  if (outcome.kind !== "unreachable") throw new Error("Expected the protected wait to expire.");
  assert.match(outcome.observation, /No confirmed damage/);
  assert.ok(fixture.clock.tick >= 300 && fixture.clock.tick < 330);
});

test("unconfirmed swings and other attackers' damage cannot keep a protected fight alive", async () => {
  const fixture = protectedEndermanFixture();
  fixture.target.position.set(2, 64, 0.5);
  // Another attacker, far off: its hit on the enderman is the damage the bot did not deal.
  fixture.entities.spawn({ name: "zombie", id: 98, position: new Vec3(40, 64, 40) });
  let swungAt: number | null = null;
  fixture.script.onAttack = () => {
    // The enderman teleports off before the server answers the swing, which finds nothing in reach.
    swungAt = fixture.clock.tick;
    fixture.target.position.set(8, 64, 0.5);
    fixture.combat.hurt(7, 98, 0.5);
  };
  fixture.script.onWait = () => {
    if (swungAt !== null && fixture.clock.tick >= swungAt + 4) fixture.target.position.set(2, 64, 0.5);
  };
  const outcome = await controllerAfterObservedHit(fixture, fixture.navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(outcome.kind, "unreachable");
  assert.ok(outcome.attacks > 0);
  assert.ok(fixture.clock.tick >= 300 && fixture.clock.tick < 340);
});

test("a protected enderman leaving observation releases the hunt to select another target", async () => {
  const fixture = protectedEndermanFixture();
  fixture.script.onWait = () => {
    if (fixture.clock.tick === 40) fixture.entities.remove(fixture.target.id);
  };
  const outcome = await createCombatController(fixture.bot, fixture.navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(outcome.kind, "target_lost");
  assert.equal(outcome.attacks, 0);
  assert.ok(fixture.clock.tick < 50);
});

test("cancelling a roof lure releases its listeners promptly", async () => {
  const fixture = protectedEndermanFixture();
  const controller = createCombatController(fixture.bot, fixture.navigation);
  const connectionListeners = fixture.bot._client.listenerCount("damage_event");
  const stop = new AbortController();
  fixture.script.onWait = () => {
    if (fixture.clock.tick === 40) stop.abort("operator cancelled");
  };
  const outcome = await controller.engage(7, stop.signal, "pursue");
  assert.equal(outcome.kind, "cancelled");
  assert.ok(fixture.clock.tick < 50);
  assert.equal(fixture.bot._client.listenerCount("damage_event"), connectionListeners);
  disposeCombatTestResources();
  assert.equal(fixture.bot._client.listenerCount("damage_event"), 0);
  assert.equal(fixture.bot.listenerCount("physicsTick"), 0);
});

for (const name of ["fire", "soul_fire", "stone"]) {
  test(`cover passage maintenance only punches fire without taking movement or item controls (${name})`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"]);
    const cell = new Vec3(1, 64, 0);
    const punches: string[] = [];
    fixture.world.setCell(cell, name);
    const dig = fixture.bot.dig.bind(fixture.bot);
    fixture.bot.dig = async (block, ...rest) => {
      punches.push(block.name);
      await dig(block, ...rest);
    };
    const cover = new CombatPosition(fixture.bot, navigationFixture(), fixture.target, new Set());
    assert.equal(await cover.extinguishFireAt(cell, new AbortController().signal), "clear");
    assert.deepEqual(punches, name === "stone" ? [] : [name]);
    assert.deepEqual(fixture.controls, []);
    assert.deepEqual(fixture.equipped, []);
    assert.deepEqual(fixture.itemUse, []);
  });
}

test("cancelling while aiming at passage fire never starts the punch afterwards", async () => {
  const fixture = combatFixture([]);
  const cell = new Vec3(1, 64, 0);
  const abort = new AbortController();
  fixture.world.setCell(cell, "fire");
  const lookAt = fixture.bot.lookAt.bind(fixture.bot);
  fixture.bot.lookAt = async (point, force) => {
    abort.abort();
    await lookAt(point, force);
  };
  fixture.bot.dig = async () => assert.fail("cancelled punch started");
  const cover = new CombatPosition(fixture.bot, navigationFixture(), fixture.target, new Set());
  await assert.rejects(cover.extinguishFireAt(cell, abort.signal));
});

/** A blaze 8 blocks north of a bot with 64 cobblestone on open floor, and the refuge the planner builds for it, already built. */
function blazeRefugeFixture(options: CombatFixtureOptions = {}) {
  const fixture = combatFixture(["iron_sword", "cobblestone"], options);
  const { bot, target } = fixture;
  bot.inventory.items().find((item) => item.name === "cobblestone")!.count = 64;
  bot.entity.position.set(0.5, 64, 0.5);
  target.name = "blaze";
  target.position.set(0.5, 64, -8);
  target.metadata = [];
  const navigation = navigationFixture();
  const world = new MemoryWorld();
  for (let x = -12; x <= 12; x++)
    for (let z = -12; z <= 12; z++)
      for (let y = 63; y <= 72; y++) world.load({ x, y, z }, { stateId: y === 63 ? 1 : 0 });
  const threat = positionThreat(bot, target);
  const plan = findCombatPosition(world, bot.entity.position.floored(), [threat], threat, 64)!;
  assert.ok(plan);
  for (const cell of plan.placements) world.load(cell, { stateId: 1 });
  Object.defineProperty(bot, "world", { value: positionWorld(world) });
  return { ...fixture, navigation, world, plan };
}

test("an unproductive refuge is rejected instead of terminating the engagement", async () => {
  const { bot, target, script, clock, navigation, world, plan } = blazeRefugeFixture();
  const cancelled = new AbortController();
  // The production protected-wait budget is 300 ticks. Allow the release
  // handoff, but reject both a reset and the former ninety-second wait.
  script.onWait = () => {
    if (clock.tick > 400) cancelled.abort();
  };
  const controller = createCombatController(bot, {
    ...navigation,
    world,
    navigate: async (options) => {
      const goal = options.goal.resolve(observation());
      assert.equal(goal.kind, "active");
      if (goal.kind !== "active") throw new Error("invalid test goal");
      const destination = [plan.protected, plan.corner, plan.fighting].find((feet) =>
        goal.isSatisfied({ feet, remainingScaffolds: 0, overlayId: "0" }, goalTestWorld),
      );
      assert.ok(destination, "a blind refuge must not be discarded into an open pursuit");
      bot.entity.position = destination.offset(0.5, 0, 0.5);
      return { status: "completed", elapsedMs: 1 };
    },
  });
  let rejected = false;
  controller.onDecision((event) => {
    if (event.kind === "position_rejected") {
      rejected = true;
      cancelled.abort("Position rejection observed; end this fixture before the next plan.");
    }
  });
  const result = await controller.engage(target.id, cancelled.signal, "pursue");
  assert.equal(result.kind, "cancelled", JSON.stringify(result));
  assert.equal(rejected, true);
  assert.equal(bot.inventory.items().find((item) => item.name === "cobblestone")!.count, 64);
});

/** Moves the bot to the nearest loaded cell satisfying the goal: a cell of the refuge when it is one, else the approach. */
function refugeNavigation(fixture: ReturnType<typeof blazeRefugeFixture>, calls: string[]): NavigationRuntime["navigate"] {
  const { bot, plan, target } = fixture;
  const refuge = [plan.protected, plan.corner, plan.fighting];
  return async (options) => {
    const goal = options.goal.resolve(observation());
    if (goal.kind !== "active") throw new Error("invalid test goal");
    const satisfied = (feet: Vec3) => goal.isSatisfied({ feet, remainingScaffolds: 0, overlayId: "0" }, goalTestWorld);
    const destination = refuge.find(satisfied) ?? (() => {
      const cells: Vec3[] = [];
      for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) cells.push(new Vec3(x, 64, z));
      return cells.filter(satisfied).sort((a, b) => a.distanceTo(target.position) - b.distanceTo(target.position))[0];
    })();
    calls.push(refuge.some((cell) => destination?.equals(cell)) ? "refuge" : destination ? "approach" : "nowhere");
    if (!destination) return { status: "stopped", reason: "no cell satisfies the goal" } as Awaited<ReturnType<NavigationRuntime["navigate"]>>;
    bot.entity.position = destination.offset(0.5, 0, 0.5);
    return { status: "completed", elapsedMs: 1 };
  };
}

/**
 * The engagement of the sibling test above, left running past the protected wait's end. At its first walk (the approach, after
 * the answer is remembered) the blaze moves a block, as a live one does: that lapses the key record of the rejected refuge,
 * so only the target's answer holds. `approach.enter` runs at that first walk; `approachStops` makes every walk end `stopped`.
 */
function rejectedRefugeEngagement(options: CombatFixtureOptions & { readonly approachStops?: boolean } = {}) {
  const fixture = blazeRefugeFixture(options);
  const { bot, target, navigation, world, clock } = fixture;
  const survival = survivalResources();
  const calls: string[] = [];
  const decisions: string[] = [];
  const stop = new AbortController();
  const approach = { enter: (_signal: AbortSignal): void => {} };
  const navigate = refugeNavigation(fixture, calls);
  const controller = createCombatController(bot, { ...navigation, world, navigate: async (request) => {
    if (calls.length === 0) {
      target.position.x += 1;
      approach.enter(stop.signal);
    }
    if (options.approachStops) {
      calls.push("approach");
      return { status: "stopped", reason: "no route to the blaze" } as Awaited<ReturnType<NavigationRuntime["navigate"]>>;
    }
    return navigate(request);
  } }, undefined, undefined, survival);
  controller.onDecision((event) => decisions.push(event.kind));
  const policy = controller.policy.combat;
  // The window (protected_wait_ticks) and the quarry clock (quarry_wait_ticks) bound the engagement. Measured, 3 runs each,
  // for the approach that kills the blaze: 355 client ticks at 20 tps, 407 at 10 tps; the bound below is 1 500 (3.7 times the
  // larger) and the policy's own limits decide it.
  const bound = policy.protected_wait_ticks + 2 * policy.quarry_wait_ticks;
  fixture.script.onWait = () => {
    if (clock.tick > bound) stop.abort("the engagement did not reach an outcome within its bounds");
  };
  const records = () => survival.answered.snapshot().filter((entry) => entry.capability === "combat.cover_wait");
  const cobblestone = () => bot.inventory.items().find((item) => item.name === "cobblestone")!.count;
  const rejections = () => decisions.filter((kind) => kind === "position_rejected").length;
  return { ...fixture, controller, survival, calls, decisions, stop, approach, bound, records, cobblestone, rejections };
}

for (const ticksPerSecond of [20, 10]) test(`after a protected wait ended without damage the fight builds no second cover for that blaze and reaches an outcome at ${ticksPerSecond} tps`, async () => {
  const run = rejectedRefugeEngagement({ ticksPerSecond });
  const result = await run.controller.engage(run.target.id, run.stop.signal, "pursue");
  assert.equal(result.kind, "died", JSON.stringify(result));
  assert.equal(run.rejections(), 1, "the wait ended once: the next refuge gets no wait of its own");
  assert.deepEqual(run.calls, ["approach"], "the only walk is the approach, never a second refuge");
  assert.equal(run.cobblestone(), 64, "no second cover was built");
  assert.deepEqual(run.records().map((entry) => entry.scope), [`target:${run.target.id}`]);
  assert.ok(run.clock.tick <= run.bound);
});

// A cancel by the model and a reflex taking the body (a `BodyAbort`), both during the approach after the wait's end.
const APPROACH_ABORTS = [
  ["a cancel", (): unknown => "cancelled by the model"],
  ["a reflex taking the body", (): unknown => new BodyAbort({ kind: "preempted", by: "hunger_reflex" }, "Preempted by hunger_reflex.")],
] as const;
for (const [name, reason] of APPROACH_ABORTS) for (const ticksPerSecond of [20, 10])
  test(`${name} during the approach after the wait's end keeps the answer and leaves nothing running at ${ticksPerSecond} tps`, async () => {
    const run = rejectedRefugeEngagement({ ticksPerSecond });
    const outer = new AbortController();
    run.approach.enter = () => outer.abort(reason());
    const added = listenersAddedSince(run.bot);
    const packetsAdded = listenersAddedSince(run.bot._client);
    const result = await run.controller.engage(run.target.id, outer.signal, "pursue");
    assert.equal(result.kind, "cancelled", JSON.stringify(result));
    assert.equal(run.records().length, 1, "the answer outlives the aborted engagement");
    const decided = run.decisions.length;
    const walks = run.calls.length;
    await fightClock.advance(2 * run.bound * 50);
    assert.equal(run.decisions.length, decided, "the clock past the old deadlines fires nothing");
    assert.equal(run.calls.length, walks);
    assert.equal(run.controller.activeEngagement(), null);
    assert.equal(run.cobblestone(), 64);
    for (const event of ["physicsTick", "entityHurt", "entityDead", "entityGone", "entitySwingArm", "death", "health"] as const) assert.equal(added(event), 0, event);
    for (const event of ["damage_event", "entity_status", "explosion"]) assert.equal(packetsAdded(event), 0, event);
  });

test("a stopped server ends a protected wait and the fight reaches its bounded outcome with the world age still", async () => {
  const run = rejectedRefugeEngagement();
  run.server.stop();
  const age = run.bot.time.age;
  // The quarry clock counts world ticks: it never runs here, so the wall backstop (`serverPacedWallMs`) ends the fight.
  const result = await fightClock.settle(
    run.controller.engage(run.target.id, run.stop.signal, "pursue"),
    2 * serverPacedWallMs(run.controller.policy.combat.quarry_wait_ticks),
  );
  assert.equal(result.kind, "unreachable", JSON.stringify(result));
  assert.equal(run.bot.time.age, age, "the stopped server never moved the world age");
  assert.equal(run.rejections(), 1, "the window counts client ticks: the stopped server does not hold it open");
  assert.equal(run.stop.signal.aborted, false, "the bound is the engagement's own, not the test's tick cap");
  assert.equal(run.cobblestone(), 64);
});

test("a blaze out of reach after the wait's end ends the fight within its bounds with no second cover", async () => {
  const run = rejectedRefugeEngagement({ approachStops: true });
  const result = await run.controller.engage(run.target.id, run.stop.signal, "pursue");
  assert.equal(result.kind, "unreachable", JSON.stringify(result));
  assert.ok(run.clock.tick <= run.bound, `the fight ended at tick ${run.clock.tick}`);
  assert.equal(run.rejections(), 1);
  assert.deepEqual(run.calls, ["approach"], "one walk, no second refuge");
  assert.equal(run.cobblestone(), 64);
});

for (const interruption of [
  "volley",
  "hurt",
  "cancel",
  "close target",
  "death during recovery",
  "held charge",
  "charge requires sight",
  "closing shooter",
  "cover knockback",
  "establish knockback",
  "known charge without shield",
] as const) {
  test(`existing cover attacks, returns and holds within one engagement on ${interruption}`, async () => {
    const fixture = combatFixture(
      interruption === "establish knockback"
        ? ["bow", "arrow", "cobblestone"]
        : interruption === "closing shooter"
          ? ["iron_sword", "bow", "arrow", "shield"]
          : interruption === "charge requires sight"
            ? ["bow", "arrow", "shield"]
            : ["bow", "arrow"],
    );
    const { bot, target, script } = fixture;
    // Cover needs building blocks: the building step prices the placements against what is carried.
    if (interruption === "establish knockback") setCarriedCount(fixture.inventory, bot.registry, bot.registry.itemsByName.cobblestone!.id, 64);
    bot.entity.position.set(0.5, 64, 0.5);
    target.name = "blaze";
    target.kind = "Hostile mobs";
    target.position.set(0.5, 64, interruption === "close target" ? -4.5 : -8);
    target.metadata = [];
    const world = new MemoryWorld();
    for (let x = -12; x <= 12; x++)
      for (let z = -12; z <= 12; z++)
        for (let y = 63; y <= 72; y++) world.load({ x, y, z }, { stateId: y === 63 ? 1 : 0 });
    const threat = positionThreat(bot, target);
    const plan = findCombatPosition(world, bot.entity.position.floored(), [threat], threat, 64)!;
    assert.ok(plan);
    if (interruption !== "establish knockback") for (const cell of plan.placements) world.load(cell, { stateId: 1 });
    Object.defineProperty(bot, "world", { value: positionWorld(world) });
    const destinations: Vec3[] = [];
    let protectedArrivals = 0;
    const knocksDuringPosition = interruption === "cover knockback" || interruption === "establish knockback";
    let pendingImpulse = false;
    let navigationReleased = false;
    let landingRecovered = false;
    using recovery = new FootingRecovery(bot, world);
    if (knocksDuringPosition) {
      Object.defineProperty(recovery, "needed", { get: () => pendingImpulse });
      recovery.recover = async () => {
        assert.equal(navigationReleased, true, "release the route before giving landing recovery the controls");
        landingRecovered = true;
        pendingImpulse = false;
        bot.entity.onGround = true;
        fixture.combat.kill(target.id);
        return "landed";
      };
    }
    const navigation: NavigationRuntime = {
      ...navigationFixture(),
      world,
      releaseForTakeover: () => {
        navigationReleased = true;
      },
      navigate: async (options) => {
        if (knocksDuringPosition && !landingRecovered) {
          pendingImpulse = true;
          bot.entity.onGround = false;
          bot.emit("physicsTick");
          assert.equal(options.signal?.aborted, true, "cover execution must yield to the observed unsafe impulse");
          throw options.signal!.reason;
        }
        const goal = options.goal.resolve(observation());
        assert.equal(goal.kind, "active");
        if (goal.kind !== "active") throw new Error("invalid test goal");
        const destination = [plan.protected, plan.corner, plan.fighting].find((feet) =>
          goal.isSatisfied({ feet, remainingScaffolds: 0, overlayId: "0" }, goalTestWorld),
        );
        assert.ok(destination, "cover must never pursue beyond its three supported cells");
        bot.entity.position = destination.offset(0.5, 0, 0.5);
        if (interruption === "closing shooter" && destination.equals(plan.fighting)) {
          // A native route ends slightly off the plan's exact centre. The
          // approaching shooter is now a reachable sword target from here.
          bot.entity.position.x += 0.03;
          target.position = bot.entity.position.offset(0, 0, -1.5);
        }
        destinations.push(destination);
        if (destination.equals(plan.protected)) protectedArrivals++;
        if (interruption === "charge requires sight" && protectedArrivals >= 20)
          signal.abort("Repeated peeks never let the visible charge advance");
        bot.emit("physicsTick");
        if (destination.equals(plan.protected) && interruption !== "hurt" && interruption !== "death during recovery")
          script.onWait?.(1);
        return { status: "completed", elapsedMs: 1 };
      },
    };
    const controller = createCombatController(bot, navigation, undefined, recovery);
    const signal = new AbortController();
    const flag = bot.registry.entitiesByName.blaze!.metadataKeys!.indexOf("flags");
    if (interruption === "known charge without shield") Reflect.set(target.metadata, flag, 0);
    let interrupted = false;
    let returned = false;
    let visibleChargeTicks = 0;
    const blaze = new ScriptedBlaze();
    script.onWait = () => {
      const atFight = bot.entity.position.distanceTo(plan.fighting.offset(0.5, 0, 0.5)) < 0.1;
      if (interruption === "closing shooter" || knocksDuringPosition) return;
      if (interruption === "charge requires sight" || interruption === "known charge without shield") {
        // A hidden shooter's charged flag does not clear just because we wait
        // in the refuge. The firing position must hold the visible windup.
        blaze.tick(atFight);
        Reflect.set(target.metadata, flag, blaze.charging ? 1 : 0);
        if (atFight) visibleChargeTicks++;
        return;
      }
      if (!interrupted && atFight) {
        interrupted = true;
        if (interruption === "hurt" || interruption === "death during recovery") fixture.combat.setHealth(11);
        else Reflect.set(target.metadata, flag, 1);
      } else if (interrupted && bot.entity.position.distanceTo(plan.protected.offset(0.5, 0, 0.5)) < 0.1) {
        returned = true;
        assert.equal(controller.canRecover(), true);
        if (interruption === "cancel") signal.abort();
        else if (interruption === "death during recovery") fixture.combat.kill(target.id);
        else if (interruption === "held charge" && protectedArrivals < 2) return;
        else {
          fixture.combat.setHealth(20);
          Reflect.set(target.metadata, flag, 0);
        }
      }
    };
    script.onShot = () => {
      assert.notEqual(interruption, "closing shooter", "actual melee contact must select the shielded sword");
      if (interruption === "known charge without shield") {
        assert.equal(blaze.charging, true);
        assert.equal(blaze.shots, 0, "finish one shot during the observed first charge instead of abandoning it");
      }
      fixture.combat.kill(target.id);
    };
    if (interruption === "closing shooter") script.onAttack = () => fixture.combat.kill(target.id);
    const result = await controller.engage(target.id, signal.signal, "pursue");
    assert.equal(result.kind, interruption === "cancel" ? "cancelled" : "died", JSON.stringify(result));
    if (interruption === "charge requires sight") {
      assert.ok(visibleChargeTicks >= 60, "hold the shield through the visible windup before shooting");
      assert.ok(protectedArrivals < 20);
    } else if (interruption === "closing shooter") {
      assert.deepEqual(result.stylesUsed, ["shielded_melee"]);
      assert.equal(result.attacks, 1);
    } else if (interruption === "known charge without shield") {
      assert.equal(result.attacks, 1);
    } else if (knocksDuringPosition) {
      assert.equal(landingRecovered, true);
      assert.equal(result.attacks, 0);
    } else assert.equal(returned, true);
    if (interruption === "held charge")
      assert.ok(protectedArrivals >= 2, "peek again to advance a charge held behind cover");
    if (
      interruption !== "charge requires sight" &&
      interruption !== "closing shooter" &&
      interruption !== "known charge without shield" &&
      !knocksDuringPosition
    )
      assert.ok(destinations.some((cell) => cell.equals(plan.protected)));
    assert.equal(controller.canRecover(), false, "the released engagement no longer promises a return");
    recovery[Symbol.dispose]();
    disposeCombatTestResources();
    assert.equal(bot.listenerCount("physicsTick"), 0);
  });
}

test("an excavating approach stops when its target reaches an unsafe ledge", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 14 });
  fixture.bot.entity.position.set(6.5, 64, 0.5);
  let stoppedForContact = false;
  const navigation: NavigationRuntime = {
    ...navigationFixture(),
    navigate: async (options) => {
      // The route was allowed to dig while the target was far away. It walks
      // into reach with void behind us before the planned stance is reached.
      fixture.target.position.set(5.5, 64, 0.5);
      fixture.bot.emit("physicsTick");
      stoppedForContact = options.stopSignal?.aborted === true;
      fixture.combat.kill(fixture.target.id);
      return { status: "stopped", reason: "test contact", elapsedMs: 1 };
    },
  };
  await createCombatController(fixture.bot, navigation).engage(7, new AbortController().signal, "pursue");
  assert.equal(stoppedForContact, true, "stop excavation before choosing an existing defensive stance");
});

test("after a failed footing recovery the fight goes on or settles within its limits", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  let pendingImpulse = true;
  let recoveries = 0;
  using recovery = new FootingRecovery(fixture.bot, new MemoryWorld());
  Object.defineProperty(recovery, "needed", { get: () => pendingImpulse });
  // The recovery's own 30 s bound answers `failed` and its state leaves `pending`, as the real one does.
  recovery.recover = async () => {
    recoveries++;
    pendingImpulse = false;
    return "failed";
  };
  const result = await createCombatController(fixture.bot, navigationFixture(), undefined, recovery).engage(
    fixture.target.id,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(recoveries, 1, "one failed recovery, not a loop of them");
  assert.equal(result.kind, "failed");
  assert.match("observation" in result ? String(result.observation) : "", /Footing recovery could not establish a safe landing/);
});

test("a carried bow cannot satisfy a route that is finding a safe melee stance", async () => {
  const fixture = blazePreflightFixture(["iron_sword", "bow", "arrow", "cobblestone"]);
  fixture.bot.inventory.items().find((item) => item.name === "cobblestone")!.count = 64;
  fixture.target.position.set(2.5, 64, 0.5);
  fixture.target.metadata = [];
  for (let x = -3; x < 0; x++) fixture.world.load({ x, y: 63, z: 0 }, { stateId: 0 });
  let routes = 0;
  const result = await createCombatController(fixture.bot, {
    ...fixture.navigation,
    navigate: async ({ goal }) => {
      routes++;
      const resolved = goal.resolve(observation(0.5, 64, 0.5));
      assert.equal(resolved.kind, "active");
      if (resolved.kind !== "active") throw new Error("Expected a melee stance goal.");
      assert.equal(
        resolved.isSatisfied({ feet: { x: 0, y: 64, z: 0 }, remainingScaffolds: 0, overlayId: "0" }, fixture.world),
        false,
      );
      return { status: "stopped", reason: "no supported melee stance", elapsedMs: 1 };
    },
  }).engage(7, new AbortController().signal, "pursue");
  assert.equal(result.kind, "unreachable");
  assert.equal(result.kind === "unreachable" ? result.premise : undefined, "no_melee_stance");
  assert.equal(result.attacks, 0);
  assert.equal(routes, 1);
});

test("a shielded defender retains facing instead of routing away from contact on a ledge", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  using perception = new CombatPerception(fixture.bot, new FoeMarks());
  fixture.combat.hurtBot(1, 7);
  fixture.bot.entity.position.set(6.5, 64, 0.5);
  fixture.target.position.set(5.5, 64, 0.5);
  let routes = 0;
  const navigation: NavigationRuntime = {
    ...navigationFixture(),
    navigate: async () => {
      routes++;
      return { status: "stopped", reason: "no reachable supported stance", elapsedMs: 1 };
    },
  };
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const result = await createCombatController(fixture.bot, navigation, perception).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(result.kind, "died");
  assert.equal(result.attacks, 1);
  assert.equal(routes, 0, "contact must not hand shield facing to a safer-stance route");
});

test("holding a ledge defends against a contact attacker without searching away from that position", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.bot.entity.position.set(6.5, 64, 0.5);
  fixture.target.position.set(5.5, 64, 0.5);
  let routes = 0;
  const navigation: NavigationRuntime = {
    ...navigationFixture(),
    navigate: async () => {
      routes++;
      return { status: "stopped", reason: "no reachable supported stance", elapsedMs: 1 };
    },
  };
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const result = await createCombatController(fixture.bot, navigation).engage(7, new AbortController().signal, "hold");
  assert.equal(result.kind, "died");
  assert.equal(result.attacks, 1);
  assert.equal(routes, 0, "holding must not abandon the caller's fighting position");
});

test("holding uses a bow for a target outside sword reach even inside the pursuit bow cutoff", async () => {
  const fixture = combatFixture(["iron_sword", "bow", "arrow", "shield"], { targetDistance: 5 });
  fixture.target.name = "blaze";
  fixture.target.metadata = [];
  const cancelled = new AbortController();
  fixture.script.onWait = () => {
    if (fixture.clock.tick > 100) cancelled.abort("test observed a stationary weapon-selection stall");
  };
  fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
  const result = await createCombatController(fixture.bot, navigationFixture()).engage(7, cancelled.signal, "hold");
  assert.equal(result.kind, "died");
  assert.deepEqual(result.stylesUsed, ["bow"]);
});

test("a close ranged attacker with a clear shot is answered by the bow instead of an unreachable melee approach", async () => {
  const fixture = combatFixture(["iron_sword", "bow", "arrow", "shield"], { targetDistance: 5 });
  fixture.target.name = "blaze";
  fixture.target.metadata = [];
  fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
  const result = await createCombatController(fixture.bot, {
    ...navigationFixture(),
    navigate: async () => {
      throw new Error("a usable clear shot must not start a melee route");
    },
  }).engage(7, new AbortController().signal, "pursue");
  assert.equal(result.kind, "died");
  assert.deepEqual(result.stylesUsed, ["bow"]);
});

test("an obstructed shooter approach can finish at a bow opening outside melee reach", async () => {
  const fixture = combatFixture(["iron_sword", "bow", "arrow", "shield"], { targetDistance: 5 });
  fixture.target.name = "blaze";
  fixture.target.metadata = [];
  const opening = new Vec3(-2, 64, 2);
  // A screen of stone between the bot and the shooter, with the opening round its end.
  fillCells(fixture.world, "stone", 64, 66, (cell) => cell.x === 1 && cell.z <= 0 && cell.z >= -1);
  fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
  let approaches = 0;
  const navigation = navigationFixture();
  const result = await createCombatController(fixture.bot, {
    ...navigation,
    navigate: async ({ goal }) => {
      approaches++;
      const resolved = goal.resolve(observation());
      assert.equal(resolved.kind, "active");
      if (resolved.kind !== "active") throw new Error("Expected a live attack goal.");
      assert.ok(resolved.isSatisfied({ feet: opening, remainingScaffolds: 0, overlayId: "0" }, navigation.world));
      fixture.bot.entity.position = opening.offset(0.5, 0, 0.5);
      return { status: "completed", elapsedMs: 1 };
    },
  }).engage(7, new AbortController().signal, "pursue");
  assert.equal(result.kind, "died");
  assert.equal(approaches, 1);
  assert.ok(result.stylesUsed.includes("bow"));
});

test("the shield faces the nearer incoming fireball instead of the first spawned one", () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.bot.entity.position.set(0, 64, 0);
  fixture.entities.spawn({
    id: 8,
    name: "small_fireball",
    position: new Vec3(20, 65, 0),
    velocity: new Vec3(-0.5, 0, 0),
  });
  const near = fixture.entities.spawn({
    id: 9,
    name: "small_fireball",
    position: new Vec3(-4, 65, 0),
    velocity: new Vec3(0.5, 0, 0),
  });
  assert.ok(shieldFacing(fixture.bot, fixture.target, new Set()).x < 0);
  near.velocity.set(0.04, 0, 0);
  assert.ok(shieldFacing(fixture.bot, fixture.target, new Set()).x > 0, "the farther but faster shot arrives first");
  near.velocity.set(-0.5, 0, 0);
  assert.ok(shieldFacing(fixture.bot, fixture.target, new Set()).x > 0, "ignore an outgoing shot");
});

test("a newly spawned closer fireball does not turn the shield away from the faster arriving shot", () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.bot.entity.position.set(-38.51882905638842, 84, 349.4525623707544);
  // EyesBot's last crossfire before the native hit at 1788827792555.
  // Packet positions lag: the older shot was already travelling much faster.
  const fast = fixture.entities.spawn({
    id: 267,
    name: "small_fireball",
    position: new Vec3(-39.24482423067093, 84.46190628434644, 364.6435395723108),
    velocity: new Vec3(0.0085, 0.044125, -0.821),
  });
  const fresh = fixture.entities.spawn({
    id: 269,
    name: "small_fireball",
    position: new Vec3(-29.8190077044475, 87.43404808815258, 346.838228020483),
    velocity: new Vec3(-0.09325, -0.021, 0.029),
  });
  assert.equal(incomingShieldProjectiles(fixture.bot)[0], fast);
  const heading = shieldFacing(fixture.bot, fixture.target, new Set()).minus(fixture.bot.entity.position);
  heading.y = 0;
  heading.normalize();
  for (const shot of [fast, fresh]) {
    const toward = shot.position.minus(fixture.bot.entity.position);
    toward.y = 0;
    assert.ok(
      heading.dot(toward.normalize()) >= Math.cos((70 * Math.PI) / 180),
      "both observed bearings fit one guard",
    );
  }
});

test("a retreat warning includes a crossing shot before it intersects the stationary body", () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.bot.entity.position.set(0, 64, 0);
  const shot = fixture.entities.spawn({
    id: 8,
    name: "small_fireball",
    position: new Vec3(-2.313, 65.6144, 8.0195),
    velocity: new Vec3(0.5174, -0.0818, -1.1401),
  });
  assert.equal(incomingShieldProjectiles(fixture.bot)[0], undefined, "the observed ray currently misses the body");
  assert.equal(incomingShieldProjectiles(fixture.bot, 2)[0], shot, "movement needs time to stop and ready the shield");
  shot.velocity = shot.velocity.scaled(-1);
  assert.equal(incomingShieldProjectiles(fixture.bot, 2)[0], undefined, "outgoing shots do not retain the guard");
});

test("a movement warning never turns the shield away from a real incoming hit", () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.bot.entity.position.set(0, 64, 0);
  fixture.entities.spawn({
    id: 8,
    name: "small_fireball",
    position: new Vec3(0, 65, 8),
    velocity: new Vec3(0, 0, -0.2),
  });
  fixture.entities.spawn({
    id: 9,
    name: "small_fireball",
    position: new Vec3(-1.3, 65, -2.5),
    velocity: new Vec3(0.5, 0, 0),
  });
  const aim = projectileShieldFacing(fixture.bot, 2)!;
  const heading = aim.minus(fixture.bot.entity.position);
  heading.y = 0;
  assert.ok(heading.normalize().z >= Math.cos((70 * Math.PI) / 180));
});

test("a settled retreat guards an incoming blaze projectile and releases the shield before moving again", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.bot.entity.position.set(0.5, 64, 0.5);
  await fixture.bot.equip(
    fixture.bot.inventory.items().find((item) => item.name === "shield")!,
    "off-hand",
  );
  fixture.entities.spawn({ id: 8, name: "small_fireball", width: 0.3125, position: new Vec3(4, 64.9, 0.5), velocity: new Vec3(-0.5, 0, 0) });
  fixture.script.onWait = () => {
    if (fixture.clock.tick < 8) assert.equal(fixture.bot.usingHeldItem, true);
    if (fixture.clock.tick === 8) fixture.entities.remove(8);
  };
  await guardRetreatProjectiles(
    fixture.bot,
    navigationFixture(),
    new AbortController().signal,
    monotonicNow() + 15_000,
    DEFAULT_COMBAT_POLICY,
  );
  assert.ok(fixture.clock.tick >= 8, "wait for the observed projectile to clear");
  assert.equal(fixture.bot.usingHeldItem, false, "do not carry shield slowdown into the next escape route");
});

for (const loss of ["health", "shield", "blast clearance"] as const) {
  test(`a stationary retreat guard yields when it loses ${loss}`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"]);
    fixture.bot.entity.position.set(0.5, 64, 0.5);
    fixture.combat.setHealth(11);
    await fixture.bot.equip(
      fixture.bot.inventory.items().find((item) => item.name === "shield")!,
      "off-hand",
    );
    fixture.entities.spawn({ id: 8, name: "small_fireball", position: new Vec3(4, 64.9, 0.5), velocity: new Vec3(-0.5, 0, 0) });
    fixture.script.onWait = () => {
      if (fixture.clock.tick === 8) {
        if (loss === "health") fixture.combat.setHealth(7);
        else if (loss === "shield") fixture.inventory.updateSlot(45, null as never); // the server empties the off hand
      }
      if (fixture.clock.tick === 100) fixture.entities.remove(8);
    };
    const result = await guardRetreatProjectiles(
      fixture.bot,
      navigationFixture(),
      new AbortController().signal,
      monotonicNow() + 15_000,
      DEFAULT_COMBAT_POLICY,
      () => loss === "blast clearance" && fixture.clock.tick >= 3,
    );
    assert.ok(fixture.clock.tick < 12, "return control to the reflex policy instead of waiting through further hits");
    assert.equal(result?.kind, loss === "blast clearance" ? "finished" : "stopped");
    if (loss === "blast clearance") assert.ok(fixture.clock.tick <= 4, "blast danger interrupts even the initial shield readiness wait");
    assert.equal(fixture.bot.usingHeldItem, false);
  });
}

test("a blaze fireball still in flight keeps the bow shielded after the charge flag cleared", async () => {
  const fixture = combatFixture(["bow", "arrow", "shield"], { targetDistance: 26 });
  fixture.target.name = "blaze";
  fixture.target.metadata = [];
  fixture.entities.spawn({ id: 8, name: "small_fireball", width: 0.3125, position: new Vec3(20, 65, 0), velocity: new Vec3(-0.5, 0, 0) });
  fixture.script.onWait = () => {
    if (fixture.clock.tick === 30) fixture.entities.remove(8);
  };
  fixture.script.onShot = () => {
    assert.ok(fixture.clock.tick >= 50, "wait for the projectile to clear, then draw the bow");
    fixture.combat.kill(fixture.target.id);
  };
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "hold",
  );
  assert.equal(outcome.kind, "died");
  assert.ok(outcome.projectileGuards > 0);
});

// The caller's goal (`satisfied`) ends a pursuit at its next decision, between fights and inside one (plan 2026-11-18-scenario-reds-part3-a3 T18g).
for (const ticksPerSecond of [20, 10]) {
  test(`a pursuit whose caller goal is met as its health falls ends goal_met, not a recovery, recorded once (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"], { ticksPerSecond });
    fixture.target.kind = "Hostile mobs";
    let satisfied = false;
    let metAtAge = 0;
    // The goal is met and the policy's health bar fails in the same wait. The fight's own boundary read ends it first
    // (the engagement turn between fights is the subject of engagement.test.ts); old code: `capability_blocked` (no recovery).
    fixture.script.onWait = () => {
      if (satisfied) return;
      satisfied = true;
      metAtAge = fixture.bot.time.age;
      fixture.combat.setHealth(7);
    };
    fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
    const controller = createCombatController(fixture.bot, navigationFixture());
    await forbidRecovery(controller);
    const decisions: CombatDecision[] = [];
    controller.onDecision((event) => decisions.push(event));
    const outcome = await controller.engage(7, new AbortController().signal, "pursue", { satisfied: () => satisfied });
    assert.equal(outcome.kind, "goal_met", `the old code answered ${outcome.kind}`);
    assert.equal(satisfied, true, "the goal turned true while the target lived");
    const stoppedAge = fixture.bot.time.age;
    assert.ok(stoppedAge - metAtAge <= 60, `stopped ${stoppedAge - metAtAge} world ticks after the goal was met (${ticksPerSecond} tps)`);
    const recorded = decisions.filter(
      (event) => event.kind === "response" && (event.evidence as { response?: string }).response === "caller_satisfied",
    );
    assert.equal(recorded.length, 1, "caller_satisfied recorded once");
    assert.equal(controller.activeEngagement(), null);
    assert.equal(fixture.bot.listenerCount("health"), 0);
  });

  test(`a fight guarding fireballs stops at its next tactic turn once the caller goal is met, never inside the guard (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["bow", "arrow", "shield"], { targetDistance: 26, ticksPerSecond });
    fixture.target.name = "blaze";
    fixture.target.metadata = [];
    fixture.entities.spawn({ id: 8, name: "small_fireball", width: 0.3125, position: new Vec3(20, 65, 0), velocity: new Vec3(-0.5, 0, 0) });
    let satisfied = false;
    let metTick = 0;
    let metAge = 0;
    let removedAge = 0;
    fixture.script.onWait = () => {
      if (fixture.clock.tick === 12) {
        satisfied = true;
        metTick = fixture.clock.tick;
        metAge = fixture.bot.time.age;
      }
      if (fixture.clock.tick === 30) {
        fixture.entities.remove(8);
        removedAge = fixture.bot.time.age;
      }
    };
    fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
    const controller = createCombatController(fixture.bot, navigationFixture());
    const decisions: CombatDecision[] = [];
    controller.onDecision((event) => decisions.push(event));
    const outcome = await controller.engage(7, new AbortController().signal, "hold", { satisfied: () => satisfied });
    assert.equal(outcome.kind, "goal_met", `the old code answered ${outcome.kind} after ${fixture.shotTicks.length} shot(s)`);
    assert.equal(fixture.shotTicks.length, 0, "no volley is fired once the goal is met");
    assert.ok(fixture.clock.tick >= 30, `the running guard (fireball in flight to tick 30) was not cut: stopped at tick ${fixture.clock.tick}, met at ${metTick}`);
    // World age (the fake moves it in jumps of 20): the goal met at 24000, the guard ended at 24020 (20 tps) or 24000 (10 tps),
    // the stop at 24040 or 24020: one jump after the guard, and never before it.
    const stoppedAge = fixture.bot.time.age;
    assert.ok(stoppedAge >= removedAge, `stopped at world age ${stoppedAge}, before the guard ended at ${removedAge}`);
    assert.ok(stoppedAge - removedAge <= 20, `stopped ${stoppedAge - removedAge} world ticks after the guard ended (met at ${metAge}, ${ticksPerSecond} tps)`);
    assert.equal(fixture.bot.usingHeldItem, false, "shield lowered");
    assert.equal(fixture.activeControls.size, 0, "controls released");
    assert.equal(controller.activeEngagement(), null);
    const recorded = decisions.filter(
      (event) => event.kind === "response" && (event.evidence as { response?: string }).response === "caller_satisfied",
    );
    assert.equal(recorded.length, 1, "caller_satisfied recorded once");
  });
}

test("a shielded melee defender strikes a close blaze whose charging flag remains set", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 2.3 });
  fixture.target.name = "blaze";
  const flags = fixture.bot.registry.entitiesByName.blaze!.metadataKeys!.indexOf("flags");
  fixture.target.metadata = [];
  Reflect.set(fixture.target.metadata, flags, 1);
  fixture.script.onAttack = () => {
    assert.equal(fixture.bot.usingHeldItem, true, "keep the shield up during the melee swing");
    fixture.combat.kill(fixture.target.id);
  };
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "hold",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 1);
});

test("a crouching bow draw traces from the observed eye height", async () => {
  const fixture = combatFixture(["bow", "arrow"], { targetDistance: 10 });
  Reflect.set(fixture.bot.entity, "eyeHeight", 1.27);
  const origins: number[] = [];
  const raycast = fixture.bot.world.raycast;
  fixture.bot.world.raycast = (from, direction, range, matcher) => {
    origins.push(from.y);
    return raycast(from, direction, range, matcher);
  };
  fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
  await createCombatController(fixture.bot, navigationFixture()).engage(7, new AbortController().signal, "hold");
  assert.ok(origins.length > 0);
  // Exposure rays start at the crouched eye (65.27); the arrow's own trace 0.1 below it. None at the standing eye.
  assert.ok(origins.some((y) => Math.abs(y - 65.17) < 1e-6), "arrow origin is 0.1 below the crouched eye");
  assert.ok(origins.every((y) => y < 65.3), "no ray starts at the standing eye height");
});

/** Flat ground at y 63 with open cells above it up to `openUpTo` (a body hovering higher needs the cells under it observed). */
function navigationFixture(openUpTo = 65): NavigationRuntime {
  const world = new MemoryWorld();
  for (let x = -6; x <= 6; x++)
    for (let z = -6; z <= 6; z++) {
      world.load({ x, y: 63, z }, { stateId: 1 });
      for (let y = 64; y <= openUpTo; y++) world.load({ x, y, z }, { stateId: 0 });
    }
  return {
    world,
    active: false,
    cancel: () => undefined,
    onEvent: () => () => undefined,
    navigate: async () => {
      throw new Error("This combat fixture did not expect navigation.");
    },
  } as unknown as NavigationRuntime;
}

test("defensive melee raises the shield in warning range and lets the mob close without navigating", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 4 });
  fixture.script.onWait = () => {
    if (fixture.clock.tick === 8) fixture.target.position.x = 2;
  };
  fixture.script.onAttack = () => {
    assert.ok(fixture.clock.tick >= 8);
    fixture.combat.kill(fixture.target.id);
  };
  const result = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "hold",
  );
  assert.equal(result.kind, "died");
  assert.ok(fixture.timeline.includes("shield-up"));
  assert.deepEqual(fixture.controls, []);
});

test("a hunter waits for a nearby hopping cube to descend instead of climbing toward its airborne feet", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 2, groundY: null });
  fixture.target.name = "magma_cube";
  fixture.target.height = fixture.target.width = 0.52;
  const metadata: unknown[] = [];
  metadata[fixture.bot.registry.entitiesByName.magma_cube!.metadataKeys!.indexOf("size")] = 4;
  fixture.target.metadata = metadata as Entity["metadata"];
  fixture.target.position.y = 70;
  fixture.script.onWait = () => {
    if (fixture.clock.tick >= 20) fixture.target.position.y = 64;
  };
  fixture.script.onAttack = () => {
    assert.ok(fixture.clock.tick >= 20, "only the descended body is in attack reach");
    fixture.combat.kill(fixture.target.id);
  };
  const result = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(result.kind, "died");
  assert.equal(result.attacks, 1);
  assert.deepEqual(fixture.controls, []);
});

/** The route answer measured for a blaze above reach and a bot that may not scaffold (analysis 2026-11-22 section 2, `navigate.ts` stopped shape). */
const BLAZE_APPROACH_STOPPED = {
  status: "stopped",
  reason: "search radius limit 32 blocks reached after 252 ms compute; no path or usable partial route found; the node nearest the goal is within 5 blocks of where the bot stands",
  elapsedMs: 0,
} as const;

/**
 * A blaze hovering over open cells, its underside 3.38 above the bot's eye (feet 64, blaze feet 69), one block off, for a
 * bot with no bow. Every route answer is the measured "no route" one, and each call is counted.
 */
function hoveringBlazeFixture(items: readonly string[] = ["iron_sword", "shield"], options: { ticksPerSecond?: number; gap?: number } = {}) {
  const fixture = combatFixture(items, { targetDistance: options.gap ?? 1, groundY: null, ticksPerSecond: options.ticksPerSecond });
  fixture.target.name = "blaze";
  fixture.target.width = 0.6;
  fixture.target.height = 1.8;
  fixture.target.metadata = [];
  fixture.target.position.y = 69;
  const routes = { asked: 0 };
  const navigation = {
    ...navigationFixture(72),
    navigate: async () => {
      routes.asked++;
      return BLAZE_APPROACH_STOPPED;
    },
  } as unknown as NavigationRuntime;
  return { fixture, navigation, routes };
}

for (const rate of [20, 10]) test(`a hunter with no bow waits under a hovering blaze instead of ending the fight at ${rate} tps`, async () => {
  const { fixture, navigation, routes } = hoveringBlazeFixture(["iron_sword", "shield"], { ticksPerSecond: rate });
  await fixture.warm();
  const started = fixture.server.gameTime;
  let descendedAt: number | null = null;
  fixture.script.onWait = () => {
    if (descendedAt === null && fixture.server.gameTime - started >= 20) {
      descendedAt = fixture.server.gameTime;
      fixture.target.position.y = 64;
    }
  };
  fixture.script.onAttack = () => {
    assert.notEqual(descendedAt, null, "only the descended body is in attack reach");
    fixture.combat.kill(fixture.target.id);
  };
  const outcome = await createCombatController(fixture.bot, navigation).engage(7, new AbortController().signal, "pursue");
  assert.equal(routes.asked, 0, "the hold asks no route while the body hovers above reach (the old code asked once and took the stop)");
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 1);
  assert.ok(fixture.server.gameTime - started >= 20, "the attack came after the descent at world age 20");
  assert.deepEqual(fixture.controls, []);
});

test("a no-bow route toward a blaze hovering 5 blocks off stops when the bot comes under it, and the fight goes on", async () => {
  const { fixture, routes } = hoveringBlazeFixture(["iron_sword", "shield"], { gap: 5 });
  const stopReasons: string[] = [];
  const navigation = {
    ...navigationFixture(72),
    navigate: async (options: { stopSignal?: AbortSignal }) => {
      routes.asked++;
      // The walk ends 2 blocks off the footprint: inside the horizontal gap, above reach.
      fixture.bot.entity.position.x = fixture.target.position.x - 2;
      fixture.bot.emit("physicsTick");
      if (options.stopSignal?.aborted) stopReasons.push(String(options.stopSignal.reason));
      fixture.target.position.y = 64;
      return BLAZE_APPROACH_STOPPED;
    },
  } as unknown as NavigationRuntime;
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const outcome = await createCombatController(fixture.bot, navigation).engage(7, new AbortController().signal, "pursue");
  assert.deepEqual(stopReasons, ["target is descending above melee stance"], "the route is handed back, not left to run on to the end of its search");
  assert.equal(routes.asked, 1);
  assert.equal(outcome.kind, "died", "the fight resumes from the hold and swings once the body is in reach");
});

test("a bow carrier's approach to a hovering blaze with a screened shot is not stopped by the descent rule", async () => {
  const { fixture, routes } = hoveringBlazeFixture(["iron_sword", "bow", "arrow", "shield"]);
  // The shot from the eye to the blaze runs through the column over the bot: screened, so the turn walks to a firing line.
  for (const y of [66, 67, 68]) fixture.world.setCell(new Vec3(0, y, 0), "stone");
  const stopReasons: string[] = [];
  const APPROACHES = 3;
  const navigation = {
    ...navigationFixture(72),
    navigate: async (options: { stopSignal?: AbortSignal }) => {
      routes.asked++;
      fixture.bot.emit("physicsTick");
      if (options.stopSignal?.aborted) stopReasons.push(String(options.stopSignal.reason));
      if (routes.asked >= APPROACHES) fixture.combat.kill(fixture.target.id);
      return BLAZE_APPROACH_STOPPED;
    },
  } as unknown as NavigationRuntime;
  fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
  await createCombatController(fixture.bot, navigation).engage(7, new AbortController().signal, "pursue");
  assert.deepEqual(stopReasons, [], "the descent rule is the melee turn's: a bow carrier's route is never aborted by it");
  assert.ok(routes.asked >= 1, "the turn reached its approach: a pass without an approach proves nothing");
  assert.ok(routes.asked <= APPROACHES, `the approach calls stay bounded (${routes.asked})`);
});

/** The hold's quarry clock, shorter than the default 600 ticks: the two clock-bound exits no longer wait the full clock. Sized 2026-12-06: the clock-expiry fault fails the same cases at 100 and at 600 ticks (this loop runs 10: 2 rates x 5 exits). */
const HOLD_QUARRY_TICKS = 100;

for (const rate of [20, 10]) for (const exit of ["never_returns", "lost", "dead", "abort", "stopped"] as const)
test(`a hold under a hovering blaze with no bow releases on ${exit} and permits the next engagement at ${rate} tps`, async () => {
  const { fixture, navigation, routes } = hoveringBlazeFixture(["iron_sword", "shield"], { ticksPerSecond: rate });
  await fixture.warm();
  const controller = createCombatController(fixture.bot, navigation);
  await controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { quarry_wait_ticks: HOLD_QUARRY_TICKS } }, lifetime: { kind: "session" }, reason: "Shorten the quarry clock of the hold" });
  const added = listenersAddedSince(fixture.bot);
  const packetsAdded = listenersAddedSince(fixture.bot._client);
  const parent = new AbortController();
  const started = fixture.server.gameTime;
  let triggered = false;
  fixture.script.onWait = () => {
    if (triggered || fixture.server.gameTime - started < 20) return;
    triggered = true;
    if (exit === "lost") fixture.entities.remove(7);
    if (exit === "dead") fixture.combat.kill(7);
    if (exit === "abort") parent.abort("parent releases the hold under the blaze");
    if (exit === "stopped") fixture.server.stop();
  };
  let settlements = 0;
  const outcome = await controller.engage(7, parent.signal, "pursue").then(result => { settlements++; return result; });
  assert.equal(outcome.kind, exit === "lost" ? "target_lost" : exit === "dead" ? "died" : exit === "abort" ? "cancelled" : "unreachable");
  assert.equal(routes.asked, 0, "the body never came within reach: no route was asked at any point of the hold");
  if (exit === "never_returns") {
    // World age counts the same at both rates: the quarry clock of the fight, no guard spell in this hold.
    assert.ok(fixture.server.gameTime - started >= HOLD_QUARRY_TICKS);
    assert.ok(fixture.server.gameTime - started <= HOLD_QUARRY_TICKS + 40);
  }
  if (exit === "never_returns" || exit === "stopped") {
    assert.equal(outcome.kind === "unreachable" && outcome.premise, "no_confirmed_damage");
  }
  // A stopped server ends the hold at world age 20 through the wall backstop on the fake clock.
  if (exit === "stopped") assert.equal(fixture.server.gameTime, started + 20);
  fixture.script.onWait = undefined;
  if (exit === "stopped") fixture.server.resume();
  await proveLateFlierRelease(fixture, controller, added, packetsAdded, () => settlements, HOLD_QUARRY_TICKS);
});

for (const rate of [20, 10]) test(`a hold under a hovering blaze pauses its quarry clock while a fireball is guarded at ${rate} tps`, async () => {
  const { fixture, navigation } = hoveringBlazeFixture(["iron_sword", "shield"], { ticksPerSecond: rate });
  await fixture.warm();
  const started = fixture.server.gameTime;
  const controller = createCombatController(fixture.bot, navigation);
  // The fight's phases with the world age they began at: the guard ticks are counted from them, as the clock pauses on the same phase.
  const phases: { phase: string; age: number }[] = [];
  controller.onDecision((event) => { if (event.kind === "phase") phases.push({ phase: event.phase, age: fixture.server.gameTime - started }); });
  // A blaze fires 3 fireballs 6 ticks apart (`ScriptedBlaze`); four such volleys, 100 ticks apart, so the guard time passes the clock's 40-tick slack.
  const SHOTS = [100, 106, 112, 200, 206, 212, 300, 306, 312, 400, 406, 412];
  let fired = 0;
  fixture.script.onWait = () => {
    // The shared fake's measured fireball (`fake-bot-combat-rules.ts` `deflect-fireball`: it flies, then hits for `amount`).
    while (fired < SHOTS.length && fixture.server.gameTime - started >= SHOTS[fired]!) {
      fired++;
      fixture.combat.shootBot("small_fireball", 7, 3.5);
    }
    // The server heals the bot between hits: a wounded bot leaves the fight for recovery, which is not what this case measures.
    if (fixture.bot.health < 20) fixture.combat.setHealth(20);
  };
  const outcome = await controller.engage(7, new AbortController().signal, "pursue");
  const elapsed = fixture.server.gameTime - started;
  const guardTicks = phases.reduce((sum, { phase, age }, index) => (phase === "guard" ? sum + ((phases[index + 1]?.age ?? elapsed) - age) : sum), 0);
  assert.equal(outcome.kind, "unreachable");
  assert.equal(outcome.kind === "unreachable" && outcome.premise, "no_confirmed_damage");
  assert.ok(guardTicks > 0, `the fireball was met with a guard spell (phases ${JSON.stringify(phases)})`);
  // The clock is paused for the guard ticks: it ends the hold 600 non-guard ticks after the start, plus the guard ticks, within the exits case's 40-tick slack.
  assert.ok(elapsed >= DEFAULT_COMBAT_POLICY.quarry_wait_ticks + guardTicks, `ended at world age ${elapsed}, with ${guardTicks} guard ticks charged to the clock`);
  assert.ok(elapsed <= DEFAULT_COMBAT_POLICY.quarry_wait_ticks + guardTicks + 40, `ended at world age ${elapsed}, with ${guardTicks} guard ticks`);
});

test("switching back from a navigation tool restores sword attack strength before swinging", async () => {
  const fixture = combatFixture(["iron_sword", "iron_pickaxe", "shield"], { targetDistance: 8 });
  let changedAt = 0;
  const navigation = {
    ...navigationFixture(),
    navigate: async () => {
      await fixture.bot.waitForTicks(20);
      await fixture.bot.equip(
        fixture.bot.inventory.items().find((item) => item.name === "iron_pickaxe")!,
        "hand",
      );
      fixture.bot.deactivateItem();
      fixture.target.position.x = 2;
      changedAt = fixture.clock.tick;
      return { status: "completed", elapsedMs: 0 } as const;
    },
  };
  fixture.script.onAttack = () => {
    assert.ok(fixture.clock.tick >= changedAt + 13, "time before the weapon switch cannot pay its cooldown");
    assert.equal(fixture.bot.usingHeldItem, true, "navigation's tool use invalidates the previous guard");
    fixture.combat.kill(fixture.target.id);
  };
  const result = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(result.kind, "died");
});

test("a guarded approach that only walked swings without paying shield readiness again", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 8 });
  await fixture.warm();
  armWithBow(fixture.target).drawing(true);
  let returnedAt = 0;
  const navigation = {
    ...navigationFixture(),
    navigate: async () => {
      await fixture.bot.waitForTicks(20);
      fixture.target.position.x = 2;
      returnedAt = fixture.clock.tick;
      return { status: "completed", elapsedMs: 0 } as const;
    },
  };
  fixture.script.onAttack = () => {
    // A retreating skeleton steps out of reach in the five ticks a second
    // readiness wait costs; the guard raised before the route is still up.
    assert.ok(
      fixture.clock.tick <= returnedAt + 2,
      `swing at tick ${fixture.clock.tick} after the route returned at ${returnedAt}`,
    );
    assert.equal(fixture.bot.usingHeldItem, true);
    assert.equal(fixture.timeline.filter((entry) => entry === "shield-up").length, 1, "one raise, before the route");
    fixture.combat.kill(fixture.target.id);
  };
  const result = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(result.kind, "died");
  assert.equal(result.attacks, 1);
});

/** A bow target: holds a bow, and `drawing` drives the server's hand-state flag. */
function armWithBow(target: Entity): { drawing: (active: boolean) => void } {
  const metadata: unknown[] = [];
  metadata[8] = 0;
  target.metadata = metadata as Entity["metadata"];
  Object.defineProperty(target, "heldItem", { value: { name: "bow", type: 1 } });
  return { drawing: (active) => (metadata[8] = active ? 0x01 : 0) };
}

/** What the controller did with the bot's hands, controls and eyes, in order. */
interface CombatLog {
  readonly attackTicks: number[];
  readonly shotTicks: number[];
  readonly equipped: string[];
  readonly unequipped: string[];
  readonly itemUse: boolean[];
  readonly timeline: string[];
  /** Every movement control the controller switched on; combat is expected to switch on none. */
  readonly controls: string[];
  readonly activeControls: Set<string>;
  readonly directAttacks: { count: number };
  readonly controlsCleared: { count: number };
}

type CombatFixture = CombatLog & {
  readonly warm: () => Promise<void>;
  readonly script: CombatScript;
  readonly clock: { tick: number };
  readonly bot: Bot;
  readonly inventory: FakeInventory;
  readonly world: FakeWorld;
  readonly combat: FakeHarness["combat"];
  readonly server: FakeHarness["server"];
  readonly pauseTicks: () => Promise<() => void>;
  readonly entities: FakeHarness["entities"];
  readonly target: Entity;
};

interface CombatFixtureOptions {
  readonly startingHeld?: string;
  readonly targetDistance?: number;
  readonly feet?: Vec3;
  readonly timeOfDay?: number;
  readonly groundY?: number | null;
  readonly ticksPerSecond?: number;
}

/** The hands: each call is logged, then the fake does what the game does with it (a bow shot needs the draw the server counts). */
function recordHands(harness: FakeHarness, log: CombatLog, clock: { tick: number }, script: CombatScript): void {
  const { bot } = harness;
  let using: "idle" | "bow" | "shield" = "idle";
  const equip = bot.equip.bind(bot);
  bot.equip = async (item, destination) => {
    log.equipped.push(`${(item as { name: string }).name}:${destination}`);
    await equip(item, destination);
  };
  const selectSlot = bot.setQuickBarSlot.bind(bot);
  const unequip = bot.unequip.bind(bot);
  bot.unequip = async (destination) => {
    log.unequipped.push(destination ?? "hand");
    await unequip(destination);
  };
  bot.setQuickBarSlot = (slot) => {
    log.timeline.push(`slot:${slot}`);
    selectSlot(slot);
    using = "idle";
  };
  const activateItem = bot.activateItem.bind(bot);
  bot.activateItem = (offHand = false) => {
    log.itemUse.push(offHand);
    log.timeline.push(offHand ? "shield-up" : "item-use");
    using = offHand ? "shield" : "bow";
    activateItem(offHand);
  };
  const deactivateItem = bot.deactivateItem.bind(bot);
  bot.deactivateItem = () => {
    log.itemUse.push(false);
    log.timeline.push("item-down");
    const shot = using === "bow";
    using = "idle";
    deactivateItem();
    if (shot) {
      log.shotTicks.push(clock.tick);
      script.onShot?.();
    }
  };
}

/** The controls, the eyes and the swing: logged, and the controls and the look still do what the game does with them. */
function recordBody(bot: Bot, log: CombatLog, clock: { tick: number }, script: CombatScript): void {
  const setControlState = bot.setControlState.bind(bot);
  // Only a control switched on counts as the controller moving the body: the footing hold of a standing bot writes
  // every movement control off on each tick, as `supported-position.ts` does in the game.
  bot.setControlState = (control, active) => {
    if (active) log.controls.push(control);
    if (active) log.activeControls.add(control);
    else log.activeControls.delete(control);
    setControlState(control, active);
  };
  // Mineflayer's clear sets every control off itself; it is no control the controller chose.
  bot.clearControlStates = () => {
    log.controlsCleared.count += 1;
    log.activeControls.clear();
    for (const control of Object.keys(bot.controlState) as (keyof typeof bot.controlState)[]) setControlState(control, false);
  };
  const lookAt = bot.lookAt.bind(bot);
  bot.lookAt = async (point, force) => {
    log.timeline.push("look");
    await lookAt(point, force);
  };
  const attack = bot.attack.bind(bot);
  bot.attack = (entity) => {
    log.directAttacks.count += 1;
    log.timeline.push("attack");
    log.attackTicks.push(clock.tick);
    attack(entity);
    script.onAttack?.(entity);
  };
}

/**
 * The server's ticks run while anything waits for one, as on a server: 50 ms of the bot's clock each, the test's
 * `onWait` first. A new `physicsTick` listener starts them; the test owns its final cleanup.
 */
function runTicksOnListen(harness: FakeHarness, clock: { tick: number }, script: CombatScript): () => Promise<() => void> {
  const { bot } = harness;
  let pumping = false;
  let stopped = false;
  let idle = () => {};
  let quiescent = Promise.resolve();
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    quiescent = new Promise<void>(resolve => { idle = resolve; });
    try {
      while (!stopped && bot.listenerCount("physicsTick") > 0) {
        clock.tick++;
        script.onWait?.(1);
        await harness.clock.advance(50);
      }
    } catch (error) {
      // A failed assertion in a scripted tick fails the test run, as one thrown in a timer callback does.
      setImmediate(() => {
        throw error;
      });
    } finally {
      pumping = false;
      idle();
    }
  };
  // `newListener` is the emitter's own event; Mineflayer's typings only list the game's.
  Reflect.apply(EventEmitter.prototype.on, bot, [
    "newListener",
    (event: string) => {
      if (event === "physicsTick") setImmediate(() => void pump());
    },
  ]);
  fixtureClocks.add(() => {
    stopped = true;
  });
  return async () => {
    stopped = true;
    await quiescent;
    return () => { stopped = false; };
  };
}

function combatFixture(items: readonly string[], options: CombatFixtureOptions = {}): CombatFixture {
  const script: CombatScript = {};
  const clock = { tick: 0 };
  const log: CombatLog = {
    attackTicks: [],
    shotTicks: [],
    equipped: [],
    unequipped: [],
    itemUse: [],
    timeline: [],
    controls: [],
    activeControls: new Set<string>(),
    directAttacks: { count: 0 },
    controlsCleared: { count: 0 },
  };
  // One of each item, in the main inventory: the hand starts empty, as a bot that has not chosen a weapon.
  const slots: Record<number, { name: string }> = {};
  items.forEach((name, index) => (slots[9 + index] = { name }));
  if (options.startingHeld) slots[36] = { name: options.startingHeld };
  const harness = createFakeBot({
    clock: fightClock,
    position: options.feet ?? new Vec3(0, 64, 0),
    ...("groundY" in options && { groundY: options.groundY }),
    server: { timeOfDay: options.timeOfDay, ticksPerSecond: options.ticksPerSecond },
    slots,
    entities: { 7: { name: "zombie", position: new Vec3(options.targetDistance ?? 2, 64, 0) } },
  });
  recordHands(harness, log, clock, script);
  recordBody(harness.bot, log, clock, script);
  const pauseTicks = runTicksOnListen(harness, clock, script);
  return { ...log, script, clock, pauseTicks, bot: harness.bot, inventory: harness.inventory, world: harness.world, combat: harness.combat, server: harness.server, entities: harness.entities, target: harness.bot.entities[7]!,
    warm: async () => { serverTickPace(harness.bot); await harness.clock.advance(4_000); } };
}

test("a pack member in reach is answered before chasing the requested target, without settling its verdict", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 7 });
  const { bot, target, combat } = fixture;
  const contact = fixture.entities.spawn({ id: 8, name: "magma_cube", height: 1.04, width: 1.04, position: new Vec3(-2, 64, 0) });
  const attacked: number[] = [];
  fixture.script.onAttack = (entity) => {
    attacked.push(entity.id);
    combat.kill(entity.id);
    // Dying entities remain valid briefly. They must not hold the guard.
    if (entity.id === contact.id) target.position = new Vec3(2, 64, 0);
  };
  const result = await createCombatController(bot, navigationFixture()).engage(
    target.id,
    new AbortController().signal,
    "pursue",
  );
  assert.deepEqual(attacked, [contact.id, target.id]);
  assert.equal(result.kind, "died");
  assert.equal(result.targetId, target.id);
  assert.equal(result.attacks, 2);
});

test("melee cooldown guards a nearer pack member behind the bot without spending another swing", async () => {
  const { bot, target, script, attackTicks, clock, combat, entities } = combatFixture(["iron_sword", "shield"]);
  const guarded: number[] = [];
  script.onAttack = () => {
    if (bot.entities[8] === undefined) entities.spawn({ id: 8, name: "magma_cube", height: 1.04, width: 1.04, position: new Vec3(-1, 64, 0) });
  };
  script.onWait = () => {
    if (attackTicks.length === 0) return;
    guarded.push(bot.entity.yaw);
    if (clock.tick === attackTicks[0]! + 3) combat.kill(target.id);
  };
  const result = await createCombatController(bot, navigationFixture()).engage(
    target.id,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(result.kind, "died");
  assert.equal(attackTicks.length, 1);
  assert.ok(guarded.every((yaw) => Math.abs(yaw - Math.PI / 2) < 0.001));
});

test("a shielded swing keeps both sides of a nearby pack inside the guard", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 2 });
  const other = fixture.entities.spawn({ id: 8, name: "zombie", position: new Vec3(0, 64, 2) });
  fixture.script.onAttack = () => {
    const look = new Vec3(-Math.sin(fixture.bot.entity.yaw), 0, -Math.cos(fixture.bot.entity.yaw));
    for (const entity of [fixture.target, other]) {
      const toward = entity.position.minus(fixture.bot.entity.position).normalize();
      assert.ok(look.dot(toward) > 0.5, "turning directly to one target exposes the other");
    }
    fixture.combat.kill(fixture.target.id);
  };
  const result = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "hold",
  );
  assert.equal(result.kind, "died");
});

test("combat crouches when knockback leaves its holding position on magma", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fillCells(fixture.world, "magma_block", 63, 63, () => true);
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const result = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "hold",
  );
  assert.equal(result.kind, "died");
  assert.ok(fixture.controls.includes("sneak"));
  assert.ok(fixture.controlsCleared.count > 0);
});

test("an exposed cube face still receives contact defense when a ledge hides its centre", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 7 });
  const { bot, target, world, combat } = fixture;
  const contact = fixture.entities.spawn({ id: 8, name: "magma_cube", height: 2.08, width: 2.08, position: new Vec3(0, 66.6, -0.9) });
  // A ledge at head height in front of the cube's centre. The contact defence is found by the ray to the nearest
  // point, which the ledge never meets: this scene does not fail if the code samples the centre only (the same
  // at the base file, whose ray stub hid only the far rays). Reported to the master as a weak test.
  world.setCell(new Vec3(0, 66, -1), "stone");
  const attacked: number[] = [];
  fixture.script.onAttack = (entity) => {
    attacked.push(entity.id);
    combat.kill(entity.id);
    if (entity.id === contact.id) {
      target.position = new Vec3(2, 64, 0);
      // The remaining target walks into the open after the cube dies.
      world.setCell(new Vec3(0, 66, -1), "air");
    }
  };
  const result = await createCombatController(bot, navigationFixture()).engage(
    target.id,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(result.kind, "died");
  assert.deepEqual(attacked, [contact.id, target.id]);
});

test("an approach yields to a second hostile entering reach before its requested target", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 7 });
  const { bot, target, combat } = fixture;
  let approached = 0;
  const navigation: NavigationRuntime = {
    ...navigationFixture(),
    navigate: async (request) => {
      approached++;
      fixture.entities.spawn({ id: 8, name: "magma_cube", height: 1.04, width: 1.04, position: new Vec3(-2, 64, 0) });
      bot.emit("physicsTick");
      assert.equal(request.stopSignal?.aborted, true);
      return { status: "stopped", reason: "second hostile entered reach" } as Awaited<
        ReturnType<NavigationRuntime["navigate"]>
      >;
    },
  };
  const attacked: number[] = [];
  fixture.script.onAttack = (entity) => {
    attacked.push(entity.id);
    combat.kill(entity.id);
    if (entity.id === 8) target.position = new Vec3(2, 64, 0);
  };
  const result = await createCombatController(bot, navigation).engage(
    target.id,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(result.kind, "died");
  assert.equal(approached, 1);
  assert.deepEqual(attacked, [8, target.id]);
});

test("a roof approach yields its facing when another attacker enters reach", async () => {
  const fixture = blazePreflightFixture(["iron_sword", "shield", "cobblestone"]);
  const { bot, target, navigation, world, combat, entities } = fixture;
  target.name = "enderman";
  target.height = 2.9;
  target.metadata = [];
  bot.inventory.items().find((item) => item.name === "cobblestone")!.count = 64;
  // No usable local roof on this layer; navigation must seek another platform.
  world.load({ x: 0, y: 63, z: 0 }, { stateId: 0 });
  let approaches = 0;
  navigation.navigate = async (request) => {
    approaches++;
    assert.equal(request.movements.allowDigging, true, "a neutral quarry permits the hunt's ordinary excavation");
    assert.equal(request.movements.allowPlacing, true, "an upper roof can require the carried scaffold blocks");
    entities.spawn({ id: 8, name: "zombie", height: 1.8, position: new Vec3(-1, 64, 0) });
    bot.emit("physicsTick");
    assert.equal(request.stopSignal?.aborted, true, "navigation must release facing before its next step");
    return { status: "stopped", reason: "contact" } as Awaited<ReturnType<NavigationRuntime["navigate"]>>;
  };
  const attacked: number[] = [];
  fixture.script.onAttack = (entity) => {
    attacked.push(entity.id);
    combat.kill(entity.id);
    entities.remove(target.id);
  };
  const result = await createCombatController(bot, navigation).engage(
    target.id,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(result.kind, "target_lost");
  assert.equal(approaches, 1);
  assert.deepEqual(attacked, [8]);
});

for (const alternative of ["iron_axe", null]) {
  test(`a bystander arriving during shield readiness prevents a sword sweep (${alternative ?? "empty hand"})`, async () => {
    const fixture = combatFixture(["iron_sword", "shield", ...(alternative ? [alternative] : [])]);
    const { bot, target } = fixture;
    fixture.script.onWait = () => {
      if (bot.entities[8] === undefined) fixture.entities.spawn({ id: 8, name: "zombified_piglin", height: 1.95, width: 0.6, position: new Vec3(2, 64, 0.7) });
    };
    fixture.script.onAttack = () => {
      assert.equal(bot.heldItem?.name ?? null, alternative);
      fixture.combat.kill(target.id);
    };
    const outcome = await createCombatController(bot, navigationFixture()).engage(
      target.id,
      new AbortController().signal,
      "pursue",
    );
    assert.equal(outcome.kind, "died", JSON.stringify(outcome));
    assert.equal(fixture.directAttacks.count, 1);
  });
}

test(
  "a target in reach whose body terrain hides spends a physics tick per decision instead of spinning",
  { timeout: 10_000 },
  async () => {
    const fixture = combatFixture(["iron_sword", "shield"]);
    const { bot, target, clock } = fixture;
    // Every ray from the eyes to the body hits terrain: a blaze in reach behind
    // a fortress pillar. The approach's melee goal is already satisfied, so
    // navigation returns at once, and the step has nothing to await.
    fillCells(fixture.world, "stone", 64, 67, (cell) => cell.x === 1 && Math.abs(cell.z) <= 2);
    let decisions = 0;
    const navigation = {
      ...navigationFixture(),
      navigate: async () => {
        decisions++;
        return { status: "completed", elapsedMs: 0 } as const;
      },
    };
    fixture.script.onWait = () => {
      if (clock.tick === 40) fixture.entities.remove(target.id);
    };
    const outcome = await createCombatController(bot, navigation).engage(
      target.id,
      new AbortController().signal,
      "pursue",
    );
    assert.equal(outcome.kind, "target_lost", JSON.stringify(outcome));
    assert.equal(fixture.directAttacks.count, 0);
    // Without a tick between decisions the loop never reaches tick 40 and the
    // test times out; with one tick each it ends a decision or two later.
    assert.ok(clock.tick >= 40 && clock.tick <= 44, `ended after ${clock.tick} ticks`);
    assert.ok(decisions <= clock.tick + 4, `${decisions} decisions in ${clock.tick} ticks: one tick per decision`);
  },
);

for (const geometry of [
  {
    name: "the observed moving enderman on the slope",
    feet: new Vec3(103.89188043018387, 59, 9.50070927447847),
    target: new Vec3(103.40042749549792, 60, 11.29414146421686),
    bystander: new Vec3(102.64217234166635, 61, 11.620312386678384),
    weapon: "iron_axe",
  },
  {
    name: "a body exactly touching the sweep radius",
    feet: new Vec3(0, 64, 0),
    target: new Vec3(2, 64, 0),
    bystander: new Vec3(3.3, 64, 0),
    weapon: "iron_axe",
  },
  {
    name: "a body outside the sweep radius",
    feet: new Vec3(0, 64, 0),
    target: new Vec3(2, 64, 0),
    bystander: new Vec3(3.4, 64, 0),
    weapon: "iron_sword",
  },
  {
    name: "a body too far above",
    feet: new Vec3(0, 64, 0),
    target: new Vec3(2, 64, 0),
    bystander: new Vec3(0, 67.1, 0),
    weapon: "iron_sword",
  },
  {
    name: "a body too far below",
    feet: new Vec3(0, 64, 0),
    target: new Vec3(2, 64, 0),
    bystander: new Vec3(0, 58, 0),
    weapon: "iron_sword",
  },
]) {
  test(`sword selection respects ${geometry.name}`, async () => {
    const fixture = combatFixture(["iron_sword", "shield", "iron_axe"], { feet: geometry.feet });
    fixture.bot.entity.position = geometry.feet;
    fixture.target.position = geometry.target;
    fixture.entities.spawn({ id: 8, name: "enderman", height: 2.9, width: 0.6, position: geometry.bystander, metadata: [] });
    fixture.script.onAttack = () => {
      assert.equal(fixture.bot.heldItem?.name, geometry.weapon);
      fixture.combat.kill(fixture.target.id);
    };
    const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
      fixture.target.id,
      new AbortController().signal,
      "pursue",
    );
    assert.equal(outcome.kind, "died", JSON.stringify(outcome));
    assert.equal(fixture.directAttacks.count, 1);
  });
}

for (const boundary of ["equipment", "shield readiness", "aim"] as const) {
  test(`reobserves melee reach after ${boundary}`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"]);
    let moved = false;
    const moveTarget = () => {
      if (!moved) fixture.target.position.x = 4;
      moved = true;
    };
    if (boundary === "equipment") {
      const equip = fixture.bot.equip;
      fixture.bot.equip = async (...args) => {
        await equip(...args);
        moveTarget();
      };
    } else if (boundary === "shield readiness") {
      fixture.script.onWait = () => moveTarget();
    } else {
      const lookAt = fixture.bot.lookAt;
      fixture.bot.lookAt = async (...args) => {
        await lookAt(...args);
        moveTarget();
      };
    }
    let approaches = 0;
    const navigation = {
      ...navigationFixture(),
      navigate: async () => {
        approaches += 1;
        fixture.target.position.x = 2;
        return { status: "completed", elapsedMs: 0 } as const;
      },
    };
    let attackDistance = 0;
    fixture.script.onAttack = () => {
      attackDistance = fixture.target.position.distanceTo(fixture.bot.entity.position);
      fixture.combat.kill(fixture.target.id);
    };

    const outcome = await createCombatController(fixture.bot, navigation).engage(
      7,
      new AbortController().signal,
      "pursue",
    );

    assert.equal(outcome.kind, "died");
    assert.equal(approaches, 1);
    assert.ok(attackDistance <= 3, `attack was requested at ${attackDistance} blocks`);
  });
}

test("a retreat releases sprint even when enabling forward movement fails", async () => {
  const fixture = combatFixture(["iron_sword"]);
  const writes: string[] = [];
  fixture.bot.setControlState = (control, state) => {
    writes.push(`${control}:${state}`);
    if (control === "forward" && state) throw new Error("forward rejected");
  };

  await assert.rejects(
    retreatFromCreepers(fixture.bot, new AbortController().signal, () => false),
    /forward rejected/,
  );

  assert.deepEqual(writes, ["sprint:true", "forward:true", "forward:false", "sprint:false"]);
});

test("ends bow combat when a windup outlasts its guard limit", async () => {
  const fixture = combatFixture(["bow", "arrow", "shield"], {
    targetDistance: 10,
  });
  armWithBow(fixture.target).drawing(true);
  Object.assign(fixture.target, { kind: "Hostile mobs", headYaw: Math.PI / 2, pitch: 0 });
  Object.assign(fixture.bot.entity, { width: 0.6, height: 1.8 });
  const cancellation = new AbortController();
  let ticks = 0;
  fixture.script.onWait = (count) => {
    ticks += count;
    // A broken guard must not hang the test: this is beyond two existing guard windows.
    if (ticks >= 250) cancellation.abort("guard did not settle");
  };

  const outcome = await createCombatController(fixture.bot, {
    ...navigationFixture(),
    navigate: async () => ({ status: "stopped", reason: "No alternate cover exists in this fixture.", elapsedMs: 0 }),
  }).engage(7, cancellation.signal, "pursue");

  assert.equal(outcome.kind, "unreachable", JSON.stringify(outcome));
  assert.equal(outcome.attacks, 0);
  assert.equal(outcome.projectileGuards, 2, "initial facing guard, then the bounded bow window guard");
  assert.equal(fixture.controlsCleared.count, 1);
  assert.equal(cancellation.signal.aborted, false);
});

test("prefers a usable bow at range and keeps a carried shield in the off hand", async () => {
  const fixture = combatFixture(["iron_sword", "shield", "bow", "arrow"], { targetDistance: 10 });
  await fixture.warm();

  fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.deepEqual(outcome, {
    kind: "died",
    targetId: 7,
    attacks: 1,
    stylesUsed: ["bow"],
    weaponsUsed: ["bow"],
    shieldRaisedSwings: 0,
    projectileGuards: 0,
    explosions: 0,
  });
  assert.deepEqual(fixture.equipped, ["shield:off-hand", "bow:hand"]);
  assert.equal(fixture.directAttacks.count, 0);
  assert.deepEqual(fixture.controls, []);
  assert.deepEqual(fixture.shotTicks, [20], "release one fully drawn arrow");
});

test("uses melee inside bow range even when carrying a bow and arrows", async () => {
  const fixture = combatFixture(["bow", "arrow", "iron_sword", "shield"], { targetDistance: 2 });

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.deepEqual(outcome.stylesUsed, ["shielded_melee"]);
  assert.deepEqual(outcome.weaponsUsed, ["iron_sword"]);
  assert.deepEqual(fixture.equipped, ["shield:off-hand", "iron_sword:hand"]);
  assert.equal(fixture.directAttacks.count, 1);
});

test("raises the shield when a bow target starts drawing, then resumes its own shot", async () => {
  const fixture = combatFixture(["bow", "arrow", "shield"], { targetDistance: 10 });
  const skeleton = armWithBow(fixture.target);
  skeleton.drawing(true);
  Object.assign(fixture.target, { kind: "Hostile mobs", headYaw: Math.PI / 2, pitch: 0 });
  Object.assign(fixture.bot.entity, { width: 0.6, height: 1.8 });
  let waitedTicks = 0;
  fixture.script.onWait = (ticks) => {
    waitedTicks += ticks;
    if (waitedTicks >= 3) skeleton.drawing(false);
  };
  fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(outcome.projectileGuards, 1);
  assert.equal(outcome.attacks, 1);
  assert.deepEqual(fixture.equipped, ["shield:off-hand", "bow:hand"]);
  assert.equal(fixture.shotTicks.length, 1, "the interrupted draw did not fire a second arrow");
  assert.ok(fixture.timeline.indexOf("shield-up") < fixture.timeline.indexOf("item-use"),
    "an existing threat is guarded before beginning a draw");
  assert.equal(fixture.timeline.filter((event) => event === "item-use").length, 1);
  assert.equal(
    fixture.timeline.indexOf("item-down", fixture.timeline.indexOf("item-use")) > fixture.timeline.indexOf("shield-up"),
    true,
    "no arrow left the bow before the shield",
  );
});

test("keeps the shield raised while attacking and waits the cooldown in place", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  await fixture.warm();
  fixture.script.onWait = () => {
    if (fixture.clock.tick === 6) fixture.combat.swing(fixture.target.id);
  };

  fixture.script.onAttack = () => {
    if (fixture.directAttacks.count === 2) fixture.combat.kill(fixture.target.id);
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.deepEqual(outcome, {
    kind: "died",
    targetId: 7,
    attacks: 2,
    stylesUsed: ["shielded_melee"],
    weaponsUsed: ["iron_sword"],
    shieldRaisedSwings: 1,
    projectileGuards: 0,
    explosions: 0,
  });
  assert.deepEqual(fixture.equipped, ["shield:off-hand", "iron_sword:hand"]);
  assert.deepEqual(fixture.controls, []);
  assert.equal(fixture.itemUse[0], true);
  // The target stands inside contact range, so the guard goes up first; the sword is equipped 6 ticks later and pays
  // its 13 ticks of attack cooldown from then (6 + 13), the second swing 13 after the first.
  // The bot's body has its width and eye height now (Mineflayer `entities.js:105-112`), so the contact is real.
  assert.deepEqual(fixture.attackTicks, [19, 32], "weapon readiness includes shield raise, then sword cooldown");
  const attack = fixture.timeline.indexOf("attack");
  const secondAttack = fixture.timeline.indexOf("attack", attack + 1);
  assert.equal(fixture.timeline[attack + 1], "shield-up");
  assert.equal(fixture.timeline.slice(0, secondAttack).includes("item-down"), false);
});

test("shielded melee strikes a drawing skeleton before it backs out of reach", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  await fixture.warm();
  const skeleton = armWithBow(fixture.target);
  skeleton.drawing(true);
  let waitedTicks = 0;
  fixture.script.onWait = (ticks) => {
    waitedTicks += ticks;
    if (waitedTicks >= 20) dropFromView(fixture, fixture.target.id);
  };

  fixture.script.onAttack = () => {
    assert.equal(fixture.bot.usingHeldItem, true, "the shield remains raised through the swing");
    fixture.combat.kill(fixture.target.id);
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(outcome.projectileGuards, 1);
  assert.equal(outcome.attacks, 1);
  assert.ok(waitedTicks < 20, "waiting for the volley lets the skeleton leave before the swing");
});

test("rechecks for a bow draw after the melee shield readiness wait", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  await fixture.warm();
  const skeleton = armWithBow(fixture.target);
  let waitedTicks = 0;
  fixture.script.onWait = (ticks) => {
    for (let tick = 0; tick < ticks; tick += 1) {
      waitedTicks += 1;
      if (waitedTicks === 2) skeleton.drawing(true);
      if (waitedTicks === 8) skeleton.drawing(false);
    }
  };

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(outcome.projectileGuards, 1);
  assert.equal(outcome.attacks, 1);
  assert.ok(waitedTicks > 5);
});

test("resumes a shielded approach when a drawing target backs out of melee reach", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  await fixture.warm();
  const skeleton = armWithBow(fixture.target);
  skeleton.drawing(true);
  let waitedTicks = 0;
  fixture.script.onWait = (ticks) => {
    waitedTicks += ticks;
    if (waitedTicks === 6) fixture.target.position.x = 4;
    if (waitedTicks >= 20) skeleton.drawing(false);
  };
  const navigation = {
    ...navigationFixture(),
    navigate: async () => {
      assert.ok(waitedTicks < 20, "follow the retreat while the shield covers the draw");
      assert.equal(fixture.timeline.includes("item-down"), false, "keep the shield raised for the walk");
      fixture.target.position.x = 2;
      skeleton.drawing(false);
      return { status: "completed", elapsedMs: 0 } as const;
    },
  };

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 1);
});

test("does not reset an already-raised melee shield for the next bow volley", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  const skeleton = armWithBow(fixture.target);
  let ticksAfterFirstAttack = 0;
  fixture.script.onWait = (ticks) => {
    for (let tick = 0; tick < ticks; tick += 1) {
      if (fixture.directAttacks.count !== 1) continue;
      ticksAfterFirstAttack += 1;
      if (ticksAfterFirstAttack === 1) skeleton.drawing(true);
      if (ticksAfterFirstAttack === 16) skeleton.drawing(false);
    }
  };
  fixture.script.onAttack = () => {
    if (fixture.directAttacks.count === 2) fixture.combat.kill(fixture.target.id);
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(outcome.projectileGuards, 1);
  assert.equal(outcome.attacks, 2);
  const firstAttack = fixture.timeline.indexOf("attack");
  const secondAttack = fixture.timeline.indexOf("attack", firstAttack + 1);
  assert.equal(fixture.timeline.slice(firstAttack + 1, secondAttack).includes("item-down"), false);
});

test("plain melee waits the sword cooldown facing the target, without walking backwards", async () => {
  const fixture = combatFixture(["iron_sword"]);
  await fixture.warm();
  fixture.script.onAttack = () => {
    if (fixture.directAttacks.count === 2) fixture.combat.kill(fixture.target.id);
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.deepEqual(outcome, {
    kind: "died",
    targetId: 7,
    attacks: 2,
    stylesUsed: ["melee"],
    weaponsUsed: ["iron_sword"],
    shieldRaisedSwings: 0,
    projectileGuards: 0,
    explosions: 0,
  });
  assert.deepEqual(fixture.equipped, ["iron_sword:hand"]);
  assert.deepEqual(fixture.controls, []);
  assert.deepEqual(fixture.attackTicks, [13, 26], "the second sword swing waits thirteen elapsed ticks");
});

test("deliberately empties its hand and punches when it has no recognized melee item", async () => {
  const fixture = combatFixture([], { startingHeld: "dirt" });

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.deepEqual(outcome, {
    kind: "died",
    targetId: 7,
    attacks: 1,
    stylesUsed: ["melee"],
    weaponsUsed: ["hand"],
    shieldRaisedSwings: 0,
    projectileGuards: 0,
    explosions: 0,
  });
  assert.deepEqual(fixture.equipped, []);
  assert.deepEqual(fixture.unequipped, ["hand"]);
});

test("uses an available shield while punching", async () => {
  const fixture = combatFixture(["shield"]);
  let emittedSwing = false;
  fixture.script.onWait = () => {
    if (!emittedSwing) {
      emittedSwing = true;
      fixture.combat.swing(fixture.target.id);
    }
  };

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.deepEqual(outcome, {
    kind: "died",
    targetId: 7,
    attacks: 1,
    stylesUsed: ["shielded_melee"],
    weaponsUsed: ["hand"],
    shieldRaisedSwings: 1,
    projectileGuards: 0,
    explosions: 0,
  });
  assert.deepEqual(fixture.equipped, ["shield:off-hand"]);
});

for (const tick of [1, 20]) {
  for (const event of ["cancel", "target death"] as const) {
    test(`${event} on draw tick ${tick} cancels the bow without firing`, async () => {
      const fixture = combatFixture(["bow", "arrow"], { targetDistance: 10 });
      const cancellation = new AbortController();
      fixture.script.onWait = () => {
        if (fixture.clock.tick !== tick) return;
        if (event === "cancel") cancellation.abort("draw interrupted");
        else fixture.combat.kill(fixture.target.id);
      };

      const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
        7,
        cancellation.signal,
        "pursue",
      );

      assert.equal(outcome.kind, event === "cancel" ? "cancelled" : "died");
      assert.equal(outcome.attacks, 0);
      assert.deepEqual(fixture.shotTicks, [], "cancelling use must not release an arrow");
      assert.equal(fixture.bot.usingHeldItem, false);
      assert.equal(fixture.bot.quickBarSlot, 0);
      assert.equal(fixture.controlsCleared.count, 1);
    });
  }
}

test("releasing an arrow is not evidence that the target died", async () => {
  const fixture = combatFixture(["bow", "arrow"], { targetDistance: 10 });
  await fixture.warm();
  fixture.script.onWait = () => {
    if (fixture.clock.tick === 21) fixture.entities.remove(fixture.target.id);
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "target_lost");
  assert.equal(outcome.attacks, 1);
  assert.deepEqual(fixture.shotTicks, [20]);
  assert.equal(fixture.bot.usingHeldItem, false);
});

test("caller cancellation settles item use and controls before returning", async () => {
  const cancellation = new AbortController();
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.script.onAttack = () => cancellation.abort("test cancellation");

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    cancellation.signal,
    "pursue",
  );

  assert.deepEqual(outcome, {
    kind: "cancelled",
    targetId: 7,
    attacks: 1,
    stylesUsed: ["shielded_melee"],
    weaponsUsed: ["iron_sword"],
    shieldRaisedSwings: 0,
    projectileGuards: 0,
    explosions: 0,
  });
  assert.equal(fixture.itemUse.at(-1), false);
  assert.equal(fixture.bot.usingHeldItem, false);
  assert.equal(fixture.controlsCleared.count, 1);
  assert.equal(fixture.bot.listenerCount("entitySwingArm"), 0);
});

test("cleanup still clears controls and settles use when the first release throws", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const release = fixture.bot.deactivateItem;
  let releases = 0;
  fixture.bot.deactivateItem = () => {
    releases += 1;
    if (releases === 1) throw new Error("release rejected");
    release();
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "failed");
  if (outcome.kind === "failed") assert.match(outcome.observation, /Combat cleanup failed: release rejected/);
  assert.equal(fixture.controlsCleared.count, 1);
  assert.equal(releases, 2);
  assert.equal(fixture.bot.usingHeldItem, false);
  assert.equal(fixture.bot.listenerCount("entitySwingArm"), 0);
});

test("stop aborts a running engagement and resolves once it has settled", async () => {
  const fixture = combatFixture(["iron_sword"]);
  const controller = createCombatController(fixture.bot, navigationFixture());

  const outcome = controller.engage(7, new AbortController().signal, "pursue");
  await controller.stop("test stop");

  assert.equal((await outcome).kind, "cancelled");
  assert.equal(fixture.controlsCleared.count, 1);
  await controller.stop("nothing to stop");
});

test("holds its ground against a flier and swings when it dives into reach", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 10, startingHeld: "iron_sword" });
  await fixture.warm();
  fixture.target.name = "phantom";
  fixture.script.onWait = () => {
    // Each tick the phantom closes two blocks; nothing on the ground is asked for a route.
    fixture.target.position = fixture.target.position.offset(-2, 0, 0);
  };

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 1);
  assert.deepEqual(outcome.stylesUsed, ["shielded_melee"]);
  assert.equal(fixture.itemUse[0], true, "the shield goes up while waiting for the dive");
  assert.deepEqual(fixture.controls, []);
});

/** Released fights cannot react to late receipts or their former wall deadline before the next engagement. */
async function proveLateFlierRelease(
  fixture: CombatFixture, controller: ReturnType<typeof createCombatController>,
  added: ReturnType<typeof listenersAddedSince>, packetsAdded: ReturnType<typeof listenersAddedSince>,
  settlements: () => number,
  quarryTicks = DEFAULT_COMBAT_POLICY.quarry_wait_ticks,
): Promise<void> {
  const resume = await fixture.pauseTicks();
  const assertReleased = () => {
    assert.equal(controller.activeEngagement(), null);
    assert.equal(fixture.bot.usingHeldItem, false);
    assert.deepEqual([...fixture.activeControls], []);
    assert.equal(fixture.controlsCleared.count, 1, "one cleanup for the released fight");
    assert.equal(settlements(), 1, "the fight settles once");
    for (const event of ["physicsTick", "entityHurt", "entityDead", "entityGone", "entitySwingArm", "death", "health"] as const) assert.equal(added(event), 0, event);
    for (const event of ["damage_event", "entity_status", "explosion"]) assert.equal(packetsAdded(event), 0, event);
  };
  try {
    assertReleased();
    const attacks = fixture.directAttacks.count;
    await fightClock.advance(serverPacedWallMs(quarryTicks) + 50);
    fixture.bot.emit("entityDead", fixture.target);
    fixture.bot.emit("entityGone", fixture.target);
    fixture.bot._client.emit("damage_event", { entityId: 7, sourceCauseId: fixture.bot.entity.id + 1 });
    fixture.bot._client.emit("explosion", {});
    assertReleased();
    assert.equal(fixture.directAttacks.count, attacks, "late evidence does not attack again");
  } finally { resume(); }
  fixture.entities.spawn({ id: 8, name: "zombie", position: new Vec3(2, 64, 0) });
  fixture.script.onAttack = target => fixture.combat.kill(target.id);
  assert.equal((await controller.engage(8, new AbortController().signal, "pursue")).kind, "died");
  assert.equal(controller.activeEngagement(), null);
}

for (const rate of [20, 10]) test(`a returning flier takes another confirmed hit without a ground chase at ${rate} tps`, async () => {
  const fixture = combatFixture(["iron_sword"], { targetDistance: 2, startingHeld: "iron_sword", ticksPerSecond: rate });
  fixture.target.name = "phantom";
  await fixture.warm();
  const controller = createCombatController(fixture.bot, navigationFixture());
  const added = listenersAddedSince(fixture.bot);
  const packetsAdded = listenersAddedSince(fixture.bot._client);
  let hits = 0, departedAt: number | null = null, returned = false;
  const stages: number[] = [];
  const onHurt = (target: Entity) => { if (target.id === 7) hits++; };
  fixture.bot.on("entityHurt", onHurt);
  fixture.script.onWait = () => {
    if (hits === 1 && departedAt === null) departedAt = fixture.server.gameTime;
    if (departedAt === null) return;
    const distance = [16, 16.1, 20][Math.floor((fixture.server.gameTime - departedAt) / 20)];
    if (distance !== undefined) {
      fixture.target.position.set(distance, 64, 0);
      if (stages.at(-1) !== distance) stages.push(distance);
    } else {
      returned = true;
      fixture.target.position.set(2, 64, 0);
    }
  };
  let settlements = 0;
  const outcome = await controller.engage(7, new AbortController().signal, "pursue")
    .then(result => { settlements++; return result; })
    .finally(() => { fixture.bot.off("entityHurt", onHurt); });
  assert.equal(outcome.kind, "died", "a flight across 16 blocks is not an unreachable quarry");
  assert.equal(returned, true);
  assert.ok(hits >= 2, "return is followed by server-confirmed damage in the same engagement");
  assert.deepEqual(stages, [16, 16.1, 20], "the holding fight survives each old-range boundary for 20 server ticks");
  assert.ok(fixture.server.gameTime - departedAt! >= 60);
  assert.deepEqual(fixture.controls, []);
  fixture.script.onWait = undefined;
  await proveLateFlierRelease(fixture, controller, added, packetsAdded, () => settlements);
});

for (const rate of [20, 10]) for (const exit of ["never_returns", "lost", "dead", "abort", "stopped"] as const)
test(`a holding flier releases on ${exit} and permits the next engagement at ${rate} tps`, async () => {
  const fixture = combatFixture(["iron_sword"], { targetDistance: 20, startingHeld: "iron_sword", ticksPerSecond: rate });
  fixture.target.name = "phantom";
  await fixture.warm();
  const controller = createCombatController(fixture.bot, navigationFixture());
  const added = listenersAddedSince(fixture.bot);
  const packetsAdded = listenersAddedSince(fixture.bot._client);
  const parent = new AbortController();
  const started = fixture.server.gameTime;
  let triggered = false;
  fixture.script.onWait = () => {
    if (triggered || fixture.server.gameTime - started < 20) return;
    triggered = true;
    if (exit === "lost") fixture.entities.remove(7);
    if (exit === "dead") fixture.combat.kill(7);
    if (exit === "abort") parent.abort("parent releases holding defence");
    if (exit === "stopped") fixture.server.stop();
  };
  let settlements = 0;
  const outcome = await controller.engage(7, parent.signal, "pursue").then(result => { settlements++; return result; });
  assert.equal(outcome.kind, exit === "lost" ? "target_lost" : exit === "dead" ? "died" : exit === "abort" ? "cancelled" : "unreachable");
  if (exit === "never_returns") {
    assert.ok(fixture.server.gameTime - started >= DEFAULT_COMBAT_POLICY.quarry_wait_ticks);
    assert.ok(fixture.server.gameTime - started <= DEFAULT_COMBAT_POLICY.quarry_wait_ticks + 40);
  }
  if (exit === "never_returns" || exit === "stopped") {
    assert.equal(outcome.kind === "unreachable" && outcome.premise, "no_confirmed_damage");
  }
  if (exit === "stopped") assert.equal(fixture.server.gameTime, started + 20);
  fixture.script.onWait = undefined;
  if (exit === "stopped") fixture.server.resume();
  await proveLateFlierRelease(fixture, controller, added, packetsAdded, () => settlements);
});

test("reports a target no route reached as unreachable rather than failed", async () => {
  const fixture = combatFixture(["iron_sword"], { targetDistance: 10 });
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async () => ({ status: "stopped", reason: "no path; closest node was 9,64,0", elapsedMs: 1 }),
  } as unknown as NavigationRuntime;

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "unreachable");
  assert.equal(
    outcome.kind === "unreachable" ? outcome.observation : "",
    "Combat approach stopped: no path; closest node was 9,64,0.",
  );
  assert.equal(fixture.controlsCleared.count, 1);
});

test("an answered pursuit of a target returns unreachable without walking, and the next pursuit walks once the answer is forgotten", async () => {
  const fixture = combatFixture(["iron_sword"], { targetDistance: 10 });
  const survival = survivalResources();
  survival.answered.remember(
    { capability: "combat.fight", response: "fight", scope: "target:7", facts: () => null, permissions: () => null },
    { kind: "no_route", why: "an earlier approach found no route" },
  );
  let navigations = 0;
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async () => {
      navigations++;
      return { status: "stopped", reason: "no path; closest node was 9,64,0", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  using perception = new CombatPerception(fixture.bot, new FoeMarks());
  using footing = new FootingRecovery(fixture.bot, navigation.world);
  const controller = createCombatController(fixture.bot, navigation, perception, footing, survival);

  const answered = await controller.engage(7, new AbortController().signal, "pursue");
  assert.equal(answered.kind, "unreachable");
  assert.match(answered.kind === "unreachable" ? answered.observation : "", /^\[COMBAT_ANSWERED\]/);
  assert.equal(navigations, 0, "the answered pursuit does not walk");
  assert.deepEqual(fixture.controls, [], "the early return sets no movement control to release");

  survival.answered.forget("combat.fight", "target:7");
  const next = await controller.engage(7, new AbortController().signal, "pursue");
  assert.equal(navigations, 1, "the next pursuit walks once");
  assert.equal(next.kind, "unreachable");
  assert.equal(
    next.kind === "unreachable" ? next.observation : "",
    "Combat approach stopped: no path; closest node was 9,64,0.",
  );
});

for (const offset of [new Vec3(8, 0, 0), new Vec3(2, 5, 0)]) {
  test(`an enderman without reachable protection is neither chased nor shot at ${offset}`, async () => {
    const fixture = combatFixture(["iron_sword", "shield", "bow", "arrow"]);
    fixture.target.name = "enderman";
    fixture.target.kind = "Hostile mobs";
    fixture.target.metadata = [];
    Reflect.set(
      fixture.target.metadata,
      fixture.bot.registry.entitiesByName.enderman!.metadataKeys!.indexOf("creepy"),
      true,
    );
    fixture.target.position = fixture.bot.entity.position.plus(offset);
    fixture.script.onShot = () => assert.fail("Enderman combat must not fire an arrow.");
    fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
    let approaches = 0;
    const navigation = {
      ...navigationFixture(),
      navigate: async () => {
        approaches += 1;
        fixture.target.position = fixture.bot.entity.position.offset(2, 0, 0);
        return { status: "completed", elapsedMs: 1 } as const;
      },
    };

    const outcome = await controllerAfterObservedHit(fixture, navigation).engage(
      7,
      new AbortController().signal,
      "pursue",
    );

    assert.equal(outcome.kind, "unreachable");
    assert.equal(approaches, 0);
    assert.equal(outcome.attacks, 0);
    assert.deepEqual(outcome.stylesUsed, ["shielded_melee"]);
    assert.deepEqual(fixture.shotTicks, []);
  });
}

test("reports an enderman death observed while waiting for a teleport return", async () => {
  const fixture = protectedEndermanFixture();
  fixture.script.onWait = () => {
    if (fixture.clock.tick > 40) fixture.combat.kill(fixture.target.id);
  };

  const outcome = await createCombatController(fixture.bot, fixture.navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 0);
});

test("hits a creeper sprinting and sprints clear of its fuse instead of waiting a cooldown beside it", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  fixture.target.name = "creeper";
  fixture.script.onAttack = () => {
    // Knocked clear, and dead on the second swing.
    fixture.target.position = fixture.target.position.offset(3, 0, 0);
    if (fixture.directAttacks.count === 2) fixture.combat.kill(fixture.target.id);
  };
  fixture.script.onWait = () => {
    // Sprinting away from the creeper: one block a tick in this fixture.
    if (fixture.activeControls.has("forward")) {
      fixture.bot.entity.position = fixture.bot.entity.position.offset(-1, 0, 0);
    }
  };
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async () => {
      fixture.bot.entity.position = fixture.target.position.offset(-2, 0, 0);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 2);
  assert.equal(outcome.explosions, 0);
  assert.deepEqual(outcome.stylesUsed, ["shielded_melee"], "the shield protects readiness before the knockback hit");
  assert.ok(fixture.controls.includes("sprint") && fixture.controls.includes("forward"));
  assert.equal(fixture.controls.includes("back"), false);
  assert.equal(fixture.itemUse.includes(true), true, "the shared guard remains available against a creeper");
});

/** A creeper fixture whose retreat headings are recorded, on flat ground unless `wall` says otherwise. */
function creeperFixture(options: { readonly wall?: (position: Vec3) => boolean; readonly timeOfDay?: number } = {}) {
  const fixture = combatFixture(["iron_sword"], { timeOfDay: options.timeOfDay });
  fixture.target.name = "creeper";
  readBlocksFrom(fixture.bot, (point) => options.wall?.(point) ?? false);
  const headings: Vec3[] = [];
  const lookAt = fixture.bot.lookAt.bind(fixture.bot);
  fixture.bot.lookAt = async (point: Vec3, force?: boolean) => {
    headings.push(point.minus(fixture.bot.entity.position));
    await lookAt(point, force);
  };
  return { ...fixture, headings };
}

test("a nearby melee crowd cannot turn a creeper retreat toward the fuse", async () => {
  const fixture = creeperFixture();
  fixture.target.position = new Vec3(2, 64, 0);
  fixture.entities.spawn({ id: 8, name: "husk", height: 1.95, position: new Vec3(-1, 64, 0) });
  await retreatFromCreepers(fixture.bot, new AbortController().signal, () => fixture.headings.length > 0);
  assert.ok(fixture.headings.length > 0);
  const awayFromFuse = fixture.bot.entity.position.minus(fixture.target.position);
  const heading = fixture.headings[0]!;
  assert.ok(
    heading.x * awayFromFuse.x + heading.z * awayFromFuse.z >= -1e-9,
    `A retreat step must not deliberately close on the creeper: ${heading}.`,
  );
});

test("a creeper in measured body reach is struck without an unnecessary approach", async () => {
  const fixture = creeperFixture();
  fixture.target.position.x = 3.2;
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  let approaches = 0;
  const navigation: NavigationRuntime = {
    ...navigationFixture(),
    navigate: async (request) => {
      approaches++;
      assert.equal(request.stopSignal?.aborted, false);
      fixture.target.position.x = 2;
      return { status: "completed", elapsedMs: 0 };
    },
  };
  const result = await createCombatController(fixture.bot, navigation).engage(
    fixture.target.id,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(result.kind, "died");
  assert.equal(approaches, 0);
});

test("a blocked multi-creeper escape counters both fuses under the original request", async () => {
  const fixture = combatFixture(["iron_sword", "bow", "arrow"]);
  fixture.target.name = "creeper";
  fixture.entities.spawn({ id: 8, name: "creeper", height: 1.7, width: 0.6, position: new Vec3(0, 64, 2) });
  const swellIndex = fixture.bot.registry.entitiesByName.creeper!.metadataKeys!.indexOf("swell_dir");
  for (const entity of [fixture.target, fixture.bot.entities[8]!]) {
    entity.metadata = [];
    Reflect.set(entity.metadata, swellIndex, 1);
  }
  const hits: number[] = [];
  fixture.script.onAttack = (entity) => {
    hits.push(entity.id);
    fixture.combat.kill(entity.id);
  };
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.targetId, 7);
  assert.deepEqual(hits.sort(), [7, 8]);
});

test("an incidental creeper releases the melee shield before sprinting clear", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  const { bot } = fixture;
  bot.entity.position.set(0.5, 64, 0.5);
  const controls = new Map<string, boolean>();
  const setControlState = bot.setControlState.bind(bot);
  bot.setControlState = (control, value) => {
    controls.set(control, value);
    setControlState(control, value);
  };
  const metadata: unknown[] = [];
  const swell = bot.registry.entitiesByName.creeper!.metadataKeys!.indexOf("swell_dir");
  metadata[swell] = -1;
  fixture.entities.spawn({ id: 8, name: "creeper", position: new Vec3(3, 64, 0.5), metadata });
  fixture.script.onAttack = () => {
    metadata[swell] = 1;
  };
  let sprinted = false;
  fixture.script.onWait = () => {
    assert.ok(fixture.clock.tick < 100, "the nearby fuse must provoke a retreat and complete clearance");
    if (sprinted || !controls.get("sprint") || !controls.get("forward")) return;
    assert.equal(bot.usingHeldItem, false, "blocking slows the supposed escape sprint");
    assert.equal(controls.get("sneak"), false, "the hold must release crouch before retreating");
    sprinted = true;
    bot.entity.position.x -= 10;
    fixture.combat.kill(fixture.target.id);
  };
  const outcome = await createCombatController(bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "hold",
  );
  assert.equal(outcome.kind, "died", JSON.stringify(outcome));
  assert.equal(sprinted, true);
});

test("blocked incidental fuses are answered before returning to the original quarry", async () => {
  const fixture = combatFixture(["iron_sword"]);
  readBlocksFrom(fixture.bot, () => true);
  const metadata: unknown[] = [];
  metadata[fixture.bot.registry.entitiesByName.creeper!.metadataKeys!.indexOf("swell_dir")] = 1;
  fixture.entities.spawn({ id: 8, name: "creeper", height: 1.7, width: 0.6, position: new Vec3(0, 64, 2) });
  fixture.entities.spawn({ id: 9, name: "creeper", height: 1.7, width: 0.6, position: new Vec3(0, 64, -2), metadata });
  const hits: number[] = [];
  fixture.script.onAttack = (entity) => {
    hits.push(entity.id);
    fixture.combat.kill(entity.id);
  };
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.targetId, 7);
  assert.deepEqual(hits.slice(0, 2).sort(), [8, 9]);
  assert.equal(hits.at(-1), 7);
});

test("an incidental creeper counter does not complete the requested quarry", async () => {
  const fixture = combatFixture(["iron_sword"]);
  readBlocksFrom(fixture.bot, () => true);
  const metadata: unknown[] = [];
  metadata[fixture.bot.registry.entitiesByName.creeper!.metadataKeys!.indexOf("swell_dir")] = 1;
  fixture.entities.spawn({ id: 8, name: "creeper", position: new Vec3(0, 64, 2), metadata });
  const hit: number[] = [];
  fixture.script.onAttack = (entity) => {
    hit.push(entity.id);
    fixture.combat.kill(entity.id);
  };
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(7, new AbortController().signal, "pursue");
  assert.deepEqual(hit, [8, 7]);
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.targetId, 7);
});

test("a sprint clear of one creeper runs from every creeper within fuse range, nearest weighted most", async () => {
  const fixture = creeperFixture();
  // The target is two blocks east; a second creeper stands ten blocks south:
  // beyond the range that forbids the swing, inside the range a sprint clear
  // still steers away from.
  const second = fixture.entities.spawn({ id: 8, name: "creeper", height: 1.7, position: new Vec3(0, 64, 10) });
  fixture.script.onAttack = () => {
    fixture.target.position = fixture.target.position.offset(3, 0, 0);
  };
  fixture.script.onWait = () => {
    if (fixture.activeControls.has("forward")) {
      // Sprinting along the last heading asked for, one block a tick.
      const heading = fixture.headings.at(-1);
      if (heading) {
        const flat = new Vec3(heading.x, 0, heading.z).normalize();
        fixture.bot.entity.position = fixture.bot.entity.position.plus(flat);
      }
    }
    // Clear of both fuses: the creepers lose interest and the fight settles.
    if (
      fixture.bot.entity.position.distanceTo(fixture.target.position) >= 8 &&
      fixture.bot.entity.position.distanceTo(second.position) >= 12
    )
      dropFromView(fixture, fixture.target.id);
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "target_lost");
  assert.equal(outcome.attacks, 1);
  const retreat = fixture.headings.filter((heading) => heading.x < 0 || heading.z < 0);
  assert.ok(retreat.length > 0, "the bot sprinted somewhere");
  assert.ok(
    retreat.every((heading) => heading.x < 0 && heading.z < 0),
    `every retreat heading points away from both creepers: ${retreat.map((h) => `${h.x.toFixed(1)},${h.z.toFixed(1)}`).join(" ")}`,
  );
});

test("covered creepers do not suppress a reachable spider while pursuing gunpowder", async () => {
  const fixture = creeperFixture({ timeOfDay: 18_000 });
  fixture.target.position.set(2.5, 64, 0);
  fixture.entities.spawn({ id: 8, name: "creeper", position: new Vec3(4, 64, 1) });
  const spider = fixture.entities.spawn({ id: 9, name: "spider", height: 0.9, width: 1.4, position: new Vec3(0, 64, 3.5) });
  // A solid screen hides the creepers; the spider has come around its end.
  fillCells(fixture.world, "stone", 64, 66, (cell) => cell.x === 1 && cell.z >= -1 && cell.z <= 2);
  const hits: number[] = [];
  fixture.script.onAttack = (entity) => {
    hits.push(entity.id);
    fixture.combat.kill(entity.id);
    if (entity.id === spider.id) {
      fixture.target.position.set(0, 64, 2);
    }
  };
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(7, new AbortController().signal, "pursue");
  assert.equal(outcome.kind, "died", JSON.stringify({ outcome, hits }));
  assert.deepEqual(hits, [9, 7], "answer the exposed attacker, then finish the requested quarry");
  assert.equal(outcome.targetId, 7);
  assert.equal(fixture.controls.includes("forward"), false, "no retreat from two terrain-hidden inactive creepers");
});

// The fight is a scripted ranged finish, not a measured arrow impact: the fixture does not simulate arrow damage, so the
// shot is followed by `combat.kill`. The observer's one melee strike is required evidence of the knockback that
// shared clearance answers, not an incidental extra attack.
/** One observed step of the knockback fight, stamped with the fixture clock (fake ms) and the world age. */
interface KnockbackEvidence {
  readonly boundary: string;
  readonly decision?: { readonly kind: string; readonly reason?: string; readonly threatIds?: readonly number[] };
  readonly result?: string;
  readonly attacks?: number;
  readonly weaponsUsed?: readonly string[];
  readonly killedTargetIds?: readonly number[];
}
interface KnockbackStep {
  readonly step: "decision" | "turn" | "attack" | "hurt" | "velocity" | "shot" | "dead";
  readonly ms: number;
  readonly age: number;
  readonly targetId?: number;
  readonly sourcedByBot?: boolean;
  readonly horizontal?: number;
  readonly held?: string;
  readonly active?: readonly string[];
  readonly distances?: { readonly quarry: number; readonly neighbour: number };
  readonly evidence?: KnockbackEvidence;
}

for (const ticksPerSecond of [20, 10]) {
  test(`a ready creeper knockback is followed by shared clearance and a ranged finish (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["iron_sword", "bow", "arrow"], { ticksPerSecond });
    const { bot } = fixture;
    const quarry = fixture.target;
    quarry.name = "creeper";
    const neighbour = fixture.entities.spawn({ id: 8, name: "creeper", height: 1.7, position: new Vec3(0, 64, 3) });
    const steps: KnockbackStep[] = [];
    // The client's typed events list only the game's packets it decodes; `entity_velocity` is typed as a raw event here.
    const client = bot._client as unknown as EventEmitter;
    const observe = (step: KnockbackStep["step"], detail: Omit<KnockbackStep, "step" | "ms" | "age"> = {}): void => {
      steps.push({ step, ms: fixture.clock.tick * 50, age: bot.time.age, ...detail });
    };
    const distances = () => ({
      quarry: bot.entity.position.distanceTo(quarry.position),
      neighbour: bot.entity.position.distanceTo(neighbour.position),
    });
    const turns: { before: Vec3; after: Vec3; sprint: boolean }[] = [];
    fixture.script.onWait = () => {
      if (!fixture.activeControls.has("forward")) return;
      const before = bot.entity.position.clone();
      bot.entity.position = before.offset(-1, 0, -1);
      turns.push({ before, after: bot.entity.position.clone(), sprint: fixture.activeControls.has("sprint") });
      observe("turn", { active: [...fixture.activeControls].sort() });
    };
    fixture.script.onAttack = (entity) => observe("attack", { targetId: entity.id, held: bot.heldItem?.name ?? "hand" });
    fixture.script.onShot = () => {
      observe("shot", { held: bot.heldItem?.name ?? "hand", distances: distances() });
      fixture.combat.kill(quarry.id);
    };
    const onHurt: BotEvents["entityHurt"] = (entity, source) =>
      observe("hurt", { targetId: entity.id, sourcedByBot: source?.id === bot.entity.id });
    const onDead: BotEvents["entityDead"] = (entity) => observe("dead", { targetId: entity.id });
    const onVelocity = (packet: { entityId: number; velocity: { x: number; z: number } }): void =>
      observe("velocity", { targetId: packet.entityId, horizontal: Math.hypot(packet.velocity.x, packet.velocity.z) });
    const controller = createCombatController(bot, navigationFixture());
    const listenersBefore = [
      bot.listenerCount("entityHurt"),
      bot.listenerCount("entityDead"),
      client.listenerCount("entity_velocity"),
    ];
    const removeDecisions = controller.onDecision((event) => {
      if (event.kind !== "response") return;
      observe("decision", {
        evidence: event.evidence as unknown as KnockbackEvidence,
        held: bot.heldItem?.name ?? "hand",
        active: [...fixture.activeControls].sort(),
        distances: distances(),
      });
    });
    bot.on("entityHurt", onHurt);
    bot.on("entityDead", onDead);
    client.on("entity_velocity", onVelocity);
    let outcome: Awaited<ReturnType<typeof controller.engage>>;
    try {
      outcome = await controller.engage(quarry.id, new AbortController().signal, "pursue");
    } finally {
      removeDecisions();
      bot.off("entityHurt", onHurt);
      bot.off("entityDead", onDead);
      client.off("entity_velocity", onVelocity);
    }
    assert.deepEqual(
      [bot.listenerCount("entityHurt"), bot.listenerCount("entityDead"), client.listenerCount("entity_velocity")],
      listenersBefore,
      "the observers this test added are all removed",
    );

    const diagnostics = JSON.stringify({ outcome, steps, turns });
    assert.equal(outcome.kind, "died", diagnostics);
    assert.equal(outcome.targetId, 7, diagnostics);
    assert.deepEqual(outcome.stylesUsed, ["melee", "bow"], diagnostics);
    // One retreat-observer melee and one bow release: no extra opening sword strike.
    assert.equal(outcome.attacks, 2, diagnostics);
    assert.equal(fixture.directAttacks.count, 1, diagnostics);
    assert.equal(fixture.shotTicks.length, 1, diagnostics);
    assert.equal(steps.filter((step) => step.step === "attack").length, 1, diagnostics);

    // The order is the contract: escape selection, the observer's one strike, the knockback it causes, the observer's
    // evidence, shared clearance finished, the bow release, then the observed death. Each step is searched after the last.
    const next = (from: number, label: string, match: (step: KnockbackStep) => boolean): number => {
      const index = steps.findIndex((step, i) => i >= from && match(step));
      assert.ok(index >= 0, `${label} is missing from the ordered steps: ${diagnostics}`);
      return index;
    };
    const escape = next(0, "the close-exposure escape", (step) =>
      step.evidence?.boundary === "tactic" &&
      step.evidence.decision?.kind === "escape" &&
      step.evidence.decision.reason === "close_exposure" &&
      (step.evidence.decision.threatIds ?? []).includes(7));
    assert.equal(steps[escape]!.held, "hand", diagnostics);
    // The escape switches its sprint on at its first movement tick, after the decision is reported.
    const firstTurn = next(escape + 1, "the escape's first movement turn", (step) => step.step === "turn");
    assert.ok(steps[firstTurn]!.active!.includes("forward") && steps[firstTurn]!.active!.includes("sprint"), diagnostics);
    const strike = next(escape + 1, "the observer's strike on quarry 7", (step) => step.step === "attack" && step.targetId === 7);
    assert.equal(steps[strike]!.held, "hand", diagnostics);
    const hurt = next(strike + 1, "quarry 7 hurt by the bot", (step) =>
      step.step === "hurt" && step.targetId === 7 && step.sourcedByBot === true);
    const push = next(hurt + 1, "quarry 7's knockback velocity", (step) =>
      step.step === "velocity" && step.targetId === 7 && (step.horizontal ?? 0) > 0);
    const observer = next(push + 1, "creeper_retreat evidence", (step) =>
      step.evidence?.boundary === "creeper_retreat" &&
      step.evidence.attacks === 1 &&
      step.evidence.weaponsUsed?.join() === "hand" &&
      Array.isArray(step.evidence.killedTargetIds) &&
      step.evidence.killedTargetIds.length === 0);
    const finished = next(observer + 1, "shared clearance finished", (step) =>
      step.evidence?.boundary === "blast_escape" && step.evidence.result === "finished");
    const shot = next(finished + 1, "the bow release", (step) => step.step === "shot");
    next(shot + 1, "the observed death of quarry 7", (step) => step.step === "dead" && step.targetId === 7);
    assert.equal(steps[shot]!.held, "bow", diagnostics);
    for (const index of [finished, shot]) {
      assert.ok(steps[index]!.distances!.quarry > CREEPER_CLEARANCE, diagnostics);
      assert.ok(steps[index]!.distances!.neighbour > CREEPER_CLEARANCE, diagnostics);
    }

    // The fake models knockback as velocity, never as a position change, so only the scripted move is asserted here.
    const sprinting = turns.filter((turn) => turn.sprint);
    assert.ok(sprinting.length > 0, diagnostics);
    for (const turn of sprinting) {
      assert.ok(turn.after.distanceTo(quarry.position) > turn.before.distanceTo(quarry.position), diagnostics);
      assert.ok(turn.after.distanceTo(neighbour.position) > turn.before.distanceTo(neighbour.position), diagnostics);
    }
  });
}

test("a creeper whose fuse is running is not walked toward; the bot sprints clear until it unwinds", async () => {
  const fixture = creeperFixture();
  fixture.target.position = new Vec3(5, 64, 0);
  const metadata: unknown[] = [];
  metadata[fixture.bot.registry.entitiesByName["creeper"]!.metadataKeys!.indexOf("swell_dir")] = 1;
  fixture.target.metadata = metadata as Entity["metadata"];
  fixture.script.onWait = () => {
    if (fixture.activeControls.has("forward")) {
      fixture.bot.entity.position = fixture.bot.entity.position.offset(-1, 0, 0);
    }
    if (fixture.bot.entity.position.distanceTo(fixture.target.position) >= 8)
      dropFromView(fixture, fixture.target.id);
  };
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async () => {
      throw new Error("The approach walked into a running fuse.");
    },
  } as unknown as NavigationRuntime;

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "target_lost");
  assert.equal(outcome.attacks, 0);
  assert.ok(
    fixture.headings.every((heading) => heading.x < 0),
    "every heading ran from the fuse",
  );
});

test("with rock straight behind it, the sprint clear turns along the face instead of stopping", async () => {
  // A wall one block west of the bot, at head and feet height: the direct line
  // away from a creeper to the east is blocked, and so are both diagonals.
  const fixture = creeperFixture({ wall: (position) => position.x < -0.5 });
  fixture.script.onAttack = () => {
    fixture.target.position = fixture.target.position.offset(3, 0, 0);
  };
  fixture.script.onWait = () => {
    if (fixture.activeControls.has("forward")) {
      const heading = fixture.headings.at(-1);
      if (heading)
        fixture.bot.entity.position = fixture.bot.entity.position.plus(new Vec3(heading.x, 0, heading.z).normalize());
    }
    if (fixture.bot.entity.position.distanceTo(fixture.target.position) >= 8)
      dropFromView(fixture, fixture.target.id);
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  // Without the fan the sprint stops at the rock, the loop walks back toward
  // the creeper, and this fixture's navigation refuses: the fight fails.
  assert.equal(outcome.kind, "target_lost", "the retreat reached clearance");
  assert.ok(fixture.bot.entity.position.x > -0.5, "the bot never ran into the wall");
  assert.ok(
    fixture.headings.some((heading) => Math.abs(heading.z) > 3 * Math.abs(heading.x)),
    `some heading ran along the face: ${fixture.headings.map((h) => `${h.x.toFixed(1)},${h.z.toFixed(1)}`).join(" ")}`,
  );
});

test("the sprint clear keeps running for a full fuse after the last creeper is beyond clearance", async () => {
  const fixture = creeperFixture();
  let clearedAtTick: number | null = null;
  let ticks = 0;
  fixture.script.onAttack = () => {
    fixture.target.position = fixture.target.position.offset(3, 0, 0);
  };
  fixture.script.onWait = () => {
    ticks += 1;
    if (fixture.activeControls.has("forward")) {
      fixture.bot.entity.position = fixture.bot.entity.position.offset(-1, 0, 0);
    }
    // The creeper gives chase a little slower than the sprint, so it stays
    // inside its follow range and the unwinding is the only thing that ends the run.
    if (fixture.target.position.distanceTo(fixture.bot.entity.position) > 3) {
      fixture.target.position = fixture.target.position.offset(-0.8, 0, 0);
    }
    if (clearedAtTick === null && fixture.bot.entity.position.distanceTo(fixture.target.position) > 8) {
      clearedAtTick = ticks;
    }
  };
  let unwindTicks: number | null = null;
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async () => {
      // The re-approach marks the end of the retreat.
      unwindTicks = ticks - (clearedAtTick ?? ticks);
      dropFromView(fixture, fixture.target.id);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "target_lost");
  // The controller sees the clearance one tick before this fixture's observer does.
  assert.ok(unwindTicks !== null && unwindTicks >= 29, `unwound for ${unwindTicks} ticks beyond clearance`);
});

test("a bow draw is let go the moment a creeper walks into fuse range", async () => {
  const fixture = combatFixture(["iron_sword", "bow", "arrow"], { targetDistance: 7 });
  fixture.target.name = "creeper";
  let drawTicks = 0;
  fixture.script.onWait = () => {
    // The creeper closes a block a tick while the bow is drawn.
    if (fixture.bot.usingHeldItem) {
      drawTicks += 1;
      fixture.target.position = fixture.target.position.offset(-1, 0, 0);
    } else if (fixture.activeControls.has("forward")) {
      // Native death during escape settles the target; cancellation must already have released the draw.
      fixture.combat.kill(fixture.target.id);
    }
  };

  // The target can also be finished by melee after the draw is cancelled.
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async () => {
      fixture.bot.entity.position = fixture.target.position.offset(-2, 0, 0);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.ok(drawTicks < 20, `the draw was dropped after ${drawTicks} ticks`);
  const cancel = fixture.timeline.indexOf("slot:1");
  const release = fixture.timeline.indexOf("item-down", fixture.timeline.indexOf("item-use"));
  assert.ok(cancel >= 0, "the draw was cancelled by a slot change");
  assert.ok(release === -1 || release > cancel, "no arrow was loosed to drop the draw");
});

test("an approach stops for a fuse and attacks after observed clearance", async () => {
  const fixture = creeperFixture();
  fixture.target.position = new Vec3(6, 64, 0);
  const swellIndex = fixture.bot.registry.entitiesByName["creeper"]!.metadataKeys!.indexOf("swell_dir");
  let stopReason: unknown = null;
  let firstApproach = true;
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async (options: { stopSignal?: AbortSignal; signal: AbortSignal }) => {
      if (!firstApproach) {
        Reflect.set(fixture.target.metadata, swellIndex, -1);
        fixture.bot.entity.position = fixture.target.position.offset(-2, 0, 0);
        return { status: "completed", elapsedMs: 1 };
      }
      firstApproach = false;
      // Two blocks in, the creeper closes to reach and starts its fuse.
      fixture.bot.entity.position = new Vec3(2, 64, 0);
      fixture.target.position = new Vec3(4.5, 64, 0);
      const metadata: unknown[] = [];
      metadata[swellIndex] = 1;
      fixture.target.metadata = metadata as Entity["metadata"];
      fixture.bot.emit("physicsTick");
      stopReason = options.signal.reason ?? options.stopSignal?.reason ?? null;
      return options.stopSignal?.aborted
        ? { status: "stopped", reason: String(options.stopSignal.reason), elapsedMs: 1 }
        : { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  fixture.script.onWait = () => {
    if (fixture.activeControls.has("forward")) {
      const heading = fixture.headings.at(-1);
      if (heading) fixture.bot.entity.position.add(new Vec3(heading.x, 0, heading.z).normalize());
    }
    if (fixture.bot.entity.position.distanceTo(fixture.target.position) > 8) Reflect.set(fixture.target.metadata, swellIndex, -1);
  };

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.match(String(stopReason), /blast danger requires a defensive tactic/);
  assert.equal(outcome.kind, "died", "the stop was not mistaken for an unreachable target");
  assert.equal(outcome.attacks, 1);
});

test("an inactive distant creeper permits a supported approach without a separate sidestep mode", async () => {
  // A wall one block west of the bot; the creeper is coming from the east.
  // Half a block of margin keeps a heading straight along the face, whose x
  // component is a rounding error, out of the rock.
  const fixture = creeperFixture({ wall: (position) => position.x < -0.5 && Math.abs(position.z) < 3 });
  fixture.target.position = new Vec3(6, 64, 0);
  let sidewaysBeforeApproach = false;
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async () => {
      sidewaysBeforeApproach = fixture.headings.some((heading) => Math.abs(heading.z) > Math.abs(heading.x));
      fixture.bot.entity.position = fixture.target.position.offset(-2, 0, 0);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  fixture.script.onWait = () => {
    if (fixture.activeControls.has("forward")) {
      const heading = fixture.headings.at(-1);
      if (heading)
        fixture.bot.entity.position = fixture.bot.entity.position.plus(new Vec3(heading.x, 0, heading.z).normalize());
    }
  };

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(sidewaysBeforeApproach, false, "shared policy admitted the approach without an emergency retreat");
  assert.equal(outcome.attacks, 1);
});

test("a sprint clear keeps the side it chose while it stays open, instead of zigzagging along a wall", async () => {
  // Rock straight behind; the creeper drifts a little across the away line
  // every tick, which would flip a fan chosen afresh from +z to -z and back.
  const fixture = creeperFixture({ wall: (position) => position.x < -0.5 });
  fixture.target.position = new Vec3(2, 64, 0.2);
  let ticks = 0;
  fixture.script.onAttack = () => {
    fixture.target.position = fixture.target.position.offset(3, 0, 0);
  };
  fixture.script.onWait = () => {
    ticks += 1;
    fixture.target.position = fixture.target.position.offset(0, 0, ticks % 2 === 0 ? 0.4 : -0.4);
    if (fixture.activeControls.has("forward")) {
      const heading = fixture.headings.at(-1);
      if (heading)
        fixture.bot.entity.position = fixture.bot.entity.position.plus(new Vec3(heading.x, 0, heading.z).normalize());
    }
    if (fixture.bot.entity.position.distanceTo(fixture.target.position) >= 9)
      dropFromView(fixture, fixture.target.id);
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "target_lost");
  const sideways = fixture.headings.filter((heading) => Math.abs(heading.z) > Math.abs(heading.x));
  assert.ok(sideways.length >= 3, "the retreat ran along the wall");
  assert.ok(
    sideways.every((heading) => Math.sign(heading.z) === Math.sign(sideways[0]!.z)),
    `one side, kept: ${sideways.map((h) => h.z.toFixed(1)).join(" ")}`,
  );
});

test("cornered in a dead-end tunnel, the bot keeps knocking the creeper back down it instead of running", async () => {
  // A one-wide notch: rock west of the bot and on both sides. The creeper
  // comes down the open end to the east.
  const fixture = creeperFixture({ wall: (position) => position.x < 0 || Math.abs(position.z) >= 1 });
  fixture.target.position = new Vec3(2, 64, 0);
  const swellIndex = fixture.bot.registry.entitiesByName["creeper"]!.metadataKeys!.indexOf("swell_dir");
  const metadata: unknown[] = [];
  metadata[swellIndex] = 1;
  fixture.target.metadata = metadata as Entity["metadata"];
  fixture.script.onAttack = () => {
    // Each sprint hit knocks it three blocks back down the tunnel; the fourth kills it.
    fixture.target.position = fixture.target.position.offset(3, 0, 0);
    if (fixture.directAttacks.count === 4) fixture.combat.kill(fixture.target.id);
  };
  const navigation = {
    ...navigationFixture(),
    navigate: async () => assert.fail("a defensive counter-hit must not chase into the running fuse"),
  } as unknown as NavigationRuntime;
  fixture.script.onWait = () => {
    // The creeper closes again after knockback; the supported defender does
    // not advance into the fuse to manufacture another attack opportunity.
    if (fixture.target.position.x > 2) fixture.target.position.x -= 0.5;
  };

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 4);
  assert.equal(fixture.bot.entity.position.x, 0);
});

for (const threat of ["gap-exposed charge", "incoming fireball"] as const) {
  test(`a hidden charged blaze lets an excavation turn finish, but ${threat} still interrupts`, async () => {
    const fixture = combatFixture(["iron_sword", "diamond_pickaxe", "shield"], { targetDistance: 8 });
    fixture.target.name = "blaze";
    fixture.target.metadata = [];
    const flag = fixture.bot.registry.entitiesByName.blaze!.metadataKeys!.indexOf("flags");
    Reflect.set(fixture.target.metadata, flag, 1);
    let hidden = true;
    // Stopgap until the master adds a ray answer for an opening that shows the nearest face at eye height while the ray to
    // the body stays blocked: no wall of cells does both (the eye sits in the one block both rays cross).
    const wall = fixture.world.blockAt(new Vec3(1, 65, 0))!;
    const raycast = fixture.bot.world.raycast;
    fixture.bot.world.raycast = (from, direction, distance, matcher) => {
      // The opening reveals only the nearest face at eye height, while the
      // ray toward the blaze's centre remains blocked. Short projectile rays
      // on the bot's side of the wall remain clear.
      if (distance <= 3 || (!hidden && Math.abs(direction.y) < 0.01)) return raycast(from, direction, distance, matcher);
      return Object.assign(wall, { x: 1, y: 65, z: 0, position: new Vec3(1, 65, 0), face: 4, intersect: new Vec3(1, 65.5, 0.5) });
    };
    const stop = new AbortController();
    let routes = 0;
    let stayedOnDig = false;
    let guardedOpening = false;
    const navigation: NavigationRuntime = {
      ...navigationFixture(),
      navigate: async (options) => {
        routes++;
        // Navigation looks away from the target to dig its approach step.
        fixture.bot.entity.yaw = Math.PI / 2;
        fixture.bot.emit("physicsTick");
        stayedOnDig = options.stopSignal?.aborted === false;
        if (threat === "gap-exposed charge") hidden = false;
        else
          fixture.entities.spawn({
            id: 8,
            name: "small_fireball",
            width: 0.3125,
            position: new Vec3(0, 65, 3),
            velocity: new Vec3(0, 0, -0.5),
          });
        fixture.bot.emit("physicsTick");
        guardedOpening = options.stopSignal?.aborted === true;
        stop.abort("observations complete");
        return { status: "stopped", reason: "probe complete", elapsedMs: 1 };
      },
    };
    await createCombatController(fixture.bot, navigation).engage(7, stop.signal, "pursue");
    assert.equal(routes, 1);
    assert.equal(stayedOnDig, true, "an occluded charging flag must not cancel the dig");
    assert.equal(guardedOpening, true, `${threat} restores the defensive interruption`);
  });
}

test("a guarded approach stops for a draw from outside the shield's arc, meets it facing, and walks on after", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 10 });
  await fixture.warm();
  // Looking south along the route while the skeleton is east: outside the arc.
  fixture.bot.entity.yaw = 0;
  const skeleton = armWithBow(fixture.target);
  const stops: string[] = [];
  let ticks = 0;
  fixture.script.onWait = () => {
    ticks += 1;
    // The draw the route was stopped for clears after a few ticks.
    if (ticks >= 6) skeleton.drawing(false);
  };
  let routes = 0;
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async (options: { stopSignal?: AbortSignal }) => {
      routes += 1;
      if (routes === 1) {
        // Two blocks into the walk the skeleton starts drawing.
        fixture.bot.entity.position = new Vec3(2, 64, 0);
        fixture.bot.entity.yaw = 0;
        skeleton.drawing(true);
        fixture.bot.emit("physicsTick");
        if (options.stopSignal?.aborted) stops.push(String(options.stopSignal.reason));
        return { status: "stopped", reason: String(options.stopSignal?.reason), elapsedMs: 1 };
      }
      fixture.bot.entity.position = fixture.target.position.offset(-2, 0, 0);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.deepEqual(stops, ["ranged volley needs combat facing"]);
  assert.equal(routes, 2, "the walk resumed with the shield facing the target");
  assert.equal(outcome.kind, "died", "the stop was not mistaken for an unreachable target");
  assert.ok(outcome.projectileGuards >= 1, "the volley was met with the shield");
  assert.ok(fixture.timeline.indexOf("shield-up") < fixture.timeline.indexOf("attack"));
});

test("an arrow interrupts construction and waits for its cleanup before returning control", async () => {
  const fixture = combatFixture(["iron_sword", "shield"]);
  let imminent = false;
  const timeline: string[] = [];
  const scene = {
    bot: fixture.bot,
    navigation: { ...navigationFixture(), releaseForTakeover: () => timeline.push("release_requested") },
    signal: new AbortController().signal,
    footingRecovery: { needed: false },
    reportDecision: () => {},
  } as unknown as ConstructorParameters<typeof FightMovement>[0];
  const weapons = {
    currentLoadout: () => ({ shield: {} }),
    projectileDefence: () => imminent ? { imminent: true, projectiles: [], coversAll: true, aligned: false } : null,
  } as unknown as ConstructorParameters<typeof FightMovement>[1];
  const movement = new FightMovement(scene, weapons);
  const before = fixture.bot.listenerCount("physicsTick");
  const result = await movement.positionEffect(async (signal) => {
    try {
      imminent = true;
      fixture.bot.emit("physicsTick");
      signal.throwIfAborted();
      assert.fail("Construction must stop when the arrow is observed");
    } finally {
      await Promise.resolve();
      timeline.push("construction_settled");
    }
  });
  timeline.push("returned");
  assert.equal(result.kind, "interrupted");
  assert.deepEqual(timeline, ["release_requested", "construction_settled", "returned"]);
  assert.equal(fixture.bot.listenerCount("physicsTick"), before);
});

for (const name of ["small_fireball", "arrow"]) {
  test(`a guarded approach yields facing to an incoming ${name} from a different direction`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 10 });
    armWithBow(fixture.target);
    const projectile = { id: 8, name, width: 0.3125, position: new Vec3(0, 65, 8), velocity: new Vec3(0, 0, -1.5) };
    let stopped = false;
    let routes = 0;
    let metProjectile = false;
    const lookAt = fixture.bot.lookAt;
    fixture.bot.lookAt = async (point, force) => {
      await lookAt(point, force);
      if (stopped && fixture.bot.entities[8] && point.z > fixture.bot.entity.position.z) {
        metProjectile = true;
        fixture.entities.remove(8);
      }
    };
    const navigation = {
      ...navigationFixture(),
      cancel: () => undefined,
      navigate: async (options: { stopSignal?: AbortSignal }) => {
        if (++routes === 1) {
          fixture.bot.entity.yaw = -Math.PI / 2;
          fixture.entities.spawn(projectile);
          fixture.bot.emit("physicsTick");
          stopped = options.stopSignal?.aborted ?? false;
          return { status: "stopped", reason: "crossfire", elapsedMs: 1 };
        }
        assert.equal(metProjectile, true, "do not resume approach before facing the other shooter's projectile");
        fixture.bot.entity.position = fixture.target.position.offset(-2, 0, 0);
        return { status: "completed", elapsedMs: 1 };
      },
    } as unknown as NavigationRuntime;
    fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
    await createCombatController(fixture.bot, navigation).engage(7, new AbortController().signal, "pursue");
    assert.equal(stopped, true, "facing the selected skeleton does not cover the incoming crossfire shot");
    assert.equal(metProjectile, true);
  });
}

test("a draw inside the shield's arc does not stop the walk while the target remains out of reach", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 10 });
  // Looking east, straight at the skeleton.
  fixture.bot.entity.yaw = -Math.PI / 2;
  const skeleton = armWithBow(fixture.target);
  skeleton.drawing(true);
  let routes = 0;
  let stopped = false;
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async (options: { stopSignal?: AbortSignal }) => {
      routes += 1;
      fixture.bot.entity.position = new Vec3(2, 64, 0);
      fixture.bot.emit("physicsTick");
      stopped = options.stopSignal?.aborted ?? false;
      fixture.bot.entity.position = fixture.target.position.offset(-2, 0, 0);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
  let ticks = 0;
  fixture.script.onWait = () => {
    ticks += 1;
    if (ticks >= 6) skeleton.drawing(false);
  };

  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(routes, 1);
  assert.equal(stopped, false, "the walk was not interrupted for a volley it already faced");
  assert.equal(outcome.kind, "died");
});

test("an explosion announced during the fight is counted, so a vanished creeper is not mistaken for a wanderer", async () => {
  const fixture = creeperFixture();
  fixture.script.onAttack = () => {
    // The creeper backs off and blows up beyond the blast's reach (a blast hurts within 6 blocks): the packet, and the creeper gone from her view.
    fixture.target.position.set(0.5, 64, 8);
    fixture.combat.explode(fixture.target.position);
    dropFromView(fixture, fixture.target.id);
  };
  fixture.script.onWait = () => {
    if (fixture.activeControls.has("forward"))
      fixture.bot.entity.position.x -= 1;
  };

  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "target_lost");
  assert.equal(outcome.explosions, 1);
});

test("a target that dies during the approach is reported dead, not unreachable", async () => {
  const fixture = combatFixture(["iron_sword"], { targetDistance: 10 });
  const navigation = {
    ...navigationFixture(),
    cancel: () => undefined,
    navigate: async () => {
      // An arrow already in flight lands while the route is being planned.
      fixture.combat.kill(fixture.target.id);
      return { status: "stopped", reason: "Entity 7 is not currently observed.", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(outcome.kind, "died");
});

for (const afterRelease of [1, 13]) {
  test(`an unguarded chase stops on bow draw even when observed again ${afterRelease} ticks later`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 10 });
    const skeleton = armWithBow(fixture.target);
    let stopped = false;
    const navigation = {
      ...navigationFixture(),
      navigate: async (options: { stopSignal?: AbortSignal }) => {
        skeleton.drawing(true);
        await fixture.bot.waitForTicks(1);
        skeleton.drawing(false);
        // The arrow is now in flight; turn away before the grace period ends.
        await fixture.bot.waitForTicks(afterRelease - 1);
        fixture.bot.entity.yaw = 0;
        await fixture.bot.waitForTicks(1);
        stopped = options.stopSignal?.aborted ?? false;
        fixture.combat.kill(fixture.target.id);
        return { status: "stopped", reason: "target died", elapsedMs: 0 } as const;
      },
    };
    const outcome = await createCombatController(fixture.bot, navigation).engage(
      7,
      new AbortController().signal,
      "pursue",
    );
    assert.equal(outcome.kind, "died");
    assert.equal(stopped, true, "a new bow draw must interrupt the unshielded sprint before facing changes");
  });
}

test("a guarded route hands facing to combat on entering melee reach during a volley", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 10 });
  await fixture.warm();
  const skeleton = armWithBow(fixture.target);
  let stopped = false;
  const navigation = {
    ...navigationFixture(),
    navigate: async (options: { stopSignal?: AbortSignal }) => {
      skeleton.drawing(true);
      fixture.bot.entity.position = fixture.target.position.offset(-3, 0, 0);
      fixture.bot.entity.yaw = -Math.PI / 2;
      fixture.bot.emit("physicsTick");
      stopped = options.stopSignal?.aborted ?? false;
      return { status: "stopped", reason: String(options.stopSignal?.reason), elapsedMs: 0 } as const;
    },
  };
  fixture.script.onWait = () => skeleton.drawing(false);
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);

  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );

  assert.equal(stopped, true, "hand over while still facing the volley, before navigation can turn away");
  assert.equal(outcome.kind, "died", "combat resumes after the route settles");
  assert.ok(outcome.projectileGuards >= 1, "combat guards the volley before attacking");
});

test("an unguarded approach yields when the moving target enters melee reach", async () => {
  const fixture = combatFixture(["iron_sword"], { targetDistance: 6 });
  let stopped = false;
  const navigation = {
    ...navigationFixture(),
    navigate: async (options: Parameters<NavigationRuntime["navigate"]>[0]) => {
      fixture.target.position = fixture.bot.entity.position.offset(2.5, 0, 0);
      fixture.bot.emit("physicsTick");
      stopped = options.stopSignal?.aborted ?? false;
      return { status: "stopped", reason: "the unfinished step still has not arrived", elapsedMs: 0 } as const;
    },
  };
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(stopped, true, "combat must not wait for a step beyond the moving target");
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 1);
  disposeCombatTestResources();
  assert.equal(fixture.bot.listenerCount("physicsTick"), 0);
});

test("combat's approach goal cannot report arrival beyond actual melee reach", async () => {
  const fixture = combatFixture(["iron_sword"]);
  fixture.bot.entity.position = new Vec3(0.01, 64, 0.01);
  fixture.target.position = new Vec3(3.49, 64, 0.99);
  assert.ok(fixture.target.position.distanceTo(fixture.bot.entity.position) > 3);
  let acceptedOutsideReach: boolean | undefined;
  const navigation = {
    ...navigationFixture(),
    navigate: async (options: Parameters<NavigationRuntime["navigate"]>[0]) => {
      const resolved = options.goal.resolve({
        ...observation(),
        position: fixture.bot.entity.position,
        entities: new Map([[7, { id: 7, position: fixture.target.position, width: 0.6, height: 1.8 }]]),
      });
      assert.equal(resolved.kind, "active");
      if (resolved.kind === "active") {
        acceptedOutsideReach = resolved.isSatisfied(
          {
            feet: { x: 0, y: 64, z: 0 },
            remainingScaffolds: 0,
            overlayId: "overlay:0",
          },
          goalTestWorld,
        );
      }
      fixture.bot.entity.position = fixture.target.position.offset(-2, 0, 0);
      return { status: "completed", elapsedMs: 0 } as const;
    },
  };
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(acceptedOutsideReach, false, "otherwise combat can retry an already satisfied route without waiting");
});

test("an ascending target releases melee navigation and reselects the carried bow", async () => {
  const fixture = combatFixture(["iron_sword", "bow", "arrow"], { targetDistance: 5 });
  let stopped = false;
  const navigation = {
    ...navigationFixture(),
    navigate: async (options: Parameters<NavigationRuntime["navigate"]>[0]) => {
      fixture.target.position = fixture.bot.entity.position.offset(3, 4, 0);
      fixture.bot.emit("physicsTick");
      stopped = options.stopSignal?.aborted ?? false;
      return { status: "stopped", reason: "radius limit 32 reached", elapsedMs: 0 } as const;
    },
  };
  fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
  const outcome = await createCombatController(fixture.bot, navigation).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(stopped, true);
  assert.equal(outcome.kind, "died");
  assert.equal(fixture.shotTicks.length, 1);
  assert.equal(fixture.directAttacks.count, 0);
  assert.ok(outcome.stylesUsed.includes("bow"));
  disposeCombatTestResources();
  assert.equal(fixture.bot.listenerCount("physicsTick"), 0);
});

test("a held position reports an obstructed bow instead of retaining the body indefinitely", async () => {
  const fixture = combatFixture(["iron_sword", "bow", "arrow", "shield"], { targetDistance: 8 });
  fillCells(fixture.world, "stone", 64, 66, (cell) => cell.x === 3 && Math.abs(cell.z) <= 2);
  const stop = new AbortController();
  fixture.script.onWait = () => {
    if (fixture.clock.tick > 30) stop.abort("test detected an indefinite hold");
  };
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(7, stop.signal, "hold");
  assert.equal(outcome.kind, "unreachable");
  assert.equal(outcome.attacks, 0);
  assert.deepEqual(fixture.shotTicks, []);
});

for (const bow of [false, true]) {
  test(`an elevated target behind stone must not cancel its approach as melee contact (bow: ${bow})`, async () => {
    const fixture = combatFixture(["iron_sword", ...(bow ? ["bow", "arrow"] : [])]);
    fixture.target.name = "skeleton";
    fixture.target.position.set(0.6, 68, 1.1);
    // A stone ceiling between the bot and the target above her.
    fillCells(fixture.world, "stone", 66, 66, (cell) => Math.abs(cell.x) <= 3 && Math.abs(cell.z) <= 3);
    const stop = new AbortController();
    fixture.script.onWait = () => {
      if (fixture.clock.tick > 30) stop.abort();
    };
    let approaches = 0;
    const result = await createCombatController(fixture.bot, {
      ...navigationFixture(),
      navigate: async (options) => {
        approaches++;
        assert.equal(options.stopSignal?.aborted, false, "stone between bodies prevents melee contact");
        return { status: "stopped", reason: "fixture route unavailable", elapsedMs: 0 };
      },
    }).engage(fixture.target.id, stop.signal, "pursue");
    assert.equal(approaches, 1);
    assert.equal(result.kind, "unreachable", "a real route failure returns instead of looping");
    assert.equal(result.attacks, 0, "do not swing through the ceiling");
  });
}

for (const ticksPerSecond of [20, 10]) for (const obstructionTick of [0, 10, 20]) {
  test(`terrain obstructing a bow at draw tick ${obstructionTick} cancels without release and approaches (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["iron_sword", "bow", "arrow"], { targetDistance: 8, ticksPerSecond });
    let approached = false;
    // Terrain rises in the arrow's path at the test's tick, and is dug away when the approach is cancelled.
    const terrain = new Vec3(3, 65, 0);
    let raised = false;
    const raise = () => {
      raised = true;
      fixture.world.setCell(terrain, "stone");
    };
    if (obstructionTick === 0) raise();
    fixture.script.onWait = () => {
      if (!raised && fixture.clock.tick >= obstructionTick) raise();
    };
    const raycast = fixture.bot.world.raycast;
    const arrowOriginY = 64 + 1.62 - 0.1; // the arrow's trace starts 0.1 below the eye; exposure rays start at the eye
    fixture.bot.world.raycast = (from, direction, range, matcher) => {
      assert.ok(Math.abs(direction.norm() - 1) < 0.000001);
      assert.ok(range >= 0, "a projectile-contact ray may have zero range");
      // After release, projectile-contact rays may start inside the bot and have zero distance.
      if (fixture.shotTicks.length === 0 && Math.abs(from.y - arrowOriginY) < 1e-6)
        assert.ok(range > 0 && range <= 3, "each clear-shot ray covers one arrow tick or its final fraction");
      return raycast(from, direction, range, matcher);
    };
    const navigation = {
      ...navigationFixture(),
      navigate: async (options: Parameters<NavigationRuntime["navigate"]>[0]) => {
        approached = true;
        assert.equal(fixture.bot.usingHeldItem, false, "draw must be cancelled before movement");
        assert.deepEqual(fixture.shotTicks, [], "cancelling must not release an arrow");
        assert.equal(options.stopSignal?.aborted, false, "a carried bow alone cannot stop the obstructed approach");
        fixture.world.setCell(terrain, "air");
        fixture.bot.emit("physicsTick");
        assert.equal(options.stopSignal?.aborted, true, "clear bow range returns physical ownership to combat");
        return { status: "stopped", reason: "combat requested a stop", elapsedMs: 0 } as const;
      },
    };
    fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
    const outcome = await createCombatController(fixture.bot, navigation).engage(
      7,
      new AbortController().signal,
      "pursue",
    );
    assert.equal(outcome.kind, "died");
    assert.equal(approached, true);
    assert.equal(outcome.attacks, 1);
    assert.equal(fixture.shotTicks.length, 1);
  });
}

test("a distant equal-height bow release uses the compensated launch direction", async () => {
  const fixture = combatFixture(["bow", "arrow"], { targetDistance: 24 });
  let lookedAt = new Vec3(0, 0, 0);
  const lookAt = fixture.bot.lookAt;
  fixture.bot.lookAt = async (point, force) => {
    lookedAt = point.clone();
    await lookAt(point, force);
  };
  fixture.script.onShot = () => {
    assert.ok(lookedAt.y > fixture.bot.entity.position.y + 1.62, "release must point upward to compensate arrow drop");
    fixture.combat.kill(fixture.target.id);
  };
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7,
    new AbortController().signal,
    "pursue",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(fixture.shotTicks.length, 1);
});

for (const species of ["skeleton", "blaze"]) {
  for (const rise of [-3, 3]) {
    test(`${species} approach keeps a valid route across a ${rise}-block staircase`, async () => {
      const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 14 });
      fixture.target.name = species;
      fixture.target.metadata = [];
      if (species === "skeleton") Object.defineProperty(fixture.target, "heldItem", { value: { name: "bow" } });
      fixture.bot.entity.position.set(6.5, 64, 0.5);
      let rejectedHeight = false;
      const navigation: NavigationRuntime = {
        ...navigationFixture(),
        navigate: async (options) => {
          // Navigation owns the traversability verdict. A supported staircase
          // must not be reclassified as unreachable solely for changing height.
          fixture.bot.entity.position.set(6.5, 64 + rise, 0.5);
          fixture.bot.emit("physicsTick");
          rejectedHeight = options.stopSignal?.aborted === true;
          fixture.combat.kill(fixture.target.id);
          return { status: "completed", elapsedMs: 1 };
        },
      };
      const result = await createCombatController(fixture.bot, navigation).engage(
        7,
        new AbortController().signal,
        "pursue",
      );
      assert.equal(rejectedHeight, false);
      assert.equal(result.kind, "died");
    });
  }
}

test("an explosive projectile suspends the guard, is deflected, and resumes the same quarry", async () => {
  const { bot, target, script, combat } = combatFixture(["iron_sword", "shield"]);
  let ball: Entity | undefined;
  let reflected = false;
  const stop = new AbortController();
  let ticks = 0;
  script.onWait = () => {
    if (++ticks === 100) stop.abort("Deflection and one resumed melee turn did not settle in the fixture.");
    if (ball !== undefined) return;
    ball = combat.launchFireball(bot.entity.position.offset(6, 1, 0), new Vec3(-0.3, 0, 0));
  };
  script.onAttack = (entity) => {
    if (entity === ball) {
      reflected = true;
      // The server flies the hit ball off along the bot's look (`deflect-fireball`); it bursts far from her.
      combat.explode(bot.entity.position.offset(20, 1, 0));
    } else {
      assert.ok(reflected, "the quarry is attacked only after deflection");
      combat.kill(target.id);
    }
  };
  const controller = createCombatController(bot, navigationFixture());
  let decisions = 0;
  controller.onDecision((event) => {
    if (event.kind === "response" && JSON.stringify(event.evidence).includes('"purpose"') && ++decisions > 12)
      stop.abort("Repeated response decisions without a settled deflection.");
  });
  const explosionListeners = bot._client.listenerCount("explosion");
  const result = await controller.engage(target.id, stop.signal, "hold");
  assert.equal(result.kind, "died", JSON.stringify({ result, launched: ball !== undefined, reflected, ticks }));
  assert.equal(result.targetId, target.id);
  assert.equal(controller.activeEngagement(), null);
  assert.equal(result.attacks, 1);
  assert.equal(result.explosions, 1, "the engagement retains explosions while its fight is suspended for deflection");
  assert.equal(bot._client.listenerCount("explosion"), explosionListeners, "the engagement releases its observation");
});

for (const ticksPerSecond of [20, 10]) for (const sparse of [false, true]) test(`dragon breath ${sparse ? "sparse" : "measured"} releases the guard at ${ticksPerSecond} tps`, async () => {
  const { bot, target, script, entities } = combatFixture(["bow", "arrow", "shield"], { ticksPerSecond });
  target.name = "blaze";
  target.position = bot.entity.position.offset(0, 0, 8);
  target.metadata = [];
  Reflect.set(target.metadata, bot.registry.entitiesByName.blaze!.metadataKeys!.indexOf("flags"), 1);
  script.onWait = () => {
    if (bot.entities[99] !== undefined) return;
    const keys = bot.registry.entitiesByName.area_effect_cloud!.metadataKeys!;
    const metadata: unknown[] = [];
    metadata[keys.indexOf("particle")] = { type: "dragon_breath" };
    metadata[keys.indexOf("waiting")] = true;
    if (!sparse) metadata[keys.indexOf("radius")] = 5;
    entities.spawn({ id: 99, name: "area_effect_cloud", position: bot.entity.position.clone(), metadata });
  };
  const controller = createCombatController(bot, navigationFixture());
  const result = await controller.engage(target.id, new AbortController().signal, "hold");
  assert.equal(result.kind, "defence_required");
  if (result.kind !== "defence_required") throw new Error(JSON.stringify(result));
  assert.match(result.observation, /Dragon hazard/);
  assert.equal(controller.activeEngagement(), null);
  assert.equal(result.attacks, 0);
  entities.remove(target.id);
  assert.equal((await controller.finish(new AbortController().signal)).kind, "unsafe");
  entities.remove(99);
  assert.equal((await controller.finish(new AbortController().signal)).kind, "safe");
});

test("changing the withdrawal budget settles an active End escape before publishing the edit", async () => {
  const { bot, entities } = combatFixture(["shield"]);
  entities.spawn({
    id: 99,
    name: "area_effect_cloud",
    position: bot.entity.position.clone(),
    metadata: { 8: 5, 10: { type: "dragon_breath" } },
  });
  let notifyNavigation!: () => void;
  const navigating = new Promise<void>((resolve) => {
    notifyNavigation = resolve;
  });
  const navigation: NavigationRuntime = {
    ...navigationFixture(),
    navigate: async ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        notifyNavigation();
      }),
  };
  const controller = createCombatController(bot, navigation);
  const escape = controller.runEnd({ kind: "evade" }, new AbortController().signal);
  const cancelled = assert.rejects(escape, /Combat policy changed/);
  await navigating;
  await controller.policy.edit({
    operation: "set",
    expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { evade_timeout_ms: 5_000 } },
    lifetime: { kind: "session" },
    reason: "test",
  });
  await cancelled;
  assert.equal(controller.activeEngagement(), null);
  assert.equal(controller.policy.settling, false);
  assert.equal(controller.policy.combat.evade_timeout_ms, 5_000);
});

/** An End evade whose route holds its rejection until `release()`: the real navigation's release outlasts the teardown that
 *  stops it (cause E, t01524: the engagement ended 9 ms after the runtime close), so the order is the live one. */
function heldEvadeFixture(ticksPerSecond: number) {
  const { bot, entities } = combatFixture(["shield"], { ticksPerSecond });
  entities.spawn({
    id: 99,
    name: "area_effect_cloud",
    position: bot.entity.position.clone(),
    metadata: { 8: 5, 10: { type: "dragon_breath" } },
  });
  let navigateCalls = 0;
  let routeError: ((reason: unknown) => unknown) | null = null;
  let notifyNavigation!: () => void;
  const navigating = new Promise<void>((resolve) => {
    notifyNavigation = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const navigation: NavigationRuntime = {
    ...navigationFixture(),
    navigate: async ({ signal }) =>
      new Promise((_resolve, reject) => {
        navigateCalls++;
        signal!.addEventListener("abort", () => void released.then(() => reject(routeError ? routeError(signal!.reason) : signal!.reason)), { once: true });
        notifyNavigation();
      }),
  };
  const controller = createCombatController(bot, navigation);
  const events: CombatDecision[] = [];
  controller.onDecision((event) => events.push(event));
  // After the controller's own listeners: what the engagement adds must be gone once it is stopped.
  const added = listenersAddedSince(bot);
  const outer = new AbortController();
  const escape = controller.runEnd({ kind: "evade" }, outer.signal);
  return {
    bot, controller, outer, escape, navigating, release, added, events,
    navigateCalls: () => navigateCalls,
    /** The route's rejection once released; the default is the abort's own reason. */
    failRouteWith: (make: (reason: unknown) => unknown) => {
      routeError = make;
    },
  };
}

const connectionClosed = () =>
  new BodyAbort({ kind: "connection_lost" }, "[MINECRAFT_DISCONNECTED] Minecraft runtime closed");

for (const ticksPerSecond of [20, 10]) {
  test(`stop settles an evade engagement the connection aborted first (tps ${ticksPerSecond})`, async () => {
    const evade = heldEvadeFixture(ticksPerSecond);
    const { controller, outer, escape, navigating, release, added, events } = evade;
    const seen = assert.rejects(escape, /\[MINECRAFT_DISCONNECTED\] Minecraft runtime closed/);
    await navigating;
    assert.notEqual(controller.activeEngagement(), null);
    outer.abort(connectionClosed());
    const stopped = controller.stop("hostile contact observer closed");
    release();
    await stopped;
    await seen;
    assert.equal(controller.activeEngagement(), null);
    const eventsAtStop = events.length;
    await fightClock.advance(2 * controller.policy.combat.evade_timeout_ms);
    assert.equal(evade.navigateCalls(), 1, "no second route after the stop");
    assert.equal(events.length, eventsAtStop, "no decision event after the stop settled");
    assert.equal(added("physicsTick"), 0, "the engagement released its tick listener");
  });
}

// The cases below have no server-paced step of their own (the abort ends the engagement): one rate each; the main case above shows both rates alike.
test("stop settles the engagement it aborted itself", async () => {
  const { controller, escape, navigating, release } = heldEvadeFixture(20);
  const seen = assert.rejects(escape, (cause) => cause === "closed");
  await navigating;
  const stopped = controller.stop("closed");
  release();
  await stopped;
  await seen;
  assert.equal(controller.activeEngagement(), null);
});

const otherAborts: readonly (readonly [string, () => BodyAbort])[] = [
  ["cancelled", () => new BodyAbort({ kind: "cancelled", by: "model" }, "Cancelled by the model.")],
  ["death", () => new BodyAbort({ kind: "death" }, "The bot died.")],
  ["dimension_changed", () => new BodyAbort({ kind: "dimension_changed", from: "minecraft:overworld", to: "minecraft:the_end" }, "The bot changed dimension.")],
  ["reflex_limit", () => new BodyAbort({ kind: "reflex_limit", reflex: "dragon_reflex", limit: "ceiling", elapsedMs: 0, elapsedTicks: 2_400 }, "dragon_reflex reached its ceiling.")],
  ["preempted", () => new BodyAbort({ kind: "preempted", by: "hunger_reflex" }, "Preempted by hunger_reflex.")],
  ["policy_changed", () => new BodyAbort({ kind: "policy_changed", revision: "r1" }, "Combat policy changed.")],
];
for (const [kind, make] of otherAborts)
  test(`stop settles an engagement a ${kind} abort ended first`, async () => {
    const { controller, outer, escape, navigating, release } = heldEvadeFixture(20);
    const abort = make();
    const seen = assert.rejects(escape, (cause) => cause === abort);
    await navigating;
    outer.abort(abort);
    const stopped = controller.stop("closed");
    release();
    await stopped;
    await seen;
    assert.equal(controller.activeEngagement(), null);
  });

test("stop still throws a non-abort failure", async () => {
  const evade = heldEvadeFixture(20);
  const { controller, escape, navigating, release } = evade;
  evade.failRouteWith(() => new Error("boom"));
  const seen = assert.rejects(escape, /boom/);
  await navigating;
  const stopped = assert.rejects(controller.stop("closed"), /boom/);
  release();
  await stopped;
  await seen;
  assert.equal(controller.activeEngagement(), null);
});

test("stop settles an engagement a nested body abort ended", async () => {
  const evade = heldEvadeFixture(20);
  const { controller, escape, navigating, release } = evade;
  // Not the signal's reason: a claim inside the route ended on its own abort.
  evade.failRouteWith(() => new BodyAbort({ kind: "cancelled", by: "runtime" }, "nested claim ended"));
  const seen = assert.rejects(escape, /nested claim ended/);
  await navigating;
  const stopped = controller.stop("closed");
  release();
  await stopped;
  await seen;
  assert.equal(controller.activeEngagement(), null);
});

test("a policy edit settles an evade a body abort already ended", async () => {
  const { controller, outer, escape, navigating, release } = heldEvadeFixture(20);
  const seen = assert.rejects(escape, /The bot died\./);
  await navigating;
  outer.abort(new BodyAbort({ kind: "death" }, "The bot died."));
  // Listeners start in one map, in order: this one runs once the controller's listener has entered `stop`.
  controller.policy.onChange(() => release());
  await controller.policy.edit({
    operation: "set",
    expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { evade_timeout_ms: 5_000 } },
    lifetime: { kind: "session" },
    reason: "test",
  });
  await seen;
  assert.equal(controller.policy.settling, false);
  assert.equal(controller.activeEngagement(), null);
});

test("an optional cover route failure leaves ordinary combat available", async () => {
  const { CoverFight } = await import("../../responses/fight/cover.js");
  const fixture = blazePreflightFixture(["iron_sword"]);
  for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++)
    for (let y = 64; y <= 72; y++) fixture.world.load({ x, y, z }, { stateId: 0, traits: { empty: true } });
  armWithBow(fixture.target);
  let attempts = 0;
  const position = {
    plan: null, canEstablish: true, adoptExisting: () => {},
    threats: () => [positionThreat(fixture.bot, fixture.target)],
    planCover: () => ({ kind: "ready" }),
  };
  const scene = {
    bot: fixture.bot, target: fixture.target, position, navigation: fixture.navigation,
    movement: "pursue", protectedProgress: { leave: () => {} },
    reportDecision: () => {},
  } as unknown as ConstructorParameters<typeof CoverFight>[0];
  const weapons = { contact: () => null, currentLoadout: () => ({ shield: null }) } as unknown as ConstructorParameters<typeof CoverFight>[1];
  const cover = new CoverFight(scene, weapons, {} as ConstructorParameters<typeof CoverFight>[2]);
  Object.assign(cover, { establishCover: async () => {
    attempts++; position.canEstablish = false;
    return { kind: "unreachable", reason: "Cover position approach stopped: no path" };
  } });
  assert.deepEqual(await cover.keepPosition(new AbortController().signal), { kind: "proceed" });
  assert.equal(attempts, 1);
  assert.deepEqual(await cover.keepPosition(new AbortController().signal), { kind: "proceed" });
  assert.equal(attempts, 1, "unchanged rejected cover does not retry");
});

test("carrying a shield does not slow a clear chase between volleys", async () => {
  const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 8 });
  let approaches = 0;
  const navigation = {
    ...navigationFixture(),
    navigate: async (options: Parameters<NavigationRuntime["navigate"]>[0]) => {
      approaches++;
      assert.equal(options.movements?.allowSprinting, true);
      assert.equal(fixture.bot.usingHeldItem, false);
      fixture.target.position.x = 2;
      return { status: "completed", elapsedMs: 0 } as const;
    },
  };
  fixture.script.onAttack = () => {
    assert.equal(fixture.bot.usingHeldItem, true, "restore guard for contact");
    fixture.combat.kill(fixture.target.id);
  };
  const result = await createCombatController(fixture.bot, navigation).engage(7, new AbortController().signal, "pursue");
  assert.equal(result.kind, "died");
  assert.equal(approaches, 1);
});

for (const interruptTick of [10, 20]) test(`a newly visible drawing skeleton at bow tick ${interruptTick} cancels the shot and guards`, async () => {
  const fixture = combatFixture(["bow", "arrow", "shield"], { targetDistance: 12 });
  Object.assign(fixture.bot.entity, { width: 0.6, height: 1.8 });
  let skeleton: ReturnType<typeof armWithBow> | undefined;
  let drawingTicks = 0;
  fixture.script.onWait = () => {
    if (!fixture.timeline.includes("item-use")) return;
    drawingTicks++;
    if (drawingTicks === interruptTick) skeleton = armWithBow(fixture.entities.spawn({ id: 9, name: "skeleton", height: 1.99, width: 0.6, position: new Vec3(0, 64, 8), headYaw: 0, pitch: 0 }));
    skeleton?.drawing(drawingTicks >= interruptTick && drawingTicks < interruptTick + 8);
  };
  fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7, new AbortController().signal, "pursue",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 1);
  assert.equal(fixture.shotTicks.length, 1, "cancelling the first draw must not release an arrow");
  assert.ok(fixture.timeline.indexOf("slot:1") < fixture.timeline.indexOf("shield-up"), JSON.stringify(fixture.timeline));
  assert.equal(fixture.timeline.filter(event => event === "item-use").length, 2);
  assert.ok(fixture.shotTicks[0]! >= interruptTick + 8 + 20, "shoot only after the threat clears and a fresh draw completes");
});

test("a known late skeleton draw leaves time to release and restore protection", async () => {
  const fixture = combatFixture(["bow", "arrow", "shield"], { targetDistance: 12 });
  await fixture.warm();
  Object.assign(fixture.bot.entity, { width: 0.6, height: 1.8 });
  const skeleton = armWithBow(fixture.entities.spawn({ id: 9, name: "skeleton", height: 1.99, width: 0.6, position: new Vec3(0, 64, 8), headYaw: 0, pitch: 0 }));
  let drawingTicks = 0;
  fixture.script.onWait = () => {
    if (fixture.timeline.includes("item-use") && ++drawingTicks === 10) skeleton.drawing(true);
  };
  fixture.script.onShot = () => {
    assert.equal(drawingTicks, 20);
    skeleton.drawing(false);
    fixture.combat.kill(fixture.target.id);
  };
  const outcome = await createCombatController(fixture.bot, navigationFixture()).engage(
    7, new AbortController().signal, "pursue",
  );
  assert.equal(outcome.kind, "died");
  assert.equal(fixture.shotTicks.length, 1);
  assert.equal(fixture.timeline.includes("slot:1"), false, "the safe shot is not cancelled");
});

// A call-off (plan 2026-12-05-pvp-by-relationship-w1 T3): the caller's own signal ends the engagement as `called_off`, wherever the
// fight is, and hands the body back. The request's `signal` alone stays `cancelled`; the next `engage` finds the controller free.
for (const ticksPerSecond of [20, 10]) {
  test(`a call-off fired in the swing ends called_off, hands the body back and the next engage starts (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"], { ticksPerSecond });
    const callOff = new AbortController();
    fixture.script.onAttack = () => callOff.abort("called off");
    const controller = createCombatController(fixture.bot, navigationFixture());
    const watch = watchFightListeners(fixture.bot);
    const outcome = await controller.engage(7, new AbortController().signal, "hold", { callOff: callOff.signal });
    assert.equal(outcome.kind, "called_off", `the old code answered ${outcome.kind}`);
    assert.equal(outcome.attacks, 1, "the swing already made stays counted");
    await assertBodyHandedBack(fixture, controller, watch);
    await assertNextEngagementStarts(fixture, controller);
  });

  // The route ends with the abort reason, or with a plain error of its own (a pathfinder torn down): both are the call-off, never a rejection.
  for (const routeFailure of ["the abort reason", "a plain error"] as const)
  test(`a call-off fired in the chase ends called_off while the route is handed back, the route failing with ${routeFailure} (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"], { targetDistance: 7, ticksPerSecond });
    const callOff = new AbortController();
    let routes = 0;
    const navigation = {
      ...navigationFixture(),
      navigate: async ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          routes++;
          signal!.addEventListener("abort", () => reject(routeFailure === "a plain error" ? new Error("route torn down: the pathfinder stopped") : signal!.reason), { once: true });
          callOff.abort("called off");
        }),
    } as unknown as NavigationRuntime;
    const controller = createCombatController(fixture.bot, navigation);
    const watch = watchFightListeners(fixture.bot);
    const outcome = await controller.engage(7, new AbortController().signal, "pursue", { callOff: callOff.signal });
    assert.equal(routes, 1, "the call-off came while the route ran");
    assert.equal(outcome.kind, "called_off", `the old code answered ${outcome.kind}`);
    assert.equal(outcome.attacks, 0);
    await assertBodyHandedBack(fixture, controller, watch);
    fixture.target.position.x = 2;
    await assertNextEngagementStarts(fixture, controller);
  });

  test(`a call-off fired in the recovery whose work then fails with a plain error ends called_off, never a rejection (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"], { ticksPerSecond });
    fixture.combat.setHealth(9);
    const callOff = new AbortController();
    let routes = 0;
    // The recovery's own work fails with something that is not the abort reason: a route torn down by the call-off.
    const navigation = {
      ...navigationFixture(),
      navigate: async () => {
        routes++;
        callOff.abort("called off");
        throw new Error("route torn down: the pathfinder stopped");
      },
    } as unknown as NavigationRuntime;
    const controller = createCombatController(fixture.bot, navigation);
    const outcome = await controller.engage(7, new AbortController().signal, "pursue", { callOff: callOff.signal }).then(
      (value) => value,
      (cause) => ({ kind: "rejected", cause }) as const,
    );
    assert.ok(routes > 0, "the recovery routed, so the plain error came inside it");
    assert.equal(outcome.kind, "called_off", `answered ${outcome.kind}: ${"cause" in outcome ? String(outcome.cause) : ""}`);
  });

  for (const quarry of ["hostile mob", "player"] as const)
  test(`a call-off fired in the recovery of a pursuit of a ${quarry} ends called_off and records the recovery, no swing (${ticksPerSecond} tps)`, async () => {
    // A pursuit below the engage bar recovers first (the player floor is a subject of this task); the call-off comes while the recovery holds.
    const fixture = combatFixture(["iron_sword", "shield"], { ticksPerSecond });
    if (quarry === "hostile mob") fixture.target.kind = "Hostile mobs";
    const targetId = quarry === "player" ? fixture.entities.spawn({ id: 9, name: "player", username: "Rival", position: new Vec3(2, 64, 0) }).id : 7;
    fixture.combat.setHealth(9);
    const callOff = new AbortController();
    const controller = createCombatController(fixture.bot, navigationFixture());
    const decisions: CombatDecision[] = [];
    controller.onDecision((event) => {
      decisions.push(event);
      if (event.kind === "recovery" && event.state === "started") callOff.abort("called off");
    });
    const watch = watchFightListeners(fixture.bot);
    const outcome = await controller.engage(targetId, new AbortController().signal, "pursue", { callOff: callOff.signal });
    assert.ok(decisions.some((event) => event.kind === "recovery" && event.state === "started"), "the call-off came inside the recovery");
    assert.equal(outcome.kind, "called_off", `the old code answered ${outcome.kind}`);
    assert.equal(outcome.attacks, 0);
    assert.equal(fixture.attackTicks.length, 0, "no swing before the floor is met");
    await assertBodyHandedBack(fixture, controller, watch);
    // The recovery's end is the state furthest from a neutral body: the next engagement must still start.
    fixture.combat.setHealth(20);
    await assertNextEngagementStarts(fixture, controller);
  });

  test(`a call-off fired in a guard volley waits for no guard to end: called_off, shield lowered (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["bow", "arrow", "shield"], { targetDistance: 26, ticksPerSecond });
    fixture.target.name = "blaze";
    fixture.target.metadata = [];
    fixture.entities.spawn({ id: 8, name: "small_fireball", width: 0.3125, position: new Vec3(20, 65, 0), velocity: new Vec3(-0.5, 0, 0) });
    const callOff = new AbortController();
    fixture.script.onWait = () => {
      if (fixture.clock.tick === 12) callOff.abort("called off");
    };
    fixture.script.onShot = () => fixture.combat.kill(fixture.target.id);
    const controller = createCombatController(fixture.bot, navigationFixture());
    const watch = watchFightListeners(fixture.bot);
    const outcome = await controller.engage(7, new AbortController().signal, "hold", { callOff: callOff.signal });
    assert.equal(outcome.kind, "called_off", `the old code answered ${outcome.kind}`);
    assert.equal(fixture.shotTicks.length, 0, "no volley after the call-off");
    // The fireball stays in flight to tick 30 (the sibling goal_met test waits for it): a call-off does not wait for the guard.
    assert.ok(fixture.clock.tick < 30, `the engagement ended at tick ${fixture.clock.tick}, after the guard it was called off in`);
    await assertBodyHandedBack(fixture, controller, watch);
    fixture.entities.remove(8);
    await assertNextEngagementStarts(fixture, controller);
  });

  test(`a call-off already fired before the engage ends it called_off with no swing (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"], { ticksPerSecond });
    fixture.script.onAttack = () => assert.fail("a called-off engagement must not swing");
    const controller = createCombatController(fixture.bot, navigationFixture());
    const watch = watchFightListeners(fixture.bot);
    const outcome = await controller.engage(7, new AbortController().signal, "hold", { callOff: AbortSignal.abort("called off") });
    assert.equal(outcome.kind, "called_off");
    assert.equal(outcome.attacks, 0);
    await assertBodyHandedBack(fixture, controller, watch);
  });

  test(`the request's own signal alone stays cancelled and both signals answer called_off (${ticksPerSecond} tps)`, async () => {
    for (const fired of ["signal", "both"] as const) {
      const fixture = combatFixture(["iron_sword", "shield"], { ticksPerSecond });
      const request = new AbortController();
      const callOff = new AbortController();
      fixture.script.onAttack = () => {
        request.abort("request cancelled");
        if (fired === "both") callOff.abort("called off");
      };
      const controller = createCombatController(fixture.bot, navigationFixture());
      const watch = watchFightListeners(fixture.bot);
      const outcome = await controller.engage(7, request.signal, "hold", { callOff: callOff.signal });
      assert.equal(outcome.kind, fired === "signal" ? "cancelled" : "called_off", fired);
      await assertBodyHandedBack(fixture, controller, watch);
    }
  });

  test(`a call-off never fired changes nothing: the fight runs to the target's death (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"], { ticksPerSecond });
    fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
    const controller = createCombatController(fixture.bot, navigationFixture());
    const watch = watchFightListeners(fixture.bot);
    const outcome = await controller.engage(7, new AbortController().signal, "hold", { callOff: new AbortController().signal });
    assert.equal(outcome.kind, "died");
    await assertBodyHandedBack(fixture, controller, watch);
  });
}

/** The listeners a fight adds to the bot and to its packet client, taken before `engage`. */
function watchFightListeners(bot: Bot) {
  return { added: listenersAddedSince(bot), packetsAdded: listenersAddedSince(bot._client) };
}

/**
 * The state an ended engagement leaves (`test-writing` T6): no engagement, the body neutral (shield down, controls
 * released once), none of the events the fight listens to still listened to, and nothing firing after the old quarry
 * deadline has passed on the clock.
 */
async function assertBodyHandedBack(
  fixture: ReturnType<typeof combatFixture>, controller: ReturnType<typeof createCombatController>, watch: ReturnType<typeof watchFightListeners>,
): Promise<void> {
  const assertReleased = () => {
    assert.equal(controller.activeEngagement(), null);
    assert.equal(fixture.bot.usingHeldItem, false, "shield lowered");
    assert.equal(fixture.activeControls.size, 0, "controls released");
    assert.ok(fixture.controlsCleared.count <= 1, "at most one cleanup for the ended fight (none when no fight began)");
    for (const event of ["physicsTick", "entityHurt", "entityDead", "entityGone", "entitySwingArm", "death", "health"] as const) assert.equal(watch.added(event), 0, event);
    for (const event of ["damage_event", "entity_status", "explosion"]) assert.equal(watch.packetsAdded(event), 0, event);
  };
  assertReleased();
  const [attacks, cleanups] = [fixture.attackTicks.length, fixture.controlsCleared.count];
  await fightClock.advance(serverPacedWallMs(DEFAULT_COMBAT_POLICY.quarry_wait_ticks) + 50);
  assertReleased();
  assert.deepEqual([fixture.attackTicks.length, fixture.controlsCleared.count], [attacks, cleanups], "nothing swings or cleans up again after the old deadline");
}

/** After a call-off the next engagement starts: the target dies at its first swing. */
async function assertNextEngagementStarts(fixture: ReturnType<typeof combatFixture>, controller: ReturnType<typeof createCombatController>): Promise<void> {
  fixture.script.onAttack = () => fixture.combat.kill(fixture.target.id);
  const next = await controller.engage(7, new AbortController().signal, "hold");
  assert.equal(next.kind, "died", "the engagement after a call-off is not refused as already engaged");
}

// The health floor reaches a player target (plan 2026-12-05-pvp-by-relationship-w1 T3): a pursuit of a player under `engage_min_health`
// recovers first, as one of a hostile mob does; a passive animal never had the floor.
for (const ticksPerSecond of [20, 10]) {
  test(`a player pursuit below engage_min_health recovers first and swings no hit (${ticksPerSecond} tps)`, async () => {
    const fixture = combatFixture(["iron_sword", "shield"], { ticksPerSecond });
    const rival = fixture.entities.spawn({ id: 9, name: "player", username: "Rival", position: new Vec3(2, 64, 0) });
    fixture.combat.setHealth(10);
    fixture.script.onAttack = () => fixture.combat.kill(rival.id);
    const controller = createCombatController(fixture.bot, navigationFixture());
    await forbidRecovery(controller);
    const outcome = await controller.engage(rival.id, new AbortController().signal, "pursue");
    assert.equal(outcome.kind, "capability_blocked", `the old code answered ${outcome.kind}`);
    assert.equal(outcome.attacks, 0, "no swing under the floor");
    assert.equal(fixture.attackTicks.length, 0);
  });

  // Each row fights at once under a policy that refuses to recover: only the floor can stop it. Rows sit on both sides of
  // the floor (10 and 12 of 12) and on the two species and two movements the floor tells apart.
  for (const row of [
    { name: "a player pursuit at the floor", quarry: "player", movement: "pursue", health: DEFAULT_COMBAT_POLICY.engage_min_health },
    { name: "a passive pursuit under it", quarry: "sheep", movement: "pursue", health: 10 },
    { name: "a player held in contact defence under it", quarry: "player", movement: "hold", health: 10 },
  ] as const)
    test(`${row.name}: the health floor does not stop the fight (${ticksPerSecond} tps)`, async () => {
      const fixture = combatFixture(["iron_sword", "shield"], { ticksPerSecond });
      const quarry = fixture.entities.spawn({ id: 9, name: row.quarry, ...(row.quarry === "player" && { username: "Rival" }), position: new Vec3(2, 64, 0) });
      fixture.combat.setHealth(row.health);
      fixture.script.onAttack = () => fixture.combat.kill(quarry.id);
      const controller = createCombatController(fixture.bot, navigationFixture());
      await forbidRecovery(controller);
      const outcome = await controller.engage(quarry.id, new AbortController().signal, row.movement);
      assert.equal(outcome.kind, "died");
      assert.equal(outcome.attacks, 1);
    });
}
