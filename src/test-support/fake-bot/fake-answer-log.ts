import type { Vec3 } from "vec3";
import type { FakeHarness } from "./fake-bot.js";

/**
 * Logs the server's answer to a click the way the contract checks name it: a `block_change` as its cell's offset from
 * `origin` and its block's name, `set_slot` as the inventory slot the client's item changed in, the other packets by name.
 * Returns the list the answer fills in arrival order.
 */
export function logAnswer({ bot }: FakeHarness, origin: Vec3): string[] {
  const heard: string[] = [];
  const offset = (location: { x: number; y: number; z: number }) => `${location.x - origin.x},${location.y - origin.y},${location.z - origin.z}`;
  bot._client.on("block_change", (packet: { location: { x: number; y: number; z: number }; type: number }) => void heard.push(`block_change(${offset(packet.location)} ${bot.registry.blocksByStateId[packet.type]!.name})`));
  bot._client.on("multi_block_change", () => void heard.push("multi_block_change"));
  bot._client.on("sound_effect", () => void heard.push("sound_effect"));
  bot._client.on("open_window", () => void heard.push("open_window"));
  bot._client.on("window_items", () => void heard.push("window_items"));
  bot._client.on("acknowledge_player_digging", () => void heard.push("ack"));
  bot.inventory.on("updateSlot", (slot: number) => void heard.push(`set_slot ${slot}`));
  return heard;
}
