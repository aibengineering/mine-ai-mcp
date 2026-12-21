// Walking one compass way to see new land and find a block, a creature, a creature's drop or a biome (explore), in legs, with its refusals and report.
import minecraftData from "minecraft-data";
import { COMPASS_HEADINGS, type Step } from "../actions.ts";
import { MOSTLY_WATER, sameDimension } from "../bot-data-sql.ts";
import { deathTail, describeWay, isWet, knownPlaces, notOpen, skyWords, wetPlaceWords } from "../gathering/fetch-farther.ts";
import { FETCH_RANGE } from "../gathering/limits.ts";
import { lostToolDetail, lostTools } from "../gathering/gather-action.ts";
import { dropSourcesNote, obtainedBy } from "../gathering/how-to-get.ts";
import { describeWhereabouts } from "../gathering/hunt-drops.ts";
import type { MobSource, MobWhereabouts, NameFacts } from "../gathering/mob-source.ts";
import { carriesFamily } from "../inventory-room.ts";
import { NEWEST_REGISTRY_VERSION as ENTITY_REGISTRY_VERSION } from "../newest-registry.ts";
import type { ActOutcome } from "../body.ts";
import { withPeerAreas } from "../protected-areas.ts";
import type { BotSnapshot, FoundBlock, Position, ProtectedArea, SeenBlock } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { isNoPath, walkKeepInput, walkRelaxing, type WalkKeep } from "../walk-keep.ts";
import { houseReserve, openedClauses } from "../walks.ts";
import { EXPLORE_REACH, OPEN_SEA_NEAR, onWater, openSeaWays, unseenWayList, unseenWays } from "./explore-ways.ts";

/**
 * One leg of an exploring walk: within loaded ground, so `navigate` sees the surface (and the water) it goes to; a
 * leg of 32 blocks made the walk a stream of 2-chunk hops she could see past (owner, live 2026-10-07).
 */
const EXPLORE_LEG = 96;
/** A leg that ends over known water is shortened to this, so the land before the shore is still walked. */
const SHORE_LEG = 32;
/**
 * How far around her she sees, in blocks: chunks within it are already in her map from where she stands (the server's
 * view distance, 10 chunks, less a margin), so the walk to new land stops this short of it.
 */
const SIGHT = 128;
/** The longest walk one explore step makes. */
const EXPLORE_MAX_WALK = 384;
/** minecraft-data's entity types of the creatures that live in the world (the types `view_status` lists as mobs); read only without name facts, which say it themselves. */
const CREATURE_TYPES: ReadonlySet<string> = new Set(["animal", "passive", "water_creature", "ambient", "hostile", "mob"]);
/** What a refusal of a word says explore can look for. */
const LOOKS_FOR = "explore looks for a block, a creature, what a creature drops, or a biome by its Minecraft name";

/**
 * What explore says after a creature it found: the way to what it drops. For the `drop` she explored for, `get_items` is
 * offered only when it would take it from this mob (it hunts no hostile or unlikely source, and may craft or smelt it
 * instead); else the `hunt` step is named. With no drop, a hostile mob is named for a hunt step: `get_items` does not
 * hunt it (spec D5).
 */
async function creatureTail(context: SkillContext, mob: { readonly name: string; readonly hostile: boolean }, drop: string | undefined): Promise<string> {
  if (drop === undefined) {
    return mob.hostile
      ? `hunt ${mob.name} with a hunt step if it drops what you want (get_items does not hunt a hostile mob; a hunt step needs a carried shield)`
      : "get_items what you want from it hunts it there";
  }
  const how = await obtainedBy(context.runtime, drop).catch(() => null);
  return how?.way === "hunt" && how.mob === mob.name
    ? `get_items ${drop} hunts it there`
    : `a hunt step takes ${drop} from it: hunt ${mob.name} for ${drop}`;
}

/** A chunk of a biome: where it is, and how far from the bot it stands. */
interface BiomePlace {
  readonly x: number;
  readonly z: number;
  readonly distance: number;
}

/** The nearest chunk of a biome from `from`, or null when none is known or the read fails. */
async function nearestBiomeAt(context: SkillContext, biome: string, from: Position): Promise<BiomePlace | null> {
  const place = await context.runtime.nearestBiome(biome, from).catch(() => null);
  return place === null ? null : { x: place.x, z: place.z, distance: Math.hypot(place.x - from.x, place.z - from.z) };
}

/** Whether a biome chunk is within fetching range: the walk stops there, and the report says go_to stands in it. */
const inReach = (place: BiomePlace): boolean => place.distance <= FETCH_RANGE;

