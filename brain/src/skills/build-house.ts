// Building a house from a template (build): the site, its protection and leveling, then the stages and the claim sign.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { MAX_LISTED_BLOCKS, type Step } from "../actions.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { billOfMaterials, STRUCTURAL_ROLES, type MaterialCount } from "../building/blueprint.ts";
import { unfinishedHousePlan } from "../building/house-facts.ts";
import { houseBox, siteBox } from "../building/house-site.ts";
import { carriedDoor, checkMaterials, cheapHouseBlocks, roleCells, rolesFromBlocks, shapesForMaterials, temporaryRoles } from "../building/materials.ts";
import { replacedHouseNote, siteRefusal } from "../building/new-site.ts";
import { STRUCTURE_WORDS } from "../building/structures.ts";
import { builderStand, chooseSite, planTemplate, siteAt, wallRun, type HousePlan } from "../building/plan.ts";
import { billFrom, buildAgain, callWorks, missingForStage, scaffoldNeed, scaffoldReserve, stageAt, stageCells, stageCellsNow, stagesBuilt } from "../building/stage-progress.ts";
import { classicTemplate, familiesOf, housesOf, templateFor, templateOfHouse, templateOfKind, TEMPLATES, type FirstStepChoices, type Template } from "../building/templates.ts";
import { remadeClause } from "../building/tool-loss.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { withMaterialsKept } from "../gathering/gather-materials.ts";
import type { KnownPlace } from "../mind.ts";
import { claimsOver, claimsToKeepOff, earlierProtections, everyArea, newSiteNote, overlapsBox, overlapsOf, type Box } from "../protected-areas.ts";
import { billShortfall } from "../relations/items.ts";
import type { BotRuntime, BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";
import { scaffoldReserveBetween, walkKeeping } from "../walks.ts";
import { ensureClaimSign, signToUse, type ClaimResult } from "./claim-sign.ts";
import { buildParts, spareCells } from "./house-parts.ts";
import { distanceBetween, findPlayer } from "./positions.ts";
import { releaseArea } from "./protect-area.ts";
import { levelZone } from "./level-zone.ts";
import { noteArea } from "./protected-areas.ts";
import { sameCell, type Cell } from "./structure-audit.ts";

/** An unfinished house is resumed only by a build step this close to its door; farther away a new one is started. */
export const RESUME_RANGE = 6;
/** The end of a finished build's result (a house or a wall): the model reads it as the build being over (plan 2026-11-29-build-engine-stages-order-registry-a3 T17). */
export const BUILD_COMPLETE = "; the build is complete: nothing of it is left to build";

/**
 * Builds a house from a template where the bot stands, facing the requester, with carried blocks only (the
 * model fetches them first with `get_items`); one `build_structure` call per batch. A house left unfinished (a cell
 * refused, the step set aside) is finished at the same site by the next build of the same kind.
 */
export async function build(context: SkillContext, step: Extract<Step, { skill: "build" }>): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  const templates = context.templates ?? TEMPLATES;
  // No template and no size: the persona's small house of its own style.
  const template = step.template === undefined ? classicTemplate(context.style, step.size ?? "small", templates) : templateFor(step.template, templates);
  if (template === undefined) return { status: "failed", detail: noTemplate(step.template, templates) };
  const what = `a ${template.kind}`;
  // The unfinished house is resumed where it stands; asked to build somewhere else, she starts a new one (live
  // 2026-10-02: "change of plan, build it right here" resumed the old pond-side site).
  // At given coordinates (its door), wherever she happens to stand (live 2026-10-02: asked for a house at a place,
  // she walked to a crafting table for the materials and built where the table was).
  const at = step.x !== undefined && step.y !== undefined && step.z !== undefined ? { x: step.x, y: step.y, z: step.z } : null;
  const unfinished = context.building?.unfinished;
  const resumed = resumable(unfinished, template, templates, at ?? snapshot.position);
  // The player the house is for: the step's `for` (the model named them, over a running order), else whoever asked.
  const asker = step.for ?? context.requester;
  // Her own house has no asker to face or to name (an ordered house is the asker's unless the step says `own`; a `for`
  // naming herself, in any letter case as Minecraft names go, is hers).
  const own = resumed?.owner === undefined ? step.own === true || asker === undefined || asker.toLowerCase() === context.self?.toLowerCase() : resumed.owner === context.self;
  const toward = own || asker === undefined ? null : findPlayer(snapshot, asker)?.position ?? null;
  // A resumed house keeps the materials it was started with; the step's are ignored then.
  const chosen = resumed === null ? await newHouseMaterials(context, template, step, snapshot.inventory) : { materials: resumed.materials ?? {}, shapes: resumed.shapes ?? {}, plainRoles: resumed.plainRoles ?? [] };
  if (typeof chosen === "string") return { status: "failed", detail: `cannot build ${what} with those materials: ${chosen}` };
  const { materials } = chosen;
  // The step each refusal tells the model to repeat keeps this step's choices while the house has no record to keep
  // them (live 2026-11-27), its player too: repeated with no order running, it stays theirs (plan sign-claims-a5 T21).
  // (A house from a list of blocks repeats with the roles those blocks were filled into.)
  const again: FirstStepChoices = resumed === null ? { own, materials, ...(!own && asker !== undefined && { for: asker }), ...(step.facing !== undefined && { facing: step.facing }) } : {};
  const plan = planTemplate(template, resumed?.site ?? (at === null ? chooseSite(snapshot.position, toward, step.facing) : siteAt(at, toward, step.facing)), chosen.materials, chosen.shapes, chosen.plainRoles);
  const site = `${plan.site.door.x},${plan.site.door.y},${plan.site.door.z}`;
  let replaced = "";
  if (resumed === null) {
    // A new site clear of every protected area before anything is protected or dug, and if not, where the nearest
    // clear one is (live 2026-10-03: told only "choose another zone clear of it", she stepped one block at a time,
    // and each refused start left its site protected for good: 16 house boxes, most of them never built).
    const areas = await everyArea(context.runtime, plan.site.door);
    // What a new house or wall here would leave untracked, said before anything is replaced (the old structure's step is read first).
    const untracked = unfinished === null || unfinished === undefined ? "" : newSiteNote(unfinished, describeWay(plan.site.door, unfinished.site.door), context.self, template.structure, context.templates);
    // Others' sign claims are kept clear of too unless the step says otherwise.
    const claims = claimsToKeepOff(context, step.ignore_claims);
    // A site over a finished house of her own is told as that house, with the swap of its temporary parts (no claim in the way: it would name them).
    const blocked = overlapsOf(areas, siteBox(plan));
    const yours = own && blocked.length > 0 && claimsOver(claims, siteBox(plan)).length === 0 ? overHousesOfHers(context, blocked, snapshot.dimension, siteBox(plan)) : null;
    if (yours !== null) return { status: "failed", detail: `the site of ${what} (door at ${plan.site.door.x} ${plan.site.door.y} ${plan.site.door.z}) ${yours}` };
    const refused = await siteRefusal(context, { template, plan, what, areas, claims, unfinished, untracked, toward, facing: step.facing });
    if (refused !== null) return refused;
    // Only what the first stage needs, named as the step that fetches it: get_items adds to what she carries, so asking
    // for the whole bill fetched it twice and filled her inventory (live 2026-10-02).
    // And what it needs to stand on, when some of its cells are out of reach of the ground (the whole bill is kept off the scaffold list while the house is built).
    const first = stageCells(plan, plan.stages[0]!);
    // The selected sign is added to the first stage's bill without crafting during construction; a house with no sign cell asks none.
    const sign = plan.sign === null ? null : await signToFetch(context.runtime);
    const bill = billOfMaterials(first);
    const { missing, owedNote } = billShortfall(sign === null ? bill : [...bill, { item: sign, count: 1 }], snapshot.inventory, context.owed?.() ?? []);
    const scaffold = scaffoldNeed(callWorks(plan, plan.stages[0]!, first), plan.site.door.y, snapshot.inventory, snapshot.policy?.scaffoldBlocks, plan.bill.map((entry) => entry.item));
    if (missing.length > 0 || scaffold !== null) {
      // The step the blocks she carries already cover, for a small house of her own (the refusal's ready step of the bench arm).
      const ready = missing.length > 0 && own ? await readyHouseClause({ context, step, plan, inventory: snapshot.inventory, missing, sign, at }) : "";
      return { status: "failed", detail: `${missingForStage(plan, 0, what, { missing, owedNote, scaffold }, { fresh: true, newSite: untracked, again })}${ready}`, site };
    }
    replaced = replacedHouseNote(context, unfinished, areas);
  }
  // The bill is not scaffolding while the house is built: the walks of the site's leveling used the very blocks it needs
  // (live 2026-10-04: 16 of 36 cobblestone); nor is the scaffold its cells out of reach need, on the walk to the site (live 2026-11-11).
  const startStage = resumed === null ? 0 : stageAt(plan, resumed.part);
  const remaining = billFrom(plan, plan.stages[startStage]!.first);
  if (at !== null) {
    const stand = builderStand(plan.site);
    context.progress?.(`walking to the site of ${what} at ${at.x} ${at.y} ${at.z}`);
    const bill = remaining.map((entry) => entry.item);
    const scaffold = await scaffoldReserveBetween(context, plan, { first: plan.stages[startStage]!.first, last: plan.stages.at(-1)!.last }, bill, resumed !== null);
    const there = await walkKeeping(context, stand, `Walk to the site of ${what}.`, { items: bill, reserve: [], scaffold }, remaining);
    if (context.signal.aborted) return { status: "stopped" };
    if (there.status !== "succeeded") return { status: "failed", detail: `could not reach the site of ${what} at ${at.x} ${at.y} ${at.z}: ${there.error ?? there.status}; ${buildAgain(plan, again)} tries again` };
  }
  const identity = resumed === null
    ? { ...(own ? context.self !== undefined && { owner: context.self } : { owner: asker }), dimension: snapshot.dimension }
    : { ...(resumed.owner !== undefined && { owner: resumed.owner }), ...(resumed.dimension !== undefined && { dimension: resumed.dimension }) };
  const result = await withMaterialsKept(context.runtime, remaining.map((entry) => entry.item), () => buildOnSite(context, { own, resumed, plan, remaining, replaced, identity, again }));
  return result.status === "stopped" ? result : { ...result, site };
}

