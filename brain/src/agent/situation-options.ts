// What a situation event shows the model (spec D5): the facts, the Weigh line and the options, all from the snapshot and the stack.
import { sameDimension } from "../bot-data-sql.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import { decimal, homePlace, nearestOwnHome, oneLine, promptFact } from "../condition.ts";
import type { SkillName } from "../actions.ts";
import type { KnownPlace, Objective } from "../mind.ts";
import { riskScore, type Boldness, type CautionDraw } from "../../../src/world/risk-score.ts";
export { boldnessLevel } from "../../../src/world/risk-score.ts";
import { cut } from "../prompt-budget.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { BEDTIME_START_TICK, TICKS_PER_MINUTE, bedtimeActive, coordinates, type HitFact, type SituationInfo } from "./situations.ts";
import { distanceBetween } from "../skills/positions.ts";
import { hasBed } from "./bed-availability.ts";
import type { LastDeath } from "../last-death.ts";
import { noWeaponFact, pileDeathsClause, pileNowFact, pilePlaceFact, wayHomeFact } from "../death-danger.ts";
import { itemsLostAtDeath, nothingLostReason, pileToRecover } from "../../../src/bot-data/death-loss.ts";

// "Close" home: the walk home takes no longer than the walk-time budget the night score allows (plan
// 2026-11-17-p4-18-night-options-a4 Task 6, owner 2026-11-17 ~11:40: 15 s is too close, "one minute away at most",
// the distance depends on boldness too). The budget: 30 s at score 0, 10 s more per score point, at most 60 s.
// The walk speed is the measured effective speed home (plan Task 0 (b): median 3.08 blocks/s over 185 `go_to` walks of
// 50+ blocks); `WALK_BLOCKS_PER_SECOND` in shelter/spot.ts (4.3) stays for the shelter's own spot ranking.
export const HOME_WALK_BLOCKS_PER_SECOND = 3.08;
export const HOME_CLOSE_MIN_SECONDS = 30;
export const HOME_CLOSE_SECONDS_PER_SCORE = 10;
export const HOME_CLOSE_MAX_SECONDS = 60;
export const nightScore = (boldness: Boldness, snapshot: BotSnapshot): number => riskScore(boldness, snapshot.combat?.exposure);
const round1 = (value: number): number => Math.round(10 * value) / 10;
/** The farthest straight distance (blocks) that still counts as a close home at this night score (plan Task 6). */
export const homeCloseBlocks = (score: number): number =>
  round1(Math.min(HOME_CLOSE_MAX_SECONDS, HOME_CLOSE_MIN_SECONDS + HOME_CLOSE_SECONDS_PER_SCORE * score) * HOME_WALK_BLOCKS_PER_SECOND);

export interface SituationOption {
  readonly label: string;
  /** One JSON object as text: the step the model answers with. */
  readonly form: string;
}

/** A step the menu hid on purpose: its form, as it would have been offered, and the hidden text that says why. */
export interface WithheldStep {
  readonly form: string;
  readonly text: string;
}

export interface SituationView {
  readonly caution?: SituationCaution;
  readonly home: { readonly distance: number; readonly closeLimit: number; readonly class: "close" | "far" } | null;
  readonly facts: readonly string[];
  /** The facts the shrink floor keeps: for a hit, who hit and how, the hostiles beside and the relation line; empty for other kinds. */
  readonly kept: readonly string[];
  /** Exactly five: boldness, gear, health, food, whose work. */
  readonly weigh: readonly string[];
  readonly options: readonly SituationOption[];
  /** Explanations for the journal and monitor; the prompt shows the no-ground one (`noGround`), and any one whose step was picked all the same (`withheld`). */
  readonly hidden: readonly string[];
  /** The hidden steps (only when there are any): a decision that picks one is asked again, never run. */
  readonly withheld?: readonly WithheldStep[];
  /** The flow's own no-ground text when the dig was withheld for the ground (`withoutShelter`); the model reads it on the options line. */
  readonly noGround?: string;
  /** A dig runs now (only when true): the ground where it would stand is not readable. */
  readonly sheltering?: boolean;
}

export type SituationCaution = CautionDraw & { readonly boldness: Boldness; readonly exposure: number | null };

