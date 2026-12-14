// The bounded condition line shared by every prompt with a Situation block.
import type { KnownPlace } from "./mind.ts";
import type { BotSnapshot, Position } from "./runtime-client.ts";
import { cookableFoods } from "./status-snapshot.ts";
import { sameDimension } from "./bot-data-sql.ts";
import { describeStance, type CombatStanceView, type StanceValue } from "./combat-stances.ts";
import { cut } from "./prompt-budget.ts";
import { distanceBetween } from "./skills/positions.ts";
import { deathPlaces } from "./death-places.ts";
import { belowSurfaceText, newestDeathAt } from "./death-danger.ts";

/** The stance's configured fields, or null when the view has none (an older runtime). */
type StanceConfigured = Readonly<Record<string, StanceValue>> | null | undefined;

/** Server messages and stored names cannot create a second prompt line. */
export function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/gu, " ").trim();
}

/** A prompt fact as one bounded line: no ";" or "|" (the separators of the prompt's lines), cut at `maxChars`. */
export function promptFact(text: string, maxChars = Infinity): string {
  return cut(oneLine(text).replace(/[;|]/gu, ","), maxChars);
}

/** The own house nearest the bot, among the places with a house record; null when none has one. */
export function nearestOwnHome(places: readonly KnownPlace[], snapshot: BotSnapshot): { readonly name: string; readonly door: Position; readonly distance: number } | null {
  let nearest: { readonly name: string; readonly door: Position; readonly distance: number } | null = null;
  for (const place of places) {
    if (place.own !== true || place.house === undefined) continue;
    const distance = distanceBetween(snapshot.position, place.house.door);
    if (nearest === null || distance < nearest.distance) nearest = { name: place.name, door: place.house.door, distance };
  }
  return nearest;
}

/** The home the bot calls home: its home record's place when it has one (the record is never the nearest house), else the nearest own house. */
export function homePlace(places: readonly KnownPlace[], snapshot: BotSnapshot): { readonly name: string; readonly door: Position; readonly distance: number } | null {
  // A home record in another dimension is no distance here: the nearest own house in this one is the fallback.
  const flagged = places.find((place) => place.home === true && place.house !== undefined && (place.house.dimension === undefined || sameDimension(place.house.dimension, snapshot.dimension)));
  if (flagged?.house === undefined) return nearestOwnHome(places, snapshot);
  const { door } = flagged.house;
  return { name: flagged.name, door, distance: distanceBetween(snapshot.position, door) };
}

/** The bot's own home, if any. */
export function homeOf(places: readonly KnownPlace[], snapshot: BotSnapshot): string {
  const own = places.filter((place) => place.own === true);
  if (own.length === 0) return "no home";
  if (!sameDimension(snapshot.dimension, "overworld")) return "home in the overworld";
  const nearest = homePlace(places, snapshot);
  return nearest === null ? `home: ${JSON.stringify(oneLine(own[0]!.name))}` : `home ${Math.round(nearest.distance)} blocks away`;
}

/** One decimal at most, keeping a living bot's fractional health. */
export function decimal(value: number): string {
  return String(Number(value.toFixed(1)));
}

/**
 * The first armour piece a bot with no armour could make: what the bag still lacks for it after the carried raw items it
 * smelts (`smelt`, absent from an older runtime), and the table when one is needed.
 */
function firstArmourText(next: NonNullable<BotSnapshot["armourNext"]>): string | null {
  const piece = next[0];
  if (piece === undefined) return null;
  const table = piece.table ? " (needs a crafting table)" : "";
  const smelt = (piece.smelt ?? []).map(({ item, count }) => `${count} ${item}`).join(" and ");
  if (piece.missing.length === 0) return `first armour piece: ${piece.item}, ${smelt === "" ? "ready from what you carry" : `ready once your ${smelt} are smelted`}${table}`;
  const lacks = piece.missing.map(({ item, count }) => `${count} more ${item}`).join(" and ");
  return `first armour piece: ${piece.item}, ${lacks}${smelt === "" ? "" : ` after smelting your ${smelt}`}${table}`;
}