/** The unfinished house `build` of `template` goes on with: its own template, with the bot (or the step's place) near its door or inside its house box. */
function resumable(unfinished: UnfinishedHouse | null | undefined, template: Template, templates: ReadonlyMap<string, Template>, from: Position): UnfinishedHouse | null {
  if (unfinished === null || unfinished === undefined) return null;
  if ((unfinished.template ?? templateOfKind(unfinished.kind, templates)?.id) !== template.id) return null;
  if (distanceBetween(from, unfinished.site.door) <= RESUME_RANGE) return unfinished;
  // A 30-wide house puts a bot standing in it far from its door.
  const plan = unfinishedHousePlan(unfinished, templates);
  if (plan === null) return null;
  const { min, max } = houseBox(plan.batches.flat());
  const inside = from.x >= min.x && from.x < max.x + 1 && from.z >= min.z && from.z < max.z + 1 && from.y >= min.y && from.y < max.y + 2;
  return inside ? unfinished : null;
}

/** Why `build` has no template to build: the id the step gave is unknown, or no classic file of her style and size exists. */
function noTemplate(id: string | undefined, templates: ReadonlyMap<string, Template>): string {
  const known = housesOf(templates).map((template) => template.id).sort().join(", ");
  return id === undefined
    ? `no small or medium house of your own style is known: build one of these with "template": ${known}`
    : `no house template "${id}": the ones you know are ${known} (families: ${familiesOf(templates).join(", ")})`;
}

