// Raw caring needs derived from the bot's observed condition.
import { describePlaces } from "#src/world/sighting-words.js";
import { animalsNearby } from "./animals-nearby.ts";
import { sitesClause, type HomeSite } from "./building/site-survey.ts";
import type { MobSource } from "./gathering/mob-source.ts";
import { carried as carriedCount } from "./gathering/stacks.ts";
import { STORAGE_FAMILY, carriesFamily } from "./inventory-room.ts";
import type { OpportunityFacts } from "./opportunities.ts";
import type { BotSnapshot, ItemCount } from "./runtime-client.ts";
import { cookableFoods } from "./status-snapshot.ts";

export type CaringKind = "tool_wear" | "weapon" | "ranged" | "tools" | "food" | "armour_unworn" | "gear_craftable" | "tool_upgrade" | "home" | "bed" | "chest" | "home_light";
export interface CaringNeed { readonly kind: CaringKind; readonly urgency: number; readonly text: string; readonly basic: boolean; readonly item?: string }
export interface RangedSources { readonly bow: { readonly item: string; readonly ingredients: readonly string[] } | null; readonly arrow: { readonly item: string; readonly ingredients: readonly string[]; readonly droppedBy: readonly string[] } | null; readonly arrows: number }
/** One mob-sourced ingredient of a bed's recipe: its count, the first source (`from`) and the first source the bot can hunt now (`hunt`, or null). */
export interface BedMobSource { readonly item: string; readonly count: number; readonly from: MobSource; readonly hunt: MobSource | null }
/** A bed's recipe: the item, its ingredients (the planner's edge) and the mob sources of the ingredients that drop from mobs. */
export interface BedSources { readonly item: string; readonly ingredients: readonly ItemCount[]; readonly mobs: readonly BedMobSource[] }
/** A bow with fewer arrows than this needs more (estimate). */
export const ARROWS_LOW = 16;
/** Whether the configured stance in this snapshot prefers ranged combat. */
export function prefersRanged(snapshot: BotSnapshot): boolean {
  return snapshot.combatStance?.configured?.prefer_ranged === true;
}
/** The families a melee weapon is carried as. */
export const WEAPON_FAMILIES = ["sword", "axe"] as const;
/** The first tools a player makes by hand (unverified: the break-speed claim for stone and logs has no measurement or Mineflayer line cited). */
export const FIRST_TOOL_FAMILIES = ["pickaxe", "axe"] as const;
/** A tool with this share of its uses left or fewer is nearly worn out. */
const WORN_SHARE = 0.1;
/** ... or with this many uses left or fewer, whatever its tier. */
const WORN_USES = 16;
/** Hunger points of food carried that count as enough for now: a full bar. (unverified: an estimate of a Minecraft day's needs for a working player; the model sees the numbers and decides.) */
const ENOUGH_FOOD_POINTS = 20;
/** Hunger at or under this is starving: sprinting stops at 6 (unverified: the game's sprint rule, no measurement or Mineflayer line cited). */
const STARVING = 6;
/** Hunger at or under this is hungry with little food carried (estimate). */
const HUNGRY = 14;
/** A chest's craft answer: ready from what is carried, the materials it lacks, or `other` (no plan, or not known). */
export type CraftOffer = { readonly status: "ready" } | { readonly status: "missing_materials"; readonly missing: readonly ItemCount[] } | { readonly status: "other" };
/** The chest need's fact: the item a chest is made of, the chests inside the home box, and the craft answer. */
export interface ChestFacts { readonly item: string; readonly homeChests: number; readonly craft: CraftOffer }
/**
 * The light of the home as its last read left it (`AgentMemory.homeLight`): the points of the room and, once the room is
 * covered, of the home's area that no light reaches and that have a place for a light block (`areaUncovered` null: not
 * read yet), the light block (`light.block`) carried (null: none) and, for the zone that needs it, the craft clause the
 * reader worked out (spec D5, without its leading `; `).
 */