/** The one wording of a biome place an explore names (spec D3): within reach, where to stand and what then; farther, the go_to. */
export function biomePlaceText(biome: string, way: string, place: { readonly x: number; readonly z: number }, within: boolean): string {
  const gx = Math.floor(place.x);
  const gz = Math.floor(place.z);
  return within
    ? `${biome} is within reach, ${way}, around ${gx} ${gz}: go_to ${gx} ${gz} stands in it, then do there what you need ${biome} for; exploring for ${biome} again finds the same place`
    : `you have seen ${biome} ${way}, around ${gx} ${gz}: go_to ${gx} ${gz}`;
}

/** Each creature's whereabouts as a refusal or a miss says them, every one named (a villager too), joined by `; `; "" when the read fails. */
async function whereaboutsNote(context: SkillContext, mobs: ReadonlySet<string>): Promise<string> {
  const read = await context.runtime.mobWhereabouts([...mobs]).catch((): Readonly<Record<string, MobWhereabouts>> => ({}));
  return Object.entries(read).map(([mob, source]) => `${mob}: ${describeWhereabouts(source)}`).join("; ");
}

/** A refusal led by the creatures' whereabouts: the note leads, so the prompt's cut keeps it (spec D10). */
function leadingNote(result: SkillResult, note: string): SkillResult {
  return note === "" || result.status !== "failed" ? result : { status: "failed", detail: `${note}; ${result.detail}` };
}

/** Whether `name` is a creature of the game (sheep, pig, zombie), by the newest entity registry: creature names stay the same across versions (new ones are only added). */
function isCreature(name: string): boolean {
  const entities = (minecraftData(ENTITY_REGISTRY_VERSION) as unknown as { readonly entitiesByName?: Readonly<Record<string, { readonly type?: string } | undefined>> } | undefined)?.entitiesByName;
  const type = entities?.[name]?.type;
  return type !== undefined && CREATURE_TYPES.has(type);
}

/** Where the nearest loaded creature of a kind is, from `from`: the way and distance when its position is known. */
function creatureWhere(from: Position, mob: BotSnapshot["mobs"][number]): string {
  return mob.position === undefined
    ? `${Math.round(mob.distance)} blocks away`
    : `${describeWay(from, mob.position)}, around ${Math.floor(mob.position.x)} ${Math.floor(mob.position.z)}`;
}

/**
 * Walks one compass way, `chunks` x 16 blocks from where she stands, in legs of {@link EXPLORE_LEG} blocks (`navigate`
 * to the ground there, which moves a target on water to the nearest shore or refuses it), then says where she ended,
 * what water she crossed and, asked `for` a block, where the nearest one is; it stops early once that block is within
 * fetching range (spec 2026-10-03 explore-skill), or once a creature it is for (named, or dropping the item named) is loaded. It does not set off over ground she knows to be mostly water.
 * Live 2026-10-04: the runtime's `explore_frontier` walked to the edge of all she had ever explored that way first,
 * 400 blocks north over water for "3 chunks".
 */
