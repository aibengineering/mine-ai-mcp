// The things a character could do now, with the facts about a house of its own that the goal tier needs to choose among them.
import type { Activity } from "../activities.ts";
import { MAX_LISTED_BLOCKS } from "../actions.ts";
import { shortfall } from "../building/blueprint.ts";
import { HomeSurvey, type HomeSite } from "../building/site-survey.ts";
import { cheapHouseBlocks, improvement, roleCells, temporaryRoles } from "../building/materials.ts";
import { chooseSite, planHouse, styleOrDefault } from "../building/plan.ts";
import { bedSources, caringNeeds, rangedSources, type WeightedNeed } from "../caring.ts";
import { bedNeedFires, prefersRanged, rangedNeedFires, type BedSources, type ChestFacts, type CraftOffer } from "../caring-finders.ts";
import { STORAGE_FAMILY, carriesFamily } from "../inventory-room.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { findOpportunities, type Opportunity, type OpportunityFacts, type Shortfall } from "../opportunities.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { GameFacts } from "./game-facts.ts";

/** Carried full blocks named to the goal tier as materials a house could use. */
const MAX_CARRIED_BLOCKS = 5;

/** What the opportunities are worked out from: what the agent knows, the game facts, the runtime, the persona's style. */
export interface OpportunitySource {
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly runtime: BotRuntime;
  readonly style: string | undefined;
  readonly log: (line: string) => void;
}

/** One site survey per bot: its 60 s cache must not be shared between bots. */
const surveys = new WeakMap<BotRuntime, HomeSurvey>();

function surveyFor(source: OpportunitySource): HomeSurvey {
  const existing = surveys.get(source.runtime);
  if (existing !== undefined) return existing;
  const created = new HomeSurvey(source.log);
  surveys.set(source.runtime, created);
  return created;
}

/** The caring needs, weighted by the persona's feeling, and the house facts read once for the hints. */
export async function caringFor(source: OpportunitySource, snapshot: BotSnapshot, weight: number, foodReserve?: number): Promise<{ readonly needs: WeightedNeed[]; readonly houseFacts: HouseFacts }> {
  const { memory } = source;
  await memory.refreshHome(source.runtime, snapshot, monotonicNow());
  const ownHome = memory.hasOwnHome();
  const unfinished = memory.building.unfinished;
  let houseShortfallFacts: Shortfall[] = [];
  let smallHouse: OpportunityFacts["smallHouse"] = [];
  let carriedBlockFacts: OpportunityFacts["carriedBlocks"] = [];
  let cheapHouse: OpportunityFacts["cheapHouse"];
  let temporaryHouse: OpportunityFacts["temporaryHouse"] = null;
  let homeSites: readonly HomeSite[] = [];
  try {
    if (!ownHome && unfinished === null) {
      houseShortfallFacts = await houseShortfall(source, snapshot);
      smallHouse = roleCells(styleOrDefault(source.style), "small");
      carriedBlockFacts = await carriedBlocks(source, snapshot);
      cheapHouse = await cheapHouseFacts(source, snapshot);
      // Read only while the home hint can fire (a house of her own or an unfinished one has none).
      homeSites = await surveyFor(source).sites(source.runtime, snapshot, styleOrDefault(source.style));
    }
    temporaryHouse = await temporaryHouseFacts(source);
  } catch (error) {
    source.log(`could not work out what a house of its own needs: ${String(error)}`);
  }
  const houseFacts = { houseShortfall: houseShortfallFacts, smallHouse, carriedBlocks: carriedBlockFacts, cheapHouse, temporaryHouse };
  const rangedPreference = prefersRanged(snapshot);
  const ranged = rangedNeedFires(snapshot, rangedPreference) ? await rangedSources(source.runtime, snapshot) : null;
  const bed = await bedFor(source, snapshot);
  const chest = await chestFor(source, snapshot);
  return { needs: caringNeeds({ snapshot, ownHome, unfinished: unfinished !== null, smallHouse, carriedBlocks: carriedBlockFacts, cheapHouse, ranged, prefersRanged: rangedPreference, foodReserve, bed, homeSites, chest, homeLight: memory.homeLight() }, weight), houseFacts };
}