export interface SituationViewInput {
  readonly caution?: SituationCaution;
  readonly info: SituationInfo;
  readonly snapshot: BotSnapshot;
  readonly places: readonly KnownPlace[];
  /** The work running or set aside, null when none. */
  readonly objective: Objective | null;
  /** A pushed situation's later call: option 1 leaves the event. */
  readonly pushed: boolean;
  /** The fight reflex's current view; absent or malformed, the reflex option is not offered. */
  readonly combatStance?: CombatStanceView;
  readonly skills: readonly SkillName[];
  readonly boldness: Boldness;
  /** The top ordinary work's objective (situations skipped): whose work. */
  readonly ordinary: Objective | null;
  readonly deaths: { readonly total: number; readonly atNight: number };
  /** Night holds in the overworld (`SituationWatch.nightActive()`). */
  readonly night: boolean;
  readonly timeOfDay: number | null;
  readonly sheltering?: boolean;
  /** The shelter is a `sleep` step's (not a dig's): the shelter phase of the sleep step. */
  readonly bedShelter?: boolean;
  /** The running step is `recover_items` (its trip to the pile is on its way): the menu says so when it offers go back. */
  readonly recovering?: boolean;
  /** The step an earlier event chose that has not started: option 1 lets it run. */
  readonly chosen?: string;
  /** Whether a trip to this pile was already tried from here with the same things carried (`FailedSteps.pileTried`); absent: never. */
  readonly pileTried?: (pile: LastDeath, snapshot: BotSnapshot) => boolean;
}

/** A bed in the inventory (family `bed`): a `sleep` places it at night whatever the clock (plan 2026-12-07-l4b-shelter-bed-2). */
export function carriedBed(snapshot: BotSnapshot): boolean {
  return snapshot.inventory.some((stack) => stack.families?.includes("bed") === true);
}

/** The step object as the model writes it: one key, its JSON text. */
function step(value: Record<string, string | number>): string {
  return JSON.stringify(value);
}

/** The dig option's form and its label (also the start of every reason it is withheld). */
export const SHELTER_FORM = step({ skill: "dig_shelter" });
export const SHELTER_OPTION_LABEL = "dig an emergency shelter here";
const RECOVER_FORM = step({ skill: "recover_items" });
/** Why the dig is hidden at night with a carried bed: the sleep step digs its shelter. */
const BED_DIG_REASON = "sleep digs a shelter for your carried bed";
/** The facts of a shelter a `sleep` step dug: a choice that is not yet started would end it, so the fact is not shown with one. */
const SLEEP_SHELTER_FACT = "sleep is running in its shelter; carry on keeps it.";
/** The trip to the pile runs (its death, if any, is not shown yet): the menu's go back is that trip, and a pick of it keeps it (`apply`). */
const RECOVER_RUNNING_FACT = "recover_items is running, on its way to your things; carry on keeps it.";
/** The facts of a running dig. It names the dig as a choice only where the menu lists it: a hidden one is refused when picked. */
const digShelterFact = (digListed: boolean): string => `dig_shelter is running; any step you choose${digListed ? ", dig_shelter included," : ""} first ends this shelter and climbs out; carry on keeps this shelter as it is. sleep with a carried bed digs its own shelter when no protected region is here.`;

/** The menu without the dig, for the ground the dig's own search found unfit; a view with no dig option is returned as it is. */
export function withoutShelter(view: SituationView, noGround: string): SituationView {
  if (!view.options.some(({ form }) => form === SHELTER_FORM)) return view;
  const text = `${SHELTER_OPTION_LABEL}: ${noGround}`;
  return { ...view, options: view.options.filter(({ form }) => form !== SHELTER_FORM), hidden: [...view.hidden, text], withheld: [...(view.withheld ?? []), { form: SHELTER_FORM, text }], noGround };
}

/** A walk to a block, rounded down as the runtime's block convention reads it. */
function goTo(at: Position): string {
  return step({ skill: "go_to", x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) });
}

/** The gear the snapshot reports, each part only when known (spec D5 "The Weigh line"), then the risk the gear leaves. */
export function gearFact(snapshot: BotSnapshot): string {
  const parts = [...armourParts(snapshot), ...combatParts(snapshot.combat)];
  return parts.length === 0 ? "gear: unknown" : `gear: ${parts.join(", ")}${riskPart(snapshot)}`;
}

