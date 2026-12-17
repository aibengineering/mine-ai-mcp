// Collecting a block, and going to the nearest place she saw it when none is near; the words for a collect that found none.
import { VIEW_PROTECTED_REGIONS_MAX_RADIUS } from "#src/actions/view-protected-regions/contract.ts";
import type { ActOutcome } from "../body.ts";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import { MOSTLY_WATER, sameDimension } from "../bot-data-sql.ts";
import { deathPlaces } from "../death-places.ts";
import { carriesFamily } from "../inventory-room.ts";
import { withPeerAreas } from "../protected-areas.ts";
import { errorCode, type BotRuntime, type BotSnapshot, type KnowledgeRead, type Position, type ProtectedArea, type SeenBlock, type SignClaimFact } from "../runtime-client.ts";
import { boatToMake } from "./boat-wood.ts";
import { act, blocksBroken, keptWalk } from "./gather-action.ts";
import type { FailedGather, GatherContext, GatherResult } from "./gather-materials.ts";
import { nearbyWoods, RARE_DROP_BREAKS, type Knowledge } from "./how-to-get.ts";
import { FAR_TRIES, FETCH_RANGE } from "./limits.ts";
import { needsTable, TABLE, type CollectEntry } from "./plan-round.ts";

/** The runtime's `collect_block` limit per call (src/actions/collect-block/contract.ts `MAX_COLLECT_BLOCKS`). */
const MAX_COLLECT = 32;

/** Send only the selected policy; gear-dependent weights belong to each runtime invocation. */
function caveInput(policy: GatherContext["cavePolicy"]): Record<string, unknown> {
  if (policy === undefined) return {};
  return policy.caveBoldness === undefined ? { cave_caution: policy.caveCaution } : { cave_boldness: policy.caveBoldness };
}

export async function collectAll(context: GatherContext, targets: readonly (readonly [string, CollectEntry | number])[], purpose: string, knowledge: Knowledge, forItems: ReadonlyMap<string, string> = new Map()): Promise<GatherResult> {
  const done: string[] = [];
  for (const [key, target] of targets) {
    const { block, drop, count: total } = typeof target === "number" ? { block: key, drop: null, count: target } : target;
    const forItem = drop === null ? forItems.get(block) : undefined;
    const recipeInput = drop !== null ? { drop, allow_same_need: false } : forItem === undefined ? { allow_same_need: false } : { for_item: forItem, allow_same_need: true };
    const gained = new Map<string, number>();
    const source = drop === null ? block : `${drop} from ${block}`;
    context.progress?.(`gathering ${total} ${source} for ${purpose}`);
    const rare = knowledge.rare.get(key);
    for (let left = total; left > 0; left -= MAX_COLLECT) {
      // A rare drop is asked for only as many blocks as its bound still allows.
      const count = Math.max(1, Math.min(left, MAX_COLLECT, rare === undefined ? MAX_COLLECT : RARE_DROP_BREAKS - rare.broken));
      let broken = 0;
      const countBroken = (outcome: ActOutcome) => {
        broken += blocksBroken(outcome.result);
        const receipt = collectBlockResultSchema.safeParse(outcome.result).data;
        for (const [item, count] of Object.entries(receipt?.collected?.gainedByItem ?? {})) gained.set(item, (gained.get(item) ?? 0) + count);
      };
      // A rare drop is also told the breaks it has left, so one call cannot spend the budget of its chance (hundreds of leaves).
      const breaksLeft = (): number | null => rare === undefined ? null : Math.max(1, RARE_DROP_BREAKS - rare.broken - broken);
      const collection = { observe: countBroken, breaksLeft, recipeInput, knowledge };
      let step = await act(context, "collect_block", collectInput(context, block, count, breaksLeft(), recipeInput), `Gather ${count} ${source} for ${purpose}.`, knowledge, countBroken);
      if (step?.status === "failed") step = await checkToolReach(context, block, step, collection);
      const nearOutOfReach = step?.status === "failed" && step.toolOutOfReach === true;
      if (step?.status === "failed" && noneUsableNear(step)) step = await fetchFarther(context, block, count, purpose, step, collection);
      // The blocks broken, as the runtime counts them, not the drops that came (a rare drop comes from few of them).
      if (rare !== undefined) rare.broken += broken;
      // After a near tool out of reach, a plain far miss is worded too; any other far failure keeps its own words.
      if (step !== null) return step.status === "failed" ? { ...step, detail: await notNear(context, block, step.detail, step.toolOutOfReach === true || (nearOutOfReach && noneUsableNear(step))) } : step;
    }
    done.push(...(gained.size === 0 ? [`collected ${total} ${drop ?? block}`] : [...gained].filter(([, count]) => count > 0).map(([item, count]) => `collected ${count} ${item}`)));
  }
  return { status: "done", detail: done.join(", ") };
}