/** `result` with `note` at the end of its detail, whichever way the step ends (the old record is replaced as soon as the new house starts). */
export function noted(result: SkillResult, note: string): SkillResult {
  return result.status === "stopped" ? result : { ...result, detail: `${result.detail}${note}` };
}

/** What a new house is made of: the step's role map or its list of full blocks filled into the structural roles; else the sentence that refuses them. */
async function newHouseMaterials(context: SkillContext, template: Template, step: Extract<Step, { skill: "build" }>, inventory: BotSnapshot["inventory"]): Promise<Pick<HousePlan, "materials" | "shapes" | "plainRoles"> | string> {
  const listed = step.materials;
  if (!Array.isArray(listed)) {
    const materials = listed ?? {};
    const refusal = Object.keys(materials).length === 0 ? null : checkMaterials(materials, template, await context.runtime.blockKinds(Object.values(materials).filter((block) => block !== DIG_CLEAR_BLOCK)));
    return refusal ?? { materials, shapes: shapesForMaterials(template, materials), plainRoles: [] };
  }
  const kinds = await context.runtime.blockKinds([...new Set([...listed, ...inventory.map((stack) => stack.name)])]);
  const falling = listed.find((block) => kinds[block]?.falls === true);
  if (falling !== undefined) return `${falling} falls when nothing holds it up: list full blocks that stay in place`;
  const unknown = listed.find((block) => kinds[block] === undefined);
  if (unknown !== undefined) return `${unknown} is no block id: list full blocks you carry`;
  const notFull = listed.find((block) => kinds[block]?.fullCube !== true);
  if (notFull !== undefined) return `${notFull} is not a full block: list full blocks you carry`;
  const carried = new Map<string, number>();
  for (const stack of inventory) carried.set(stack.name, (carried.get(stack.name) ?? 0) + stack.count);
  const { materials } = rolesFromBlocks(listed, roleCells(template), carried, carriedDoor(inventory, (name) => kinds[name]));
  return checkMaterials(materials, template, kinds) ?? { materials, shapes: {}, plainRoles: STRUCTURAL_ROLES };
}

