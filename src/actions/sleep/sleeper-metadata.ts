/** Who sleeps where, read from the player metadata the server sends (`sleeping_pos` and `pose`; contract check `bed-sleep-and-wake`). */
import type { Bot } from "mineflayer";
import type { Position3 } from "../../utils/index.js";
import { isSpectator } from "../../world/spectators.js";
import type { SleepEvidence } from "./contract.js";

/** The index of a player metadata field in this version's registry, -1 when the registry has no such field. */
function playerMetadataIndex(bot: Bot, key: string): number {
  return bot.registry?.entitiesByName.player?.metadataKeys?.indexOf(key) ?? -1;
}

/** The cell a player's `sleeping_pos` names, the head of the bed it is in; null when the entity or the field is missing. */
export function sleepingPositionOf(bot: Bot, entity: Bot["entity"] | null | undefined): Position3 | null {
  const index = playerMetadataIndex(bot, "sleeping_pos");
  return (entity?.metadata as unknown as (Position3 | null | undefined)[] | undefined)?.[index] ?? null;
}

/** Each other player's sleep state, by username: `unknown` with no entity or no pose or position field, else sleeping or awake. */
export function otherPlayerSleepStates(bot: Bot): NonNullable<SleepEvidence["otherPlayers"]> {
  const poseIndex = playerMetadataIndex(bot, "pose");
  const sleepingPositionIndex = playerMetadataIndex(bot, "sleeping_pos");

  return Object.entries(bot.players)
    .filter(([username]) => username && username !== bot.username && !isSpectator(bot, username))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([username, player]) => {
      const entity = player.entity as typeof player.entity | null | undefined;
      if (!entity || poseIndex < 0 || sleepingPositionIndex < 0) {
        return { username, sleepState: "unknown" as const };
      }

      const metadata = entity.metadata as unknown[];
      const pose = metadata[poseIndex];
      const sleepingPosition = metadata[sleepingPositionIndex];
      return {
        username,
        sleepState: pose === 2 || sleepingPosition != null ? ("sleeping" as const) : ("awake" as const),
      };
    });
}