export async function explore(context: SkillContext, step: ExploreStep, why: string): Promise<SkillResult> {
  const looking = await exploreRefusal(context, step);
  if ("status" in looking) return looking;
  const { block, drop, biome } = looking;
  const creatures = new Set(looking.creatures);
  const setOut = await context.runtime.status();
  const [start, houseKeep] = [setOut.position, (await houseReserve(context)).keep]; // every leg keeps an unfinished house's blocks
  // A creature already loaded needs no walk: it is hunted where it stands.
  const loaded = setOut.mobs.find((mob) => creatures.has(mob.name));
  if (loaded !== undefined) {
    return { status: "done", detail: `${loaded.name} already in sight, ${creatureWhere(start, loaded)}: ${await creatureTail(context, loaded, drop)}` };
  }
  // A biome within reach needs no walk; a farther one is named in a refusal made before any leg (spec D6).
  const biomeAhead = biome === undefined ? null : await nearestBiomeAt(context, biome, start);
  if (biome !== undefined && biomeAhead !== null && inReach(biomeAhead)) return { status: "done", detail: biomePlaceText(biome, describeWay(start, biomeAhead), biomeAhead, true) };
  const biomeNote = biome === undefined || biomeAhead === null ? "" : `; ${biomePlaceText(biome, describeWay(start, biomeAhead), biomeAhead, false)}`;
  // A creature's whereabouts lead a refusal made before any leg, and a miss's report (spec D7, D10).
  const creatureNote = creatures.size === 0 ? "" : await whereaboutsNote(context, creatures);
  // A block she already knows of is named in the result, with get_items to fetch it (live 2026-10-07: Ayla explored
  // "for spruce_log" some forty times while she knew of spruce 169 blocks away). The walk still goes: stopping it there
  // made both bots ask for the same explore again and again, each one walking nowhere (live 2026-10-07, free time).
  const knownBefore = block === undefined
    ? undefined
    : await knownBlocks(context, block, start);
  // A refused walk names what she already knows of it (live 2026-10-07: Ayla tried explore for oak_log six ways in a
  // row, all seen or water, while she knew of oak 45 blocks off).
  const blockNote = knownBefore?.nearest === undefined || block === undefined
    ? ""
    : `; ${await blockHint(context, block, start, knownBefore, true)}`;
  const knownNote = biome === undefined ? blockNote : biomeNote;
  // With a boat, water ahead is no reason to stop: the leg goes on to the far side and `navigate` crosses by boat (live
  // 2026-10-04: Vex made a boat to explore south-east, then was refused "water as far as you have seen" again).
  const boat = carriesFamily(setOut.inventory, "boat");
  const radians = (COMPASS_HEADINGS[step.toward] * Math.PI) / 180;
  const [dx, dz] = [Math.sin(radians), -Math.cos(radians)];
  const way: ExploreWay = { start, dx, dz, knownNote };
  const refused = await refusedWay(context, step, way);
  if ("status" in refused) return leadingNote(refused, creatureNote);
  const known = Math.max(0, refused.unseen - SIGHT);
  const total = Math.min(EXPLORE_MAX_WALK, known + step.chunks * 16);
  context.progress?.(`exploring ${step.toward}${step.for === undefined ? "" : ` for ${step.for}`}`);
  const walked = await walkLegs(context, step, why, { ...way, total, boat, creatures, block, biome, houseKeep });
  if ("status" in walked) return leadingNote(walked, creatureNote);
  return exploreReport(context, step, { start, creatures, drop, block, biome, knownBefore }, walked);
}

type ExploreStep = Extract<Step, { skill: "explore" }>;

/** What an explore looks for: any of `creatures` (the mobs of `drop` when it is set), a block or a biome; all empty: nothing, it just explores. */
interface Sought {
  readonly creatures: readonly string[];
  readonly block: string | undefined;
  readonly biome: string | undefined;
  readonly drop: string | undefined;
}

const SOUGHT_NOTHING: Sought = { creatures: [], block: undefined, biome: undefined, drop: undefined };

const refuse = (detail: string): SkillResult => ({ status: "failed", detail });

/**
 * What explore looks for by the word `for`, as the server's registries know it, or the refusal when walking the surface
 * finds nothing of it. A word of several kinds is taken as a block, then a creature, a biome, an item (arrow and the
 * boats are entities too: they are the item), then another entity.
 */
async function exploreRefusal(context: SkillContext, step: ExploreStep): Promise<SkillResult | Sought> {
  const word = step.for;
  if (word === undefined) return SOUGHT_NOTHING;
  const facts = (await context.runtime.nameFacts([word]).catch(() => null))?.[word];
  if (facts === undefined) return soughtWithoutNameFacts(context, word);
  if (facts.block) return soughtBlock(context, word);
  if (facts.creature) return { ...SOUGHT_NOTHING, creatures: [word] };
  if (facts.mob && !facts.item) return refuse(`${word} is a game entity explore does not look for: ${LOOKS_FOR}`);
  if (facts.biome) return soughtBiome(context, facts);
  if (facts.item) return soughtDrop(context, word);
  // Live: "village", "grass", "berry_bush" (run 53); no structure can be detected, so that is said for every such word.
  const closest = facts.closest.length === 0 ? "" : ` (closest: ${facts.closest.join(", ")})`;
  return refuse(`${word} is not a Minecraft name${closest}: ${LOOKS_FOR}; it cannot detect structures such as villages or temples; leave "for" out to just explore, and the new land you reach shows what is there`);
}

/** A block to walk for, unless it is dug for or crafted rather than found. */
async function soughtBlock(context: SkillContext, block: string): Promise<SkillResult | Sought> {
  // Ores lie underground nearly everywhere and the map leaves the common ones out: walking the surface finds none
  // (live 2026-10-07: Vex explored for iron_ore with 256 of it loaded around him, only short of a stone pickaxe).
  if (/_ore$/u.test(block)) {
    const drops: Readonly<Record<string, readonly string[]>> = await context.runtime.blockDrops([block]).catch(() => ({}));
    const drop = drops[block]?.[0] ?? block;
    return refuse(`${block} lies underground nearly everywhere, and walking the surface does not find it: get_items ${drop} digs for it near where you are (making the pickaxe it needs)`);
  }
  // What is crafted is not found (live 2026-10-07: Ayla explored for a crafting_table, four ways in a row). A smelted
  // block may also lie about (stone: live, Vex explored for it and was wrongly told it is only smelted).
  const made = (await obtainedBy(context.runtime, block).catch(() => null))?.way;
  if (made === "craft") return refuse(`${block} is crafted, not found: get_items ${block} makes it`);
  return { ...SOUGHT_NOTHING, block };
}

