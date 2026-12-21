// What the agent knows and keeps across restarts: known places, farms, protected areas, its own outcomes, activity time, the unfinished house.
import { forgetOldActivityNotes } from "../activity-note-rotation.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { AgentOptions } from "../agent.ts";
import type { Body } from "../body.ts";
import { unfinishedName } from "../building/house-facts.ts";
import { STRUCTURE_WORDS } from "../building/structures.ts";
import { resumeStep, templateOfHouse } from "../building/templates.ts";
import { describeGrowthSince, describeStage, GROWTH_REACH, READING_GAP_MS, type Near } from "../farming/growth.ts";
import { temporaryRoles } from "../building/materials.ts";
import { CARING_SHOW_AT, homeLightUrgency, type HomeLightFacts } from "../caring-finders.ts";
import { carried as carriedCount } from "../gathering/stacks.ts";
import { STORAGE_FAMILY, carriesFamily } from "../inventory-room.ts";
import { FAILED_STEP_MINUTES, type HomeRecord, type KnownPlace } from "../mind.ts";
import { memoryNote, recall, recallQuery, shelterNotesQuery, staleShelterNotes, type KnownFarm, type Memory, type Recalled, type ShelterHole } from "../memory.ts";
import { minutesAgo } from "../minutes-ago.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { withPeerAreas } from "../protected-areas.ts";
import type { BotRuntime, BotSnapshot, KnownContainer, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { UnfinishedHouse } from "../skills.ts";
import { HOME_LIGHT_RANGE, lightSpacing, type LightZone } from "../skills/light-plan.ts";
import { readZone } from "../skills/light-zone.ts";
import { isHomeHouse } from "../skills/set-home.ts";
import { lastOfPlay, type ActivityTime } from "../time-spent.ts";
import { UnfinishedHouseSaver } from "../unfinished-house-saver.ts";
import { homeChestRoom, homeDetail } from "./home-view.ts";
import { StayWatch } from "./stay.ts";

/** Known places shown to the models; the oldest is forgotten first. */
const KNOWN_PLACES = 8;
/** Outcomes of its own objectives remembered for the goal tier. */
const OWN_MEMORY = 5;
/** Farms it remembers and every tier sees. */
const KNOWN_FARMS = 4;
/** Activity records read back at start: more than an hour of steps. */
const ACTIVITY_MEMORY = 200;
/** How often activity-time notes older than the last hour of play are deleted (the hour rotates). */
const ROTATE_EVERY_MS = 10 * 60_000;
/** How often the home's chests are read again (its bed is seen at every goal call). */
const HOME_READ_MS = 30_000;
/** How far from the home's door its chests are read (the chests inside its box are the ones counted). */
export const HOME_CHEST_REACH = 16;
/** How often the home's room is read for light (spec 2026-12-11-l6-light-at-home D6; an estimate: a torch is placed or broken rarely, a read is one box). */
export const HOME_LIGHT_READ_MS = 60_000;
/** How often the ground around the home is read for light, only while its room is lit (an estimate: a read is a few dozen box slices). */
export const HOME_AREA_READ_MS = 300_000;

/** A position reading and the per-farm intervals since its last tend; never persisted across a restart. */
interface FarmReading { readonly position: Position; readonly dimension: string; readonly at: number }
interface FarmNearTime { readonly started: number; reading: FarmReading | null; near: number; unknown: number }
/** What the light read of the home found: the uncovered points of its room and of its area (null: not read yet), when each was read, and what the craft clause was worked out for. */
interface LightRead {
  interior: number | null;
  area: number | null;
  interiorAt: number;
  areaAt: number;
  failing: boolean;
  /** The light block carried at the last goal call. */
  carried: number;
  craft: { readonly need: number; readonly text: string } | null;
  /** Whether the bot was in the home's dimension and within {@link HOME_LIGHT_RANGE} of the door at the last goal call. */
  inRange: boolean;
}
/** What the home's place shows from the last goal call: its bed respawn point, and its chests as last read (null: not read yet). */
interface HomeRead { home: HomeRecord; respawn: BotSnapshot["respawn"]; chests: readonly KnownContainer[] | null; readAt: number; failing: boolean; bot: Pick<BotSnapshot, "position" | "dimension">; carried: boolean; light: LightRead }

/** The home's inside chests as the no-free-cell fact compares them: how many, and whether one has room (see `homeChestRoom`). */
const chestsKey = (home: HomeRecord, chests: readonly KnownContainer[]): string => {
  const { chests: count, room } = homeChestRoom(home, chests);
  return `${count}|${room}`;
};

const unreadLight = (): LightRead => ({ interior: null, area: null, interiorAt: Number.NEGATIVE_INFINITY, areaAt: Number.NEGATIVE_INFINITY, failing: false, carried: 0, craft: null, inRange: false });

/**
 * `runtime` whose box reads count the cells they did not get: a cell the game names `unloaded`
 * (`src/actions/view-blocks/view-blocks.ts:46`) and the cells of a box the runtime read nothing of (a chunk not loaded).
 */
function countingUnreadCells(runtime: BotRuntime): { readonly runtime: BotRuntime; readonly unread: () => number } {
  let unread = 0;
  const blocksIn: BotRuntime["blocksIn"] = async (min, max) => {
    const read = await runtime.blocksIn(min, max);
    const volume = (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
    unread += Math.max(0, volume - [...read.blocks.values()].filter((name) => name !== "unloaded").length);
    return read;
  };
  // Every other member is the runtime's own, called on the runtime: a stand-in `this` would take the state a call writes (a reconnect's client and `lost`).
  const watching = new Proxy(runtime, {
    get(target, key) {
      if (key === "blocksIn") return blocksIn;
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return { runtime: watching, unread: () => unread };
}

/** Growth reach is horizontal from the middle of the farm's chunk, including negative coordinates (T1 facts). */
function isNearFarm(farm: KnownFarm, reading: FarmReading): boolean {
  const x = Math.floor(farm.centre.x / 16) * 16 + 8;
  const z = Math.floor(farm.centre.z / 16) * 16 + 8;
  return farm.dimension === reading.dimension && Math.hypot(reading.position.x - x, reading.position.z - z) <= GROWTH_REACH;
}

/** A known farm's observed state, growth since its tend and the action that harvests and replants it. */
function farmPlace(farm: KnownFarm, near: Near | null, at: number, explainDry: boolean): KnownPlace {
  const growth = describeStage(farm.state);
  const since = Math.max(0, Math.round((at - Date.parse(farm.tendedAt)) / 60_000));
  const dry = (farm.state.dry ?? 0) > 0 ? `; ${farm.state.dry} dry farmland${explainDry ? " (grows slower; water within 4 blocks hydrates it)" : ""}` : "";
  const counts = `${farm.state.planted} planted, ${farm.state.ripe} ripe, ${farm.state.empty} empty`;
  const detail = farm.state.stage === undefined
    ? `${counts}${growth === "" ? "" : `, ${growth}`} when you last tended it, ${minutesAgo(farm.tendedAt)}`
    : `${farm.state.planted} planted/${farm.state.ripe} ripe/${farm.state.empty} empty; ${describeGrowthSince(farm, since, near)}${dry}`;
  // Modern farms omit the repeated action guide: the work tier's farm skill already states it (master 2026-11-09).
  const action = farm.state.stage === undefined ? "; farming it again harvests what is ripe and replants it" : "";
  return {
    name: `your ${farm.crop} farm`,
    detail: `${farm.size}x${farm.size} around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z}; ${detail}${action}`,
  };
}

/** Whether a learned place is the house of a home record (the rule of `set_home`: the same door in the same dimension, none counting as the home's). */
function isHomePlace(place: KnownPlace, home: HomeRecord): boolean {
  return place.house !== undefined && isHomeHouse(home, place.house.door, place.house.dimension);
}

export class AgentMemory {
  readonly stay = new StayWatch();
  readonly places: KnownPlace[] = [];
  /** The house it calls home (its first own house, or the one set with `set_home`); null before one is known. */
  home: HomeRecord | null = null;
  /** The home's bed and chests as the last goal call saw them (see {@link refreshHome}). */
  private homeRead: HomeRead | null = null;
  /** A `store_items` found no free cell at this home for the carried chest (see {@link keepNoFreeCell}); never persisted: a restart forgets it. */
  private noFreeCell: { readonly home: string; readonly chests: string; readonly at: number } | null = null;
  /** The light each block name gives, asked of the runtime once (game data). */
  private readonly emitLights = new Map<string, number>();
  /** Its farms, oldest first, each as it was at its last tend. */
  readonly farms: KnownFarm[] = [];
  /** The hole it last dug in this run (see {@link rememberShelter}); none before the first dig-in. */
  shelter: ShelterHole | null = null;
  readonly lately: string[] = [];
  /** Each finished step's activity and time over the last hour of play, oldest first. */
  readonly times: ActivityTime[] = [];
  /** The areas it never digs or places blocks in (ADR-012), kept in step with the skills that change them. */
  readonly areas: ProtectedArea[] = [];
  /**
   * Others' sign claims around it at its last read, nearest first (spec 2026-11-25-sign-claims D7), replaced in place by
   * {@link refreshClaims}: a running skill's context holds this list and sees the latest read.
   */
  readonly claims: SignClaimFact[] = [];
  readonly building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  /** Saves the unfinished house to memory when it changed (also while a step runs: a throw skips the save after it). */
  readonly unfinishedSaver = new UnfinishedHouseSaver((house) => this.memorize({ kind: "unfinished_house", house }), () => this.building.unfinished);
  /** The combat stance last chosen before this brain started (null: none was noted); the agent starts with it. */
  combatStance: string | null = null;
  /** When old activity notes were last deleted. */
  private rotatedAt = Number.NEGATIVE_INFINITY;
  /** The last claim read failed: the next failure is not logged again until a read works. */
  private claimsReadFailing = false;
  private readonly farmNearTime = new Map<KnownFarm, FarmNearTime>();
  private lastPosition: FarmReading | null = null;

  constructor(private readonly options: Pick<AgentOptions, "runtime" | "log" | "persona">, private readonly body: Body) {}

  /** The persona's Minecraft username: the name its own builds are told by (an unfinished house for another player names him). */
  get username(): string {
    return this.options.persona.username;
  }

  /**
   * The places shown to the models: the known ones, and the unfinished house with where to stand to resume it (live
   * 2026-10-02: asked to "go back and finish the house you started", she began a new one where she stood).
   */
  knownPlaces(): KnownPlace[] {
    // Her farms, as they were at their last tend: the models only know what the situation says (when to come back is
    // their choice).
    // One general hydration explanation covers every farm; keep each farm's own dry count.
    const dryFarm = this.farms.find((farm) => farm.state.stage !== undefined && (farm.state.dry ?? 0) > 0);
    const farms = this.farms.map((farm) => farmPlace(farm, this.nearMinutes(farm), Date.now(), farm === dryFarm));
    // The home record's house is listed once, as the home, even when a newer place is the same house or eight newer
    // places have pushed its own note out of the list.
    const record = this.home;
    const places = record === null ? this.places : this.places.filter((place) => !isHomePlace(place, record));
    const home = this.homePlace();
    const known = [...places, ...(home === null ? [] : [home]), ...farms];
    const house = this.building.unfinished;
    if (house === null) return known;
    const { x, y, z } = house.site.door;
    return [...known, { name: unfinishedName(house, this.username), detail: `${STRUCTURE_WORDS[house.structure ?? "house"].entry} ${x} ${y} ${z}; ${resumeStep(house)} walks there and goes on with it` }];
  }

  /** The home record as a place the models read (its name, door and facing), or null when none is known. */
  homePlace(): KnownPlace | null {
    const home = this.home;
    if (home === null) return null;
    const { x, y, z } = home.door;
    // Its temporary parts, bed and chests are named once a goal call has read them (refreshHome); before, the door alone.
    const read = this.homeRead?.home === home ? this.homeRead : null;
    const detail = read === null ? `door ${x} ${y} ${z} facing ${home.facing}` : homeDetail(home, read.respawn, read.chests);
    return { name: `your home: ${home.name}`, detail, own: true, home: true, house: { ...home.house, dimension: home.dimension } };
  }

  /** Sets the home: its first own house, or the one set with `set_home`; saved, so the next brain knows it. */
  setHome(home: HomeRecord): void {
    this.options.log(`home: ${home.name}`);
    // A new record of the same house (improve_house, set_home again) keeps its read: the same door and dimension is not a new home.
    if (this.homeRead !== null && isHomeHouse(this.home, home.door, home.dimension)) this.homeRead.home = home;
    this.home = home;
    this.memorize({ kind: "home", home });
  }

  /**
   * Called before every goal call: keeps the bed respawn point of this call, and reads the home's chests (in its box,
   * within {@link HOME_CHEST_REACH} of its door) at most once per {@link HOME_READ_MS} of `now`, and again at once when
   * the bot's carried container changed since the last read (a chest stored or placed, or one crafted: the box's count
   * must not be stale for a chest that just left the inventory). A failed read keeps the last chests and is logged once
   * per failure streak. The owner is the persona's username.
   */
  async refreshHome(runtime: BotRuntime, snapshot: BotSnapshot, now: number): Promise<void> {
    const home = this.home;
    if (home === null) return;
    if (this.homeRead?.home !== home) this.homeRead = { home, respawn: undefined, chests: null, readAt: Number.NEGATIVE_INFINITY, failing: false, bot: snapshot, carried: false, light: unreadLight() };
    const read = this.homeRead;
    read.respawn = snapshot.respawn;
    read.bot = { position: snapshot.position, dimension: snapshot.dimension };
    await this.readHomeChests(runtime, read, snapshot, now);
    await this.readHomeLight(runtime, read, snapshot, now);
  }

  private async readHomeChests(runtime: BotRuntime, read: HomeRead, snapshot: BotSnapshot, now: number): Promise<void> {
    const { home } = read;
    const carried = carriesFamily(snapshot.inventory, STORAGE_FAMILY);
    if (!sameDimension(snapshot.dimension, home.dimension) || (now - read.readAt < HOME_READ_MS && carried === read.carried)) return;
    read.readAt = now;
    read.carried = carried;
    try {
      read.chests = await runtime.knownContainers(this.options.persona.username, home.door, HOME_CHEST_REACH, home.dimension);
      read.failing = false;
    } catch (error) {
      if (!read.failing) this.options.log(`could not read the chests of your home: ${String(error)}`);
      read.failing = true;
    }
  }

  /** What `light_zone` is about, read for the caring hint: spec D6 (the room each {@link HOME_LIGHT_READ_MS}, the area each {@link HOME_AREA_READ_MS} once the room is lit, within {@link HOME_LIGHT_RANGE} of the door, in the home's dimension). */
  private async readHomeLight(runtime: BotRuntime, read: HomeRead, snapshot: BotSnapshot, now: number): Promise<void> {
    const { home, light } = read;
    const block = this.options.persona.settings.light.block;
    light.carried = carriedCount(snapshot.inventory, block);
    const away = Math.round(Math.hypot(snapshot.position.x - home.door.x, snapshot.position.z - home.door.z));
    light.inRange = sameDimension(snapshot.dimension, home.dimension) && away <= HOME_LIGHT_RANGE;
    if (!light.inRange) return;
    let readNow = false;
    if (now - light.interiorAt >= HOME_LIGHT_READ_MS) {
      light.interiorAt = now;
      readNow = true;
      await this.readLightZone(runtime, home, light, "interior");
    }
    if (light.interior === 0 && now - light.areaAt >= HOME_AREA_READ_MS) {
      light.areaAt = now;
      readNow = true;
      await this.readLightZone(runtime, home, light, "area");
    }
    const need = light.interior === 0 ? (light.area ?? 0) : (light.interior ?? 0);
    if (light.carried > 0 || need === 0) light.craft = null;
    else if (readNow || light.craft?.need !== need) light.craft = { need, text: await this.craftClause(runtime, block, need) };
  }

  /**
   * The light block the home's raised light need offers, for the needed set (`neededItems`): kept while the room, or the area
   * once the room is lit, has an uncovered point the caring weight shows (spec D6), read at the home and within its range.
   * Null otherwise: no home, no read there, or no need shown.
   */
  lightBlockKept(weight: number): string | null {
    const read = this.homeRead;
    if (this.home === null || read?.home !== this.home || !read.light.inRange) return null;
    const { interior, area } = read.light;
    const urgency = interior === null ? 0 : homeLightUrgency(interior, area ?? 0);
    return urgency > 0 && urgency * weight >= CARING_SHOW_AT ? this.options.persona.settings.light.block : null;
  }

  /** One zone's uncovered points, from the same plan `light_zone` makes; a failed read, or one with cells not loaded, keeps the last result and is logged once per streak. */
  private async readLightZone(runtime: BotRuntime, home: HomeRecord, light: LightRead, zone: LightZone): Promise<void> {
    const name = this.options.persona.settings.light.block;
    const counting = countingUnreadCells(runtime);
    try {
      const emitLight = await this.emitLightOf(runtime, name);
      const spacing = lightSpacing(emitLight);
      if (spacing < 1) throw new Error(`${name} gives light ${emitLight}: too little to light a zone`);
      const plan = await readZone(counting.runtime, home, zone, this.options.persona.username, { name, emitLight }, spacing);
      if (counting.unread() > 0) throw new Error(`${counting.unread()} cells of the ${zone} are not loaded`);
      if (zone === "interior") light.interior = plan.uncovered.length;
      else light.area = plan.uncovered.length;
      light.failing = false;
    } catch (error) {
      if (!light.failing) this.options.log(`could not read the light of your home: ${String(error)}`);
      light.failing = true;
    }
  }

  /** The light a block gives (the game's data), asked of the runtime once per block name. */
  private async emitLightOf(runtime: BotRuntime, name: string): Promise<number> {
    const known = this.emitLights.get(name);
    if (known !== undefined) return known;
    const emitLight = (await runtime.blockKinds([name]))[name]?.emitLight ?? 0;
    this.emitLights.set(name, emitLight);
    return emitLight;
  }

  /** Spec D5's craft clause for `need` of the light block: what a craft makes from what is carried, what it lacks, or that the bot carries none. */
  private async craftClause(runtime: BotRuntime, item: string, need: number): Promise<string> {
    try {
      const craft = await runtime.craftingNeeds([{ item, count: need }]);
      if (craft.status === "ready") return `get_items ${item} makes ${need} from what you carry`;
      if (craft.status === "missing_materials" && craft.missing.length > 0) return `{"skill":"get_items","items":[{"item":"${item}","count":${need}}]} gets the ${craft.missing.map((entry) => `${entry.count} ${entry.item}`).join(", ")} and makes them`;
    } catch (error) {
      this.options.log(`could not work out what a ${item} takes: ${String(error)}`);
    }
    return `you carry no ${item}`;
  }

  /** The home's light as the last reads left it, with the light block carried at the last goal call; null with no home or before the room was read. */
  homeLight(): HomeLightFacts | null {
    const read = this.homeRead;
    if (this.home === null || read?.home !== this.home || read.light.interior === null) return null;
    const { light } = read;
    const lightBlock = this.options.persona.settings.light.block;
    return {
      interiorUncovered: light.interior ?? 0,
      areaUncovered: light.area,
      block: light.carried > 0 ? { name: lightBlock, count: light.carried } : null,
      lightBlock,
      craft: light.carried > 0 ? "" : light.craft?.text ?? `you carry no ${lightBlock}`,
    };
  }

  /** Light was placed (the skill context's `homeLightStale`): the next goal call reads the room and the area again. */
  markHomeLightStale(): void {
    const light = this.homeRead?.light;
    if (light === undefined) return;
    light.interiorAt = Number.NEGATIVE_INFINITY;
    light.areaAt = Number.NEGATIVE_INFINITY;
  }

  /**
   * How far home is and whether a chest there can take items, from the last home read: `distance` is horizontal, door to
   * `at` (the bot where it is now; else where it stood at the last goal call), rounded; `room` is an inside chest with a
   * free slot or never opened; `chests` the inside count; `held` the kinds the inside chests hold a full stack of. Null with no home, no read yet, or the bot in another dimension
   * than the home (nothing to store there).
   */
  homeStoreRoom(at?: Pick<BotSnapshot, "position" | "dimension">): { distance: number; room: boolean; chests: number; held: ReadonlySet<string> } | null {
    const read = this.homeRead;
    if (this.home === null || read?.home !== this.home || read.chests === null) return null;
    const bot = at ?? read.bot;
    if (!sameDimension(bot.dimension, this.home.dimension)) return null;
    return { distance: Math.round(Math.hypot(bot.position.x - this.home.door.x, bot.position.z - this.home.door.z)), ...homeChestRoom(this.home, read.chests) };
  }

  /**
   * A `store_items` ended with no free cell at the home for the carried chest (the result's `noFreeCell`): kept for this
   * home with its chests as the last read has them, so the next full inventory is told to drop instead of walking home
   * again (review 2026-12-12 storage F1). Nothing is kept before the home's chests were read. See {@link noFreeCellKept}.
   */
  keepNoFreeCell(): void {
    const read = this.homeRead;
    if (this.home === null || read?.home !== this.home || read.chests === null) return;
    this.noFreeCell = { home: JSON.stringify(this.home), chests: chestsKey(this.home, read.chests), at: monotonicNow() };
  }

  /**
   * Whether the kept no-free-cell still stands: for the same home record (box and house included), the same inside chests
   * (`chests`, else the last read's: one more, one less or one with room ends it) and for {@link FAILED_STEP_MINUTES}. A
   * fact that stopped standing is forgotten for good.
   */
  noFreeCellKept(chests: readonly KnownContainer[] | null = this.homeRead?.chests ?? null): boolean {
    const kept = this.noFreeCell;
    if (kept === null) return false;
    const standing = this.home !== null && chests !== null && kept.home === JSON.stringify(this.home) && kept.chests === chestsKey(this.home, chests) && monotonicNow() - kept.at < FAILED_STEP_MINUTES * 60_000;
    if (!standing) this.noFreeCell = null;
    return standing;
  }

  /** Whether it has any own house, the home record or a learned own place. */
  hasOwnHome(): boolean {
    return this.home !== null || this.places.some((place) => place.own === true);
  }

  /**
   * The house `improve_house` works on: the home when its house still has temporary parts, else the latest own house
   * that does ({@link temporaryHouse}).
   */
  houseToImprove(): KnownPlace | null {
    const home = this.homePlace();
    const house = home?.house;
    const template = house === undefined ? undefined : templateOfHouse(house);
    if (house !== undefined && template !== undefined && temporaryRoles(house.materials, template, house.plainRoles).length > 0) return home;
    return this.temporaryHouse();
  }

  /** Its latest own house that still has temporary parts: the latest note of each place name counts, an improved one no longer. */
  temporaryHouse(): KnownPlace | null {
    const record = this.home;
    const latest = new Map<string, KnownPlace>();
    // The home record's own house is the home, never a temporary house of its own: its learned copy is left out.
    for (const place of this.places) if (record === null || !isHomePlace(place, record)) latest.set(place.name, place);
    return [...latest.values()].reverse().find((place) => place.own === true && Object.keys(place.house?.materials ?? {}).length > 0) ?? null;
  }

  learnPlace(place: KnownPlace): void {
    this.options.log(`known place: ${place.name} (${place.detail})`);
    this.places.push(place);
    if (this.places.length > KNOWN_PLACES) this.places.splice(0, this.places.length - KNOWN_PLACES);
    this.memorize({ kind: "place", place });
  }

  learnFarm(farm: KnownFarm): void {
    this.options.log(`farm: ${farm.crop} ${farm.size}x${farm.size} around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z} (${farm.state.planted} planted)`);
    const index = this.farms.findIndex((known) => known.centre.x === farm.centre.x && known.centre.y === farm.centre.y && known.centre.z === farm.centre.z);
    const previous = this.farms[index];
    if (previous !== undefined && farm.pace === undefined && previous.pace !== undefined) farm = { ...farm, pace: previous.pace };
    if (previous !== undefined && farm.paceFresh === undefined && previous.paceFresh !== undefined) farm = { ...farm, paceFresh: previous.paceFresh };
    if (index >= 0) this.farms.splice(index, 1);
    this.farms.push(farm);
    if (this.farms.length > KNOWN_FARMS) this.farms.splice(0, this.farms.length - KNOWN_FARMS);
    const started = monotonicNow();
    const tally = previous?.tendedAt === farm.tendedAt ? this.farmNearTime.get(previous) : undefined;
    this.farmNearTime.set(farm, tally ?? { started, reading: this.lastPosition, near: 0, unknown: 0 });
    for (const known of this.farmNearTime.keys()) if (!this.farms.includes(known)) this.farmNearTime.delete(known);
    this.memorize({ kind: "farm", farm });
  }

  /** Credits only intervals whose endpoints were sampled, short enough, in the same dimension and within reach. */
  notePosition(position: Position, dimension: string, atMs: number, deathId?: string, health?: number): void {
    this.stay.observe(position, dimension, atMs, deathId, health);
    const reading = { position: { ...position }, dimension, at: atMs };
    this.lastPosition = reading;
    for (const [farm, tally] of this.farmNearTime) {
      const previous = tally.reading;
      // Keep the real sample gap, but credit only time after the tend (task review, 2026-11-09).
      const elapsed = atMs - Math.max(previous?.at ?? tally.started, tally.started);
      if (elapsed < 0) continue;
      if (previous === null || atMs - previous.at > READING_GAP_MS) tally.unknown += elapsed / 60_000;
      else if (isNearFarm(farm, previous) && isNearFarm(farm, reading)) tally.near += elapsed / 60_000;
      tally.reading = reading;
    }
  }

  /** A recalled farm has no process-local baseline; an unsampled tail remains unknown until another reading. */
  nearMinutes(farm: KnownFarm): Near | null {
    const tally = this.farmNearTime.get(farm);
    if (tally === undefined || farm.dimension === undefined) return null;
    const now = monotonicNow();
    const tail = Math.max(0, now - Math.max(tally.reading?.at ?? tally.started, tally.started)) / 60_000;
    return { near: tally.near, unknown: tally.unknown + (tail * 60_000 > READING_GAP_MS ? tail : 0), since: Math.max(0, now - tally.started) / 60_000 };
  }

  /**
   * The hole it last dug in, for the monitor's map: a new one replaces the old, and the older notes are deleted once
   * the new one is saved (one shelter note per bot). Never part of {@link knownPlaces}: the models learn of a hole from
   * the dig's own result.
   */
  rememberShelter(hole: Omit<ShelterHole, "at">): void {
    this.shelter = { ...hole, at: new Date().toISOString() };
    this.options.log(`shelter: dug in at ${hole.x} ${hole.y} ${hole.z}, ${hole.depth} deep, ${hole.roofed ? "roofed" : "open"}`);
    this.body.act("note_save", memoryNote({ kind: "shelter", hole: this.shelter }), "Remember this across restarts.")
      .then((outcome) => outcome.status === "succeeded" ? this.forgetOlderShelters() : this.options.log(`could not save a memory (${outcome.status}): ${outcome.error ?? ""}`))
      .catch((error: unknown) => this.options.log(`could not save a shelter memory: ${String(error)}`));
  }

  /** Deletes every shelter note but the newest; a failure leaves the old notes, the monitor shows the newest anyway. */
  private async forgetOlderShelters(): Promise<void> {
    const rows = await this.options.runtime.queryBotData(shelterNotesQuery(this.options.persona.username));
    const stale = staleShelterNotes(rows);
    if (stale.length === 0) return;
    const outcome = await this.body.act("note_delete", { note_ids: stale }, "Forget the shelter hole I dug in before.");
    if (outcome.status !== "succeeded") this.options.log(`could not forget old shelter notes (${outcome.status}): ${outcome.error ?? ""}`);
  }

  /**
   * The areas the models are shown: her own, and the other bots' near `snapshot` (a peer's area has no id of hers). `areas`
   * stays her own alone: the skills, `release_area` and the consent guard read it. Never rejects.
   */
  async areasToShow(snapshot: BotSnapshot): Promise<ProtectedArea[]> {
    return withPeerAreas(this.areas, this.options.runtime, snapshot.position);
  }

  /** The areas protected in this world's bot data, so the models know them from the first prompt. */
  async recallAreas(): Promise<void> {
    try {
      this.areas.push(...await this.options.runtime.protectedRegions());
      this.options.log(`knows ${this.areas.length} protected area(s)`);
    } catch (error) {
      this.options.log(`could not read its protected areas: ${String(error)}`);
    }
  }

  /**
   * Reads others' claims around where `snapshot` stands (one SQL read through the runtime), before each decision that
   * shows them. A failed read keeps the last list and is logged once until a read works again. Never rejects.
   */
  async refreshClaims(snapshot: BotSnapshot): Promise<readonly SignClaimFact[]> {
    try {
      const read = await this.options.runtime.signClaims(this.options.persona.username, { position: snapshot.position, dimension: snapshot.dimension });
      this.claims.splice(0, this.claims.length, ...read);
      this.claimsReadFailing = false;
    } catch (error) {
      // The claims of another dimension (it went through a portal) are no places near it: only this one's are kept.
      const here = this.claims.filter((claim) => sameDimension(claim.dimension, snapshot.dimension));
      this.claims.splice(0, this.claims.length, ...here);
      if (!this.claimsReadFailing) this.options.log(`could not read others' sign claims: ${String(error)}; keeps the ${this.claims.length} it knew`);
      this.claimsReadFailing = true;
    }
    return [...this.claims];
  }

  /** What it knew before this brain started: the memories saved as notes in this world's bot data. Returns what was recalled (conversations and relations are the agent's to load), null when the read failed. */
  async recallMemory(): Promise<Recalled | null> {
    const limits = { places: KNOWN_PLACES, lately: OWN_MEMORY, farms: KNOWN_FARMS, times: ACTIVITY_MEMORY };
    try {
      const rows = await this.options.runtime.queryBotData(recallQuery(this.options.persona.username, limits));
      const recalled = recall(rows.map((row) => String(row[1] ?? "")), limits);
      this.places.push(...recalled.places);
      this.home = recalled.home;
      this.lately.push(...recalled.lately);
      this.farms.push(...recalled.farms);
      for (const time of recalled.times) this.spent(time, false);
      this.building.unfinished = recalled.unfinished;
      this.unfinishedSaver.known(recalled.unfinished);
      this.combatStance = recalled.combatStance;
      const house = recalled.unfinished === null ? "" : `, an unfinished ${recalled.unfinished.kind}`;
      this.options.log(`remembers ${recalled.places.length} place(s), ${recalled.farms.length} farm(s), ${recalled.lately.length} own objective(s)${house}${recalled.gone.map((line) => `; ${line}`).join("")}`);
      this.lately.push(...recalled.gone); // what the model reads about its own past: a house it can no longer finish
      return recalled;
    } catch (error) {
      this.options.log(`could not recall its memory: ${String(error)}`);
      return null;
    }
  }

  /** Whether {@link ROTATE_EVERY_MS} have passed since the old activity notes were last deleted. */
  activityNotesDue(): boolean {
    return monotonicNow() - this.rotatedAt >= ROTATE_EVERY_MS;
  }

  /** Deletes its activity-time notes older than its last hour of play, at start and then every {@link ROTATE_EVERY_MS}. */
  async rotateActivityNotes(): Promise<void> {
    this.rotatedAt = monotonicNow();
    await forgetOldActivityNotes(this.options.runtime, this.body, this.options.persona.username, this.options.log);
  }

  /** Saves one memory as a note; it takes the body between steps (the runtime runs `note_save` as a task). Resolves whether the note was saved; never rejects. */
  memorize(memory: Memory): Promise<boolean> {
    return this.body.act("note_save", memoryNote(memory), "Remember this across restarts.")
      .then((outcome) => {
        if (outcome.status !== "succeeded") this.options.log(`could not save a memory (${outcome.status}): ${outcome.error ?? ""}`);
        return outcome.status === "succeeded";
      })
      .catch((error: unknown) => {
        this.options.log(`could not save a memory: ${String(error)}`);
        return false;
      });
  }

  /** Saves the combat stance the model chose, so the next brain starts with it. */
  noteCombatStance(name: string): void {
    this.memorize({ kind: "combat_stance", name });
  }

  /** Saves the unfinished house to memory when it differs from the last saved one. */
  memorizeUnfinishedHouse(): void {
    this.unfinishedSaver.request();
  }

  /** Counts a step's time towards its activity; a long enough one is remembered across restarts. */
  spent(time: ActivityTime, remember: boolean): void {
    this.times.push(time);
    this.times.splice(0, this.times.length, ...lastOfPlay(this.times));
    if (remember) this.memorize({ kind: "activity_time", time });
  }

  /** Keeps the outcome of one of its own objectives for the goal tier: the last {@link OWN_MEMORY} are kept. */
  rememberOwnOutcome(line: string): void {
    this.lately.push(line);
    if (this.lately.length > OWN_MEMORY) this.lately.splice(0, this.lately.length - OWN_MEMORY);
  }
}
