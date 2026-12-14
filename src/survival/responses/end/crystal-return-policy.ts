// The unchanged terrain policy for a crystal's melee stance and return route.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { createMovements, packKey, type MovementPolicy } from "../../../navigation/index.js";
import type { CrystalApproach } from "../../perception/combat/crystal.js";
import type { SurvivalPolicy } from "../../policy/contract.js";
import type { CrystalStaircase } from "../../positioning/combat/crystal-staircase.js";

/** Preserve the tower and reusable treads; only a pillar route may scaffold. */
export function crystalReturnMovements(
  bot: Bot,
  policy: Readonly<SurvivalPolicy>,
  route: { readonly approach: CrystalApproach; readonly pedestal: Vec3; readonly staircase: CrystalStaircase | null },
): MovementPolicy {
  const { approach, pedestal, staircase } = route;
  return createMovements(bot, {
    allowDigging: policy.combat.terrain.dig,
    scaffolding: approach === "pillar" && policy.combat.terrain.place,
    protectedCells: new Set([packKey(pedestal.x, pedestal.y, pedestal.z),
      ...(staircase?.tower.map(p => packKey(p.x, p.y, p.z)) ?? []),
      ...(staircase?.cells.filter(cell => cell.blockName !== "air")
        .map(({ position: p }) => packKey(p.x, p.y, p.z)) ?? [])]),
  });
}
