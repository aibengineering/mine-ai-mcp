// The crystal approach and return keep the same terrain permissions and protected geometry.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime } from "../../../navigation/index.js";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import { DEFAULT_SURVIVAL_POLICY } from "../../policy/contract.js";
import type { CrystalStaircase } from "../../positioning/combat/crystal-staircase.js";
import { crystalReturnMovements } from "./crystal-return-policy.js";

const pedestal = new Vec3(0, 65, 0), tower = new Vec3(0, 63, 0);
const tread = new Vec3(1, 63, 0), opening = new Vec3(1, 64, 0), outside = new Vec3(2, 63, 0);
const staircase: CrystalStaircase = {
  pedestal, tower: [tower], stance: opening, covered: true, foot: opening, pillarBlocks: 2,
  box: { min: tower, max: opening },
  cells: [{ position: tread, blockName: "cobblestone" }, { position: opening, blockName: "air" }],
};

for (const approach of ["pillar", "staircase"] as const)
  for (const dig of [false, true]) for (const place of [false, true]) {
    test(`${approach} return preserves dig=${dig} and place=${place}`, () => {
      const { bot } = createFakeBot({ carried: { cobblestone: 8 } });
      const defaults = DEFAULT_SURVIVAL_POLICY;
      const policy = { ...defaults, combat: { ...defaults.combat, terrain: { dig, place } } };
      const movements = crystalReturnMovements(bot, policy, { approach, pedestal, staircase });
      assert.equal(movements.allowDigging, dig);
      assert.equal(movements.allowPlacing, approach === "pillar" && place);
      assert.equal(movements.scaffold?.itemType ?? null,
        approach === "pillar" && place ? bot.registry.itemsByName.cobblestone!.id : null);
      const base = createMovements(bot);
      assert.equal(movements.allowParkour, base.allowParkour);
      assert.equal(movements.allowSprinting, base.allowSprinting);
      assert.equal(movements.maximumDrop, base.maximumDrop);
      assert.equal(Object.isFrozen(movements), true);
    });
  }

for (const plan of [null, staircase]) test(`return protects exactly pedestal, tower and solid treads with plan=${!!plan}`, async () => {
  const cells = Object.fromEntries([pedestal, tower, tread, opening, outside].map(p => [p.toArray().join(","), "cobblestone"]));
  const { bot } = createFakeBot({ groundY: 60, cells, carried: { diamond_pickaxe: 1 } });
  await using runtime = createNavigationRuntime(bot);
  const movements = crystalReturnMovements(bot, DEFAULT_SURVIVAL_POLICY, { approach: "pillar", pedestal, staircase: plan });
  const answers = [pedestal, tower, tread, opening, outside].map(position => {
    const block = runtime.world.blockAt(position.x, position.y, position.z);
    return [movements.evaluateBreak(block, position, runtime.world).decision.kind,
      movements.confirmBreak(block, position, runtime.world).kind];
  });
  assert.deepEqual(answers, [
    ["prohibited", "prohibited"],
    [plan ? "prohibited" : "penalized", plan ? "prohibited" : "allowed"],
    [plan ? "prohibited" : "penalized", plan ? "prohibited" : "allowed"],
    ["penalized", "allowed"], ["penalized", "allowed"],
  ]);
});

test("an existing return policy reads scaffold stock again after the inventory changes", () => {
  const { bot, inventory } = createFakeBot({ carried: { cobblestone: 8, netherrack: 4 } });
  const movements = crystalReturnMovements(bot, DEFAULT_SURVIVAL_POLICY, { approach: "pillar", pedestal, staircase });
  assert.equal(movements.scaffold?.itemType, bot.registry.itemsByName.cobblestone!.id);
  inventory.toss(bot.registry.itemsByName.cobblestone!.id, 8);
  assert.equal(movements.scaffold?.itemType, bot.registry.itemsByName.netherrack!.id);
  inventory.toss(bot.registry.itemsByName.netherrack!.id, 4);
  assert.equal(movements.scaffold, null);
});
