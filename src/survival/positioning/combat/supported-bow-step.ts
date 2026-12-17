// The goal of a protected obstructed-bow handover: one supported step the guard can walk, with or without a shot.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { Goal } from "../../../navigation/index.js";
import { standingCell } from "./geometry.js";

const CARDINAL_STEPS: readonly Vec3[] = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

/**
 * Arrive one cardinal, same-height cell from where the bot stands now, even while the quarry stays screened: a clear
 * shot demanded at the first cell left a screened but protected walk with no path (T22c directed run, 2026-11-26).
 * The start pose is read once, here. Each resolve freezes the headings permitted then; the caller's live walk guard
 * still vetoes every movement write.
 */
export function supportedBowStepGoal(bot: Bot, targetId: number, permitsHeading: (yaw: number) => boolean): Goal {
  const start = bot.entity.position.clone();
  const origin = start.floored();
  return {
    resolve() {
      const quarry = bot.entities[targetId];
      if (!quarry?.isValid) return { kind: "invalid", observation: `Entity ${targetId} is not currently observed.` };
      const permitted: ReadonlySet<string> = new Set(
        CARDINAL_STEPS.map((step) => origin.plus(step))
          // Navigation's yaw convention, from the actual pose to the centre of the cell the step walks to.
          .filter((cell) => permitsHeading(Math.atan2(start.x - (cell.x + 0.5), start.z - (cell.z + 0.5))))
          .map(String),
      );
      return {
        kind: "active",
        revision: `bow-step:${targetId}:${quarry.position.floored()}:${origin}:${[...permitted].sort().join(";")}`,
        heuristic: () => 0,
        isSatisfied({ feet }, world) {
          const cell = new Vec3(feet.x, feet.y, feet.z);
          return permitted.has(String(cell)) && standingCell(world, cell);
        },
      };
    },
  };
}