/** One `collect_block` of a fetch: within the fetch range, the recipe's input, the cave policy, a rare drop's breaks left, and the step's `ignore_claims` (spec 2026-11-25-sign-claims D6). */
function collectInput(context: GatherContext, block: string, count: number, breaksLeft: number | null, recipeInput: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { block_name: block, count, max_distance: FETCH_RANGE, ...recipeInput, ...caveInput(context.cavePolicy), ...(breaksLeft !== null && { max_breaks: breaksLeft }), ...(context.ignoreClaims === true && { ignore_claims: true }) };
}

/** The nearest places looked at, at most, in one gathering. */
const FAR_CANDIDATES = 256;
/**
 * Places that held nothing she may take, by bot (chunk middles, "x,z"), for this run: not tried again. The runtime
 * rescans a chunk loaded again after 10 minutes, so its record catches up with the world anyway.
 */
const triedPlaces = new WeakMap<BotRuntime, Set<string>>();
/**
 * Far places whose collect passed others' claimed blocks over, by bot, for this run (plan 2026-11-25-sign-claims-a3
 * T15): not empty, so a near search that passed claims over again does not forget them; one that passed none over does.
 */
const claimKeptPlaces = new WeakMap<BotRuntime, Set<string>>();

/** The codes of a collect that found no matching block within range or loaded. */
const NO_NEAR_CODES: readonly string[] = ["NO_TARGET_IN_RANGE", "NO_LOADED_MATCHING_TARGETS"];
/** The codes of a collect whose source is missing: the near ones, or every loaded one unreachable. */
const SOURCE_MISS_CODES: readonly string[] = [...NO_NEAR_CODES, "NO_REACHABLE_MATCHING_TARGETS"];
/** The codes whose near places are empty of anything she may take: a source miss, or only blocks under water. */
const EMPTY_NEAR_CODES: readonly string[] = [...SOURCE_MISS_CODES, "TARGETS_UNDER_WATER"];
/** The codes the gathering loop reads off a failed step (interruption, lost tool, slow walk): words never go before them. */
const LOOP_READ_CODES: readonly string[] = ["HOSTILE_CONTACT", "TOOL_TIER_LOST", "NAVIGATION_SLOW"];

/** Failed gathering step: the code its refusal text opens with. */
const failedCode = (step: Extract<GatherResult, { status: "failed" }>): string => errorCode(step.detail) ?? "";

/**
 * Nothing within range, or nothing there she can take (inside protected areas, under water, blocked). A refusal for
 * want of a carried tool is the receipt's `toolRefused` (R5b, 2026-12-06), never the words of its text; it counts here
 * only when that tool is out of reach (`toolOutOfReach`).
 */
export function noneUsableNear(step: FailedGather): boolean {
  const code = failedCode(step);
  return NO_NEAR_CODES.includes(code) || (EMPTY_NEAR_CODES.includes(code) && (step.toolRefused !== true || step.toolOutOfReach === true));
}

/**
 * Flags a tool refusal whose tool the next round could not make without the refused block, asked as that round asks it
 * (table when needed, wood order). Live 2026-12-11: in a cave with no pickaxe, the same refused log step three times.
 */
export async function markToolOutOfReach(runtime: BotRuntime, knowledge: Knowledge, block: string, drop: string | null, step: FailedGather): Promise<FailedGather> {
  const tool = step.sealTools?.[0];
  if (step.toolRefused !== true || tool === undefined || !EMPTY_NEAR_CODES.includes(failedCode(step))) return step;
  const name = drop ?? block;
  const sealed = [...knowledge.sealedBy.keys()];
  try {
    const table = await needsTable(runtime, (await runtime.status()).inventory) ? [TABLE] : [];
    if (await remakesLostTool(runtime, knowledge, block, table, step.sealTools!)) return step;
    const woods = await nearbyWoods(runtime, knowledge);
    // The round's own wood order and avoided names; the refused name goes last when the scan saw none.
    const prefer = woods.includes(name) ? woods : [...woods, name];
    const needs = await runtime.craftingNeeds([...table, { item: tool, count: 1 }], prefer, [...knowledge.avoid]);
    const lacksRefused = needs.status === "missing_materials" && needs.missing.some(({ item }) => item === name || sealed.includes(item));
    return lacksRefused ? { ...step, toolOutOfReach: true } : step;
  } catch {
    return step; // Unread, the refusal stays as it was: the next round asks the planner itself.
  }
}

/** A tool lost on the way is made again by the next round from carried stock, with any tool that opens the seal. */
async function remakesLostTool(runtime: BotRuntime, knowledge: Knowledge, block: string, table: readonly (typeof TABLE)[], tools: readonly string[]): Promise<boolean> {
  const kind = knowledge.sealedBy.get(block)?.toolClass;
  if (kind === undefined || !knowledge.lost.has(kind)) return false;
  for (const item of tools) if ((await runtime.craftingNeeds([...table, { item, count: 1 }])).status === "ready") return true;
  return false;
}