/** A biome to walk for, when it is of the dimension she is in and above ground. */
async function soughtBiome(context: SkillContext, { name, biomeDimension, biomeCategory }: NameFacts): Promise<SkillResult | Sought> {
  const here = (await context.runtime.status().catch(() => null))?.dimension;
  // No dimension means the version data does not know the biome, not that it lies in another one.
  if (biomeDimension !== null && here !== undefined && !sameDimension(biomeDimension, here)) {
    return refuse(`${name} is a biome of ${biomeDimension.replace(/^minecraft:/u, "")}: explore walks only the dimension you are in`);
  }
  if (biomeCategory === "underground") return refuse(`${name} lies underground, and walking the surface does not find it: ${LOOKS_FOR}`);
  return { ...SOUGHT_NOTHING, biome: name };
}

/** An item is walked for when mobs that spawn in this dimension drop it: all of them, the first one met wins. */
async function soughtDrop(context: SkillContext, item: string): Promise<SkillResult | Sought> {
  const sources = await context.runtime.mobSources([item]).catch(() => null);
  // Unread sources are not "no sources": the refusal that claims nothing about where the item comes from.
  if (sources === null) return soughtWithoutNameFacts(context, item);
  const listed = sources[item] ?? [];
  const mobs = listed.filter((source) => source.spawnsInDimension !== false).map((source) => source.mob);
  if (mobs.length > 0) return { ...SOUGHT_NOTHING, creatures: mobs, drop: item };
  // Blocks that drop it are named first, as they always were: a mob of another dimension is no reason to leave them out.
  const from = await dropSourcesNote(context.runtime, item);
  const elsewhere = listed.filter((source) => source.spawnsInDimension === false);
  if (from === null && elsewhere.length > 0) return refuse(otherDimensionDetail(item, elsewhere));
  return refuse(from === null
    ? `${item} is an item, not something found in the world: get_items ${item} gets it`
    : `${item} is not a block (${from}: get_items ${item} breaks them): ${LOOKS_FOR}; get_items gets an item`);
}

/**
 * The refusal of an item that only mobs of other dimensions drop (spec D5). Each mob's whereabouts are said as a miss
 * says them; a dimension is named only where the spawn data lists one, since a mob with no biome spawner has none, and
 * the item is not said to be "dropped only by" them: crafted and smelted items are not mob drops alone.
 */
function otherDimensionDetail(item: string, mobs: readonly MobSource[]): string {
  const names = mobs.map((source) => source.mob).join(", ");
  const whereabouts = mobs.map((source) => `${source.mob}: ${describeWhereabouts(source)}`).join("; ");
  const dimensioned = mobs.some((source) => (source.elsewhere?.length ?? 0) > 0);
  return `${item}: ${names} drop${mobs.length === 1 ? "s" : ""} it; ${whereabouts}; ${dimensioned ? "explore walks only the dimension you are in" : `explore cannot detect structures; leave "for" out to just explore, and the new land you reach shows what is there`}`;
}

/** Without name facts (an older runtime, a failed read): a block by the runtime's block read, a creature by the newest entity registry. */
async function soughtWithoutNameFacts(context: SkillContext, word: string): Promise<SkillResult | Sought> {
  // A block or a creature is seen on the way (live 2026-10-07: explore for "water_source", "deep_water", "raw_iron";
  // live 2026-10-09, 10 bots: "sheep", "zombie", "pig" in four of them, so a creature is walked toward and looked for
  // among the loaded mobs after each leg).
  const kinds = await context.runtime.blockKinds([word]).catch(() => null);
  if (kinds === null || kinds[word] !== undefined) return soughtBlock(context, word);
  if (isCreature(word)) return { ...SOUGHT_NOTHING, creatures: [word] };
  const from = await dropSourcesNote(context.runtime, word);
  const breaks = from === null ? "" : ` (${from}: get_items ${word} breaks them)`;
  return refuse(`${word} is not a block${breaks}: ${LOOKS_FOR}; get_items gets an item; leave "for" out to just explore`);
}

/** Where an explore walk starts, which way it goes (a unit vector) and what she already knows of the block it looks for. */
interface ExploreWay {
  readonly start: Position;
  readonly dx: number;
  readonly dz: number;
  readonly knownNote: string;
}