/** The chest need's fact, read only while the need can fire: an own home with no chest in its box, no storage container carried, and a chest item from the status. Null (no need) when the craft lookup fails. */
async function chestFor(source: OpportunitySource, snapshot: BotSnapshot): Promise<ChestFacts | null> {
  const item = snapshot.chestItem;
  if (!item || !source.memory.hasOwnHome() || carriesFamily(snapshot.inventory, STORAGE_FAMILY)) return null;
  const home = source.memory.homeStoreRoom(snapshot);
  if (home === null || home.chests > 0) return null;
  try {
    const craft = await source.runtime.craftingNeeds([{ item, count: 1 }]);
    const offer: CraftOffer = craft.status === "ready" ? { status: "ready" } : craft.status === "missing_materials" ? { status: "missing_materials", missing: craft.missing } : { status: "other" };
    return { item, homeChests: home.chests, craft: offer };
  } catch (error) {
    source.log(`could not work out what a chest takes: ${String(error)}`);
    return null;
  }
}

/** The bed recipe facts for the bed need, read only while the need fires; a failed lookup leaves the need's old text. */
async function bedFor(source: OpportunitySource, snapshot: BotSnapshot): Promise<BedSources | null> {
  if (!bedNeedFires(snapshot)) return null;
  try {
    return await bedSources(source.runtime, snapshot);
  } catch (error) {
    source.log(`could not work out what a bed takes: ${String(error)}`);
    return null;
  }
}

type HouseFacts = Pick<OpportunityFacts, "houseShortfall" | "smallHouse" | "carriedBlocks" | "cheapHouse" | "temporaryHouse">;

/** Reuse the house and caring facts gathered before the activity draw. */
export function opportunitiesFor(source: OpportunitySource, snapshot: BotSnapshot, drawn: readonly Activity[], caring: { readonly needs: readonly WeightedNeed[]; readonly houseFacts: HouseFacts }): Opportunity[] {
  const { memory } = source;
  return findOpportunities({ now: Date.now(), snapshot, farms: memory.farms, nearMinutes: (farm) => memory.nearMinutes(farm), unfinished: memory.building.unfinished, ownHome: memory.hasOwnHome(), ...caring.houseFacts }, drawn, caring.needs);
}

/**
 * The cheap house the carried blocks can build: every full block carried that does not fall (the game's `fullCube` and
 * `falls`), most first, and the shortest prefix of them (the step lists at most {@link MAX_LISTED_BLOCKS}) that
 * `rolesFromBlocks` covers. When none covers: the biggest structural part, its cells and the most carried full block.
 */
async function cheapHouseFacts(source: OpportunitySource, snapshot: BotSnapshot): Promise<NonNullable<OpportunityFacts["cheapHouse"]>> {
  const kinds = await source.facts.kindsOf(snapshot.inventory.map((stack) => stack.name));
  return cheapHouseBlocks(styleOrDefault(source.style), snapshot.inventory, (name) => kinds.get(name), MAX_LISTED_BLOCKS);
}

/** The most carried blocks that fill a whole cell (what `build` may use for a wall, floor or roof), at most five. */
async function carriedBlocks(source: OpportunitySource, snapshot: BotSnapshot): Promise<OpportunityFacts["carriedBlocks"]> {
  const kinds = await source.facts.kindsOf(snapshot.inventory.map((stack) => stack.name));
  const counts = new Map<string, number>();
  for (const stack of snapshot.inventory) if (kinds.get(stack.name)?.fullCube === true) counts.set(stack.name, (counts.get(stack.name) ?? 0) + stack.count);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, MAX_CARRIED_BLOCKS);
}

/** Its temporary own house, which roles are temporary, and what improving them needs beyond what it carries. */
async function temporaryHouseFacts(source: OpportunitySource): Promise<OpportunityFacts["temporaryHouse"]> {
  const place = source.memory.houseToImprove();
  const house = place?.house;
  if (house === undefined) return null;
  const style = styleOrDefault(house.style);
  const roles = temporaryRoles(house.materials, style, house.plainRoles);
  const missing = shortfall(improvement(style, house, roles).bill, (await source.runtime.status()).inventory);
  return {
    door: house.door,
    // A plain part with the style's own block (a house from a list of blocks) is the style's stairs or slabs later.
    roles: roles.map((role) => house.materials[role] === undefined
      ? { role, block: style.palette[role], style: style.variants?.[role]?.stairs ?? style.palette[role] }
      : { role, block: house.materials[role]!, style: style.palette[role] }),
    shortfall: await source.facts.withActivities(missing),
  };
}

/** What a small house in its own style needs beyond what it carries, each with the work that gets it. */
async function houseShortfall(source: OpportunitySource, snapshot: BotSnapshot): Promise<Shortfall[]> {
  const bill = planHouse(styleOrDefault(source.style), "small", chooseSite(snapshot.position, null)).bill;
  return source.facts.withActivities(shortfall(bill, snapshot.inventory));
}
