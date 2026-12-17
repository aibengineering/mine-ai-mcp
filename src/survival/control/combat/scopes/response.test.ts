import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { addItemsToServerTag } from "../../../../test-support/datapack-tags.js";
import { createFakeBot, itemOf } from "../../../../test-support/fake-bot/index.js";
import { DEFAULT_SURVIVAL_POLICY } from "../../../policy/contract.js";
import { Answered } from "../../../state/answered.js";
import { responseScope } from "./response.js";

test("a fight scope is the target id alone; movement keeps its facts and a new bow changes them", () => {
  const { bot, inventory } = createFakeBot({ carried: { iron_sword: 1 },
    entities: { 7: { name: "skeleton", position: new Vec3(6, 68, 0) } } });
  for (const kind of ["fight", "deflect"] as const) {
    const scope = responseScope(bot, () => DEFAULT_SURVIVAL_POLICY, kind, 7);
    assert.equal(scope.scope, "target:7");
    const before = scope.facts();
    bot.entity.position.x++;
    bot.entities[7]!.position.x++;
    assert.deepEqual(scope.facts(), before);
    assert.deepEqual(responseScope(bot, () => DEFAULT_SURVIVAL_POLICY, kind, 7).facts(), before);
    inventory.updateSlot(37, itemOf(bot.registry, "bow"));
    if (kind === "fight") assert.notDeepEqual(scope.facts(), before);
    else assert.deepEqual(scope.facts(), before);
  }
});

/** The weapon names a fight scope records as facts (the trace the model and the answered-response check read). */
function fightWeapons(carried: Record<string, number>, datapackSwords: readonly string[] = []) {
  const harness = createFakeBot({ carried });
  const { bot } = harness;
  if (datapackSwords.length > 0) addItemsToServerTag(harness, "swords", datapackSwords);
  const facts = responseScope(bot, () => DEFAULT_SURVIVAL_POLICY, "fight", 7).facts() as { weapons: { name: string; available: boolean }[] };
  return facts.weapons.map((weapon) => weapon.name);
}

test("the response trace lists every vanilla bow, arrow, sword, axe and shield, and no other tool", () => {
  const carried = { bow: 1, crossbow: 1, arrow: 16, tipped_arrow: 4, spectral_arrow: 4, wooden_sword: 1, netherite_sword: 1, iron_axe: 1, shield: 1, iron_pickaxe: 1, bread: 3, cobblestone: 8 };
  assert.deepEqual(fightWeapons(carried), ["arrow", "bow", "crossbow", "iron_axe", "netherite_sword", "shield", "spectral_arrow", "tipped_arrow", "wooden_sword"]);
});

test("the response trace lists an item a datapack adds to the swords family", () => {
  assert.deepEqual(fightWeapons({ stick: 1, iron_pickaxe: 1 }, ["stick"]), ["stick"]);
});

test("the response trace is empty for a hide scope", () => {
  const { bot } = createFakeBot({ carried: { iron_sword: 1 } });
  const facts = responseScope(bot, () => DEFAULT_SURVIVAL_POLICY, "hide").facts() as { weapons: unknown[] };
  assert.deepEqual(facts.weapons, []);
});

test("a fight failure for target 7 stays retained until prefer_ranged changes; only that change re-admits the target", () => {
  const { bot } = createFakeBot({ carried: { iron_sword: 1 },
    entities: { 7: { name: "zombie", position: new Vec3(6, 68, 0) } } });
  let combat = DEFAULT_SURVIVAL_POLICY.combat;
  const policy = () => ({ ...DEFAULT_SURVIVAL_POLICY, combat });
  const answered = new Answered();
  answered.remember(responseScope(bot, policy, "fight", 7), { kind: "unreachable", why: "fixture" });
  for (const kind of ["hide", "evade", "deflect"] as const) answered.remember(responseScope(bot, policy, kind, 7), { kind: "unreachable", why: "fixture" });
  assert.ok(answered.find("combat.fight", "target:7"));
  assert.ok(answered.find("combat.fight", "target:7"), "an unchanged preference retains the failure");
  combat = { ...combat, prefer_ranged: !combat.prefer_ranged };
  assert.equal(answered.find("combat.fight", "target:7"), null);
  for (const kind of ["hide", "evade", "deflect"] as const) {
    assert.ok(answered.find(`combat.${kind}`, kind === "deflect" ? "target:7" : `cell:${bot.entity.position.floored()}`), kind);
  }
});