/** The refusal of a way that is all land she has seen or a sea sailed from here; else how far off its unseen land lies. */
async function refusedWay(context: SkillContext, step: ExploreStep, { start, dx, dz, knownNote }: ExploreWay): Promise<SkillResult | { readonly unseen: number }> {
  // Land she has seen is not explored again (owner, 2026-10-04: "exploring already known areas has no point"; her
  // houses and protected areas are such land): the walk goes on to where unseen land comes into sight, then `chunks`
  // chunks beyond it.
  const unseen = await context.runtime.unseenAlong(start, { x: start.x + dx * EXPLORE_REACH, z: start.z + dz * EXPLORE_REACH, y: start.y }).catch(() => null);
  if (unseen === null) {
    // Said plainly that the walk itself crosses known land to the unseen (live 2026-10-07: the model tried seen ways
    // again and again, as if it had to be at the edge first).
    const { near } = await unseenWayList(context, start);
    const detail = near.length > 0
      ? `${step.toward} is land you have seen as far as ${EXPLORE_REACH} blocks. Unseen land lies ${near.join(", ")}: explore one of those ways; the walk crosses the land you know to get there (up to ${EXPLORE_MAX_WALK} blocks a step)`
      : `every way from here is land you have seen as far as ${EXPLORE_REACH} blocks: go_to a place farther than that first, then explore from there`;
    return { status: "failed", detail: `${detail}${knownNote}` };
  }
  // A way already sailed from near here without finding land is not sailed again (live 2026-10-04: Vex rode 450
  // blocks of sea out and back nine times, from the same base, north, north-west, north-east and north again).
  // Only from near where it was sailed, and only where the ride went past her by more than she sees: from the boat
  // where it ended at sea, the way on is unsailed (run 14 review SF5).
  const sailed = openSeaWays(context.runtime).find((sea) => sea.toward === step.toward && Math.hypot(sea.from.x - start.x, sea.from.z - start.z) <= OPEN_SEA_NEAR && (sea.to.x - start.x) * dx + (sea.to.z - start.z) * dz > SIGHT);
  if (sailed !== undefined) {
    return { status: "failed", detail: `${step.toward} from here is open sea: you sailed it and found no land within ${sailed.blocks} blocks: explore another way (${await unseenWays(context, start)})${knownNote}` };
  }
  return { unseen };
}

/** What a whole explore walk is: its way, its length and what it looks for. */
interface ExploreWalk extends ExploreWay {
  readonly total: number;
  readonly boat: boolean;
  readonly creatures: ReadonlySet<string>;
  readonly block: string | undefined;
  readonly biome: string | undefined;
  /** What every leg keeps (an unfinished house's blocks, `houseReserve`). */
  readonly houseKeep: WalkKeep;
}

/**
 * An explore leg's walk with the house's blocks kept (`keep`), walked once more by the one retry rule when that leaves no path.
 * Every walk sent adds the areas it opened to `opened` and the tools it lost to `toolsLost`, the first one too (the retry drops its result).
 */
function exploreWalk(context: SkillContext, input: Record<string, unknown>, why: string, keep: WalkKeep, opened: Set<string>, toolsLost: ReturnType<typeof lostTools>[number][]): Promise<ActOutcome> {
  return walkRelaxing(context, keep, [], async (kept) => {
    const outcome = await context.body.act("navigate", { ...input, ...walkKeepInput(kept) }, why, { signal: context.signal });
    for (const clause of openedClauses(outcome)) opened.add(clause);
    toolsLost.push(...lostTools(outcome.result));
    return outcome;
  }, isNoPath);
}

/** Where a walk ended, why it stopped early (null: it went its whole way), the block or creature it found, and the areas its legs opened. */
interface Walked {
  readonly here: Position;
  readonly stop: string | null;
  readonly toolsLost: ReturnType<typeof lostTools>;
  readonly found?: FreeBlocks;
  readonly sighted?: { readonly mob: BotSnapshot["mobs"][number]; readonly from: Position };
  /** The "; opened <area> to leave it" clauses of the legs, in leg order, each area once. */
  readonly opened: readonly string[];
  /** The chunk of the biome walked for, when the walk stopped within reach of it. */
  readonly biomeIn?: BiomePlace;
}

