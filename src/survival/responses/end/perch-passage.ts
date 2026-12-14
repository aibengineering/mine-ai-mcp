// The prepared perch passage, a notch and the stairs going away from the exit fountain, and what its routes may build.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { createMovements, type MovementPolicy } from "../../../navigation/index.js";
import { DRAGON_PROTECTION_BLOCKS } from "../../positioning/combat/hide-blocks.js";

/** The notch first, then each stair one block higher and farther from the fountain. */
export function perchPassageStairs(notch: Vec3, fountain: Vec3): Vec3[] {
  const outwardX = Math.sign(notch.x - Math.floor(fountain.x)), outwardZ = Math.sign(notch.z - Math.floor(fountain.z));
  return [0, 1, 2, 3].map(step => notch.offset(outwardX * step, step, outwardZ * step));
}

/** What the walk between notch and top needs empty: each stair's feet and head, and the jump room below the top. */
function passageRoom(stairs: readonly Vec3[]): Vec3[] {
  return stairs.flatMap((stair, step) =>
    (step < stairs.length - 1 ? [0, 1, 2] : [0, 1]).map(up => stair.offset(0, up, 0)));
}

/**
 * A perch route's movements: it places only dragon-resistant blocks, and never into the passage it returns through.
 * A level approach to the head built across the cut sealed it, and every later return was refused (T25aq attempt 2).
 */
export function perchRouteMovements(
  bot: Bot, base: MovementPolicy,
  route: { passage: readonly Vec3[] | null; scaffoldNames: readonly string[]; scaffolding: boolean },
): MovementPolicy {
  const resistant = createMovements(bot, {
    protectedScaffoldNames: route.scaffoldNames.filter(name => !DRAGON_PROTECTION_BLOCKS.includes(name)),
    scaffolding: route.scaffolding,
  });
  const room = passageRoom(route.passage ?? []);
  return {
    ...base,
    get scaffold() { return resistant.scaffold; },
    decidePlace: (x, y, z, world) => room.some(cell => cell.x === x && cell.y === y && cell.z === z)
      ? { kind: "prohibited", reason: "The prepared perch passage stays open for the return" }
      : base.decidePlace(x, y, z, world),
  };
}