/** Only a collect's source miss, without a missing-tool refusal, can prove exhaustion. */
export function isSourceMiss(step: Extract<GatherResult, { status: "failed" }>): boolean {
  return SOURCE_MISS_CODES.includes(failedCode(step)) && step.toolRefused !== true;
}

/**
 * The places beyond the near search where she saw `block` (the bot data's record of what each explored chunk holds),
 * nearest first, at any distance, never one she found empty already nor one holding a protected area: gathering is
 * mining, and the blocks of a protected area are its walls (owner, 2026-10-07: "skip entirely protected things"; live
 * 2026-10-04: the nearest oak logs Ayla had seen were her own houses'). The near search still takes the free blocks
 * around them. Others' sign claims (`claims`, never the bot's own) are kept off the same way unless `ignoreClaims`
 * (spec 2026-11-25-sign-claims D6): a fact and a default, the model's `ignore_claims` overrides it.
 */
export async function knownPlaces(runtime: BotRuntime, block: string, from: Position, claims: readonly SignClaimFact[] = [], ignoreClaims = false): Promise<readonly SeenBlock[]> {
  return (await readKnownPlaces(runtime, block, from, claims, ignoreClaims)).values;
}

/**
 * {@link knownPlaces} with whether the read proves the record's absence: a protected area filters its places out, but a
 * partial read, a place already tried or a place an others' claim hid never turns a hidden candidate into absence proof.
 */
async function readKnownPlaces(runtime: BotRuntime, block: string, from: Position, claims: readonly SignClaimFact[], ignoreClaims = false, dimension?: string): Promise<KnowledgeRead<SeenBlock>> {
  const tried = triedSet(runtime);
  // Copied before the reads: the agent's list is refreshed in place while this awaits.
  const claimed = ignoreClaims ? [] : [...claims];
  const own = await runtime.readProtectedRegions().catch(() => ({ values: [], complete: false }));
  // Read once (live 2026-10-04: one query per place, through thousands of chunks, held Ayla still for minutes).
  const read = await runtime.readSeenPlaces(block, from, FETCH_RANGE, FAR_CANDIDATES, dimension).catch(() => ({ values: [], complete: false }));
  const places = read.values.filter((place) => !tried.has(`${place.x},${place.z}`));
  const complete = read.complete === true && own.complete === true && read.values.length < FAR_CANDIDATES && places.length === read.values.length;
  if (places.length === 0) return { values: places, complete };
  const areas = await areasAround(runtime, own.values, from, places);
  const claimedAt = (place: SeenBlock) => claimed.some((claim) => sameDimension(claim.dimension, place.dimension) && nearBox(claim, place));
  const guarded = (place: SeenBlock) => areas.some((area) => nearBox(area, place)) || claimedAt(place);
  return { values: places.filter((place) => !guarded(place)), complete: complete && !places.some(claimedAt) };
}

/**
 * The protected areas that keep far `places` off: hers and the other bots' (plan 2026-11-25-sign-claims-a3 T15), the
 * latter read around `from` out to the farthest place. Either read failing leaves the other (a place is then offered as
 * before; the runtime still refuses a protected block).
 */
async function areasAround(runtime: Pick<BotRuntime, "peerRegions">, own: readonly ProtectedArea[], from: Position, places: readonly SeenBlock[]): Promise<readonly ProtectedArea[]> {
  const farthest = Math.max(...places.map((place) => Math.hypot(place.x - from.x, place.z - from.z)));
  // Whole blocks: the tool takes an integer radius, and a refused read would leave her own areas only (task review F1).
  // The tool's widest read (plan sign-claims-a3 A9: a place past it is not checked against the other bots' areas).
  const radius = Math.min(VIEW_PROTECTED_REGIONS_MAX_RADIUS, Math.ceil(farthest + KEEP_OFF));
  return withPeerAreas(own, runtime, from, radius);
}

/** How near a box a far place (a chunk middle, standing for its chunk) is kept off: half a chunk. */
const KEEP_OFF = 8;

/** `place` lies within {@link KEEP_OFF} blocks of `box` across the ground. */
function nearBox(box: { readonly min: Position; readonly max: Position }, place: { readonly x: number; readonly z: number }): boolean {
  return box.min.x <= place.x + KEEP_OFF && box.max.x >= place.x - KEEP_OFF && box.min.z <= place.z + KEEP_OFF && box.max.z >= place.z - KEEP_OFF;
}

/** Horizontal distance from `from` to a known place. */
function distanceFrom(from: { readonly x: number; readonly z: number }, place: { readonly x: number; readonly z: number }): number {
  return Math.hypot(place.x - from.x, place.z - from.z);
}