/**
 * What a site says when each protected area it overlaps is hers, holds the door of a finished house of hers, and the site
 * overlaps that house itself (an area wider than its house, a base of radius 31, is no reason to name it): that it is
 * her house there, and that `improve_house` swaps the parts of a temporary one (when it is the house that step works
 * on); no site elsewhere is offered, the answer to "build another house here" being the house already standing (bench
 * `.agent/bench/replay-l6fix.ts` `overlap own-house`: 14 of 46 `build` steps after the answer against 41 of 46 with
 * today's text). Null for any other overlap.
 */
function overHousesOfHers(context: SkillContext, blocked: readonly ProtectedArea[], dimension: string, site: Box): string | null {
  const held = blocked.map((area) => context.ownHouses?.().find(({ house }) => house !== undefined && area.owner === context.self && holdsDoor(area, house.door) && (house.dimension === undefined || sameDimension(dimension, house.dimension))));
  if (held.length === 0 || held.some((place) => place === undefined)) return null;
  if (!held.every((place) => overlapsBox(boxOfHouse(place!.house!, context.templates), site))) return null;
  // `improve_house` works on one house (`ownHouse`): its parts are named only when that house is one of those held.
  const improvable = context.ownHouse?.()?.house;
  const improvableTemplate = improvable === undefined ? undefined : templateOfHouse(improvable, context.templates);
  const temporary = improvable !== undefined && improvableTemplate !== undefined && held.some((place) => sameCell(place!.house!.door, improvable.door)) && temporaryRoles(improvable.materials, improvableTemplate, improvable.plainRoles).length > 0;
  const areas = blocked.map((area) => `#${area.regionId} '${area.label}' (yours: the house you built there)`).join(", ");
  return `overlaps protected area${blocked.length === 1 ? "" : "s"} ${areas}${temporary ? "; improve_house swaps its temporary parts" : ""}`;
}

/** Whether the cell `door` lies inside `area`'s box. */
function holdsDoor(area: ProtectedArea, door: Position): boolean {
  return door.x >= area.min.x && door.x <= area.max.x && door.y >= area.min.y && door.y <= area.max.y && door.z >= area.min.z && door.z <= area.max.z;
}

/** The sign a fresh house's bill adds when none is carried (the one `signToUse` picks, no crafting during construction); null: one is carried, none is ready or the read failed. */
async function signToFetch(runtime: BotRuntime): Promise<string | null> {
  try {
    const sign = await signToUse(runtime, []);
    return sign === null || sign.carried ? null : sign.item;
  } catch {
    return null;
  }
}

/**
 * The wording of a refusal's ready step: the bench arm `house ready` of `.agent/bench/replay-l6fix.ts` (13 of 42 recorded
 * calls then sent a `build` with a list of blocks, against 0 of 42 with the refusal alone), letter for letter.
 */
const READY_HOUSE = { lead: "; or now, a temporary house from the full blocks you carry: ", trail: " (improve_house swaps in your style's blocks later)", also: "; it also takes " };

/**
 * For a small house of her own refused for what she lacks: the `build` step the blocks she carries already cover (a list
 * of full blocks that stay in place), and the door and sign it still takes. Empty when only the door and the sign are
 * missing (the refusal already names them), when no carried blocks cover the house or when their kinds cannot be read.
 */