export interface HomeLightFacts {
  readonly interiorUncovered: number;
  readonly areaUncovered: number | null;
  readonly block: { readonly name: string; readonly count: number } | null;
  readonly lightBlock: string;
  readonly craft: string;
}
export interface CaringFacts {
  readonly snapshot: BotSnapshot;
  readonly ownHome: boolean;
  readonly unfinished: boolean;
  readonly smallHouse: OpportunityFacts["smallHouse"];
  readonly carriedBlocks: OpportunityFacts["carriedBlocks"];
  /** The cheap house from carried blocks, for the home hint (absent: the hint keeps its old text). */
  readonly cheapHouse?: OpportunityFacts["cheapHouse"];
  readonly ranged: RangedSources | null;
  readonly prefersRanged?: boolean;
  readonly foodReserve?: number;
  /** The bed's recipe facts (null or absent: the bed need keeps its old text). */
  readonly bed?: BedSources | null;
  /** The best known house sites, best first (the survey; absent or empty: the home hint names none). */
  readonly homeSites?: readonly HomeSite[];
  /** The chest need's fact (null or absent: no need). */
  readonly chest?: ChestFacts | null;
  /** The home's light read (null or absent: no home or no read yet, no need). */
  readonly homeLight?: HomeLightFacts | null;
}
export type CaringFinder = (facts: CaringFacts) => readonly CaringNeed[];
/** Hint weights, estimates tuned from runs. */
/** A need is shown when its weighted urgency reaches this (`caring.ts`); the neutral weight is 1. */
export const CARING_SHOW_AT = 0.4;
/** The urgencies of the home's light needs, for the light block's kept need (`AgentMemory.lightBlockKept`). */
export const HOME_LIGHT_URGENCY = { inside: 0.55 /* estimate: below the bed and the chest, above the area */, area: 0.45 /* estimate: just over the show threshold at the neutral weight */ } as const;
/** The home's light need's urgency from its uncovered point counts: the room's first, the area's only with none in the room; 0 when neither. */
export function homeLightUrgency(interiorUncovered: number, areaUncovered: number): number {
  if (interiorUncovered > 0) return HOME_LIGHT_URGENCY.inside;
  return areaUncovered > 0 ? HOME_LIGHT_URGENCY.area : 0;
}
const URGENCY = { toolWear: 0.6, weaponNight: 1, rangedNight: 0.9, weapon: 0.7, lowArrows: 0.5, tools: 0.5, starving: 1, hungryLowFood: 0.7, lowFood: 0.35, armourUnworn: 0.8, gearCraftable: 0.6, gearCraftableNight: 0.8, toolUpgrade: 0.55, home: 0.75, chest: 0.7 /* estimate: a home without storage, under the bed */, homeLightInside: HOME_LIGHT_URGENCY.inside, homeLightArea: HOME_LIGHT_URGENCY.area, upgradeBeforeHome: 0.3, toolUpgradeBeforeHome: CARING_SHOW_AT } as const;

/** The weapon's night terms: night, 3 minutes or less to night, or a hostile in sight (estimates). */
function nightDanger(snapshot: BotSnapshot): boolean {
  const { clock, mobs } = snapshot;
  return clock?.phase === "night" || (clock?.phase === "day" && clock.minutesUntilChange !== null && clock.minutesUntilChange <= 3) || mobs.some((mob) => mob.hostile);
}

/** One need for each tool near its end of life. */
const wornTools: CaringFinder = ({ snapshot }) => snapshot.inventory.flatMap(({ name, durability }) =>
  durability && durability.remaining <= Math.max(WORN_USES, durability.maximum * WORN_SHARE)
    ? [{ kind: "tool_wear", urgency: URGENCY.toolWear, text: `your ${name} has ${durability.remaining} uses left`, basic: false }] : []);

/** The reflex's melee weapon and the danger around it. */
const weapon: CaringFinder = ({ snapshot, prefersRanged }) => {
  if (prefersRanged) return [];
  const { combat, inventory } = snapshot;
  if (combat ? combat.melee !== null : WEAPON_FAMILIES.some((family) => carriesFamily(inventory, family))) return [];
  const bow = combat?.bow && combat.arrows === 0 ? `; your ${combat.bow} has no arrows` : "";
  return [{ kind: "weapon", urgency: nightDanger(snapshot) ? URGENCY.weaponNight : URGENCY.weapon, basic: true, text: `no weapon: your fight reflex fights bare-handed; get_items makes a sword or an axe from what you carry${bow}` }];
};

