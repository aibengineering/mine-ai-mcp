// Collecting a block, and going to the nearest place she saw it when none is near; the words for a collect that found none.
import { VIEW_PROTECTED_REGIONS_MAX_RADIUS } from "#src/actions/view-protected-regions/contract.ts";
import type { ActOutcome } from "../body.ts";
import { MOSTLY_WATER, sameDimension } from "../bot-data-sql.ts";
import { carriesFamily } from "../inventory-room.ts";
import { everyArea } from "../protected-areas.ts";
import { errorCode, type BotRuntime, type Position, type ProtectedArea, type SeenBlock, type SignClaimFact } from "../runtime-client.ts";
import { boatToMake } from "./boat-wood.ts";
import { act, blocksBroken, keptWalk } from "./gather-action.ts";
import type { GatherContext, GatherResult } from "./gather-materials.ts";
import { RARE_DROP_BREAKS, type Knowledge } from "./how-to-get.ts";
import { FAR_TRIES } from "./limits.ts";

/** The runtime's `collect_block` limit per call (src/actions/collect-block/contract.ts `MAX_COLLECT_BLOCKS`). */
const MAX_COLLECT = 32;
/**
 * How far (horizontally) a fetch goes for what it gathers, from where each collect starts (spec 2026-10-03
 * fetch-range): never a trip by itself (live 2026-10-03: unbounded, a fetch for a scarce wood walked 900 blocks across
 * an ocean). Farther is a decision of the model: a `go_to` of its own.
 */
export const FETCH_RANGE = 64;

export async function collectAll(context: GatherContext, targets: readonly (readonly [string, number])[], purpose: string, knowledge: Knowledge): Promise<GatherResult> {
  const done: string[] = [];
  for (const [block, total] of targets) {
    context.progress?.(`gathering ${total} ${block} for ${purpose}`);
    const rare = knowledge.rare.get(block);
    for (let left = total; left > 0; left -= MAX_COLLECT) {
      // A rare drop is asked for only as many blocks as its bound still allows.
      const count = Math.max(1, Math.min(left, MAX_COLLECT, rare === undefined ? MAX_COLLECT : RARE_DROP_BREAKS - rare.broken));
      let broken = 0;
      const countBroken = (outcome: ActOutcome) => { broken += blocksBroken(outcome.result); };
      // A rare drop is also told the breaks it has left, so one call cannot spend the budget of its chance (hundreds of leaves).
      const breaksLeft = (): number | null => rare === undefined ? null : Math.max(1, RARE_DROP_BREAKS - rare.broken - broken);
      let step = await act(context, "collect_block", collectInput(context, block, count, breaksLeft()), `Gather ${count} ${block} for ${purpose}.`, knowledge, countBroken);
      if (step?.status === "failed" && noneUsableNear(step.detail)) step = await fetchFarther(context, block, count, purpose, step, countBroken, breaksLeft);
      // The blocks broken, as the runtime counts them, not the drops that came (a rare drop comes from few of them).
      if (rare !== undefined) rare.broken += broken;
      if (step !== null) return step.status === "failed" ? { ...step, detail: await notNear(context, block, step.detail) } : step;
    }
    done.push(`collected ${total} ${block}`);
  }
  return { status: "done", detail: done.join(", ") };
}