/** The runtime's gear exposure (1 = no gear) as the risk a fight keeps, in percent (spec D2); "" when the runtime sends none. */
function riskPart(snapshot: BotSnapshot): string {
  const exposure = snapshot.combat?.exposure;
  return exposure === undefined ? "" : `; risk with this gear ${Math.round(100 * exposure)}% (100% = no gear)`;
}

/** Null points mean a piece is worn and the server reported no points (view_status contract, `armour`). */
function armourParts(snapshot: BotSnapshot): string[] {
  const points = snapshot.armourPoints;
  if (points === undefined) return [];
  const toughness = (snapshot.armourToughness ?? 0) > 0 ? `, toughness ${snapshot.armourToughness}` : "";
  return [points === null ? `armour worn, points unknown${toughness}` : `armour ${points} points${toughness}`];
}

function combatParts(combat: BotSnapshot["combat"]): string[] {
  if (combat === undefined) return [];
  const parts = [combat.melee === null ? "bare hands" : `melee ${combat.melee}`];
  if (combat.bow !== null) parts.push(combat.arrows > 0 ? `${combat.bow} with ${combat.arrows} arrows` : `${combat.bow}, no arrows`);
  if (combat.shield !== null) parts.push(combat.shield);
  return parts;
}

/** Whose work the ordinary stack holds: an order's requester, the bot's own goal, or nothing. */
function whoseWork(ordinary: Objective | null): string {
  if (ordinary === null) return "no work";
  return ordinary.requester === null ? "your own goal" : `order from ${ordinary.requester}`;
}

/** Only an own house with a door record counts (spec D5); outside the overworld it is still in the overworld. */
function homeFacts(places: readonly KnownPlace[], snapshot: BotSnapshot): string[] {
  const home = homePlace(places, snapshot);
  if (home === null) return ["you know no home of yours"];
  if (!sameDimension(snapshot.dimension, "overworld")) return ["your home is in the overworld"];
  return [`your home ${JSON.stringify(cut(oneLine(home.name), 120))} is ${Math.round(home.distance)} blocks away (door at ${coordinates(home.door)})`];
}

function deathsFact(deaths: { readonly total: number; readonly atNight: number }): string {
  return `you died ${deaths.total} times since you woke, ${deaths.atNight} of them at night`;
}

/** The health entry of the Weigh line: the condition line's one decimal (spec D1). */
export function healthFact(snapshot: BotSnapshot): string {
  return `health ${decimal(snapshot.health)}/20`;
}

/** The food entry of the Weigh line: the hunger glosses (minecraft.wiki "Hunger", unverified here) and the carried food (spec D2). */
export function foodFact(snapshot: BotSnapshot): string {
  const food = snapshot.food;
  const heal = food < 18 ? ", you do not heal by yourself" : "";
  const sprint = food <= 6 ? ", you cannot sprint" : "";
  const carried = snapshot.foods.reduce((sum, entry) => sum + entry.points * entry.count, 0);
  return `food ${food}/20${heal}${sprint}, ${carried > 0 ? `carried food ${carried} points` : "no food carried"}`;
}

/** The respawn's last death and the one pile a recovery trip can reach (spec D3, `pileToRecover`); null when there is no death. */
export function respawnPile(snapshot: BotSnapshot): { readonly last: LastDeath; readonly pile: LastDeath | null } | null {
  const last = snapshot.lastDeath;
  if (last == null) return null;
  return { last, pile: pileToRecover<LastDeath>(last, snapshot.recentDeaths ?? [], snapshot.inventory, snapshot.position, snapshot.dimension).pile };
}

