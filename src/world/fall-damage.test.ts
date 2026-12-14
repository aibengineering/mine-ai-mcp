import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { admissible, bodyFallRule, fallBudget, fallDamage } from "./fall-damage.js";

const VANILLA = { safe: 3, multiplier: 1 };

test("fall damage and admission tables: the critical line, safe distance, fractional rounding and zero multiplier", () => {
  // Health/critical line: strict admission (`damage < budget`), budget null at or below the line (N1: 20/8, 15 blocks flips under `<=`).
  for (const [health, critical, blocks, damage, allowed] of [
    [20, 8, 14, 11, true], [20, 8, 15, 12, false],
    [10, 8, 4, 1, true], [10, 8, 5, 2, false],
    [9, 8, 3, 0, true], [9, 8, 4, 1, false],
    [8, 8, 0, 0, false], [7, 8, 0, 0, false],
  ] as const) {
    assert.equal(fallDamage(blocks, VANILLA), damage);
    assert.equal(admissible(blocks, VANILLA, fallBudget(health, critical)), allowed, `${health}/${critical}, ${blocks} blocks`);
  }
  assert.equal(fallBudget(8, 8), null);
  assert.equal(fallBudget(7, 8), null);
  assert.equal(fallBudget(20, 8), 12);
  // The body's own safe distance and rule: damage rounds up, below-safe is 0, a zero multiplier makes any drop free.
  const SAFER = { safe: 5, multiplier: 1 };
  for (const [blocks, rule, budget, damage, allowed] of [
    [16, SAFER, 12, 11, true], [17, SAFER, 12, 12, false],
    [3.1, VANILLA, 12, 1, true], [1, VANILLA, 12, 0, true],
    [6, { safe: 3, multiplier: 0.5 }, 12, 2, true],
    [320, { safe: 3, multiplier: 0 }, 1, 0, true],
  ] as const) {
    assert.equal(fallDamage(blocks, rule), damage, `${blocks} blocks, safe ${rule.safe}, x${rule.multiplier}`);
    assert.equal(admissible(blocks, rule, budget), allowed, `${blocks} blocks, safe ${rule.safe}, x${rule.multiplier}, budget ${budget}`);
  }
});

test("the body falls with registry defaults until its own attributes arrive", () => {
  const { bot } = createFakeBot();
  const entity = bot.entity as typeof bot.entity & { attributes: Record<string, { value: number; modifiers: { uuid: string; amount: number; operation: number }[] }> };
  assert.deepEqual(bodyFallRule(bot), VANILLA);
  // Mineflayer entities.js:599-605 retains each packet's value and modifiers under its key.
  entity.attributes = {
    "generic.safe_fall_distance": { value: 3, modifiers: [{ uuid: "added", amount: 2, operation: 0 }] },
    "generic.fall_damage_multiplier": { value: 1, modifiers: [{ uuid: "base", amount: 0.5, operation: 1 }, { uuid: "total", amount: 1, operation: 2 }] },
  };
  assert.deepEqual(bodyFallRule(bot), { safe: 5, multiplier: 3 });
  delete entity.attributes["generic.fall_damage_multiplier"];
  assert.deepEqual(bodyFallRule(bot), { safe: 5, multiplier: 1 });
  entity.attributes["generic.fall_damage_multiplier"] = { value: 0, modifiers: [] };
  assert.equal(bodyFallRule(bot).multiplier, 0);
});

test("the body's attribute operations apply in Mineflayer's order: base 3, op0 +2, op1 +0.5, op2 +1 => 15", () => {
  const { bot } = createFakeBot();
  const entity = bot.entity as typeof bot.entity & { attributes: Record<string, { value: number; modifiers: { uuid: string; amount: number; operation: number }[] }> };
  // (3 + 2) = 5; + 5 x 0.5 = 7.5; + 7.5 x 1 = 15 (explosion.js:40-56). A raw-base operation 1 would give 13.
  entity.attributes = {
    "generic.safe_fall_distance": { value: 3, modifiers: [{ uuid: "a", amount: 2, operation: 0 }, { uuid: "b", amount: 0.5, operation: 1 }, { uuid: "c", amount: 1, operation: 2 }] },
    "generic.fall_damage_multiplier": { value: 1, modifiers: [] },
  };
  assert.equal(bodyFallRule(bot).safe, 15);
});