/** The nearer of a place and the current nearest (undefined: the place itself), by distance from `from`. */
function nearer(from: Position, current: SeenBlock | undefined, candidate: SeenBlock): SeenBlock {
  return current === undefined || distanceFrom(from, candidate) < distanceFrom(from, current) ? candidate : current;
}

/**
 * When others' claims kept off every far place she knows of `block` (none offered with them): the nearest of those
 * places, null when there is none or claims were not weighed.
 */
async function nearestClaimedOnly(context: Pick<GatherContext, "runtime" | "claims" | "ignoreClaims">, block: string, from: Position): Promise<SeenBlock | null> {
  if (context.ignoreClaims === true || (context.claims ?? []).length === 0) return null;
  return (await knownPlaces(context.runtime, block, from, [], true))[0] ?? null;
}

/** The end of the words for a known place others claimed: a far fetch with the override goes there itself. */
const CLAIMED_ELSE = "explore for it (toward land you have not seen), use another material, or say so";

/** The run's set of places of `runtime` in `byBot`, made on first use. */
function placeSet(byBot: WeakMap<BotRuntime, Set<string>>, runtime: BotRuntime): Set<string> {
  const places = byBot.get(runtime) ?? new Set<string>();
  byBot.set(runtime, places);
  return places;
}
const triedSet = (runtime: BotRuntime) => placeSet(triedPlaces, runtime);
const claimKeptSet = (runtime: BotRuntime) => placeSet(claimKeptPlaces, runtime);

/**
 * A near search that found none has looked at every place within its range: the record's places there are stale
 * (cut since, or never what the record says) and are not offered again this run (live 2026-10-07: spruce "seen" 6
 * blocks from Ayla, none loaded; `explore` kept sending her back to it, `get_items` found none, for 15 minutes).
 * A search that passed others' claims over (`passedOver` not null: the claims of the brain's list) is not empty there:
 * a place near one of them, or one kept for a claim earlier this run, stays for a later fetch with `ignore_claims`
 * (plan 2026-11-25-sign-claims-a3 T15). A claim the brain's list lacks (past its 200) still marks its place: accepted, rare.
 */
async function forgetEmptyNear(runtime: BotRuntime, block: string, here: Position, passedOver: readonly SignClaimFact[] | null = null): Promise<void> {
  const tried = triedSet(runtime);
  const kept = passedOver === null ? new Set<string>() : claimKeptSet(runtime);
  // Copied before the read: the agent's list is refreshed in place while this awaits.
  const claimed = [...passedOver ?? []];
  for (const place of await runtime.seenPlaces(block, here, 0, FAR_CANDIDATES).catch(() => [])) {
    if (Math.hypot(place.x - here.x, place.z - here.z) > FETCH_RANGE) break;
    const key = `${place.x},${place.z}`;
    if (kept.has(key) || claimed.some((claim) => sameDimension(claim.dimension, place.dimension) && nearBox(claim, place))) continue;
    tried.add(key);
  }
}

/**
 * The runtime passed others' claimed blocks over and offered `ignore_claims` (its `claimsPassedOver` words, kept by
 * {@link keepClaimWords} through a far fetch's later failures): the place is not empty.
 */
const offersIgnoreClaims = (detail: string): boolean => detail.includes("ignore_claims");
const passedClaimsOver = (result: GatherResult): boolean => result.status === "failed" && offersIgnoreClaims(result.detail);

/** Observers and recipe inputs shared by a gathering's near and far collections. */
interface FarCollection {
  readonly observe: (outcome: ActOutcome) => void;
  readonly breaksLeft: () => number | null;
  readonly recipeInput: Readonly<Record<string, unknown>>;
  readonly knowledge: Knowledge;
}

/** Walk and collect once, preserving the existing post-action snapshot reads. */
async function collectAtPlace(context: GatherContext, block: string, count: number, purpose: string, seen: SeenBlock, snapshot: BotSnapshot, collection: FarCollection) {
  const here = snapshot.position;
  const way = describeWay(here, seen);
  const sky = notOpen(seen) ? `, ${skyWords(seen.sky)}` : "";
  const why = `Go to the ${block} I saw ${way}${sky}, for ${purpose}.`;
  context.progress?.(`going ${way} to the ${block} ${notOpen(seen) ? `seen there (${skyPhrase(seen.sky)})` : "seen there"}, for ${purpose}`);
  context.heading?.({ x: seen.x, z: seen.z });
  // A place seen open to the sky is walked to on its open floor, never a cave floor under it; a roofed, under-water or unmarked one keeps the floor nearest her height.
  const there = await keptWalk(context, { x: seen.x, z: seen.z, near_y: Math.floor(here.y), ...(seen.sky === "open" && { open_floor: true }), range: 12 }, why);
  context.heading?.(null);
  if (there !== null) return { snapshot: await context.runtime.status(), result: there, navigationFailed: true };
  const { observe, breaksLeft, recipeInput } = collection;
  const source = recipeInput.drop === undefined ? block : `${String(recipeInput.drop)} from ${block}`;
  let result = await act(context, "collect_block", collectInput(context, block, count, breaksLeft(), recipeInput), `Gather ${count} ${source} for ${purpose}.`, undefined, observe);
  if (result?.status === "failed") result = await checkToolReach(context, block, result, collection);
  return { snapshot: await context.runtime.status(), result, navigationFailed: false };
}