/** Whether a ranged stance (`preferred`) needs its supplies now: the snapshot has combat and the bow is missing or has fewer than ARROWS_LOW arrows. */
export function rangedNeedFires(snapshot: BotSnapshot, preferred: boolean): boolean {
  const combat = snapshot.combat;
  return preferred && combat !== undefined && (combat.bow === null || combat.arrows < ARROWS_LOW);
}

/** The ranged supplies a stance needs, with sources only when known. */
const ranged: CaringFinder = ({ snapshot, prefersRanged, ranged: sources }) => {
  if (!rangedNeedFires(snapshot, prefersRanged === true) || !snapshot.combat) return [];
  const bow = snapshot.combat.bow ?? null;
  const arrows = snapshot.combat.arrows ?? 0;
  const ingredients = sources?.arrow?.ingredients.length ? ` from ${sources.arrow.ingredients.join(", ")}` : "";
  const drops = sources?.arrow?.droppedBy.length ? `, or dropped by ${sources.arrow.droppedBy.join(", ")}` : "";
  const arrowItem = sources?.arrow ? `get_items ${sources.arrow.item}${sources.arrow.ingredients.length ? ` (from ${sources.arrow.ingredients.join(", ")})` : ""}` : "get more arrows";
  const bowItem = sources?.bow ? `; get_items ${sources.bow.item}${sources.bow.ingredients.length ? ` (from ${sources.bow.ingredients.join(", ")})` : ""}` : "";
  const text = bow === null ? `no bow: your stance prefers ranged${bowItem}; arrows (you carry ${arrows})${ingredients}${drops}` : `your ${bow} has ${arrows} arrows; ${arrowItem}${drops}`;
  return [{ kind: "ranged", urgency: bow === null ? (nightDanger(snapshot) ? URGENCY.rangedNight : URGENCY.weapon) : URGENCY.lowArrows, basic: bow === null, text }];
};

/** Missing first tools, using the runtime's families. */
const tools: CaringFinder = ({ snapshot, ownHome }) => {
  if (!ownHome) return [];
  const missing = FIRST_TOOL_FAMILIES.filter((family) => !carriesFamily(snapshot.inventory, family));
  return missing.length ? [{ kind: "tools", urgency: URGENCY.tools, basic: true, text: `${missing.map((name) => `no ${name}`).join(", ")}: stone and logs break slowly by hand; get_items makes them` }] : [];
};

/** What carried raw food cooks into, and when the hunger reflex eats it raw (the survival policy's rule); no words when none is carried. */
function rawFoodWords(snapshot: BotSnapshot): string[] {
  const { shown, more } = cookableFoods(snapshot.foods);
  if (shown.length === 0) return [];
  const list = shown.map((entry) => `${entry.count} ${entry.name} (${entry.cooksInto.name} ${entry.cooksInto.points} each)`).join(", ");
  const cooking = `raw food: ${list}${more > 0 ? `, and ${more} more` : ""}; get_items cooks what you carry`;
  const rule = snapshot.rawFood;
  if (rule === undefined) return [cooking];
  if (rule.allow === "never") return [cooking, "the hunger reflex never eats raw food"];
  if (rule.allow === "always") return [cooking, "the hunger reflex eats raw food like any other"];
  return [cooking, `the hunger reflex eats raw food at hunger ${rule.hungerAtMost} or less, or below ${rule.healthBelow} health while hunger is under ${rule.regenerationHunger}`];
}

