// Protected areas as the skills read them: which ones a box overlaps, whose they are, and what they are called to the
// model (her own unfinished or finished house, someone else's area). Pure functions over `ProtectedArea`.
import { unfinishedName } from "./building/house-facts.ts";
import { resumeStep, templateOfHouse, type Template } from "./building/templates.ts";
import { STRUCTURE_WORDS, type StructureId } from "./building/structures.ts";
import type { KnownPlace } from "./mind.ts";
import type { BotRuntime, Position, ProtectedArea, SignClaimFact } from "./runtime-client.ts";
import type { UnfinishedHouse } from "./skills.ts";

/** The label of the region a leveling job sets aside while it works (left behind only if the job was killed). */
export const LEVELING_LABEL = "leveling ";

/** How far around a site the other bots' areas are read: a site's search (`SITE_SEARCH` 32) plus the largest box around it. */
export const PEER_AREA_RADIUS = 96;

export type Box = { readonly min: Position; readonly max: Position };

/** Who is asking: her own areas are those owned by `self`. */
interface Owner {
  readonly self?: string;
}

/** Another bot's area (read through `view_protected_regions`): never hers, whoever it was made for, and its id is not one of hers. */
const isPeerArea = (area: ProtectedArea) => area.holder !== undefined;

export function overlapsBox(area: Box, { min, max }: Box): boolean {
  return area.min.x <= max.x && area.max.x >= min.x && area.min.y <= max.y && area.max.y >= min.y && area.min.z <= max.z && area.max.z >= min.z;
}

/**
 * Every protected area a site, leveling zone or farm keeps clear of: hers, then the other bots' near `center` (plan
 * 2026-11-25-sign-claims-a3 T14: a site inside another bot's house was refused for its sign alone and offered
 * `ignore_claims`). A failed peer read leaves the check as it was with her own; an own row equal to a peer row (a shared
 * bot-data file lists every host's rows) is named once, as the other bot's.
 */
export async function everyArea(runtime: Pick<BotRuntime, "protectedRegions" | "peerRegions">, center: Position): Promise<ProtectedArea[]> {
  return withPeerAreas(await runtime.protectedRegions(), runtime, center);
}

/**
 * Her own areas (`own`, as the caller read them) and the other bots' within `radius` of `center` (plan
 * 2026-11-28-sign-claims-a5 T19: a spot search and explore's nearest block read them too). The peer read is caught to
 * none; an own row equal to a peer row is left out, the peer's row kept.
 */
export async function withPeerAreas(own: readonly ProtectedArea[], runtime: Pick<BotRuntime, "peerRegions">, center: Position, radius = PEER_AREA_RADIUS): Promise<ProtectedArea[]> {
  const peers = await runtime.peerRegions(center, radius).catch((): readonly ProtectedArea[] => []);
  const samePeer = (area: ProtectedArea) => peers.some((peer) => peer.owner === area.owner && peer.label === area.label && samePosition(peer.min, area.min) && samePosition(peer.max, area.max));
  return [...own.filter((area) => !samePeer(area)), ...peers];
}

const samePosition = (a: Position, b: Position) => a.x === b.x && a.y === b.y && a.z === b.z;

/** Protected areas a box overlaps, leveling margins and `except` (her own regions of the work itself) left out. */
export function overlapsOf(areas: readonly ProtectedArea[], box: Box, except: readonly number[] = []): ProtectedArea[] {
  return areas.filter((area) => !(except.includes(area.regionId) && !isPeerArea(area)) && !area.label.startsWith(LEVELING_LABEL) && overlapsBox(area, box));
}

/** The boxes a new site keeps clear of: the areas {@link overlapsOf} weighs (her leveling margins left out). */
export function areaBoxes(areas: readonly ProtectedArea[]): Box[] {
  return areas.filter((area) => !area.label.startsWith(LEVELING_LABEL)).map(({ min, max }) => ({ min, max }));
}