/** `markToolOutOfReach` for a gathering's own collect, near or far; "stopped" when an abort arrived while it asked. */
async function checkToolReach(context: GatherContext, block: string, step: FailedGather, { knowledge, recipeInput }: FarCollection): Promise<GatherResult> {
  const drop = typeof recipeInput.drop === "string" ? recipeInput.drop : null;
  const marked = await markToolOutOfReach(context.runtime, knowledge, block, drop, step);
  return context.signal.aborted ? { status: "stopped" } : marked;
}

/** Durable death evidence can arrive after respawn has already restored health (T6b1 review, 2026-12-04). */
function sameLife(snapshot: BotSnapshot, start: BotSnapshot): boolean {
  return snapshot.health > 0 && (snapshot.lastDeath == null || snapshot.lastDeath.observedAt === start.lastDeath?.observedAt);
}

/** A marker is permission to replan, so check the final live state as well as the query evidence. */
function exhaustedSource(context: GatherContext, block: string, failed: GatherResult, complete: boolean, snapshot: BotSnapshot, start: BotSnapshot): { readonly sourceExhausted?: string } {
  return complete && failed.status === "failed" && isSourceMiss(failed) && !context.signal.aborted && sameLife(snapshot, start) && sameDimension(snapshot.dimension, start.dimension)
    ? { sourceExhausted: block } : {};
}

/**
 * None of `block` near that she may take: the nearest places she knows of ({@link knownPlaces}), at any distance, walked
 * to and collected there (owner, 2026-10-07: "return the closest known resource and that's it"; a way over deep water
 * needs a boat, and `navigate` says so). Null when collected, else what went wrong; with no place known, she is told to
 * explore. Only a complete, safe search of places no claim hid may prove the source exhausted.
 */