async function readyHouseClause({ context, step, plan, inventory, missing, sign, at }: { context: SkillContext; step: Extract<Step, { skill: "build" }>; plan: HousePlan; inventory: BotSnapshot["inventory"]; missing: readonly MaterialCount[]; sign: string | null; at: Position | null }): Promise<string> {
  const door = plan.materials.door ?? plan.template.palette.door;
  // The ready step names no template: it builds the small house of her own style, which is what this refusal is for.
  if (step.template !== undefined || (step.size ?? "small") !== "small" || missing.every(({ item }) => item === door || item === sign)) return "";
  let cheap: ReturnType<typeof cheapHouseBlocks>;
  try {
    const kinds = await context.runtime.blockKinds(inventory.map((stack) => stack.name));
    cheap = cheapHouseBlocks(plan.template, inventory, (name) => kinds[name], MAX_LISTED_BLOCKS);
  } catch {
    return "";
  }
  if (!("blocks" in cheap)) return "";
  const ready = JSON.stringify({ skill: "build", structure: "house", size: "small", own: true, materials: cheap.blocks, ...(at !== null && at) });
  const takes = [cheap.door ? null : `1 ${cheap.styleDoor}`, sign === null ? null : `1 ${sign}`].filter((item) => item !== null);
  return `${READY_HOUSE.lead}${ready}${READY_HOUSE.trail}${takes.length === 0 ? "" : READY_HOUSE.also + takes.join(", ")}`;
}

/** What {@link build} worked out before the house is protected and built. */
interface SitePlan {
  readonly own: boolean;
  readonly resumed: UnfinishedHouse | null;
  readonly plan: HousePlan;
  /** What the stages from the current one on still take: not scaffolding while the house is built. */
  readonly remaining: readonly MaterialCount[];
  /** Ends the result of a new house that replaced an unfinished one's record ("; your unfinished … is no longer tracked …"). */
  readonly replaced: string;
  readonly identity: Pick<UnfinishedHouse, "owner" | "dimension">;
  /** A new house's own and materials, carried by every step a refusal of this step tells the model to repeat; none for a resumed house. */
  readonly again: FirstStepChoices;
}

/** The unfinished house's record, kept at once at every change (`leave`) or forgotten. */
interface HouseRecord {
  readonly leave: (part: number, prepared?: boolean, refused?: readonly Cell[]) => void;
  readonly forget: () => void;
}

/** Old notes without an owner or dimension cannot safely acquire an automatic claim. */
async function claimHouse(context: SkillContext, { plan, identity, what }: Pick<SitePlan, "plan" | "identity"> & { readonly what: string }, knownClaim?: ClaimResult["claim"]): Promise<ClaimResult | null> {
  if (plan.sign === null || identity.owner === undefined || identity.dimension === undefined) return null;
  try {
    return await ensureClaimSign(context, { spot: plan.sign, door: plan.site.door, owner: identity.owner, dimension: identity.dimension, what }, { craft: false, reserved: plan.bill, knownClaim });
  } catch (error) {
    return { status: context.signal.aborted ? "stopped" : "failed", detail: `${String(error)}; inspect the claim cell on the next visit.`, claim: null };
  }
}

/** Confirmed text needs no end-pass repair; every other result gets the planned final check. */
function claimWritten(claim: ClaimResult | null): boolean {
  return claim !== null && ["standing", "placed", "filled"].includes(claim.status);
}

/** Sign trouble describes the claim, without changing a successfully built house's result. */
function claimClause(claim: ClaimResult | null, owner: string | undefined): string {
  if (claim === null) return "";
  return claimWritten(claim) ? `; claim sign placed: ${owner}; ${claim.detail}` : `; no claim sign yet: ${claim.status}; ${claim.detail}`;
}