/** Worn slots and carried pieces are separate facts; best carried gear does not say what is worn. */
function armourSegments(snapshot: BotSnapshot): string[] {
  if (snapshot.armour === undefined) return [];
  const { worn, carried } = snapshot.armour;
  const points = typeof snapshot.armourPoints === "number" ? `${snapshot.armourPoints} points${(snapshot.armourToughness ?? 0) > 0 ? `, toughness ${snapshot.armourToughness}` : ""} ` : "";
  const slots = worn.slice(0, 4);
  const noneWorn = slots.every((entry) => entry.item === null);
  const armour = noneWorn ? "armour: none worn" : `armour ${points}worn: ${slots.map(({ slot, item }) => `${slot} ${item ?? "none"}`).join(", ")}`;
  const first = noneWorn && snapshot.armourNext !== undefined ? firstArmourText(snapshot.armourNext) : null;
  const armourParts = first === null ? [armour] : [armour, first];
  const items = carried.slice(0, 4).map(({ item, count }) => `${count > 1 ? `${count} ` : ""}${item}${snapshot.gearBetter?.some((entry) => entry.item === item && entry.slot !== "hand" && entry.slot !== "off-hand") ? " (better)" : ""}`);
  if (carried.length > 4) items.push(`and ${carried.length - 4} more`);
  return items.length === 0 ? armourParts : [...armourParts, `carried, not worn: ${items.join(", ")}`];
}

/** What the fight reflex can take by itself, as the runtime reports it; a weapon the stance turns off says so. */
function combatSegment(combat: NonNullable<BotSnapshot["combat"]>, gearBetter: BotSnapshot["gearBetter"], configured: StanceConfigured): string {
  const off = (field: string): string => (configured?.[field] === false ? " (off in this stance)" : "");
  const items = [configured?.melee === false ? "no melee (off in this stance)" : (combat.melee ?? "bare hands")];
  if (combat.bow !== null) items.push((combat.arrows > 0 ? `${combat.bow} with ${combat.arrows} arrows` : `${combat.bow} (no arrows: not used)`) + off("bow"));
  if (combat.shield !== null) items.push(combat.shield + off("shield"));
  const offHand = gearBetter?.find((entry) => entry.slot === "off-hand");
  if (offHand !== undefined) items.push(`${offHand.item} in the bag (better than the off-hand)`);
  return `your fight reflex uses by itself: ${items.join(", ")}`;
}

/** The refusal text as one bounded line: 80 characters, no semicolon or pipe (they separate the condition's segments). */
function refusedText(text: string): string {
  return promptFact(text, 80);
}

/** The stance fields the condition line states (spec D3 short form). */
const STANCE_LINE_FIELDS = ["engagement", "engage_min_health", "critical_health", "prefer_ranged"];

/** The chosen stance: its configured facts, whether it is in force, its refusal and its last fights (spec D3). */
function stanceSegment(view: CombatStanceView): string {
  // The four fields the line shows, only those the view has: describeStance's short form names a missing one "undefined".
  const present = Object.fromEntries(Object.entries(view.configured ?? {}).filter(([field, value]) => STANCE_LINE_FIELDS.includes(field) && value !== undefined));
  const facts = view.configured === null ? "" : describeStance({ name: view.name, combat: present });
  const head = `combat stance ${view.name}${facts === "" ? "" : `: ${facts}`}`;
  const state = view.refused !== null ? ` (refused: ${refusedText(view.refused)})` : view.configured !== null && !view.inForce ? " (not in force yet)" : "";
  return `${head}${state}${view.fights === null ? "" : `, ${view.fights}`}`;
}

/** Light stays unknown when no data arrived; tools are relevant whenever the known sky light is below 15. */
function lightSegments(snapshot: BotSnapshot): string[] {
  const light = snapshot.light;
  if (light === undefined) return [];
  const segments: string[] = [];
  if (light.sky !== null || light.block !== null) segments.push(`light here: sky ${light.sky ?? "?"}, block ${light.block ?? "?"}`);
  if (light.openSkyAbove !== null) segments.push(`open sky ${light.openSkyAbove} blocks above`);
  if (light.sky !== null && light.sky < 15) {
    const tools = (snapshot.gear?.tools ?? []).slice(0, 12).flatMap(({ item }) => item === null ? [] : [item]);
    segments.push(`tools: ${tools.length === 0 ? "none (digging by hand)" : tools.join(", ")}`);
  }
  return segments;
}