async function fetchFarther(context: GatherContext, block: string, count: number, purpose: string, failed: GatherResult, collection: FarCollection): Promise<GatherResult | null> {
  const tried = triedSet(context.runtime);
  let snapshot = await context.runtime.status();
  const initial = snapshot;
  const { position: start, dimension } = snapshot;
  const code = failed.status === "failed" ? errorCode(failed.detail) : null;
  // Trees near that none could be reached are as good as none (live 2026-10-10: the same unreachable trees, round after round).
  if (code !== null && EMPTY_NEAR_CODES.includes(code)) await forgetEmptyNear(context.runtime, block, start, passedClaimsOver(failed) ? context.claims ?? [] : null);
  const read = await readKnownPlaces(context.runtime, block, start, context.claims ?? [], context.ignoreClaims, dimension);
  // A near search that passed others' claims over found the place claimed, not empty.
  let complete = read.complete && snapshot.health > 0 && !passedClaimsOver(failed);
  // Places the record says lie under ground, under water or under a roof are walked after the open ones; the rest keep their order.
  const places = [...read.values.filter((place) => !notOpen(place)), ...read.values.filter((place) => notOpen(place))];
  if (places.length === 0) {
    const why = failed.status === "failed" ? ` (${failed.detail})` : "";
    const claimed = await nearestClaimedOnly(context, block, start);
    const farther = claimed !== null
      ? `the ${block} you know of farther away lies in places others claimed with a sign: add "ignore_claims":true to take it anyway, ${CLAIMED_ELSE}`
      : `you know of none farther away outside protected areas: ${CLAIMED_ELSE}`;
    snapshot = await context.runtime.status();
    return { status: "failed", unavailable: block, ...exhaustedSource(context, block, failed, complete && claimed === null, snapshot, initial), detail: `no ${block} within ${FETCH_RANGE} blocks that you may take, and ${farther}${why}` };
  }
  let last = failed;
  let offer = claimOffer(failed, start, null);
  // The hints name the nearest place of each kind, by distance from where she stood (the walk visits open places first).
  let nearestAcross: SeenBlock | undefined;
  let wet = 0;
  let nearestWet: SeenBlock | undefined;
  // The nearest place a walk failed to cross deep water to: nothing farther than it is walked this round.
  let deepWater: SeenBlock | undefined;
  let tries = 0;
  let unresolved = places.length;
  for (const seen of places) {
    if (context.signal.aborted || tries >= FAR_TRIES) break;
    if (deepWater !== undefined && distanceFrom(start, seen) > distanceFrom(start, deepWater)) continue;
    if (isWet(seen)) {
      wet += 1;
      nearestWet = nearer(start, nearestWet, seen);
      continue;
    }
    const { position: here, inventory } = snapshot;
    // Across deep water with no boat the walk fails: not tried, and not marked either (a boat may come).
    if (!carriesFamily(inventory, "boat")) {
      const water = await context.runtime.waterAlong(here, { x: seen.x, y: here.y, z: seen.z }, dimension).catch(() => null);
      if (water !== null && water.share > MOSTLY_WATER) {
        nearestAcross = nearer(start, nearestAcross, seen);
        continue;
      }
    }
    tries += 1;
    const attempt = await collectAtPlace(context, block, count, purpose, seen, snapshot, collection);
    snapshot = attempt.snapshot;
    complete &&= sameLife(snapshot, initial);
    const step = attempt.result;
    if (attempt.navigationFailed && step !== null) {
      // A slow walk is about her tools or depth, not the place (spec P4-02c D4, 2026-11-07).
      if (step.status === "failed" && errorCode(step.detail) === "NAVIGATION_SLOW") return keepClaimWords({ ...step, unavailable: block }, offer);
      // A failed walk after a tool out of reach is still that miss: the words name the places left.
      last = failed.status === "failed" && failed.toolOutOfReach === true && step.status === "failed" ? { ...step, toolOutOfReach: true } : step;
      // The same water lies between her and any farther place: none is walked to (live 2026-10-10 run 10: ~1500 blocks swum). A nearer one is still walked.
      // The place is not marked tried, as the skip above: a boat may come (live T6 re-run 2026-11-16: the fetch with the boat went elsewhere).
      if (step.status === "failed" && errorCode(step.detail) === "NAVIGATION_DEEP_WATER") {
        deepWater = seen;
        nearestAcross = nearer(start, nearestAcross, seen);
      } else {
        // A place that could not be reached is not offered again by the next round.
        tried.add(`${seen.x},${seen.z}`);
      }
      if (!sameDimension(snapshot.dimension, dimension)) break;
      continue;
    }
    if (step === null) return null;
    last = step;
    if (step.status !== "failed" || !noneUsableNear(step)) return step.status === "failed" ? keepClaimWords({ ...step, unavailable: block }, offer) : step;
    offer = claimOffer(step, seen, offer);
    // Claimed blocks passed over there (a claim the runtime learnt on the way): not empty, so no proof the source is exhausted, and kept for a fetch with the flag.
    const passedOver = passedClaimsOver(step);
    if (passedOver) complete = false;
    else if (isSourceMiss(step)) unresolved -= 1;
    (passedOver ? claimKeptSet(context.runtime) : tried).add(`${seen.x},${seen.z}`);
    if (!sameDimension(snapshot.dimension, dimension)) break;
  }
  if (tries === 0) snapshot = await context.runtime.status();
  if (deepWater !== undefined) return { status: "failed", unavailable: block, detail: await acrossWaterHint(context.runtime, block, nearestAcross ?? deepWater, failed) };
  if (tries === 0 && wet > 0 && nearestWet !== undefined) return { status: "failed", unavailable: block, detail: wetPlacesHint(block, wet, nearestWet, failed) };
  if (tries === 0 && nearestAcross !== undefined) return { status: "failed", unavailable: block, detail: await acrossWaterHint(context.runtime, block, nearestAcross, failed) };
  return last.status === "failed" ? keepClaimWords({ ...last, unavailable: block, ...exhaustedSource(context, block, failed, complete && unresolved === 0, snapshot, initial) }, offer) : last;
}

/** A collect of this fetch that passed others' claimed blocks over and offered `ignore_claims`, in the runtime's words, and where it searched. */
interface ClaimOffer { readonly detail: string; readonly x: number; readonly z: number }

/** The offer of `result` collected around `at`, else `earlier` (the latest offer of the fetch is kept). */
function claimOffer(result: GatherResult, at: { readonly x: number; readonly z: number }, earlier: ClaimOffer | null): ClaimOffer | null {
  if (result.status !== "failed" || !passedClaimsOver(result)) return earlier;
  return { detail: result.detail, x: Math.floor(at.x), z: Math.floor(at.z) };
}

/**
 * A far fetch's failure with the latest offer of `ignore_claims` kept (plan 2026-11-25-sign-claims-a2 T10b): a collect
 * passed others' claimed blocks over and said so; the failures after it would replace its words, and the model would
 * never read its way past the claim. The place is named: she has walked away from it since. A result that offers the
 * flag itself, or one with no offer before it, is returned unchanged.
 */
function keepClaimWords(result: GatherResult, offer: ClaimOffer | null): GatherResult {
  if (offer === null || result.status !== "failed" || result.detail.includes("ignore_claims")) return result;
  return { ...result, detail: `${result.detail}; where you searched around ${offer.x} ${offer.z}: ${offer.detail}` };
}

