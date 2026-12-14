// The text of a sleep answer as the model reads it (split from sleep.ts, which holds the sleep's steps).
import type { SleepEvidence, SleepResult } from "./contract.js";

/** The text the model reads for a sleep answer: the observation, the facts of the use, and the stop when there is one. */
export function formatSleepResult(result: SleepResult): string {
  if (result.status === "failed") {
    return result.sleep ? formatSleepEvidence(result.sleep, result.error) : `**Observed stop:** ${result.error}`;
  }
  return formatSleepEvidence(result.sleep, result.status === "partial" ? result.error : undefined);
}

function formatSleepEvidence(sleep: SleepEvidence, error?: string): string {
  const lines = [
    sleep.observation,
    `- Sleeping now: ${sleep.asleep}`,
    `- Morning observed: ${sleep.morning}`,
    `- Respawn set: ${sleep.respawnSet}`,
    `- Bed placed from inventory: ${sleep.placedBed}`,
    `- Time of day: ${sleep.timeOfDay}`,
  ];
  if (sleep.ticksUntilNight !== undefined && sleep.minutesUntilNight !== undefined) {
    lines.push(`- Ticks until night: ${sleep.ticksUntilNight}`);
    lines.push(`- Time until night at 20 ticks/second: ${sleep.minutesUntilNight.toFixed(2)} minutes`);
  }
  if (sleep.warning) lines.push("", `> **Bed reminder:** ${sleep.warning}`);
  if (sleep.bedPosition) {
    lines.push(`- Bed: \`${sleep.bedPosition.x}, ${sleep.bedPosition.y}, ${sleep.bedPosition.z}\``);
  }
  if (sleep.otherPlayers) {
    lines.push("- Other players online:");
    for (const player of sleep.otherPlayers) {
      const state = player.sleepState === "unknown" ? "sleep state unknown" : player.sleepState;
      lines.push(`  - ${player.username}: ${state}`);
    }
  }
  if (sleep.nearbyHostiles) {
    lines.push("- Nearby hostile mobs:");
    for (const hostile of sleep.nearbyHostiles) {
      lines.push(
        `  - ${hostile.name}: ${hostile.distance.toFixed(2)} blocks away at \`${hostile.position.x}, ${hostile.position.y}, ${hostile.position.z}\``,
      );
    }
  }
  if (error) lines.push("", `**Observed stop:** ${error}`);
  return lines.join("\n");
}