/** Where the respawn's things are, from the fresh snapshot (spec D3, D5): the last death's loss, then the reachable pile. */
function respawnFacts(snapshot: BotSnapshot, found: { readonly last: LastDeath; readonly pile: LastDeath | null }): string[] {
  const { last, pile } = found;
  const facts: string[] = [nothingLostReason(last, snapshot.inventory) === "checked" ? "your things there were already looked for" : lostItemsFact(last.carried, snapshot.inventory)];
  if (pile !== null) {
    if (pile !== last) facts.push(earlierPileFact(pile, snapshot.inventory));
    if (pile.worldTicksAgo !== null) facts.push(`dropped things vanish 5 game minutes after a death while their place is loaded; at most ${(pile.worldTicksAgo / TICKS_PER_MINUTE).toFixed(1)} have passed`);
    if (!sameDimension(pile.dimension, snapshot.dimension)) facts.push(`your things are in ${pile.dimension}`);
    else {
      const distance = distanceBetween(snapshot.position, pile.position);
      facts.push(`your things are ${Math.round(distance)} blocks away, about ${(distance / HOME_WALK_BLOCKS_PER_SECOND / 60).toFixed(1)} min of walking`);
      // The pile's place, the mobs the game shows around it now and the weapon (spec D3, D5), after its distance.
      // Only a pile in this dimension gets them (spec D3: "When the respawn has a pile in this dimension").
      const place = pilePlaceFact(pile);
      if (place !== null) facts.push(place);
      const now = pileNowFact(pile);
      if (now !== null) facts.push(now);
      const weapon = noWeaponFact(snapshot);
      if (weapon !== null) facts.push(weapon);
    }
  }
  return facts;
}

/** The way home past a death place with mobs the game shows now (spec D4): only in the overworld, to the nearest own home's door. */
function wayFacts(snapshot: BotSnapshot, places: readonly KnownPlace[]): string[] {
  if (!sameDimension(snapshot.dimension, "overworld")) return [];
  const home = nearestOwnHome(places, snapshot);
  const way = home === null ? null : wayHomeFact(snapshot, home.door);
  return way === null ? [] : [way];
}

/** An earlier death's pile the trip goes to: its place, its age when the game age is known, and what it lost. */
function earlierPileFact(pile: LastDeath, inventory: BotSnapshot["inventory"]): string {
  const where = coordinates(pile.position);
  const when = pile.worldTicksAgo === null ? `at an earlier death at ${where} ` : `at your death ${Math.round(pile.worldTicksAgo / TICKS_PER_MINUTE)} game min ago at ${where} `;
  return `${when}${lostItemsFact(pile.carried, inventory)}`;
}

/** Count what did not return in the respawned inventory, largest kinds first. */
function lostItemsFact(carried: NonNullable<BotSnapshot["lastDeath"]>["carried"], inventory: BotSnapshot["inventory"]): string {
  if (carried === null) return "what you carried was not recorded";
  if (carried.length === 0) return "you carried nothing";
  const lost = itemsLostAtDeath(carried, inventory) ?? [];
  if (lost.length === 0) return "you lost nothing (your things came back with you)";
  const total = lost.reduce((sum, [, count]) => sum + count, 0);
  const names = lost.slice(0, 6).map(([name, count]) => count === 1 ? name : `${count} ${name}`);
  if (lost.length > 6) names.push(`and ${lost.length - 6} more kinds`);
  return `you lost ${total} items: ${names.join(", ")}`;
}

/** Beds work from the bedtime tick; before it, the fact says how long to wait. */
function bedsFact(timeOfDay: number): string {
  return `beds work in ${((BEDTIME_START_TICK - timeOfDay) / TICKS_PER_MINUTE).toFixed(1)} min`;
}

/** The most filling carried food, or null when none is carried. */
function mostFilling(snapshot: BotSnapshot): { readonly name: string } | null {
  let best: { readonly name: string; readonly points: number } | null = null;
  for (const food of snapshot.foods) if (best === null || food.points > best.points) best = food;
  return best;
}

/** Option 1: carry on (or go back to own goals, or leave a pushed event); an order's requester hears the answer. */
function carryOnOption(input: SituationViewInput, hearing: string): SituationOption {
  const label = input.pushed ? "leave this event" : input.chosen !== undefined ? `carry on with the step chosen just before: ${input.chosen}` : input.objective === null ? "go back to your own goals" : `carry on with ${JSON.stringify(cut(oneLine(input.objective.text), 120))}`;
  return { label: `${label}${hearing}`, form: step({ done: "carry on" }) };
}

