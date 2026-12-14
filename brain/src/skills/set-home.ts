// Making one of its own houses the home (set_home): the house it stands in, else the nearest door within reach.
import { SET_HOME_RANGE } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { boxOfHouse } from "./build-house.ts";
import { distanceBetween } from "./positions.ts";

export { SET_HOME_RANGE };

/** An own house with its record, as the skill reads it. */
type OwnHouse = KnownPlace & { readonly house: NonNullable<KnownPlace["house"]> };

/** Whether its protected box holds the cell under the bot's feet. */
export function holdsFeet(place: OwnHouse, feet: Position): boolean {
  const { min, max } = boxOfHouse(place.house);
  const [x, y, z] = [feet.x, feet.y, feet.z].map(Math.floor) as [number, number, number];
  return x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;
}

/**
 * Whether a house is the home's: the same door in the same dimension (names repeat, so a name never tells). A note
 * with no dimension (an older one) is in the home's, as every reader treats it.
 */
export function isHomeHouse(home: HomeRecord | null | undefined, door: Position, dimension: string | undefined): boolean {
  return home !== null && home !== undefined && home.door.x === door.x && home.door.y === door.y && home.door.z === door.z && (dimension === undefined || sameDimension(home.dimension, dimension));
}

/**
 * Every own house it knows, for `set_home` to choose among: the latest note of each door, and the home from its record
 * under its house name (its learned copy, and a copy under the "your home: ..." entry, are never listed twice).
 */
export function ownHousesOf(places: readonly KnownPlace[], home: HomeRecord | null): KnownPlace[] {
  const byDoor = new Map<string, KnownPlace>();
  for (const place of places) {
    const house = place.house;
    if (place.own !== true || house === undefined || isHomeHouse(home, house.door, house.dimension)) continue;
    byDoor.set(`${house.dimension?.replace(/^minecraft:/u, "") ?? ""} ${house.door.x} ${house.door.y} ${house.door.z}`, place);
  }
  const { x, y, z } = home?.door ?? { x: 0, y: 0, z: 0 };
  const homeHouse: KnownPlace[] = home === null ? [] : [{ name: home.name, detail: `door ${x} ${y} ${z} facing ${home.facing}`, own: true, house: { ...home.house, dimension: home.dimension } }];
  return [...byDoor.values(), ...homeHouse];
}

/**
 * Makes the house of its own it stands in its home, else the nearest one whose door is within {@link SET_HOME_RANGE}
 * blocks, in this dimension. The home is then the house `improve_house` works on first and the one the places list names.
 */
export async function setHome(context: SkillContext): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  const own = (context.ownHouses?.() ?? []).filter((place): place is OwnHouse => place.own === true && place.house !== undefined);
  if (own.length === 0) return { status: "failed", detail: "you have built no house of your own" };
  const here = own.filter((place) => place.house.dimension === undefined || sameDimension(place.house.dimension, snapshot.dimension));
  if (here.length === 0) return { status: "failed", detail: `you have no house of your own in this dimension (${snapshot.dimension.replace(/^minecraft:/u, "")})` };
  const byDistance = here.map((place) => ({ place, distance: distanceBetween(snapshot.position, place.house.door) })).sort((a, b) => a.distance - b.distance);
  const chosen = byDistance.find(({ place }) => holdsFeet(place, snapshot.position)) ?? byDistance.find(({ distance }) => distance <= SET_HOME_RANGE);
  if (chosen === undefined) {
    const { place, distance } = byDistance[0]!;
    const { x, y, z } = place.house.door;
    return { status: "failed", detail: `no house of yours within ${SET_HOME_RANGE} blocks; the nearest is ${place.name} ${Math.ceil(distance)} blocks away (door ${x} ${y} ${z})` };
  }
  const { place } = chosen;
  const { door, facing } = place.house;
  const dimension = place.house.dimension ?? snapshot.dimension;
  const previous = context.home?.() ?? null;
  if (!isHomeHouse(previous, door, dimension)) {
    // The old home becomes a place again, as improved so far (its record held the latest state; its older notes did not).
    if (previous !== null) context.remember?.({ name: previous.name, detail: `door ${previous.door.x} ${previous.door.y} ${previous.door.z} facing ${previous.facing}`, own: true, house: { ...previous.house, dimension: previous.dimension } });
    const { min, max } = boxOfHouse(place.house);
    context.setHome?.({ name: place.name, door, facing, dimension, min, max, house: { ...place.house, dimension } });
  }
  return { status: "done", detail: `this is your home now: ${place.name}, door ${door.x} ${door.y} ${door.z}` };
}