/** Food carried and animals visible, with the existing opportunity wording. */
const food: CaringFinder = ({ snapshot, foodReserve = ENOUGH_FOOD_POINTS }) => {
  const points = snapshot.foods.reduce((sum, entry) => sum + entry.points * entry.count, 0);
  if (points >= foodReserve) return [];
  const carried = snapshot.foods.length === 0 ? "you carry no food" : `you carry food for ${points} of the ${foodReserve} points you like to keep (${snapshot.foods.map((entry) => `${entry.count} ${entry.name}`).join(", ")})`;
  const starving = snapshot.food <= STARVING ? ": you are starving, food comes before anything else; a new crop takes many minutes to grow, an animal near is quicker" : "";
  const animals = animalsNearby(snapshot.mobs);
  const near = animals.length ? `; animals in sight: ${animals.join(", ")}` : "";
  const words = [carried, ...rawFoodWords(snapshot)].join("; ");
  return [{ kind: "food", urgency: snapshot.food <= STARVING ? URGENCY.starving : snapshot.food <= HUNGRY ? URGENCY.hungryLowFood : URGENCY.lowFood, basic: true, text: `${words}; your hunger is ${snapshot.food}/20${starving}${near}` }];
};

/** Carried armour for known empty worn slots, or better gear the bot wears less well (the off-hand included; the hand is the weapon's). */
const armour: CaringFinder = ({ snapshot }) => {
  const better = (snapshot.gearBetter ?? []).filter((entry) => entry.slot !== "hand").slice(0, 4);
  if (better.length) return [{ kind: "armour_unworn", urgency: URGENCY.armourUnworn, basic: false, text: `you carry better gear than you wear: ${better.map((entry) => entry.item).join(", ")}: {"skill":"equip","best":true} wears it all` }];
  const pieces = snapshot.armour?.carried.filter((piece) => piece.slot !== undefined && snapshot.armour?.worn.some((worn) => worn.slot === piece.slot && worn.item === null)).slice(0, 4) ?? [];
  if (!pieces.length) return [];
  const slots = [...new Set(pieces.map((piece) => piece.slot))];
  return [{ kind: "armour_unworn", urgency: URGENCY.armourUnworn, basic: false, text: `you carry ${pieces.map((piece) => piece.item).join(", ")} and wear nothing on ${slots.join(", ")}: equip wears them` }];
};

/** The first armour piece an empty slot makes once its carried raw inputs are smelted: its `smelt` lists them, none is short, and no craftable gear names its slot. Null from an older runtime or otherwise. */
export function smeltedPiece(snapshot: BotSnapshot): { readonly item: string; readonly table: boolean; readonly smelt: readonly ItemCount[] } | null {
  const piece = snapshot.armourNext?.[0];
  if (!piece || piece.missing.length > 0 || !piece.smelt?.length) return null;
  if ((snapshot.gearCraftable ?? []).some((entry) => entry.slot === piece.slot)) return null;
  return { item: piece.item, table: piece.table, smelt: piece.smelt };
}

/** Ready-to-craft gear that beats what the bot wears or holds, and the first armour piece once smelted; the hand entry is the weapon need's while that need is found. */
const gearCraftable: CaringFinder = (facts) => {
  const weaponNeeded = weapon(facts).length > 0;
  const items = (facts.snapshot.gearCraftable ?? []).filter((entry) => !(weaponNeeded && entry.slot === "hand"));
  const piece = smeltedPiece(facts.snapshot);
  if (!items.length && piece === null) return [];
  const list = items.map((entry) => (entry.table ? `${entry.item} (needs a crafting table)` : entry.item)).join(", ");
  const urgency = !facts.ownHome ? URGENCY.upgradeBeforeHome : nightDanger(facts.snapshot) ? URGENCY.gearCraftableNight : URGENCY.gearCraftable;
  if (piece === null) return [{ kind: "gear_craftable", urgency, basic: false, text: `you can craft better gear from what you carry: ${list}; get_items makes them` }];
  const smelted = `your ${piece.smelt.map(({ item, count }) => `${count} ${item}`).join(" and ")} are smelted: ${piece.item}${piece.table ? " (needs a crafting table)" : ""}`;
  const text = items.length === 0
    ? `you can craft better gear once ${smelted}; get_items smelts and makes it`
    : `you can craft better gear from what you carry: ${list}, or once ${smelted}; get_items makes them`;
  return [{ kind: "gear_craftable", urgency, basic: false, text }];
};

