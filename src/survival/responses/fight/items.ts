// Item eligibility shared by fight approach, loadout selection and turn readiness.
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import { familyIndexOf } from "../../../world/item-families.js";
import type { CombatPolicy } from "../../policy/combat/contract.js";
import { permittedCombatItems } from "../../policy/combat/permissions.js";
import { combatItemsForTarget } from "../../weapons/melee.js";

/** Preserve sweep and policy safety; Endermen teleport away from arrows (existing fight rule). */
export function fightItems(bot: Bot, target: Bot["entity"], combat: Readonly<CombatPolicy>): readonly Item[] {
  const index = familyIndexOf(bot);
  return permittedCombatItems(index, combatItemsForTarget(bot, target), combat)
    .filter(item => target.name !== "enderman" || !index.itemFamilies(item.name).includes("bow"));
}
