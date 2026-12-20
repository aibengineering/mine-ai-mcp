// The damage types the fake server's login registers: a test names one by id, or has the client hear them all.
import type { Bot } from "mineflayer";
import { observeDamageRegistry } from "../world/damage-registry.js";

/** The damage types of the login data, in their id order: what the server's `registry_data` carries. */
function loginDamageTypes(bot: Pick<Bot, "registry">): { key: string }[] {
  const { loginPacket } = bot.registry as unknown as { loginPacket: { dimensionCodec: Record<string, { entries: { key: string }[] }> } };
  return loginPacket.dimensionCodec["minecraft:damage_type"]!.entries;
}

/** The id the server gives a damage type: its place in that registry. */
export function damageTypeId(bot: Pick<Bot, "registry">, name: string): number {
  const index = loginDamageTypes(bot).findIndex(({ key }) => key === `minecraft:${name}`);
  if (index < 0) throw new Error(`the registry has no damage type ${name}`);
  return index;
}

/** Hear the damage types as the runtime does at login: the observer installed, then the `registry_data` packet. */
export function hearDamageTypes(bot: Bot): void {
  observeDamageRegistry(bot);
  bot._client.emit("registry_data", { id: "minecraft:damage_type", entries: loginDamageTypes(bot) });
}
