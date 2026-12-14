/**
 * Light the client was never sent (plan 2026-12-11-l5-death-trips-a2 Task 2b; owner 2026-12-12: "a lit area/path would be prioritized at night").
 * The server sends a chunk's light once, with the chunk, and nothing when a torch is placed later (contract check `light-in-cells`: 0 light packets in 300
 * ticks), so a freshly lit home would read dark for as long as its chunk is not sent again. This keeps, per bot, the cells whose block update brought a
 * block that gives light (registry `emitLight`: no name, no list of ours) where the old block gave none, and `lightAt` and the walk's dark price both read them.
 *
 * - A cell's block light is the larger of what the chunk says and, for each listed cell, its `emitLight` minus the distance in steps (dx + dy + dz).
 *   Walls are ignored, so a cell behind a wall may read lit.
 * - A cell leaves the list when its block no longer gives light, when its column is sent again (the new chunk holds the light itself) or unloaded, and
 *   when a respawn puts the bot in another dimension. A respawn in the same dimension keeps the list **(unverified: whether the server then sends the chunks
 *   again is not measured; if it does, `chunkColumnLoad` drops the cells anyway)**.
 * - Not handled: a torch broken after the chunk was sent leaves the chunk's own light around it until the column is sent again, and a block whose light
 *   depends on its state (a lit campfire, a redstone torch that is off) counts at the registry's number for the block (minecraft-data 1.21.4 `emitLight`). A bot with no tracker (`watchPlacedLights` not called)
 *   reads the chunk's light only, like every older test.
 */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";

export interface PlacedLight {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** The light the block gives at its own cell (registry `emitLight`). */
  readonly emit: number;
}

/** A listed light's state of one bot: the snapshot is replaced, never changed, so a search that holds one reads a stable list. */
interface PlacedLightList {
  readonly byCell: Map<string, PlacedLight>;
  snapshot: readonly PlacedLight[];
}

const NONE: readonly PlacedLight[] = Object.freeze([]);
const lists = new WeakMap<Bot, PlacedLightList>();

/** The light each of the bot's listed cells gives, as one stable snapshot; empty for a bot with no tracker or none placed. */
export function placedLightsOf(bot: Bot): readonly PlacedLight[] {
  return lists.get(bot)?.snapshot ?? NONE;
}

/** The block light the listed cells give at `(x, y, z)`: the largest `emit` less the distance in steps, never below 0; 0 for an empty list. */
export function placedLightAt(lights: readonly PlacedLight[], x: number, y: number, z: number): number {
  let best = 0;
  for (const light of lights) {
    const given = light.emit - (Math.abs(light.x - x) + Math.abs(light.y - y) + Math.abs(light.z - z));
    if (given > best) best = given;
  }
  return best;
}

/**
 * The listed lights that give light to at least one cell of the box `min`..`max` (both corners inside it): `emit` above the distance in steps from the
 * light to the box's nearest cell. A search asks it once per 16 x 16 x 16 section, so the per-cell scan runs over a handful of lights, not the whole list.
 */
export function placedLightsNear(lights: readonly PlacedLight[], min: readonly [number, number, number], max: readonly [number, number, number]): readonly PlacedLight[] {
  if (lights.length === 0) return lights;
  const outside = (value: number, axis: 0 | 1 | 2) => Math.max(min[axis] - value, 0, value - max[axis]);
  return lights.filter((light) => light.emit > outside(light.x, 0) + outside(light.y, 1) + outside(light.z, 2));
}

const cellKey = (x: number, y: number, z: number) => `${x},${y},${z}`;

/**
 * Follow the bot's block updates so a light placed after the chunk was sent is known. Install it once, beside the other watchers (`attachBotWatchers`,
 * `createScenarioBot`); calling it again does nothing. The listeners leave with the bot (`end`).
 */
export function watchPlacedLights(bot: Bot): void {
  if (lists.has(bot)) return;
  const list: PlacedLightList = { byCell: new Map(), snapshot: NONE };
  lists.set(bot, list);
  let dimension = bot.game?.dimension;
  const publish = () => void (list.snapshot = list.byCell.size === 0 ? NONE : Object.freeze([...list.byCell.values()]));
  const emitOf = (block: { stateId?: number } | null | undefined): number =>
    block?.stateId === undefined ? 0 : (bot.registry.blocksByStateId[block.stateId]?.emitLight ?? 0);
  const onBlockUpdate = (before: { stateId?: number } | null, after: { position: Vec3; stateId?: number } | null) => {
    if (!after) return;
    const { x, y, z } = after.position.floored();
    const key = cellKey(x, y, z);
    const emit = emitOf(after);
    if (emit <= 0) {
      if (list.byCell.delete(key)) publish();
      return;
    }
    // The chunk held the light of a block that already gave some (or this very torch, heard again): nothing new to add.
    if (emitOf(before) > 0 && !list.byCell.has(key)) return;
    const known = list.byCell.get(key);
    if (known?.emit === emit) return;
    list.byCell.set(key, { x, y, z, emit });
    publish();
  };
  const dropColumn = (corner: Vec3) => {
    const chunkX = Math.floor(corner.x / 16);
    const chunkZ = Math.floor(corner.z / 16);
    let dropped = false;
    for (const [key, light] of list.byCell) {
      if (Math.floor(light.x / 16) === chunkX && Math.floor(light.z / 16) === chunkZ) dropped = list.byCell.delete(key) || dropped;
    }
    if (dropped) publish();
  };
  const startBody = () => {
    dimension = bot.game?.dimension;
    if (list.byCell.size > 0) { list.byCell.clear(); publish(); }
  };
  const onRespawn = () => {
    if (bot.game?.dimension === dimension) return;
    startBody();
  };
  const stop = () => {
    bot.off("blockUpdate", onBlockUpdate);
    bot.off("chunkColumnLoad", dropColumn);
    bot.off("chunkColumnUnload", dropColumn);
    bot.off("login", startBody);
    bot.off("respawn", onRespawn);
    bot.off("end", stop);
    lists.delete(bot);
  };
  bot.on("blockUpdate", onBlockUpdate);
  bot.on("chunkColumnLoad", dropColumn);
  bot.on("chunkColumnUnload", dropColumn);
  bot.on("login", startBody);
  bot.on("respawn", onRespawn);
  bot.on("end", stop);
}