/** {@link build} from the protection of the site to the end. */
async function buildOnSite(context: SkillContext, sitePlan: SitePlan): Promise<SkillResult> {
  const { own, resumed, plan, remaining, replaced, identity, again } = sitePlan;
  const { template } = plan;
  const { kind } = template;
  const what = `a ${kind}`;
  // Protected before the first block and again on every resume (the runtime keeps one region per box): its own
  // gathering and goals must not dig into the house (ADR-012). The build itself still works inside it.
  const protection = await context.runtime.protectRegion({
    ...houseBox(plan.batches.flat()),
    label: kind,
    reason: `Keep my own digging out of the ${kind} I am building.`,
  });
  if (protection.status === "failed") return { status: "failed", detail: `could not protect the site of ${what}: ${protection.error}` };
  noteArea(context, protection.area);
  let claimRecord = resumed?.claim;
  // Every change of the record is saved at once: a call that throws skips the save after the step (run 17b).
  const record = (unfinished: UnfinishedHouse | null) => {
    if (context.building === undefined) return;
    context.building.unfinished = unfinished;
    context.saveBuilding?.();
  };
  const leaveUnfinished = (part: number, prepared = true, refused = resumed?.refused) => {
    const stage = stageAt(plan, part);
    record({
      kind, template: template.id, family: template.family, ...(template.structure !== "house" && { structure: template.structure }), site: plan.site, part, prepared, materials: plan.materials,
      ...(Object.keys(plan.shapes).length > 0 && { shapes: plan.shapes }), ...(plan.plainRoles.length > 0 && { plainRoles: plan.plainRoles }), ...identity, ...(claimRecord !== undefined && { claim: claimRecord }),
      stage, stages: plan.stages.length, stageName: plan.stages[stage]!.name,
      ...(refused !== undefined && refused.length > 0 && { refused }),
    });
  };
  const house: HouseRecord = { leave: leaveUnfinished, forget: () => record(null) };
  // A new house is on record before the first dig: its box is protected from now on, and a restart must find it.
  if (resumed === null) leaveUnfinished(0, false);
  if (resumed === null || resumed.prepared === false) {
    const unprepared = await prepareSite(context, { plan, what, house, remaining, regionId: protection.area.regionId, again });
    if (unprepared !== null) return noted(unprepared, replaced);
  }
  let claim = await claimHouse(context, { plan, identity, what }, claimRecord);
  claimRecord = claim?.claim ?? claimRecord;
  if (claim?.status === "stopped" || context.signal.aborted) {
    leaveUnfinished(resumed?.part ?? 0);
    return { status: "stopped" };
  }
  const remadeNotes: { readonly item: string; readonly note: string }[] = [];
  const keepAlways = plan.sign === null ? [] : [plan.sign.position, plan.sign.support, ...(claimRecord?.attach === "wall" || claim?.status === "unknown" || claim?.status === "taken" ? [plan.sign.wall] : [])];
  // The light a house of hers already shows (the cells a torch or a lantern stands in) is spared by the build, not dug as a wrong block.
  const spare = await spareCells(context, houseBox(plan.batches.flat()), plan.site.door, identity.dimension);
  const stopped = await buildStages(context, { plan, what, resumed, house, remaining, remadeNotes, keepAlways, spare, region: protection.area.regionId, again });
  if (stopped !== null) return noted(stopped, `${stopped.status === "failed" ? claimClause(claim, identity.owner) : ""}${replaced}${remadeClause(remadeNotes)}`);
  if (!claimWritten(claim)) {
    claim = await claimHouse(context, { plan, identity, what }, claimRecord);
    claimRecord = claim?.claim ?? claimRecord;
    if (claim?.status === "stopped" || context.signal.aborted) {
      leaveUnfinished(plan.batches.length - 1);
      return { status: "stopped" };
    }
  }
  house.forget();
  const name = `the ${kind} you built${own ? "" : ` for ${identity.owner ?? context.requester}`}`;
  const clauses = `${claimClause(claim, identity.owner)}${replaced}${remadeClause(remadeNotes)}`;
  // The claim sign is no part of the bill: with it still to write, the build is not over, so the words wait for it.
  const complete = claim === null || claimWritten(claim) ? BUILD_COMPLETE : "";
  if (template.structure !== "house") return rememberFinishedWall(context, plan, name, clauses, complete);
  const { door, facing } = plan.site;
  await rememberHouse(context, sitePlan, name, claimRecord);
  return { status: "done", detail: `built ${what}, door at ${door.x} ${door.y} ${door.z} facing ${facing}${clauses}${complete}` };
}

/**
 * Remembers a finished house as a place; the first own house it knows (no home record, no own house learned before:
 * an older memory's nearest own house is already its home) is also its home, the choice of `set_home` coming later.
 */
