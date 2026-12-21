// Fight preference retains contact, equipment permissions and bystander safety.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, itemOf, type FakeEntitySpec } from "../../../test-support/fake-bot/index.js";
import { DEFAULT_SURVIVAL_POLICY } from "../../policy/contract.js";
import type { CombatPolicy } from "../../policy/combat/contract.js";
import { NO_FOES } from "../../state/foe-marks.js";
import { MELEE_RANGE } from "../../weapons/equipment.js";
import { canMeleeTarget, meleeDistance } from "../../weapons/melee.js";
import { TargetMotion } from "../../weapons/target-motion.js";
import type { FightScene } from "./scene.js";
import { FightWeapons } from "./weapons.js";

/** Selection reads the shared fake's real registry, entity bodies, raycaster and inventory window. */
function fixture(options: { combat?: Partial<CombatPolicy>; target?: string; x?: number; arrows?: number;
  hold?: boolean; plan?: boolean; explosive?: boolean; bystander?: boolean } = {}) {
  const entities: Record<number, FakeEntitySpec> = {
    7: { name: options.target ?? "zombie", position: new Vec3(options.x ?? 4.5, 64, 0.5), width: 1 },
  };
  if (options.explosive) entities[8] = { name: "creeper", position: new Vec3(5.5, 64, 0.5) };
  if (options.bystander) entities[9] = { name: "cow", position: new Vec3(0.5, 64, 1.5) };
  const harness = createFakeBot({
    position: new Vec3(0.5, 64, 0.5),
    carried: { diamond_sword: 1, iron_axe: 1, bow: 1, arrow: options.arrows ?? 1, shield: 1 },
    entities,
  });
  const { bot } = harness;
  if (options.target === "skeleton") bot.entities[7]!.setEquipment(0, itemOf(bot.registry, "bow"));
  const scene = {
    bot, target: bot.entities[7]!, dead: new Set<number>(),
    movement: options.hold ? "hold" : "pursue", position: { plan: options.plan ? {} : null },
    perception: { read: () => [], resolvedIds: new Set<number>(), attackerIds: new Set<number>(), foes: NO_FOES }, targetMotion: new TargetMotion(),
    policy: { ...DEFAULT_SURVIVAL_POLICY, combat: { ...DEFAULT_SURVIVAL_POLICY.combat, ...options.combat } },
  } as unknown as FightScene;
  return { ...harness, scene, weapons: new FightWeapons(scene, { recoverFooting: async () => {}, returnToCover: () => false }) };
}

test("preference bows outside exact contact, switches to shielded melee on contact or arrow loss", () => {
  const { bot, scene, weapons, inventory } = fixture({ combat: { prefer_ranged: true }, x: 4.000_001 });
  assert.ok(meleeDistance(bot, scene.target) > MELEE_RANGE);
  assert.equal(weapons.currentLoadout().kind, "bow");
  assert.equal(weapons.currentLoadout().shield?.name, "shield");
  scene.target.position.x = 4;
  assert.equal(meleeDistance(bot, scene.target), MELEE_RANGE);
  assert.equal(canMeleeTarget(bot, scene.target), true);
  assert.equal(weapons.currentLoadout().kind, "melee");
  assert.equal(weapons.currentLoadout().weapon?.name, "diamond_sword");
  assert.equal(weapons.currentLoadout().shield?.name, "shield");
  scene.target.position.x = 4.000_001;
  assert.equal(weapons.currentLoadout().kind, "bow");
  inventory.tossStack(bot.inventory.items().find(item => item.name === "arrow")!);
  assert.equal(weapons.currentLoadout().kind, "melee", "the next turn re-reads the spent arrow");
});

test("preference cannot use a forbidden bow, missing arrows, or arrows against an enderman", () => {
  for (const options of [
    { combat: { prefer_ranged: true, bow: false } },
    { combat: { prefer_ranged: true }, arrows: 0 },
    { combat: { prefer_ranged: true }, target: "enderman", x: 12.5 },
  ]) assert.equal(fixture(options).weapons.currentLoadout().kind, "melee", JSON.stringify(options));
});

test("default preference retains open-ground, holding, shooter and explosive-neighbour selection", () => {
  for (const { options, want } of [
    { options: {}, want: "melee" },
    { options: { x: 12.5 }, want: "bow" },
    { options: { hold: true }, want: "bow" },
    { options: { plan: true }, want: "bow" },
    { options: { target: "skeleton" }, want: "bow" },
    { options: { explosive: true, x: 2.5 }, want: "bow" },
  ]) assert.equal(fixture(options).weapons.currentLoadout().kind, want, JSON.stringify(options));
});

test("preference never equips a sweeping sword beside a bystander or restores a forbidden shield", () => {
  for (const prefer_ranged of [false, true]) {
    const f = fixture({ bystander: true, x: 2.5, combat: { prefer_ranged, shield: false } });
    assert.equal(f.weapons.currentLoadout().weapon?.name, "iron_axe");
    assert.equal(f.weapons.currentLoadout().shield, null);
  }
});