/** The last death's age and place, with a bounded single-line server message. */
function deathSegment(death: NonNullable<BotSnapshot["lastDeath"]>, dimension: string): string {
  const age = death.minutesAgo >= 120 ? `${Math.floor(death.minutesAgo / 60)} h` : `${Math.floor(death.minutesAgo)} min`;
  const { x, y, z } = death.position;
  const elsewhere = sameDimension(death.dimension, dimension) ? "" : ` in ${death.dimension}`;
  const cause = death.cause === null ? "" : `: ${JSON.stringify(cut(oneLine(death.cause), 120))}`;
  return `last death ${age} ago at ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}${elsewhere}${cause}`;
}

/** The two nearest recent death places as one bounded prompt fact. */
function deathPlacesSegment(snapshot: BotSnapshot): string | null {
  const places = deathPlaces(snapshot).sort((a, b) => a.distance - b.distance).slice(0, 2);
  if (places.length === 0) return null;
  const descriptions = places.map(({ at, count, causes, newestTicksAgo, distance }) => {
    const age = newestTicksAgo === null ? "age unknown" : `newest ${decimal(newestTicksAgo / 1200)} game min ago`;
    // The depth of the place's newest death (spec D3): only below the surface; open sky and no place add nothing.
    const below = belowSurfaceText(newestDeathAt(snapshot, at)?.place, at);
    return `${Math.floor(at.x)} ${Math.floor(at.y)} ${Math.floor(at.z)} (${count} deaths, ${age}${causes.length ? `: ${causes.join(" / ")}` : ""}, ${Math.round(distance)} blocks away${below === null ? "" : `, ${below}`})`;
  });
  return promptFact(`places you died lately: ${descriptions.join(", ")}`, 240);
}

/** The carried food that cooks into something, with what each piece cooks into; null when none is carried. */
function rawFoodSegment(foods: BotSnapshot["foods"]): string | null {
  const { shown, more } = cookableFoods(foods, 1);
  if (shown.length === 0) return null;
  const list = shown.map((entry) => `${entry.count} ${entry.name} (${entry.cooksInto.name} ${entry.cooksInto.points} each)`).join(", ");
  return `raw: ${list}${more > 0 ? `, and ${more} more` : ""}`;
}

/** The facts of the bot's body, equipment and surroundings as one prompt line. */
export function conditionLine(snapshot: BotSnapshot, places: readonly KnownPlace[], combatStance?: CombatStanceView): string {
  const food = snapshot.foods.reduce((sum, entry) => sum + entry.points * entry.count, 0);
  const saturation = snapshot.saturation === undefined ? "" : ` (saturation ${decimal(snapshot.saturation)})`;
  const segments = [`health ${decimal(snapshot.health)}/20, food ${snapshot.food}/20${saturation}, ${food > 0 ? `carried food ${food} points` : "no food carried"}`];
  const raw = rawFoodSegment(snapshot.foods);
  if (raw !== null) segments.push(raw);
  if (snapshot.burn != null) segments.push(`burning: about ${Math.round(snapshot.burn.ticks / 20)} s left (~${snapshot.burn.hp} hp)`);
  segments.push(...armourSegments(snapshot));
  if (snapshot.combat !== undefined) segments.push(combatSegment(snapshot.combat, snapshot.gearBetter, combatStance?.configured ?? null));
  if (combatStance !== undefined) segments.push(stanceSegment(combatStance));
  if (snapshot.clock?.phase != null && snapshot.clock.minutesUntilChange !== null) segments.push(`it is ${snapshot.clock.phase} now, ${snapshot.clock.phase === "day" ? "night" : "day"} comes in ${snapshot.clock.minutesUntilChange.toFixed(1)} min`);
  segments.push(...lightSegments(snapshot), homeOf(places, snapshot));
  if (snapshot.respawn != null) {
    const kind = snapshot.respawn.kind === "bed" ? "bed" : snapshot.respawn.kind === "last_wake" ? "where you last woke" : "world spawn";
    segments.push(`respawn: ${kind} ${snapshot.respawn.distance === null ? "in another dimension" : `${Math.round(snapshot.respawn.distance)} blocks away`}`);
  }
  if (snapshot.lastDeath != null) segments.push(deathSegment(snapshot.lastDeath, snapshot.dimension));
  const deaths = deathPlacesSegment(snapshot);
  if (deaths !== null) segments.push(deaths);
  return `- Condition: ${segments.join("; ")}.`;
}