async function rememberHouse(context: SkillContext, { own, plan, identity }: Pick<SitePlan, "own" | "plan" | "identity">, name: string, claim: NonNullable<ClaimResult["claim"]> | undefined): Promise<void> {
  const { template } = plan;
  const { door, facing } = plan.site;
  const roof = plan.roofTop;
  const memory = { door, facing, materials: plan.materials, ...(Object.keys(plan.shapes).length > 0 && { shapes: plan.shapes }), ...(plan.plainRoles.length > 0 && { plainRoles: plan.plainRoles }), ...identity, ...(claim !== undefined && { claim }) };
  // A classic file is remembered by its size and style as before; any other template by its id and family.
  const house: NonNullable<KnownPlace["house"]> = template.classic === undefined
    ? { template: template.id, family: template.family, ...memory }
    : { size: template.classic.size, style: template.classic.style, ...memory };
  const firstOwn = own && context.setHome !== undefined && context.home?.() === null && (context.ownHouses?.().length ?? 0) === 0;
  context.remember?.({ name, detail: `door ${door.x} ${door.y} ${door.z} facing ${facing}; stand on its roof at ${roof.x} ${roof.y} ${roof.z}`, ...(own && { own: true }), house });
  if (firstOwn) context.setHome?.({ name, door, facing, dimension: identity.dimension ?? (await context.runtime.status()).dimension, ...houseBox(plan.batches.flat()), house });
}

/**
 * Remembers a finished wall as a place to go back to, never a house or a home (spec build-engine-stages-order-registry-a1
 * Q-W5): no `house`, and no `own` either, which alone counts as having a home (`homeOf`, the no-home opportunity). The
 * result it gives never starts with "built": the run analysis counts those as houses.
 */
function rememberFinishedWall(context: SkillContext, plan: HousePlan, name: string, clauses: string, complete: string): SkillResult {
  const { door: start, facing } = plan.site;
  const { toward, length } = wallRun(plan);
  const where = `${start.x} ${start.y} ${start.z} facing ${facing}, running ${toward} for ${length} blocks`;
  context.remember?.({ name, detail: `start ${where}` });
  return { status: "done", detail: `finished a ${plan.template.kind}, start at ${where}${clauses}${complete}` };
}

/**
 * The site first, the first time only: everything above the floor in the house's box dug, holes under it filled, so
 * no part meets terrain, water or loose stone (live 2026-10-01/02). Null when it is ready (and on record as prepared),
 * else the result that ends the step.
 */
