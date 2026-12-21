// The Nearby section of the view_status report: the players in range, the marked fighters, the threats among the
// hostiles, every loaded mob species and the nearest dropped items.
import type { Position3 } from "../../utils/index.js";
import type { LiveSituation } from "./contract.js";
import { statusThreatLines } from "./status-threat.js";

/** How many loaded drops the report lists, nearest first; a mined-out quarry can hold far more. */
export const DROPPED_ITEM_LIMIT = 16;

export const at = (point: Position3) => `\`${point.x}, ${point.y}, ${point.z}\``;

/** The Nearby section. Only marked names are news: with no mark its one line is left out. */
export function nearbyLines(situation: LiveSituation): string[] {
  const { nearby } = situation;
  return [
    `### Nearby (within ${nearby.rangeBlocks} blocks)`,
    `- Players: ${
      nearby.players.length > 0
        ? nearby.players
            .map((player) =>
              player.position && player.distance !== null
                ? `${player.username} ${player.distance} blocks away at ${at(player.position)}`
                : `${player.username} (online, not loaded nearby)`,
            )
            .join("; ")
        : "none online"
    }`,
    ...(situation.foes.length > 0 ? [`- Fighting (marked): ${situation.foes.join(", ")}`] : []),
    ...statusThreatLines(nearby),
    `- Loaded mobs (every loaded chunk, any distance):${nearby.mobs.length > 0 ? "" : " none"}`,
    ...nearby.mobs.map(
      (mob) =>
        `  - ${mob.name} (${mob.kind}${mob.hostile && mob.kind !== "hostile" ? ", hostile" : ""}${mob.age === "not_applicable" ? "" : `, ${mob.age === "unknown" ? "age unknown" : mob.age}`}) x${mob.count}, nearest #${mob.nearest.entityId} ${mob.nearest.distance} at ${at(mob.nearest.position)}`,
    ),
    `- Dropped items (every loaded chunk, nearest ${DROPPED_ITEM_LIMIT}): ${
      nearby.droppedItems.length > 0
        ? nearby.droppedItems
            .map((drop) => `${drop.name} x${drop.count} ${drop.distance} blocks away at ${at(drop.position)}`)
            .join("; ")
        : "none"
    }`,
  ];
}
