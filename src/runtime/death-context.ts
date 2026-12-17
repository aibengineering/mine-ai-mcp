/** The state a player death is recorded with (P4-01 spec D3): the last alive reading, gear, shelter and where the bot would wake. */
import type { Bot } from "mineflayer";
import type { DeathPlaceFacts, HostileGroup, PlayerDeathContext } from "../bot-data/event-log.js";
import { snapshotInventory } from "../bot-data/bot-status.js";
import { PILE_SCAN_RADIUS } from "../bot-data/death-loss.js";
import { respawnPoint, wornArmour } from "./respawn-point.js";
import { enclosedInPlace } from "../survival/responses/shelter-cells.js";
import { carriesCombatWeapon, combatReadout } from "../survival/weapons/equipment.js";
import { isHostile } from "../survival/perception/combat/threats.js";
import { caveReader } from "../world/cave.js";
import type { Position3 } from "../utils/geometry.js";
import { sameDimension, type HostilesNow } from "../bot-data/last-death.js";
import { monotonicNow } from "../utils/monotonic-clock.js";

/** At most this many species are recorded at a place, at death and now (spec D1). */
const MAX_HOSTILE_SPECIES = 4;

/** The newest health reading with the bot alive, on the monotonic clock. */
export interface LastAliveReading {
  readonly health: number;
  readonly food: number;
  readonly saturation: number;
  readonly at: number;
}

/** The reading to keep when `health` fires, or null while the bot is dead: the death packet's own zero is not "alive". */
export function aliveReading(bot: Bot): LastAliveReading | null {
  if (!(bot.health > 0)) return null;
  return { health: bot.health, food: bot.food, saturation: bot.foodSaturation, at: monotonicNow() };
}

/**
 * What the bot wore, held and stood in when it died. Read when the server's cause packet arrives, not in the `death`
 * handler: the real server clears the inventory in between (`knowledge/facts/live-testing.md` "Gear at death").
 */
export function readDeathContext(
  bot: Bot,
  lastAlive: LastAliveReading | null,
  readPlace: (bot: Bot) => DeathPlaceFacts = readDeathPlace,
): PlayerDeathContext {
  const counts = new Map<string, number>();
  for (const stack of snapshotInventory(bot)) counts.set(stack.name, (counts.get(stack.name) ?? 0) + stack.count);
  const carried = [...counts].map(([item, count]) => ({ item, count }))
    .sort((a, b) => b.count - a.count || a.item.localeCompare(b.item)).slice(0, bot.inventory.slots.length);
  return {
    lastAlive: lastAlive && {
      health: lastAlive.health,
      food: lastAlive.food,
      saturation: lastAlive.saturation,
      msBefore: Math.max(0, Math.round(monotonicNow() - lastAlive.at)),
    },
    food: bot.food,
    held: bot.heldItem?.name ?? null,
    armour: wornArmour(bot),
    carriesWeapon: carriesCombatWeapon(bot),
    bestMelee: combatReadout(bot).melee,
    carried,
    enclosed: enclosedInPlace(bot),
    respawn: respawnPoint(bot),
    ...readPlaceSafely(bot, readPlace),
  };
}

/** A failing place read keeps the rest of the death's context: the place is then left out, and the death still records. */
function readPlaceSafely(bot: Bot, readPlace: (bot: Bot) => DeathPlaceFacts): { place?: DeathPlaceFacts } {
  try {
    return { place: readPlace(bot) };
  } catch (error) {
    process.stderr.write(`[death-context] death place not read: ${String(error)}\n`);
    return {};
  }
}

/** Where the bot is when it dies: the cave rule's depth there and the hostile mobs within the pile's scan radius. */
export function readDeathPlace(bot: Bot): DeathPlaceFacts {
  const feet = bot.entity.position.floored();
  const reader = caveReader(bot);
  return {
    inCave: reader.inCave(feet),
    surfaceY: reader.surfaceAt(feet.x, feet.z),
    hostiles: hostilesAround(bot, bot.entity.position, PILE_SCAN_RADIUS),
  };
}

/**
 * The hostile mobs the game shows around a death's place now (spec `2026-12-11-l5-death-trips` D2): read only for a death
 * in this dimension whose column is loaded; otherwise null, which the status reports as not loaded.
 */
export function deathHostilesNow(bot: Bot, dimension: string): HostilesNow {
  return (deathDimension, position) => {
    if (!sameDimension(deathDimension, dimension)) return null;
    // Floor, not `>> 4`: a negative or fractional position truncates toward zero under `>>` (-0.5 gave chunk 0).
    if (!bot.world.getColumn(Math.floor(position.x / 16), Math.floor(position.z / 16))) return null;
    return hostilesAround(bot, position, PILE_SCAN_RADIUS);
  };
}

/**
 * The hostile mobs within `radius` of `at` (3-D), one group per species: at most four, the most numerous first, then
 * the nearest. A mob exactly `radius` away counts. Distances are in blocks, one decimal.
 */
export function hostilesAround(bot: Bot, at: Position3, radius: number): HostileGroup[] {
  const groups = new Map<string, { count: number; nearest: number }>();
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!isHostile(entity) || !entity.name) continue;
    const distance = Math.hypot(entity.position.x - at.x, entity.position.y - at.y, entity.position.z - at.z);
    if (distance > radius) continue;
    const group = groups.get(entity.name) ?? { count: 0, nearest: Infinity };
    group.count += 1;
    group.nearest = Math.min(group.nearest, distance);
    groups.set(entity.name, group);
  }
  return [...groups]
    .map(([name, group]) => ({ name, count: group.count, nearest: Math.round(group.nearest * 10) / 10 }))
    .sort((a, b) => b.count - a.count || a.nearest - b.nearest || a.name.localeCompare(b.name))
    .slice(0, MAX_HOSTILE_SPECIES);
}