/**
 * Others' sign claims a box overlaps (spec 2026-11-25-sign-claims D6). Apart from {@link overlapsOf}: a claim has no
 * region id or label, and the bot's own never reach `claims` (left out by the read, `signClaimsQuery`).
 */
export function claimsOver(claims: readonly SignClaimFact[], box: Box): SignClaimFact[] {
  return claims.filter((claim) => overlapsBox(claim, box));
}

/**
 * The claims a step keeps off: the agent's list as it stands now (copied: the agent refreshes it in place between
 * reads), none when the step has `ignore_claims` (the model's override, spec 2026-11-25-sign-claims D6).
 */
export function claimsToKeepOff(known: { readonly claims?: readonly SignClaimFact[] | undefined }, ignoreClaims: boolean | undefined): SignClaimFact[] {
  return ignoreClaims === true ? [] : [...known.claims ?? []];
}

/** `a place claimed by a sign ("Tom", sign at 3 65 -4)`: the owner is player text, so quoted (spec D6, D7). */
export function describeClaimBlocker(claim: SignClaimFact): string {
  return `a place claimed by a sign (${JSON.stringify(claim.owner)}, sign at ${coords(claim.sign)})`;
}

/**
 * `; or add "ignore_claims":true to the step to build here all the same (...)`: the override a refusal names when
 * claims alone are in the way (`doing`: what the step does there). A claim is a fact and a default, never a protection.
 */
export function ignoreClaimsClause(doing: string): string {
  return `; or add "ignore_claims":true to the step to ${doing} all the same (a sign is its writer's claim, not a protection)`;
}

/** Her own leveling margins over a box: what a leveling job left behind when its release failed (a job that runs is not between steps). */
export function ownLevelingOver(owner: Owner, areas: readonly ProtectedArea[], box: Box): ProtectedArea[] {
  return areas.filter((area) => !isPeerArea(area) && area.owner === owner.self && area.label.startsWith(LEVELING_LABEL) && overlapsBox(area, box));
}

/**
 * "#4 'small medieval house' (yours: leveling would dig it up)": what an area is, whose, for the model to weigh.
 * Another bot's reads `"small rustic house" of another bot (held by "Ayla", owner "Ayla")`: no id (it is not hers to
 * release), its words quoted (any MCP client may write a label).
 */
function describeArea(owner: Owner, area: ProtectedArea): string {
  if (area.holder !== undefined) return `${JSON.stringify(area.label)} of another bot (held by ${JSON.stringify(area.holder)}, owner ${JSON.stringify(area.owner)})`;
  const whose = area.owner === owner.self ? "yours: leveling would dig it up" : `owned by ${area.owner}`;
  return `#${area.regionId} '${area.label}' (${whose})`;
}

/**
 * "overlaps protected area #4 'small medieval house' (yours: leveling would dig it up)": what each area is, so the
 * model weighs it (live 2026-10-02: told only "release it first", she released Tom's area and then her own house to
 * level around Tom, and began digging the house).
 */
export function describeOverlaps(owner: Owner, overlapping: readonly ProtectedArea[]): string {
  return `overlaps protected area${overlapping.length === 1 ? "" : "s"} ${overlapping.map((area) => describeArea(owner, area)).join(", ")}`;
}

/**
 * Her own earlier protections of this same house: a region of hers, with its label, around its door (live 2026-10-04:
 * resuming her unfinished house, its site was refused for overlapping #12, the same house protected before with a
 * slightly different box). Read from the runtime, not from what this session learnt: after a restart the old box is
 * still there, and it is hers all the same.
 */
export function earlierProtections(owner: Owner, label: string, door: Position, current: number, areas: readonly ProtectedArea[]): number[] {
  return areas.filter((area) =>
    !isPeerArea(area) && area.regionId !== current && area.owner === owner.self && area.label === label &&
    door.x >= area.min.x - 1 && door.x <= area.max.x + 1 && door.z >= area.min.z - 1 && door.z <= area.max.z + 1,
  ).map((area) => area.regionId);
}