/** One leg's length and target from `here`, shortened toward the shore over water without a boat, run to the far side with one; with the water ahead. */
async function nextLeg(context: SkillContext, { dx, dz, boat }: ExploreWalk, here: Position, remaining: number) {
  let leg = Math.min(EXPLORE_LEG, remaining);
  let target = { x: Math.floor(here.x) + Math.round(dx * leg), y: here.y, z: Math.floor(here.z) + Math.round(dz * leg) };
  let water = await context.runtime.waterAlong(here, target).catch(() => null);
  while (!boat && water !== null && water.share > MOSTLY_WATER && leg > SHORE_LEG) {
    leg = SHORE_LEG;
    target = { x: Math.floor(here.x) + Math.round(dx * leg), y: here.y, z: Math.floor(here.z) + Math.round(dz * leg) };
    water = await context.runtime.waterAlong(here, target).catch(() => null);
  }
  if (water !== null && water.share > MOSTLY_WATER && boat) {
    leg = remaining;
    target = { x: Math.floor(here.x) + Math.round(dx * leg), y: here.y, z: Math.floor(here.z) + Math.round(dz * leg) };
  }
  return { leg, target, water };
}

/** The refusal of a walk that is water from the start: the way back to land when she is out at sea, else the way on by boat. */
async function waterAheadRefusal(context: SkillContext, start: Position, ahead: string, knownNote: string): Promise<SkillResult> {
  // Already out at sea, every way may be water: the way back to land is what helps (live 2026-10-04: Vex, 104
  // blocks out over water, was refused all eight ways, fifteen steps in a row). Her own chunk: a line ending where
  // she stands counts it (the start of a line never does).
  const atSea = await context.runtime.waterAlong({ x: start.x - 16, y: start.y, z: start.z }, start).catch(() => null);
  if (atSea !== null && atSea.share > MOSTLY_WATER && await onWater(context.runtime, start)) {
    const land = await context.runtime.nearestLand(start).catch(() => null);
    const back = land === null ? "you know of no land near" : `the nearest land you have seen is ${describeWay(start, land)}, around ${land.x} ${land.z}: go_to ${land.x} ${land.z} first`;
    return { status: "failed", detail: `you are out on the water, and ${ahead}; ${back}${knownNote}` };
  }
  // Unseen land may lie only across water (live 2026-10-07: every way from Ayla's coast was seen or water, and she
  // tried them all, twice, with no boat): a boat is the way on.
  return { status: "failed", detail: `${ahead}: explore another way, carry a boat to cross it, or say so${knownNote}` };
}

/** Walks the legs of an explore until the walk is done, a creature or the block is in reach, or a leg stops; a result when the walk itself is refused or stopped. */
async function walkLegs(context: SkillContext, step: ExploreStep, why: string, walk: ExploreWalk): Promise<Walked | SkillResult> {
  const { start, total, boat, creatures, block, biome, knownNote, houseKeep } = walk;
  let here = start;
  let stop: string | null = null;
  const toolsLost: ReturnType<typeof lostTools>[number][] = [];
  let found: FreeBlocks | undefined;
  let sighted: { readonly mob: BotSnapshot["mobs"][number]; readonly from: Position } | undefined;
  const opened = new Set<string>();
  let biomeIn: BiomePlace | undefined;
  for (let walked = 0; walked < total;) {
    const { leg, target, water } = await nextLeg(context, walk, here, total - walked);
    if (!boat && water !== null && water.share > MOSTLY_WATER) {
      const ahead = `${step.toward} is water as far as you have seen (${Math.round(water.share * 100)}% of the next ${water.chunks} chunk${water.chunks === 1 ? "" : "s"})`;
      if (walked > 0) {
        stop = ahead;
        break;
      }
      return waterAheadRefusal(context, start, ahead, knownNote);
    }
    // Caves under the ground and trees over it make the column ambiguous (live 2026-10-04: "observed standable feet
    // heights: 70, -19, -47"; live 2026-10-07: the highest was a canopy): the walk is to the open floor of the column,
    // also from underground (owner 2026-12-12: exploring is on the overworld; `near_y` only picks among open floors).
    const outcome = await exploreWalk(context, { x: target.x, z: target.z, near_y: Math.floor(here.y), open_floor: true, range: 4 }, why, houseKeep, opened, toolsLost);
    if (context.signal.aborted) return { status: "stopped" };
    const before = here;
    const after = await context.runtime.status();
    here = after.position;
    // A creature loaded by this leg ends the walk, whatever else the leg did.
    const mob = after.mobs.find((candidate) => creatures.has(candidate.name));
    if (mob !== undefined) {
      sighted = { mob, from: here };
      break;
    }
    if (outcome.status !== "succeeded") {
      stop = outcome.error ?? `navigate ${outcome.status}`;
      break;
    }
    walked += leg;
    if (Math.hypot(here.x - before.x, here.z - before.z) < 4) {
      stop = "the way ahead did not take her any farther";
      break;
    }
    if (block !== undefined) {
      const nearest = await nearestFree(context, block, here);
      if (nearest.open !== undefined && Math.hypot(nearest.open.x - here.x, nearest.open.z - here.z) <= FETCH_RANGE) {
        found = nearest;
        break;
      }
    }
    // A biome walked for is found once a chunk of it is within reach: the walk stops there (spec D6).
    if (biome !== undefined) {
      const place = await nearestBiomeAt(context, biome, here);
      if (place !== null && inReach(place)) {
        biomeIn = place;
        break;
      }
    }
  }
  return { here, stop, found, sighted, toolsLost, biomeIn, opened: [...opened] };
}