/** Name wet sightings without offering a trip to a possibly submerged source. */
export function wetPlaceWords(block: string, count: number, nearest: Pick<SeenBlock, "x" | "z">): string {
  return `the ${block} you know of farther away was seen only in chunks that are mostly water (${count} place${count === 1 ? "" : "s"}, nearest around ${nearest.x} ${nearest.z}): it may lie under water, and get_items does not go there; explore toward land you have not seen, use another material, or say so`;
}

/** Keep the collect's refusal alongside the known wet places. */
function wetPlacesHint(block: string, wet: number, nearest: SeenBlock, failed: GatherResult): string {
  return `${wetPlaceWords(block, wet, nearest)} (${failed.status === "failed" ? failed.detail : "none near"})`;
}

/**
 * What a fetch tells when the places it knows lie across deep water and no boat is carried: the nearest such place, with
 * its way from where she stands now (live T6 re-run 2026-11-16: "go_to there" named no place, and the model had none to go to).
 */
async function acrossWaterHint(runtime: BotRuntime, block: string, place: SeenBlock, failed: GatherResult): Promise<string> {
  const [{ position: from }, boat] = await Promise.all([runtime.status(), boatToMake(runtime)]);
  return acrossWaterWords(block, boat, from, place, failed.status === "failed" ? failed.detail : "none near");
}

/** The words for a known place across deep water: where, which way, how to cross, and that a fetch with a boat goes there itself. */
export function acrossWaterWords(block: string, boat: string, from: { readonly x: number; readonly z: number }, place: { readonly x: number; readonly z: number }, failed: string): string {
  return `the nearest ${block} you know of is across the water, ${describeWay(from, place)}, around ${place.x} ${place.z}: take a boat (get_items ${boat}); with a boat carried, get_items ${block} again also goes to the places across the water, nearest first, or go_to ${place.x} ${place.z} yourself. Or use another material, or say so (${failed})`;
}

/** The eight compass directions, by the angle from east going south (Minecraft's +z is south). */
const COMPASS = ["east", "south-east", "south", "south-west", "west", "north-west", "north", "north-east"] as const;

/**
 * A collect that found nothing in range, told with what the bot knows: where it saw that block before beyond that range
 * (the bot data's explored chunks), how far and which way, or that it knows of none; the model decides what to do (go there, use another
 * material, tell whoever asked). Other failures are passed on as they are.
 */
export async function notNear(context: Pick<GatherContext, "runtime" | "claims" | "ignoreClaims">, block: string, detail: string, outOfReach = false): Promise<string> {
  const code = errorCode(detail);
  // No code: already worded. `outOfReach` (a tool out of reach): a refusal or a failed walk is worded too.
  if (code === null || (!NO_NEAR_CODES.includes(code) && (!outOfReach || LOOP_READ_CODES.includes(code)))) return detail;
  const snapshot = await context.runtime.status();
  const { position: here, dimension } = snapshot;
  // Only a search that found none within range proves the record near her stale (a walk may stop beside unsearched places).
  // After a far fetch, `detail` keeps its claim words (keepClaimWords): what was passed over near here stays (task review F2).
  if (NO_NEAR_CODES.includes(code)) await forgetEmptyNear(context.runtime, block, here, offersIgnoreClaims(detail) ? context.claims ?? [] : null);
  // A place she may still take from in this world, else one seen in another dimension.
  const elsewhere = await context.runtime.seenAt(block, here, FETCH_RANGE).catch(() => null);
  const places = await knownPlaces(context.runtime, block, here, context.claims ?? [], context.ignoreClaims);
  const seen = places[0] ?? (elsewhere !== null && sameDimension(elsewhere.dimension, dimension) ? null : elsewhere);
  const near = `no ${block} within ${FETCH_RANGE} blocks`;
  if (seen === null) {
    // A collect_block searches only around her: the claimed place is named, for a walk there of the model's own.
    const claimed = await nearestClaimedOnly(context, block, here);
    if (claimed === null) return `${near}, and you know of none farther away: ${CLAIMED_ELSE} (${detail})`;
    return `${near}; you saw some ${describeWay(here, claimed)}, around ${claimed.x} ${claimed.z}, in a place others claimed with a sign: go_to there, then collect_block with "ignore_claims":true to take it anyway (or get_items with "ignore_claims":true, which walks there itself); or ${CLAIMED_ELSE} (${detail})`;
  }
  if (!sameDimension(seen.dimension, dimension)) return `${near}; you saw some in ${seen.dimension.replaceAll("_", " ")} around ${seen.x} ${seen.z} (${detail})`;
  if (!notOpen(seen)) {
    if (isWet(seen)) return `${near}; ${wetPlaceWords(block, 1, seen)} (${detail})`;
    return `${near}; ${await seenWords(context.runtime, here, dimension, seen, { lead: "you saw some", skyTail: "", deaths: deathTail(snapshot, seen) }, detail)}`;
  }
  // The nearest lies under ground, under water or under a roof: the nearest place in the open is offered, if any (spec D6).
  const open = places.find((place) => !notOpen(place) && !isWet(place));
  if (open === undefined) {
    if (isWet(seen)) return `${near}; ${wetPlaceWords(block, 1, seen)} (${detail})`;
    return `${near}; ${await seenWords(context.runtime, here, dimension, seen, { lead: "you saw some", skyTail: `, ${skyWords(seen.sky)}`, deaths: deathTail(snapshot, seen) }, detail)}`;
  }
  const hidden = `the nearest ${block} you know of farther away, ${describeWay(here, seen)}, around ${seen.x} ${seen.z}, was ${skyWords(seen.sky)}${deathTail(snapshot, seen)}`;
  return `${near}; ${hidden}; ${await seenWords(context.runtime, here, dimension, open, { lead: "the nearest seen in the open is", skyTail: "", deaths: deathTail(snapshot, open) }, detail)}`;
}

