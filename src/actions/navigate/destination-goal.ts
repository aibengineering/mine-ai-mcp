/**
 * The destination of a `navigate` leg and the goal built on it: kept unresolved while the target's column is unloaded,
 * frozen once observed (the surface, the floor an ambiguous column resolves to, the shore, or the floor beside a filled cell
 * of a house inside a protected region), with the arrival narrowed where the destination asks for it. Moved out of `navigate.ts` with the
 * house floor rule (plan 2026-12-13-l6fix-home-checks Task 1).
 */
import { Vec3 } from "vec3";
import { nearGoal, nearXzGoal, type Goal } from "../../navigation/index.js";
import { navigateOutcomes } from "./contract.js";
import type { NavigateLeg } from "./navigate.js";
import { ambiguousDestination, arrivalOffDoors, arrivalOutsideCaves, besideFilledCell, NO_STANDABLE_SURFACE } from "./open-floor.js";
import { walkLegDistance, walkWindowOf } from "./slow-walk.js";
import { SHORE_SEARCH_RADIUS, shoreNear, standable, surfaceAt } from "./target-ground.js";

/**
 * The goal of the asked route. Keep an unloaded surface unresolved while approaching its column. Once observed, freeze
 * the actual destination, including height, for both search and the final receipt. Horizontal proximity alone never
 * completes it. `portalProblem` says why the frozen destination refuses entry (an active portal is entered by its own action).
 */
export function destinationGoal(leg: NavigateLeg, portalProblem: (leg: NavigateLeg) => string | null): Goal {
  const { request } = leg;
  return {
    resolve(observation) {
      if (leg.destination === null) {
        const surface = surfaceAt(leg.bot, request.x, request.z);
        if (surface === null) {
          const approach = nearXzGoal(request, request.range).resolve(observation);
          return approach.kind === "active" ? { ...approach, isSatisfied: () => false } : approach;
        }
        const resolved = resolveSurfaceDestination(leg, surface);
        if (resolved !== null) return resolved;
      }
      const problem = portalProblem(leg);
      if (problem) return { kind: "invalid", observation: problem };
      const goal = arrivalOutsideCaves(leg.bot, request, leg.destination!, nearGoal(leg.destination!, request.range).resolve(observation));
      return leg.besideFilled ? arrivalOffDoors(leg.bot, goal) : goal;
    },
  };
}

/**
 * A range 1 walk with `near_y` and `open_floor` to the column of a filled cell of a house inside a protected region moves
 * its destination from the roof to the floor beside that cell (`besideFilledCell`, which needs a side cell that is no
 * doorway); the doorway then counts as no arrival (`arrivalOffDoors`).
 */
function narrowToHouseFloor(leg: NavigateLeg): void {
  const { request, destination } = leg;
  if (request.y !== null || request.nearY == null || !request.openFloor || request.range < 1 || request.range >= 2) return;
  if (destination === null || destination.x !== request.x || destination.z !== request.z) return;
  const beside = besideFilledCell(leg.bot, { x: request.x, z: request.z, nearY: request.nearY }, destination.y);
  if (beside === null) return;
  leg.destination = beside;
  leg.besideFilled = true;
}

/** Sets the destination from the observed surface of the target's column; the refusal when it cannot. */
function resolveSurfaceDestination(leg: NavigateLeg, surface: NonNullable<ReturnType<typeof surfaceAt>>): ReturnType<Goal["resolve"]> | null {
  const { bot, request } = leg;
  if (surface.kind === "ambiguous") {
    const chosen = ambiguousDestination(bot, { x: request.x, z: request.z, nearY: request.nearY ?? null, openFloor: request.openFloor }, surface);
    if ("refusal" in chosen) return { kind: "invalid", observation: chosen.refusal };
    leg.destination = chosen.cell;
    narrowToHouseFloor(leg);
    walkWindowOf(leg).resetLeg(walkLegDistance(leg), request.range);
    return null;
  }
  const shore = shoreNear(bot, request);
  if (!shore) return { kind: "invalid", observation: navigateOutcomes.targetOnWater(request, SHORE_SEARCH_RADIUS) };
  const ground = surfaceAt(bot, shore.x, shore.z);
  if (!ground || ground.kind === "ambiguous" || !standable(bot, new Vec3(shore.x, ground.y + 1, shore.z))) {
    return { kind: "invalid", observation: NO_STANDABLE_SURFACE };
  }
  leg.destination = { x: shore.x, y: ground.y + 1, z: shore.z };
  narrowToHouseFloor(leg);
  walkWindowOf(leg).resetLeg(walkLegDistance(leg), request.range);
  return null;
}