/**
 * A biome's part of an explore report: the chunk the walk stopped at, else the nearest one read from where it ended. It
 * says go_to stands in a chunk within reach, names the nearest one farther off, or says none was seen (spec D6).
 */
async function biomeLine(context: SkillContext, biome: string, here: Position, walkedIn: BiomePlace | undefined): Promise<{ readonly text: string; readonly reached: boolean }> {
  const place = walkedIn ?? await nearestBiomeAt(context, biome, here);
  if (place === null) return { text: `no ${biome} seen on the way`, reached: false };
  const way = describeWay(here, place);
  if (inReach(place)) return { text: `found ${biome}: ${biomePlaceText(biome, way, place, true)}`, reached: true };
  return { text: `no ${biome} within reach; ${biomePlaceText(biome, way, place, false)}`, reached: false };
}

/** What explore tells after its walk: where she ended, the water crossed, what she looked for, and the unseen land left. */
async function exploreReport(context: SkillContext, step: ExploreStep, looked: { readonly start: Position; readonly creatures: ReadonlySet<string>; readonly drop: string | undefined; readonly block: string | undefined; readonly biome: string | undefined; readonly knownBefore: FreeBlocks | undefined }, { here, stop, found, sighted, toolsLost, biomeIn, opened }: Walked): Promise<SkillResult> {
  const { start, creatures, drop, block, biome, knownBefore } = looked;
  const crossed = await context.runtime.waterAlong(start, here).catch(() => null);
  // A creature missed names where its species lives, read from where the walk ended (spec D7). With that note the miss
  // leads the report, so the prompt's cut keeps the note (spec D10); without one the miss stays after the walk's place.
  const missed = creatures.size > 0 && sighted === undefined;
  const missNote = missed ? await whereaboutsNote(context, creatures) : "";
  const missLine = `no ${[...creatures].join(" or ")} seen on the way`;
  const leads = missed && missNote !== "" ? [missLine, missNote] : [];
  const parts = [
    ...leads,
    `now ${describeWay(start, here)} from where you started, at ${Math.floor(here.x)} ${Math.floor(here.y)} ${Math.floor(here.z)}`,
    ...(crossed === null || crossed.share === 0 ? [] : [`${Math.round(crossed.share * 100)}% of the ground crossed was water`]),
  ];
  if (sighted !== undefined) parts.push(`found ${sighted.mob.name} ${creatureWhere(sighted.from, sighted.mob)}: ${await creatureTail(context, sighted.mob, drop)}`);
  if (missed && leads.length === 0) parts.push(missLine);
  if (creatures.size === 0 && block !== undefined) {
    const nearest = found ?? await nearestFree(context, block, here);
    const known = nearest.nearest === undefined ? knownBefore : nearest;
    parts.push(known?.nearest === undefined
      ? `no ${block} seen on the way`
      : await blockHint(context, block, here, known));
  }
  let reached = false;
  if (biome !== undefined) {
    const line = await biomeLine(context, biome, here, biomeIn);
    parts.push(line.text);
    reached = line.reached;
  }
  parts.push(...toolsLost.map(lostToolDetail), `unseen land from here: ${await unseenWays(context, here)}`);
  const noLand = /no land within (\d+) blocks/u.exec(stop ?? "");
  if (noLand !== null) openSeaWays(context.runtime).push({ toward: step.toward, from: { x: start.x, z: start.z }, to: { x: here.x, z: here.z }, blocks: Number(noLand[1]) });
  // Done only when the walk went its whole way or found what it was for within reach: a walk that stopped says why,
  // even when the block is in sight farther off (live 2026-10-07: "done" after 0 blocks, forty times).
  const openedText = opened.join("");
  if (stop === null || found !== undefined || sighted !== undefined || reached) return { status: "done", detail: `explored ${step.toward}: ${parts.join("; ")}${openedText}` };
  return { status: "failed", detail: `exploring ${step.toward} stopped (${stop}): ${parts.join("; ")}${openedText}` };
}

/** How many of the nearest blocks of a name are looked through for one outside every protected area. */
const FREE_SCAN = 64;

