// Measure each registry armour piece's server attributes.
import assert from "node:assert/strict";
import { SLOT_OF_FAMILY } from "../../../../src/actions/equip/contract.ts";
import type { MeasuredArmour } from "../../../../src/world/combat-data-file.ts";
import { familyIndexOf } from "../../../../src/world/item-families.ts";
import type { ContractCheck } from "../checks.ts";
import type { ContractSubject } from "../subject.ts";
import { afterGameTicks, attributeCommand, attributeOf, createMeasureReader, failWithMeasured, shippedCombatData, type MeasureReader } from "./combat-data-measure.ts";

type ArmourSlot = MeasuredArmour["slot"];
const COMMAND_SLOT: Record<ArmourSlot, string> = { head: "head", torso: "chest", legs: "legs", feet: "feet" };

/** Measure one piece and leave its equipment slot empty even on failure. */
async function measurePiece(subject: ContractSubject, reader: MeasureReader, name: string, slot: ArmourSlot): Promise<MeasuredArmour> {
  const destination = `armor.${COMMAND_SLOT[slot]}`;
  try {
    reader.send(`item replace entity @s ${destination} with minecraft:${name}`);
    const since = await subject.serverGameTime();
    await afterGameTicks(subject, since, 2);
    const readings = await reader.read([attributeCommand("@s", "minecraft:armor", "total"), attributeCommand("@s", "minecraft:armor_toughness", "total")]);
    const armor = attributeOf(readings[0]!);
    const toughness = attributeOf(readings[1]!);
    assert.ok(armor !== null && toughness !== null, `${name}: missing armour attributes`);
    return { slot, armor, toughness };
  } finally {
    reader.send(`item replace entity @s ${destination} with minecraft:air`);
  }
}

export const COMBAT_DATA_ARMOUR_CHECK: ContractCheck = {
  name: "combat-data-armour",
  fixture: { cells: {}, carried: {}, position: [0.5, -60, 0.5] },
  withoutRuntime: true,
  waitsForFake: "the fake has no server attributes per armour item: its numbers come from the shipped file",
  async run(subject) {
    const families = familyIndexOf(subject.bot);
    const reader = createMeasureReader(subject);
    const armour: Record<string, MeasuredArmour> = {};
    for (const { name } of subject.bot.registry.itemsArray) {
      const found = SLOT_OF_FAMILY.find(([family, slot]) => slot !== "off-hand" && families.itemFamilies(name).includes(family));
      if (found === undefined) continue;
      armour[name] = await measurePiece(subject, reader, name, found[1] as ArmourSlot);
    }
    const shipped = shippedCombatData(subject.bot.version)?.armour;
    const names = new Set([...Object.keys(armour), ...Object.keys(shipped ?? {})]);
    const differences = [...names].filter((name) => JSON.stringify(armour[name]) !== JSON.stringify(shipped?.[name]));
    if (shipped === undefined || differences.length > 0) failWithMeasured({ armour }, differences);
    return `${Object.keys(armour).length} armour pieces, equal to the shipped file`;
  },
};