const coords = ({ x, y, z }: Position) => `${x} ${y} ${z}`;

/** What {@link describeSiteBlocker} knows besides the area: her houses, as the agent remembers them. */
interface SiteHouses extends Owner {
  readonly unfinished: UnfinishedHouse | null | undefined;
  readonly places: readonly KnownPlace[];
  /** The houses she may build (default: the shipped registry): a finished house's kind is read from its template. */
  readonly templates?: ReadonlyMap<string, Template> | undefined;
}

/**
 * The words {@link newSiteNote} opens with for a new structure's noun ("house", "wall"): a result holding them, `this would
 * be a new <noun> here`, offered a new site, so its first step is the old structure's (`carried-now-note.ts` reads any noun).
 */
export const newStructureNote = (noun: string) => `this would be a new ${noun} here`;

/**
 * What a new structure here would do to the unfinished one: said, with the step that goes on with it, before anything is
 * replaced (live 2026-11-10: a step copied from 380 blocks away started a second house and left the first untracked).
 * `way` is where the unfinished house lies from the new door ("380 blocks north-west"). `structure` is the new site's
 * (its noun is the new one's: a house over an unfinished wall says "house"). Starting the new house stays the
 * model's choice: this only informs. Starts with "; " (it follows a sentence of the result). `self` names whose house it is
 * (an unfinished house of another player is named with him).
 */
export function newSiteNote(unfinished: UnfinishedHouse, way: string, self: string | undefined, structure: StructureId, templates?: ReadonlyMap<string, Template>): string {
  const { door } = unfinished.site;
  const goesOn = templateOfHouse(unfinished, templates) === undefined ? "gives it up" : "goes on with it";
  const noun = STRUCTURE_WORDS[structure].noun;
  return `; ${newStructureNote(noun)}: ${unfinishedName(unfinished, self)} is ${way} (${STRUCTURE_WORDS[unfinished.structure ?? "house"].entry} ${coords(door)}), and ${resumeStep(unfinished, templates)} ${goesOn}; a new ${noun} here leaves it untracked`;
}

/**
 * What an area in the way of a new site is. Her own area around the door of her unfinished structure, or of one she
 * finished, is that structure (run 17b: a restart left her half-built house as "protected area #1 (yours: leveling
 * would dig it up)" and she was refused her own site); any other area as {@link describeOverlaps} says it.
 */
export function describeSiteBlocker(houses: SiteHouses, area: ProtectedArea): string {
  const holds = (label: string, door: Position) => earlierProtections(houses, label, door, -1, [area]).length > 0;
  const { unfinished } = houses;
  if (unfinished !== null && unfinished !== undefined && holds(unfinished.kind, unfinished.site.door)) {
    const { noun, entry } = STRUCTURE_WORDS[unfinished.structure ?? "house"];
    const heading = `an area of yours, that is ${unfinishedName(unfinished, houses.self)} (area #${area.regionId}, ${entry} at ${coords(unfinished.site.door)})`;
    // A structure whose template is gone has no step that goes on with it: only giving it up is left.
    if (templateOfHouse(unfinished, houses.templates) === undefined) return `${heading}: its template is no longer a ${noun} you know how to build: {"skill":"abandon_house"} gives it up`;
    return `${heading}: ${resumeStep(unfinished, houses.templates)} goes on with it, or {"skill":"abandon_house"} to give it up`;
  }
  for (const { house } of houses.places) {
    const kind = house === undefined ? undefined : templateOfHouse(house, houses.templates)?.kind;
    if (house !== undefined && kind !== undefined && holds(kind, house.door)) {
      return `an area of yours, your ${kind}, door at ${coords(house.door)} (area #${area.regionId}): build somewhere else`;
    }
  }
  return `protected area ${describeArea(houses, area)}`;
}