/** Wet by the record: mostly water, so a trip there is not offered. */
export const isWet = (place: SeenBlock): boolean => place.waterShare !== undefined && place.waterShare > MOSTLY_WATER;

/** A place the record says lies under ground, under water or under a roof: not seen in the open. */
export function notOpen(place: SeenBlock): place is SeenBlock & { readonly sky: "roofed" | "under_water" } {
  return place.sky === "roofed" || place.sky === "under_water";
}

/** How a not-open record says its place was seen (spec D6): the words after `seen there`. */
export function skyPhrase(sky: "roofed" | "under_water"): string {
  return sky === "under_water" ? "only under water" : "only under ground or under a roof, or gone since";
}

/** What a not-open record says of its place: where it was seen, and that it may be gone. */
export function skyWords(sky: "roofed" | "under_water"): string {
  return `seen there ${skyPhrase(sky)}`;
}

/** The nearest death place within the range of a place (`deathPlaces`): its count and distance, as a clause of the words; "" for none. */
export function deathTail(snapshot: BotSnapshot, place: Pick<SeenBlock, "x" | "z">): string {
  let nearest: { readonly count: number; readonly distance: number } | undefined;
  for (const death of deathPlaces(snapshot)) {
    const distance = distanceFrom(place, death.at);
    if (distance <= FETCH_RANGE && (nearest === undefined || distance < nearest.distance)) nearest = { count: death.count, distance };
  }
  if (nearest === undefined) return "";
  return `; you died ${nearest.count} ${nearest.count === 1 ? "time" : "times"} within ${Math.round(nearest.distance)} blocks of it lately`;
}

/**
 * The way to a known place she may walk to: its way and coordinates, a trip by boat when it lies across deep water, else a
 * go_to. `shape.lead` opens the words; `shape.skyTail` follows the coordinates; `shape.deaths` closes the words before `detail`.
 */
async function seenWords(runtime: BotRuntime, from: Position, dimension: string, place: SeenBlock, shape: { readonly lead: string; readonly skyTail: string; readonly deaths: string }, detail: string): Promise<string> {
  const way = describeWay(from, place);
  // Across deep water she knows (the explored chunks on the straight way are mostly water): a trip by boat (spec 2026-10-04).
  const water = await runtime.waterAlong(from, { x: place.x, y: from.y, z: place.z }, dimension).catch(() => null);
  if (water !== null && water.share > MOSTLY_WATER) {
    const boat = carriesFamily((await runtime.status()).inventory, "boat");
    const trip = boat ? `go_to ${place.x} ${place.z} crosses by boat (you carry one)` : `take a boat (get_items ${await boatToMake(runtime)}) and go_to ${place.x} ${place.z}`;
    return `${shape.lead} ${way}, across the water, around ${place.x} ${place.z}${shape.skyTail}: ${trip} if it is worth the trip, use another material, or say so${shape.deaths} (${detail})`;
  }
  return `${shape.lead} ${way}, around ${place.x} ${place.z}${shape.skyTail}: go_to ${place.x} ${place.z} yourself if it is worth the trip, use another material, or say so${shape.deaths} (${detail})`;
}

/** "18 blocks south-west": how far `to` is from `from` across the ground, and which way. */
export function describeWay(from: { readonly x: number; readonly z: number }, to: { readonly x: number; readonly z: number }): string {
  const [dx, dz] = [to.x - from.x, to.z - from.z];
  return `${Math.round(Math.hypot(dx, dz))} blocks ${COMPASS[(Math.round(Math.atan2(dz, dx) / (Math.PI / 4)) + 8) % 8]}`;
}