async function prepareSite(context: SkillContext, site: { plan: HousePlan; what: string; house: HouseRecord; remaining: readonly MaterialCount[]; regionId: number; again: FirstStepChoices }): Promise<SkillResult | null> {
  const { plan, what, house, remaining, regionId, again } = site;
  const box = houseBox(plan.batches.flat());
  // Clearing and levelling the site is reshaping ground, not building (spec 2026-10-04-activity-time-travel-terraforming).
  context.phase?.("terraforming");
  const prepared = await levelZone(context, { minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z }, plan.site.door.y, `the site of ${what}`, {
    // Blocks do not fall: a house needs its ring level and the water above its floor gone, not a pond filled under
    // it (live 2026-10-02: 258 cobblestone mined for a site over a pond). Its own floor goes in even over water.
    below: 1,
    placedLater: new Set(plan.batches.flat().filter((cell) => cell.block !== DIG_CLEAR_BLOCK).map((cell) => `${cell.x},${cell.y},${cell.z}`)),
  }, remaining, [regionId, ...earlierProtections(context, plan.template.kind, plan.site.door, regionId, await context.runtime.protectedRegions())]);
  // Nothing of the house stands yet: its site is not kept protected (a resume protects it again).
  if (prepared.status === "stopped" || context.signal.aborted) {
    house.leave(0, false);
    await releaseArea(context, regionId);
    return { status: "stopped" };
  }
  if (prepared.status === "failed") {
    await releaseArea(context, regionId);
    // A site another protected area overlaps cannot be prepared later either: the unfinished house is forgotten, not
    // offered again and again (live 2026-10-07: Ayla's unfinished house overlapped her other house #12; she went
    // back to it, protected a "temp_house" over it, and tried again).
    if (/overlaps protected area/u.test(prepared.detail)) {
      house.forget();
      return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}; that unfinished ${STRUCTURE_WORDS[plan.template.structure].noun} is given up: build a new one somewhere clear` };
    }
    house.leave(0, false);
    return { status: "failed", detail: `could not prepare the site of ${what}: ${prepared.detail}; ${buildAgain(plan, again)} tries again` };
  }
  house.leave(0, true); // prepared, at once: a restart after this must never level again (it digs the house's walls too)
  context.phase?.("building");
  return null;
}

/**
 * The stages of the house, one after the other, each only when its blocks are carried: a stage whose blocks are not ends
 * the step (`done` when this step built a stage before it, `failed` when it built none), the record saying which stage is
 * next. A resumed house bills its current stage by the cells not yet right. Null once every stage is built and the
 * final check of all parts has passed. `keepAlways`: the claim cells, kept during every stage and the final check.
 */
async function buildStages(context: SkillContext, run: { plan: HousePlan; what: string; resumed: UnfinishedHouse | null; house: HouseRecord; remaining: readonly MaterialCount[]; remadeNotes: { readonly item: string; readonly note: string }[]; keepAlways: readonly Position[]; spare: readonly Position[]; region: number; again: FirstStepChoices }): Promise<SkillResult | null> {
  const { plan, what, resumed, house, remaining, remadeNotes, keepAlways, spare, region, again } = run;
  const start = resumed === null ? 0 : stageAt(plan, resumed.part);
  const options = {
    reserved: remaining,
    remadeNotes,
    keepAlways,
    spare,
    region,
    leave: (part: number, refused?: readonly Cell[]) => house.leave(part, true, refused),
    refusedBefore: resumed?.refused,
    again: context.building === undefined ? "" : `; ${buildAgain(plan, again)} resumes it`,
    abandon: house.forget,
  };
  for (let index = start; index < plan.stages.length; index += 1) {
    const stage = plan.stages[index]!;
    if (index > start) house.leave(stage.first);
    // The cells still to place are read once: the bill and the blocks to stand on both come from them, on a fresh status (the routes may have spent scaffold since the last stage).
    const cells = await stageCellsNow(plan, stage, index === start && resumed !== null ? context.runtime : null);
    const status = await context.runtime.status();
    const { missing, owedNote } = billShortfall(billOfMaterials(cells), status.inventory, context.owed?.() ?? []);
    const kept = remaining.map((entry) => entry.item), works = callWorks(plan, stage, cells);
    const scaffold = scaffoldNeed(works, plan.site.door.y, status.inventory, status.policy?.scaffoldBlocks, kept);
    if (missing.length > 0 || scaffold !== null) {
      const shortfall = { missing, owedNote, scaffold };
      return index === start
        ? { status: "failed", detail: missingForStage(plan, index, what, shortfall, { fresh: false, again }) }
        : { status: "done", goesOn: `stage ${index}`, detail: stagesBuilt(plan, start, index, shortfall, again) };
    }
    // A stage that stands on no scaffold of its own keeps the later stages' scaffold; one that needs its own uses what it has (its check was made alone).
    const reserve = scaffoldReserve(works, plan.site.door.y, status.policy?.scaffoldBlocks, kept).length > 0 || index === plan.stages.length - 1
      ? []
      : await scaffoldReserveBetween(context, plan, { first: plan.stages[index + 1]!.first, last: plan.stages.at(-1)!.last }, kept, false);
    const stopped = await buildParts(context, plan, what, { ...options, from: stage.first, to: stage.last, audit: false, reserve });
    if (stopped !== null) return stopped;
  }
  // The final check of every part: anything a later stage disturbed, or dug out since, is put back before the house counts as built.
  return buildParts(context, plan, what, { ...options, from: 0, to: -1 });
}

/**
 * The protected box of a house of hers, as `build` planned it (a note's template, door, materials and shapes). A house whose
 * template is no longer known is the cell of its door: the box of what can no longer be planned.
 */
export function boxOfHouse(house: NonNullable<KnownPlace["house"]>, templates?: ReadonlyMap<string, Template>): ReturnType<typeof houseBox> {
  const template = templateOfHouse(house, templates);
  if (template === undefined) return { min: house.door, max: house.door };
  return houseBox(planTemplate(template, { door: house.door, facing: house.facing }, house.materials, house.shapes, house.plainRoles).batches.flat());
}