/** One `collect_block` of a fetch: within the fetch range, a rare drop's breaks left, and the step's `ignore_claims` (spec 2026-11-25-sign-claims D6). */
function collectInput(context: GatherContext, block: string, count: number, breaksLeft: number | null): Record<string, unknown> {
  return { block_name: block, count, max_distance: FETCH_RANGE, ...(breaksLeft !== null && { max_breaks: breaksLeft }), ...(context.ignoreClaims === true && { ignore_claims: true }) };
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

/** Nothing within range, or nothing there she can take (inside protected areas, under water, blocked). */
function noneUsableNear(detail: string): boolean {
  const code = errorCode(detail);
  return code === "NO_TARGET_IN_RANGE" || code === "NO_LOADED_MATCHING_TARGETS" ||
    ((code === "NO_REACHABLE_MATCHING_TARGETS" || code === "TARGETS_UNDER_WATER") && !/no carried tool/u.test(detail));
}

/**
 * The places beyond the near search where she saw `block` (the bot data's record of what each explored chunk holds),
 * nearest first, at any distance, never one she found empty already nor one holding a protected area: gathering is
 * mining, and the blocks of a protected area are its walls (owner, 2026-10-07: "skip entirely protected things"; live
 * 2026-10-04: the nearest oak logs Ayla had seen were her own houses'). The near search still takes the free blocks
 * around them. Others' sign claims (`claims`, never the bot's own) are kept off the same way unless `ignoreClaims`
 * (spec 2026-11-25-sign-claims D6): a fact and a default, the model's `ignore_claims` overrides it.
 */
export async function knownPlaces(runtime: BotRuntime, block: string, from: Position, claims: readonly SignClaimFact[], ignoreClaims = false): Promise<readonly SeenBlock[]> {
  const tried = triedSet(runtime);
  // Copied before the reads: the agent's list is refreshed in place while this awaits.
  const claimed = ignoreClaims ? [] : [...claims];
  // Read once (live 2026-10-04: one query per place, through thousands of chunks, held Ayla still for minutes).
  const places = (await runtime.seenPlaces(block, from, FETCH_RANGE, FAR_CANDIDATES).catch(() => []))
    .filter((place) => !tried.has(`${place.x},${place.z}`));
  if (places.length === 0) return places;
  const areas = await areasAround(runtime, from, places);
  const guarded = (place: SeenBlock) => areas.some((area) => nearBox(area, place)) ||
    claimed.some((claim) => sameDimension(claim.dimension, place.dimension) && nearBox(claim, place));
  return places.filter((place) => !guarded(place));
}

/**
 * The protected areas that keep far `places` off: hers and the other bots' (plan 2026-11-25-sign-claims-a3 T15), the
 * latter read around `from` out to the farthest place. Either read failing leaves the other (a place is then offered as
 * before; the runtime still refuses a protected block).
 */
async function areasAround(runtime: BotRuntime, from: Position, places: readonly SeenBlock[]): Promise<readonly ProtectedArea[]> {
  const farthest = Math.max(...places.map((place) => Math.hypot(place.x - from.x, place.z - from.z)));
  // Whole blocks: the tool takes an integer radius, and a refused read would leave her own areas only (task review F1).
  // The tool's widest read (plan sign-claims-a3 A9: a place past it is not checked against the other bots' areas).
  const radius = Math.min(VIEW_PROTECTED_REGIONS_MAX_RADIUS,Math.ceil(farthest + KEEP_OFF));
  return await everyArea({
    protectedRegions: () => runtime.protectedRegions().catch(() => []),
    peerRegions: (center) => runtime.peerRegions(center, radius),
  }, from);
}

/** How near a box a far place (a chunk middle, standing for its chunk) is kept off: half a chunk. */
const KEEP_OFF = 8;

/** `place` lies within {@link KEEP_OFF} blocks of `box` across the ground. */
function nearBox(box: { readonly min: Position; readonly max: Position }, place: { readonly x: number; readonly z: number }): boolean {
  return box.min.x <= place.x + KEEP_OFF && box.max.x >= place.x - KEEP_OFF && box.min.z <= place.z + KEEP_OFF && box.max.z >= place.z - KEEP_OFF;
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

/**
 * None of `block` near that she may take: the nearest places she knows of ({@link knownPlaces}), at any distance, walked
 * to and collected there (owner, 2026-10-07: "return the closest known resource and that's it"; a way over deep water
 * needs a boat, and `navigate` says so). Null when collected, else what went wrong; with no place known, she is told to
 * explore.
 */
async function fetchFarther(context: GatherContext, block: string, count: number, purpose: string, failed: GatherResult, observe?: (outcome: ActOutcome) => void, breaksLeft: () => number | null = () => null): Promise<GatherResult | null> {
  const tried = triedSet(context.runtime);
  const start = (await context.runtime.status()).position;
  const code = failed.status === "failed" ? errorCode(failed.detail) : null;
  // Trees near that none could be reached are as good as none (live 2026-10-10: the same unreachable trees, round after round).
  if (code === "NO_TARGET_IN_RANGE" || code === "NO_LOADED_MATCHING_TARGETS" || code === "NO_REACHABLE_MATCHING_TARGETS" || code === "TARGETS_UNDER_WATER") await forgetEmptyNear(context.runtime, block, start, passedClaimsOver(failed) ? context.claims ?? [] : null);
  const places = await knownPlaces(context.runtime, block, start, context.claims ?? [], context.ignoreClaims);
  if (places.length === 0) {
    const why = failed.status === "failed" ? ` (${failed.detail})` : "";
    const claimed = await nearestClaimedOnly(context, block, start);
    const farther = claimed !== null
      ? `the ${block} you know of farther away lies in places others claimed with a sign: add "ignore_claims":true to take it anyway, ${CLAIMED_ELSE}`
      : `you know of none farther away outside protected areas: ${CLAIMED_ELSE}`;
    return { status: "failed", unavailable: block, detail: `no ${block} within ${FETCH_RANGE} blocks that you may take, and ${farther}${why}` };
  }
  let last = failed;
  let offer = claimOffer(failed, start, null);
  // The nearest place skipped across the water (places come nearest first): the hint names it.
  let nearestAcross: SeenBlock | undefined;
  let wet = 0;
  let nearestWet: SeenBlock | undefined;
  const boat = carriesFamily((await context.runtime.status()).inventory, "boat");
  let tries = 0;
  for (const seen of places) {
    if (context.signal.aborted || tries >= FAR_TRIES) break;
    if (seen.waterShare !== undefined && seen.waterShare > MOSTLY_WATER) {
      wet += 1;
      nearestWet ??= seen;
      continue;
    }
    const here = (await context.runtime.status()).position;
    // Across deep water with no boat the walk fails: not tried, and not marked either (a boat may come).
    if (!boat) {
      const water = await context.runtime.waterAlong(here, { x: seen.x, y: here.y, z: seen.z }).catch(() => null);
      if (water !== null && water.share > MOSTLY_WATER) {
        nearestAcross ??= seen;
        continue;
      }
    }
    tries += 1;
    context.progress?.(`going ${describeWay(here, seen)} to the ${block} seen there, for ${purpose}`);
    const why = `Go to the ${block} I saw ${describeWay(here, seen)}, for ${purpose}.`;
    // Caves under the ground, trees over it: the walk is to the ground nearest her own height (as `explore` does).
    context.heading?.({ x: seen.x, z: seen.z });
    const there = await keptWalk(context, { x: seen.x, z: seen.z, near_y: Math.floor(here.y), range: 12 }, why);
    context.heading?.(null);
    if (there !== null) {
      // A slow walk is about her tools or depth, not the place (spec P4-02c D4, 2026-11-07).
      if (there.status === "failed" && errorCode(there.detail) === "NAVIGATION_SLOW") return keepClaimWords({ ...there, unavailable: block }, offer);
      last = there;
      // The same water lies between her and the next far place: not walked to (live 2026-10-10 run 10: ~1500 blocks swum).
      // The place is not marked tried, as the skip above: a boat may come (live T6 re-run 2026-11-16: the fetch with the boat went elsewhere).
      if (there.status === "failed" && errorCode(there.detail) === "NAVIGATION_DEEP_WATER") return { status: "failed", unavailable: block, detail: await acrossWaterHint(context.runtime, block, nearestAcross ?? seen, failed) };
      // A place that could not be reached is not offered again by the next round.
      tried.add(`${seen.x},${seen.z}`);
      continue;
    }
    const step = await act(context, "collect_block", collectInput(context, block, count, breaksLeft()), `Gather ${count} ${block} for ${purpose}.`, undefined, observe);
    if (step === null) return null;
    last = step;
    if (step.status !== "failed" || !noneUsableNear(step.detail)) return step.status === "failed" ? keepClaimWords({ ...step, unavailable: block }, offer) : step;
    offer = claimOffer(step, seen, offer);
    // Claimed blocks passed over there (a claim the runtime learnt on the way): not empty, kept for a fetch with the flag.
    (passedClaimsOver(step) ? claimKeptSet(context.runtime) : tried).add(`${seen.x},${seen.z}`);
  }
  if (tries === 0 && wet > 0 && nearestWet !== undefined) return { status: "failed", unavailable: block, detail: wetPlacesHint(block, wet, nearestWet, failed) };
  if (tries === 0 && nearestAcross !== undefined) return { status: "failed", unavailable: block, detail: await acrossWaterHint(context.runtime, block, nearestAcross, failed) };
  return last.status === "failed" ? keepClaimWords({ ...last, unavailable: block }, offer) : last;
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

/** Wet places remain visible to the model, which can choose to travel there itself. */
function wetPlacesHint(block: string, wet: number, nearest: SeenBlock, failed: GatherResult): string {
  return `the ${block} you know of farther away lies in chunks that are mostly water (${wet} place${wet === 1 ? "" : "s"}), nearest around ${nearest.x} ${nearest.z}: go_to there yourself if it is worth the trip, use another material, or say so (${failed.status === "failed" ? failed.detail : "none near"})`;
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
  return `the nearest ${block} you know of is across the water, ${describeWay(from, place)}, around ${place.x} ${place.z}: take a boat (get_items ${boat}); with a boat carried, get_items ${block} again also goes to the places across the water, nearest first, or go_to there yourself. Or use another material, or say so (${failed})`;
}

/** The eight compass directions, by the angle from east going south (Minecraft's +z is south). */
const COMPASS = ["east", "south-east", "south", "south-west", "west", "north-west", "north", "north-east"] as const;

/**
 * A collect that found nothing in range, told with what the bot knows: where it saw that block before beyond that range
 * (the bot data's explored chunks), how far and which way, or that it knows of none; the model decides what to do (go there, use another
 * material, tell whoever asked). Other failures are passed on as they are.
 */
export async function notNear(context: Pick<GatherContext, "runtime" | "claims" | "ignoreClaims">, block: string, detail: string): Promise<string> {
  const code = errorCode(detail);
  if (code !== "NO_TARGET_IN_RANGE" && code !== "NO_LOADED_MATCHING_TARGETS") return detail;
  const { position: here, dimension } = await context.runtime.status();
  // After a far fetch, `detail` keeps its claim words (keepClaimWords): what was passed over near here stays (task review F2).
  await forgetEmptyNear(context.runtime, block, here, offersIgnoreClaims(detail) ? context.claims ?? [] : null);
  // A place she may still take from in this world, else one seen in another dimension.
  const elsewhere = await context.runtime.seenAt(block, here, FETCH_RANGE).catch(() => null);
  const seen = (await knownPlaces(context.runtime, block, here, context.claims ?? [], context.ignoreClaims))[0] ?? (elsewhere !== null && sameDimension(elsewhere.dimension, dimension) ? null : elsewhere);
  const near = `no ${block} within ${FETCH_RANGE} blocks`;
  if (seen === null) {
    // A collect_block searches only around her: the claimed place is named, for a walk there of the model's own.
    const claimed = await nearestClaimedOnly(context, block, here);
    if (claimed === null) return `${near}, and you know of none farther away: ${CLAIMED_ELSE} (${detail})`;
    return `${near}; you saw some ${describeWay(here, claimed)}, around ${claimed.x} ${claimed.z}, in a place others claimed with a sign: go_to there, then collect_block with "ignore_claims":true to take it anyway (or get_items with "ignore_claims":true, which walks there itself); or ${CLAIMED_ELSE} (${detail})`;
  }
  if (!sameDimension(seen.dimension, dimension)) return `${near}; you saw some in ${seen.dimension.replaceAll("_", " ")} around ${seen.x} ${seen.z} (${detail})`;
  // Across water she knows (the explored chunks on the straight way are mostly water): a trip by boat (spec 2026-10-04).
  const water = await context.runtime.waterAlong(here, { x: seen.x, y: here.y, z: seen.z }).catch(() => null);
  if (water !== null && water.share > MOSTLY_WATER) {
    const boat = carriesFamily((await context.runtime.status()).inventory, "boat");
    const trip = boat ? "go_to there crosses by boat (you carry one)" : `take a boat (get_items ${await boatToMake(context.runtime)}) and go_to there`;
    return `${near}; you saw some ${describeWay(here, seen)}, across the water, around ${seen.x} ${seen.z}: ${trip} if it is worth the trip, use another material, or say so (${detail})`;
  }
  const wet = seen.waterShare !== undefined && seen.waterShare > MOSTLY_WATER ? ", in a chunk that is mostly water" : "";
  return `${near}; you saw some ${describeWay(here, seen)}, around ${seen.x} ${seen.z}${wet}: go_to there yourself if it is worth the trip, use another material, or say so (${detail})`;
}

/** "18 blocks south-west": how far `to` is from `from` across the ground, and which way. */
export function describeWay(from: { readonly x: number; readonly z: number }, to: { readonly x: number; readonly z: number }): string {
  const [dx, dz] = [to.x - from.x, to.z - from.z];
  return `${Math.round(Math.hypot(dx, dz))} blocks ${COMPASS[(Math.round(Math.atan2(dz, dx) / (Math.PI / 4)) + 8) % 8]}`;
}