function options(input: SituationViewInput, hearing: string): { options: SituationOption[]; withheld: WithheldStep[]; home: SituationView["home"] } {
  const { info, snapshot, places, skills, night, timeOfDay } = input;
  const has = (skill: SkillName): boolean => skills.includes(skill);
  const result: SituationOption[] = [carryOnOption(input, hearing)];
  const withheld: WithheldStep[] = [];
  const hide = (form: string, label: string, reason: string): void => { withheld.push({ form, text: `${label}: ${reason}` }); };
  const hideDig = (reason: string): void => hide(SHELTER_FORM, SHELTER_OPTION_LABEL, reason);
  // A hit offers carry on and, with the skill, fight back: the same for every persona and relation (spec D7); the model's answer is its own full step.
  if (info.kind === "hit") {
    if (info.hit !== undefined && has("fight_player")) result.push({ label: "fight back", form: step({ skill: "fight_player", player: info.hit.attacker }) });
    return { options: result, withheld, home: null };
  }
  const home = nearestOwnHome(places, snapshot);
  const nightEvent = (info.kind === "bedtime" ? bedtimeActive(snapshot) : night) && info.kind !== "low_health";
  const lowHealthNight = info.kind === "low_health" && night;
  const availableHome = home !== null && has("go_to") && sameDimension(snapshot.dimension, "overworld") ? home : null;
  const distance = availableHome === null ? null : Math.round(availableHome.distance);
  const score = nightScore(input.boldness, snapshot);
  const limit = homeCloseBlocks(score);
  const close = distance !== null && distance <= limit;
  // External legacy fixtures draw on without risk evidence; production supplies one frozen draw (risk-curve T4, 2026-11-28).
  const playSafe = info.kind !== "night" || input.caution?.playSafe !== false;
  const drawReason = input.caution === undefined ? "legacy draw-on (no risk evidence)" : `chance ${input.caution.chance}, draw ${input.caution.draw}: off`;
  if (availableHome !== null) {
    if (nightEvent && !close && !playSafe) hide(goTo(availableHome.door), "go home", drawReason);
    else result.push({ label: "go home", form: goTo(availableHome.door) });
  }
  // A carried bed is placed at night whatever the clock (plan 2026-12-07-l4b-shelter-bed-2 T6); a respawn bed waits for the bedtime tick.
  const bedSleep = nightEvent && has("sleep") && carriedBed(snapshot);
  if (bedSleep || (nightEvent && timeOfDay !== null && timeOfDay >= BEDTIME_START_TICK && hasBed(snapshot) && has("sleep"))) result.push({ label: "sleep", form: step({ skill: "sleep" }) });
  if ((nightEvent || lowHealthNight) && has("dig_shelter")) {
    if (lowHealthNight && input.sheltering === true) hideDig(`${input.bedShelter === true ? "sleep" : "dig_shelter"} is running`);
    else if (bedSleep) hideDig(BED_DIG_REASON);
    else if (close) hideDig(`home ${distance} blocks away (close: ${limit} or less)`);
    else if (!playSafe) hideDig(drawReason);
    else result.push({ label: SHELTER_OPTION_LABEL, form: SHELTER_FORM });
  }
  const found = info.kind === "respawn" ? respawnPile(snapshot) : null;
  if (found?.pile != null && has("recover_items") && sameDimension(found.pile.dimension, snapshot.dimension)) {
    if (input.pileTried?.(found.pile, snapshot) === true) {
      const deaths = pileDeathsClause(found.pile, snapshot);
      hide(RECOVER_FORM, "go back for your things", `already tried from here with the same things; it is offered again when where you stand or what you carry changes${deaths === null ? "" : `; ${deaths}`}`);
    } else result.push({ label: "go back for your things", form: RECOVER_FORM });
  } else if (found !== null && found.pile === null) {
    hide(RECOVER_FORM, "go back for your things", nothingLostReason(found.last, snapshot.inventory) === "checked" ? "already looked for" : "you lost nothing");
  }
  const food = info.kind === "low_health" && snapshot.food < 20 && has("eat") ? mostFilling(snapshot) : null;
  if (food !== null) result.push({ label: "eat", form: step({ skill: "eat", food: food.name }) });
  return { options: result, withheld, home: distance === null ? null : { distance, closeLimit: limit, class: close ? "close" : "far" } };
}

/** "a zombie and a skeleton": the hostiles that stood beside a hit, in the words the runtime sends. */
function besideList(near: readonly string[]): string {
  const names = near.map((name) => `a ${name}`);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
}

/**
 * The facts of a hit (spec D7): who hit, how, the hostiles beside, the health, the attacker's relation and the fight the
 * bot is in. `kept` are those a prompt cut to its floor still shows: who hit and how, the hostiles beside and the relation.
 */