/** A missing home and its available building materials. */
const home: CaringFinder = (facts) => {
  if (facts.ownHome || facts.unfinished) return [];
  const takes = facts.smallHouse.length ? `; a small house takes ${facts.smallHouse.map((entry) => `${entry.count} ${entry.role}`).join(", ")} blocks` : "";
  const carries = facts.carriedBlocks.length ? `; build can use other blocks per role: you carry ${facts.carriedBlocks.map((entry) => `${entry.count} ${entry.name}`).join(", ")}` : "";
  const sites = facts.homeSites ?? [];
  return [{ kind: "home", urgency: URGENCY.home, basic: false, text: `you have no house of your own yet${takes}${carries}${cheapHouseClause(facts.cheapHouse, sites[0])}${sitesClause(sites, facts.snapshot.position)}` }];
};

/** The home hint's offer of a house from carried blocks: the ready step when they cover it, else the part they cannot. */
function cheapHouseClause(cheap: OpportunityFacts["cheapHouse"], site: HomeSite | undefined): string {
  if (cheap === undefined) return "";
  if ("blocks" in cheap) {
    // The step builds at the first known site's door when there is one (the survey), else where the bot stands.
    const at = site === undefined ? {} : { x: site.door.x, y: site.door.y, z: site.door.z };
    const step = JSON.stringify({ skill: "build", structure: "house", size: "small", own: true, materials: cheap.blocks, ...at });
    const door = cheap.door ? "" : `; it also takes 1 ${cheap.styleDoor} (you carry no door)`;
    return `; a temporary house from what you carry: ${step} (improve_house swaps in your style's blocks later)${door}`;
  }
  const most = cheap.most === null ? "you carry no full block" : `your most: ${cheap.most.count} ${cheap.most.name}`;
  return `; a temporary house takes one kind of full block per part: the ${cheap.role} alone takes ${cheap.need} (${most})`;
}

/** Whether the bed need is wanted: no bed carried and no bed respawn point. */
export function bedNeedFires(snapshot: BotSnapshot): boolean {
  return !carriesFamily(snapshot.inventory, "bed") && snapshot.respawn?.kind !== "bed";
}

/** One mob-sourced ingredient's clause: what is carried, what is loaded or was seen, and the hunt when it is worth it. */
function bedMobClause({ item, count, from, hunt }: BedMobSource, carried: number): string {
  if (carried >= count) return `you carry the ${count} ${item}`;
  const status = (from.loaded ?? 0) > 0 ? `${from.loaded} loaded` : from.sightings?.length ? describePlaces(from.mob, from.sightings) : "none loaded";
  const need = carried > 0 ? `${count - carried} more ${item}` : `${count} ${item}`;
  const recommend = hunt && ((hunt.loaded ?? 0) > 0 || (hunt.sightings?.length ?? 0) > 0) ? `; hunting ${hunt.mob} for the ${need} is strongly recommended` : "";
  return `${item} from ${from.mob}: ${status}${recommend}`;
}

/** Report the known respawn kind without inventing a distance; with the bed's recipe facts, what a bed takes and where its wool comes from. */
const bed: CaringFinder = (facts) => {
  const { snapshot } = facts;
  if (!bedNeedFires(snapshot)) return [];
  const respawn = snapshot.respawn;
  const location = respawn ? `; your respawn point is ${respawn.kind === "world_spawn" ? "world spawn" : "last wake"}${respawn.distance === null ? "" : ` ${respawn.distance} blocks away`}` : "";
  const recipe = facts.bed ? `; a ${facts.bed.item} takes ${facts.bed.ingredients.map(({ item, count }) => `${count} ${item}`).join(", ")}` : "";
  const mobs = facts.bed ? facts.bed.mobs.map((source) => `; ${bedMobClause(source, carriedCount(snapshot.inventory, source.item))}`).join("") : "";
  return [{ kind: "bed", urgency: URGENCY.home, basic: false, text: `you carry no bed${location}${recipe}${mobs}` }];
};

