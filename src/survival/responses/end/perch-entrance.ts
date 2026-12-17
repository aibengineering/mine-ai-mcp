// Observed surface entrances beside the prepared passage, for the strafing dragon's sightline.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { WorldView } from "../../../navigation/index.js";
import { cloudExposure, type DragonCloud } from "../../../world/dragon-hazards.js";
import { standingCell } from "../../positioning/combat/geometry.js";

/** Loaded support, body and head room, and no breath at the standing centre the route itself judges. */
export function perchEntranceIsClear(world: WorldView, cell: Vec3, clouds: readonly DragonCloud[]): boolean {
  return standingCell(world, cell) && clouds.every(cloud => cloudExposure(cloud, cell.offset(0.5, 0, 0.5)) === 0);
}

/** A column offers only its highest block's top: a rejected surface never sends the search underground. */
function columnEntrance(bot: Bot, world: WorldView, top: Vec3, pocketY: number, clouds: readonly DragonCloud[]): Vec3 | null {
  for (let y = top.y; y > pocketY; y--) {
    if (bot.blockAt(new Vec3(top.x, y, top.z))?.boundingBox !== "block") continue;
    const cell = new Vec3(top.x, y + 1, top.z);
    return perchEntranceIsClear(world, cell, clouds) ? cell : null;
  }
  return null;
}

/** The nearest clear column top around the prepared pocket; null when none is observed. */
export function selectPerchEntrance(bot: Bot, world: WorldView, pocket: Vec3, clouds: readonly DragonCloud[]): Vec3 | null {
  const candidates: Vec3[] = [];
  // Preparation can leave an open vertical shaft. Its centre no longer has a surface block, so the adjoining lip
  // is searched too, instead of accepting the underground pocket as its own entrance.
  for (let x = pocket.x - 2; x <= pocket.x + 2; x++)
    for (let z = pocket.z - 2; z <= pocket.z + 2; z++) {
      const cell = columnEntrance(bot, world, new Vec3(x, pocket.y + 16, z), pocket.y, clouds);
      if (cell) candidates.push(cell);
    }
  const distance = (cell: Vec3) => cell.offset(0.5, 0, 0.5).distanceTo(bot.entity.position);
  // The stable sort keeps the x then z scan order between equally near cells.
  candidates.sort((a, b) => distance(a) - distance(b));
  return candidates[0] ?? null;
}
