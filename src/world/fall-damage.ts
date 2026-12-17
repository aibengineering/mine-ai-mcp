/** The body's fall rule and the health margin an escape may spend. */
import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import { type Attribute, attributeValue } from "./entity-attribute.js";

export interface FallRule {
  readonly safe: number;
  readonly multiplier: number;
}

/** Vanilla's fall damage before other damage sources; in-game qualification belongs to the hurting-drop scenario. */
export function fallDamage(blocks: number, rule: FallRule): number {
  return Math.max(0, Math.ceil((blocks - rule.safe) * rule.multiplier));
}

/** Health already on or below the critical line cannot fund an escape drop. */
export function fallBudget(health: number, criticalHealth: number): number | null {
  const budget = health - criticalHealth;
  return budget > 0 ? budget : null;
}

/** A fall must leave health strictly above the body's critical line. */
export function admissible(blocks: number, rule: FallRule, budget: number | null): boolean {
  return budget !== null && fallDamage(blocks, rule) < budget;
}

/** The server's packet attribute (operations in `attributeValue`), or the version's registry default until it arrives. */
function bodyAttribute(bot: Bot, name: string, key: string): number {
  const definition = minecraftData(bot.version).attributesArray.find((attribute) => attribute.name === name)!;
  const attributes = (bot.entity as { attributes?: Record<string, Attribute> }).attributes;
  const attribute = attributes?.[key];
  if (attribute === undefined) return definition.default;
  return attributeValue(attribute);
}

/** The body's own packet attributes (entities.js:599-605), or minecraft-data defaults until packets arrive. */
export function bodyFallRule(bot: Bot): FallRule {
  return {
    safe: bodyAttribute(bot, "safeFallDistance", "generic.safe_fall_distance"),
    multiplier: bodyAttribute(bot, "fallDamageMultiplier", "generic.fall_damage_multiplier"),
  };
}