/** The chest need's craft words: what it takes from what is carried, the materials it lacks, or that no way is known now. */
function chestCraftWords(item: string, craft: CraftOffer): string {
  if (craft.status === "ready") return `get_items ${item} makes one from what you carry`;
  if (craft.status === "missing_materials" && craft.missing.length > 0) return `one ${item} takes ${craft.missing.map((entry) => `${entry.count} ${entry.item}`).join(", ")}`;
  return "you cannot make one now";
}

/** A home without a chest, and no storage container carried: the bot can keep what it cannot carry in a chest of its home. */
const chest: CaringFinder = ({ ownHome, chest: fact, snapshot }) => {
  if (!ownHome || !fact || fact.homeChests > 0 || carriesFamily(snapshot.inventory, STORAGE_FAMILY)) return [];
  return [{ kind: "chest", urgency: URGENCY.chest, basic: false, text: `you have no chest at home: what you cannot carry gets buried; a chest keeps it with store_items; ${chestCraftWords(fact.item, fact.craft)}` }];
};

/** What the light line offers: the step with the carried light block, or the craft clause when none is carried. The model is never told a spacing. */
function lightOffer(zone: "interior" | "area", { block, craft }: HomeLightFacts): string {
  return block === null ? craft : `{"skill":"light_zone","zone":"${zone}"} places your ${block.name} (you carry ${block.count})`;
}

/** A home with points of its room (else of its area) that no light reaches: one line offering the light step; points with no place for a light block fire nothing. */
const homeLight: CaringFinder = ({ homeLight: light }) => {
  if (!light) return [];
  if (light.interiorUncovered > 0) {
    return [{ kind: "home_light", urgency: URGENCY.homeLightInside, basic: false, text: `your home has no light inside: monsters can spawn in it in the dark; ${lightOffer("interior", light)}` }];
  }
  const area = light.areaUncovered ?? 0;
  if (area <= 0) return [];
  return [{ kind: "home_light", urgency: URGENCY.homeLightArea, basic: false, text: `${area} spots of your home's area have no light near them: monsters can spawn there in the dark; ${lightOffer("area", light)}` }];
};

/** Suggest the runtime's next tool tier: after a home, or before it when the carried items make it with no table. */
const toolUpgrade: CaringFinder = ({ snapshot, ownHome }) => {
  const upgrade = snapshot.toolUpgrade;
  if (!upgrade) return [];
  // Without a home, only an upgrade the bot can craft from what it carries, with no table, is worth a hint.
  const readyNow = upgrade.ready === true;
  if (!ownHome && !(readyNow && upgrade.table !== true)) return [];
  const next = `a ${upgrade.next} (from ${upgrade.ingredients.join(", ")})`;
  const tierText = upgrade.tier === "lags" ? `your ${upgrade.item} lags your other tools: ${next} would be better`
    : upgrade.tier === "same" && upgrade.harvestGain > 0 ? `your tools share a tier: ${next} harvests ${upgrade.harvestGain} more kinds of blocks than your ${upgrade.item}`
    : `${next} would improve your ${upgrade.item}`;
  const ready = readyNow ? `; ready from what you carry: get_items ${upgrade.next} makes it${upgrade.table === true ? " (needs a crafting table)" : ""}` : "";
  const missing = !readyNow && upgrade.missing?.length ? `; missing: ${upgrade.missing.map((entry) => `${entry.count} ${entry.item}`).join(", ")}` : "";
  const urgency = ownHome ? URGENCY.toolUpgrade : URGENCY.toolUpgradeBeforeHome;
  return [{ kind: "tool_upgrade", urgency, basic: false, item: upgrade.next, text: `${tierText}${ready}${missing}` }];
};

/** Finders in tie-break order. The bed comes before the home: where they tie, the bed text leads the shared house line (bench arm `bed-first`, plan 2026-12-13-l6fix-home-texts Task 2). */
export const CARING_FINDERS: readonly CaringFinder[] = [wornTools, weapon, ranged, tools, food, armour, gearCraftable, toolUpgrade, bed, home, chest, homeLight];

/** Find all needs in tie-break order. */
export function findCaringNeeds(facts: CaringFacts): CaringNeed[] {
  return CARING_FINDERS.flatMap((finder) => finder(facts));
}