function hitFacts(hit: HitFact | undefined, snapshot: BotSnapshot): Pick<SituationView, "facts" | "kept"> {
  if (hit === undefined) return { facts: [], kept: [] };
  const attack = [`${hit.attacker} hit you (${hit.kind ?? "unknown"}${hit.direct === null ? "" : `, by ${hit.direct}`})`];
  if (hit.near.length > 0) attack.push(`${besideList(hit.near)} ${hit.near.length === 1 ? "was" : "were"} beside you`);
  const health = `your health ${Number(snapshot.health.toFixed(1))}/20`;
  const relation = hit.relation === null ? [] : [hit.relation];
  const fighting = snapshot.foes !== undefined && snapshot.foes.length > 0 ? [`you are fighting: ${snapshot.foes.join(", ")}`] : [];
  return { facts: [...attack, health, ...relation, ...fighting], kept: [...attack, ...relation] };
}

/** The facts of a night, respawn or low-health event: the home, the deaths, and what its kind adds. */
function eventFacts(input: SituationViewInput, menu: ReturnType<typeof options>): string[] {
  const { info, snapshot, deaths, night, timeOfDay } = input;
  const found = info.kind === "respawn" ? respawnPile(snapshot) : null;
  return [
    ...(info.kind === "bedtime" && input.sheltering && !input.bedShelter ? [digShelterFact(menu.options.some(({ form }) => form === SHELTER_FORM))] : []),
    ...(input.bedShelter === true && input.chosen === undefined ? [SLEEP_SHELTER_FACT] : []),
    ...(input.recovering === true && menu.options.some(({ form }) => form === RECOVER_FORM) ? [RECOVER_RUNNING_FACT] : []),
    ...homeFacts(input.places, snapshot),
    ...(deaths.total > 0 ? [deathsFact(deaths)] : []),
    ...(found === null ? [] : respawnFacts(snapshot, found)),
    ...(found === null ? [] : wayFacts(snapshot, input.places)),
    ...(night && info.kind !== "low_health" && timeOfDay !== null && timeOfDay < BEDTIME_START_TICK ? [bedsFact(timeOfDay)] : []),
  ];
}

/** The facts, the Weigh line and the options of one event, as the work tier's prompt part shows them (spec D5). */
export function situationView(input: SituationViewInput): SituationView {
  const { info, snapshot } = input;
  const hearing = input.ordinary?.requester ? ` (${input.ordinary.requester} hears what you decide)` : "";
  const menu = options(input, hearing);
  const { facts, kept } = info.kind === "hit" ? hitFacts(info.hit, snapshot) : { facts: eventFacts(input, menu), kept: [] };
  const weigh = [`boldness ${input.boldness} (cautious, steady or bold)`, gearFact(snapshot), healthFact(snapshot), foodFact(snapshot), whoseWork(input.ordinary)];
  const reflex = fightReflexOption(input);
  const hidden = menu.withheld.map(({ text }) => text);
  return { facts, kept, weigh, options: reflex === null ? menu.options : [...menu.options, reflex], hidden, ...(menu.withheld.length === 0 ? {} : { withheld: menu.withheld }), home: menu.home, ...(input.sheltering === true ? { sheltering: true } : {}), ...(input.caution === undefined ? {} : { caution: input.caution }) };
}

/** The fight reflex option at low health and respawn only: its label shows the current stance, its state and the last fights (one line, no semicolon). */
function fightReflexOption(input: SituationViewInput): SituationOption | null {
  const { info, combatStance: view, skills } = input;
  if (info.kind !== "low_health" && info.kind !== "respawn") return null;
  if (!skills.includes("combat_stance") || view == null || typeof view !== "object") return null;
  const { name: rawName } = view;
  if (typeof rawName !== "string" || typeof view.inForce !== "boolean") return null;
  if ((view.refused !== null && typeof view.refused !== "string") || (view.fights !== null && typeof view.fights !== "string")) return null;
  const name = oneLine(rawName);
  if (name.length === 0) return null;
  const state = view.inForce ? "in force" : view.refused !== null ? `refused: ${view.refused}` : "not in force";
  const fights = view.fights === null ? "" : `, last fights: ${oneLine(view.fights)}`;
  return { label: promptFact(`change how your fight reflex acts (now ${name}, ${state}${fights})`), form: step({ skill: "combat_stance", stance: "<name>" }) };
}
