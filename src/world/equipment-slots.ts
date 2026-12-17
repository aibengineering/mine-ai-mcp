/** Player window slots of worn and off-hand gear, keyed by Mineflayer's equip destinations: Mineflayer's `armorSlots` (`lib/plugins/simple_inventory.js:11-20`; `off-hand` exists on 1.9+). */
export const EQUIPMENT_SLOTS = Object.freeze({ head: 5, torso: 6, legs: 7, feet: 8, "off-hand": 45 } as const);
export type EquipmentSlot = keyof typeof EQUIPMENT_SLOTS;
/** The window slot of the off-hand: Mineflayer's `getEquipmentDestSlot("off-hand")`. */
export const OFF_HAND_SLOT = EQUIPMENT_SLOTS["off-hand"];
/** The worn armour slots, head to feet. */
export const ARMOUR_SLOTS = Object.freeze([EQUIPMENT_SLOTS.head, EQUIPMENT_SLOTS.torso, EQUIPMENT_SLOTS.legs, EQUIPMENT_SLOTS.feet]);