/**
 * The nearest block of this name outside every protected area: one she may take (live 2026-10-04: "the nearest
 * oak_log is 22 blocks" was a wall of her own house; all 48 logs near were, and she walked to them for 40 steps).
 */
async function nearestFree(context: SkillContext, name: string, from: Position): Promise<FreeBlocks> {
  const own = context.areas ?? [];
  const inside = (areas: readonly ProtectedArea[], block: FoundBlock) => areas.some((area) =>
    block.x >= area.min.x && block.x <= area.max.x && block.y >= area.min.y && block.y <= area.max.y && block.z >= area.min.z && block.z <= area.max.z);
  // Her own areas first: the other bots' are read only when a block is left to judge, within the distance of the
  // farthest one (plan 2026-11-28-sign-claims-a5 T19: a log in another bot's house is not "the nearest").
  const left = (await context.runtime.findBlocks(name, FREE_SCAN)).filter((block) => !inside(own, block));
  if (left.length === 0) return { nearest: undefined, open: undefined };
  const at = { x: Math.floor(from.x), z: Math.floor(from.z) };
  const radius = Math.max(1, Math.ceil(Math.max(...left.map((block) => Math.hypot(block.x - at.x, block.z - at.z)))));
  const areas = await withPeerAreas(own, context.runtime, from, radius);
  const found = left.filter((block) => !inside(areas, block));
  return { nearest: found[0], open: found.find((block) => block.situation === undefined) };
}

/** Nearest known block and the first one in the open, retaining non-open facts for the model. */
interface FreeBlocks {
  readonly nearest: FoundBlock | SeenBlock | undefined;
  readonly open: FoundBlock | SeenBlock | undefined;
}

/**
 * Loaded observations first, otherwise the frontier places: the nearest, and the first one neither wet nor seen only
 * under ground, under water or under a roof (the only one offered as an automatic fetch).
 */
async function knownBlocks(context: SkillContext, block: string, from: Position): Promise<FreeBlocks> {
  const loaded = await nearestFree(context, block, from);
  if (loaded.nearest !== undefined) return loaded;
  // The place get_items would go to: others' claimed places are not offered (it keeps off them unless told to).
  const places = await knownPlaces(context.runtime, block, from, context.claims ?? []);
  return { nearest: places[0], open: places.find((place) => !notOpen(place) && !isWet(place)) };
}

const GOES_AND_GATHERS_IT = "goes there and gathers it";
const FETCHES_IT = "fetches it";

/**
 * The place `get_items` goes to for `block` in an explore result ("20 blocks east, around 30 4"), or null: the trip clause
 * `blockHint` writes, the only text that offers a fetch (set 55 F3: a result with no such clause was quoted whole).
 */
export function fetchablePlace(detail: string, block: string): string | null {
  return new RegExp(`(\\d+ blocks [a-z-]+, around -?\\d+ -?\\d+): get_items ${block} (?:${GOES_AND_GATHERS_IT}|${FETCHES_IT})`, "u").exec(detail)?.[1] ?? null;
}

/**
 * A non-open nearest is named as such, with the place in the open when there is one; only an open entry is offered as an
 * automatic fetch.
 */
async function blockHint(context: SkillContext, block: string, from: Position, known: FreeBlocks, before = false): Promise<string> {
  const { nearest, open } = known;
  if (nearest === undefined) return `no ${block} seen on the way`;
  // A wet nearest is worded as wet, unless it is not open and the place in the open is offered (spec D6).
  const sealed = "sky" in nearest && notOpen(nearest);
  if ("waterShare" in nearest && isWet(nearest) && !(sealed && open !== undefined)) return wetPlaceWords(block, 1, nearest);
  const trip = open === undefined ? "" : `${describeWay(from, open)}, around ${open.x} ${open.z}: get_items ${block} ${before ? FETCHES_IT : GOES_AND_GATHERS_IT}`;
  if ("situation" in nearest && nearest.situation !== undefined) {
    const situation = nearest.situation === "under_water" ? "under water" : "roofed over";
    return `the nearest ${block} you know of lies ${situation} at ${nearest.x} ${nearest.y} ${nearest.z}${open === undefined ? "" : `; the nearest in the open is ${trip}`}`;
  }
  if ("sky" in nearest && notOpen(nearest)) {
    const tail = deathTail(await context.runtime.status(), nearest);
    const ahead = open === undefined ? `; get_items ${block} goes there only after any place in the open` : `; the nearest in the open is ${trip}`;
    return `the nearest ${block} you know of, around ${nearest.x} ${nearest.z}, was ${skyWords(nearest.sky)}${tail}${ahead}`;
  }
  return before ? `you already know of ${block} ${trip}` : `the nearest ${block} you know of is ${trip}`;
}
