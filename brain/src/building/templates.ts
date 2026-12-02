// The house templates: JSON files of layers of role cells with their own palette, loaded into one registry and cut into build stages.
import { readdirSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { z } from "zod";
import { stackSizeOf } from "../newest-registry.ts";
import { anchorOf, anchorSchema, billOfMaterials, blueprintSchema, BUILD_ROLES, cellsCountedOnce, DIG_ROLE, FACINGS, placeBlueprint, ROLES, SHAPES, signCellSchema, type BlockRole, type Blueprint, type Facing, type Variants, type WorldCell } from "./blueprint.ts";
import type { Materials } from "./plan.ts";
import { blockId, DEFAULT_STYLE, findDataDirectory, kebabId, STYLES, variantsSchema } from "./styles.ts";
import { groupEntryOf, supportGroups, validateBlueprint, type SupportGroup } from "./support.ts";
import { STRUCTURE_IDS, type StructureId } from "./structures.ts";

// check-reads: brain/building-templates/*.json

/** The two sizes of a persona's own classic house (`{"skill":"build","size":"small"}`). */
export const CLASSIC_SIZES = ["small", "medium"] as const;
export type ClassicSize = (typeof CLASSIC_SIZES)[number];

/** Inventory stacks a stage may ask for at once: half of the 36 slots. */
export const STAGE_STACKS = 18;

/** A run of `build_structure` calls (inclusive indexes into a plan's batches) the bot fetches the blocks for and builds together. */
export interface Stage {
  readonly name: string;
  readonly first: number;
  readonly last: number;
}

/** A house the bots can build: its shape and palette, from one JSON file. */
export interface Template {
  readonly id: string;
  /** What the template builds: a house (its door, sign and catalogue line) or a wall (its declared anchor, no sign). */
  readonly structure: StructureId;
  readonly family: string;
  readonly name: string;
  readonly description: string;
  /** The display name kept in notes and protected-area labels; the template's `name`. */
  readonly kind: string;
  readonly blueprint: Blueprint;
  readonly palette: Partial<Record<BlockRole, string>>;
  readonly variants: Variants;
  /** Declared stages: each `top` is the highest blueprint layer a stage holds. Absent: derived from the batches. */
  readonly stages?: readonly { readonly name: string; readonly top: number }[];
  /** Set by the six classic files only: the style and size they were exported from. */
  readonly classic?: { readonly style: string; readonly size: ClassicSize };
}

const cellKind = z.strictObject({
  role: z.enum(ROLES),
  shape: z.enum(SHAPES).optional(),
  facing: z.enum(FACINGS).optional(),
  half: z.enum(["top", "bottom"]).optional(),
  axis: z.enum(["x", "y", "z"]).optional(),
});

const templateFileSchema = z.strictObject({
  id: kebabId,
  /** Absent: a house. */
  structure: z.enum(STRUCTURE_IDS).optional(),
  family: kebabId,
  name: z.string().trim().min(1).max(40),
  description: z.string().trim().min(1).max(200),
  palette: z.strictObject(Object.fromEntries(BUILD_ROLES.map((role) => [role, blockId.optional()])) as Record<BlockRole, z.ZodOptional<typeof blockId>>),
  variants: variantsSchema.optional(),
  /** A house's claim sign (required by a house, refused by a wall). */
  sign: signCellSchema.optional(),
  /** A wall's cell that its step's x y z names; a house is placed by its door and has none. */
  anchor: anchorSchema.optional(),
  key: z.record(z.string().length(1), cellKind),
  layers: z.array(z.array(z.string().min(1)).min(1)).min(1),
  stages: z.array(z.strictObject({ name: z.string().trim().min(1).max(20), top: z.number().int().min(0) })).min(1).optional(),
  classic: z.strictObject({ style: kebabId, size: z.enum(CLASSIC_SIZES) }).optional(),
});
type TemplateFile = z.infer<typeof templateFileSchema>;

const invalid = (file: string, reason: string) => new Error(`[TEMPLATE_INVALID] ${file}: ${reason}`);

const SIGN_REQUIRED = 'no "sign": every template declares the cell of its claim sign, {"x","y","z","facing"} in the layers\' frame (x column, y layer, z row): the cell beside the doorstep, one row in front of the door and one column to its side, at the door\'s layer, outside every cell of the house.';

/** The claim sign sits beside the doorstep: at the door's layer, one row in front of it, one column aside (the doorway itself stays free). */
function signProblem(blueprint: Blueprint): string | null {
  const { sign } = blueprint;
  const door = blueprint.cells.find((cell) => cell.role === "door");
  if (sign === undefined || door === undefined) return SIGN_REQUIRED;
  if (sign.y !== door.y || sign.z !== door.z - 1 || Math.abs(sign.x - door.x) !== 1) {
    return `sign (${sign.x},${sign.y},${sign.z}) is not beside the doorstep: the door is at (${door.x},${door.y},${door.z}), the sign goes at its layer ${door.y}, row ${door.z - 1}, column ${door.x - 1} or ${door.x + 1}.`;
  }
  return null;
}

const WALL_NEEDS_ANCHOR = 'no "anchor": a wall declares the cell its step\'s x y z names, {"x","y","z"} in the layers\' frame: its first block at walking level (layer 1), in its front row.';

/** A wall's rules, the first failing one winning: its anchor on walking level, in its first column and in the front row; no door, sign or classic. */
function wallProblem(blueprint: Blueprint, data: TemplateFile): string | null {
  // parseTemplateFile refuses a wall with no anchor before it builds the blueprint (WALL_NEEDS_ANCHOR), so the anchor is set here.
  const anchor = blueprint.anchor!;
  const at = `(${anchor.x},${anchor.y},${anchor.z})`;
  if (anchor.y !== 1) return `anchor ${at} is not at walking level: it goes on layer 1 (layer 0 is the ground its lowest blocks replace).`;
  const firstColumn = Math.min(...blueprint.cells.map((cell) => cell.x));
  if (anchor.x !== firstColumn) return `anchor ${at} is not the wall's first column: it goes at column ${firstColumn}, where its first block stands.`;
  const inFront = blueprint.cells.find((cell) => cell.z < anchor.z);
  if (inFront !== undefined) return `cell (${inFront.x},${inFront.y},${inFront.z}) is in front of the anchor's row ${anchor.z}: every cell is in that row or behind it (the builder stands two rows in front).`;
  const door = blueprint.cells.find((cell) => cell.role === "door");
  if (door !== undefined) return `cell (${door.x},${door.y},${door.z}) is a door: a wall has no door cell.`;
  if (data.sign !== undefined) return '"sign": a wall has no claim sign.';
  if (data.classic !== undefined) return '"classic": only a house is a classic house.';
  return null;
}

/** The entry rules of each structure: a file of that structure that breaks one is refused with its text. */
const ENTRY_RULES: Readonly<Record<StructureId, (blueprint: Blueprint, data: TemplateFile) => string | null>> = {
  house: (blueprint, data) => (data.anchor !== undefined ? '"anchor": a house is placed by its door; remove "anchor".' : signProblem(blueprint)),
  wall: wallProblem,
};

/** The blueprint a file's layers write: `layers[y][z][x]`, `.` and a space are no cell, any other character is a `key` entry. */
function blueprintOfLayers(file: string, data: TemplateFile): Blueprint {
  for (const char of Object.keys(data.key)) if (char === "." || char === " ") throw invalid(file, `key "${char}": a key character is neither "." nor a space, those are no cell`);
  const rows = data.layers[0]?.length ?? 0;
  const width = data.layers[0]?.[0]?.length ?? 0;
  const cells: Blueprint["cells"] = [];
  data.layers.forEach((layer, y) => {
    if (layer.length !== rows) throw invalid(file, `layer ${y} has ${layer.length} rows, layer 0 has ${rows}: every layer has the same number of rows.`);
    layer.forEach((row, z) => {
      if (row.length !== width) throw invalid(file, `layer ${y} row ${z} has ${row.length} characters, the first row has ${width}: every row has the same length.`);
      [...row].forEach((char, x) => {
        if (char === "." || char === " ") return;
        const kind = data.key[char];
        if (kind === undefined) throw invalid(file, `"${char}" (layer ${y} row ${z} column ${x}) is not in key.`);
        cells.push({ x, y, z, ...kind });
      });
    });
  });
  const parsed = blueprintSchema.safeParse({ name: data.name, size: { x: width, y: data.layers.length, z: rows }, sign: data.sign, anchor: data.anchor, cells });
  if (!parsed.success) throw invalid(file, z.prettifyError(parsed.error));
  return parsed.data;
}

/** The highest support group of the blueprint (its layer, with the front facing north and the door at its own cell). */
function highestGroup(blueprint: Blueprint, data: TemplateFile): number {
  const anchor = anchorOf(blueprint);
  if (anchor === undefined) return 0;
  const placed = placeBlueprint(blueprint, data.palette, anchor, "north", data.variants);
  const { groups } = supportGroups(placed);
  return Math.max(0, ...placed.filter((cell) => cell.role !== DIG_ROLE && cell.role !== "door").map((cell) => groups.get(`${cell.x},${cell.y},${cell.z}`)?.group ?? 0));
}

/** Declared stages rise strictly, the last at or above the highest group, so every call belongs to one. */
function stageProblem(blueprint: Blueprint, data: TemplateFile): string | null {
  const tops = (data.stages ?? []).map((stage) => stage.top);
  if (tops.some((top, index) => index > 0 && top <= tops[index - 1]!)) return `stages: the tops must rise strictly, they are ${tops.join(", ")}.`;
  const highest = highestGroup(blueprint, data);
  if (tops.length > 0 && tops.at(-1)! < highest) return `stages: the last top is ${tops.at(-1)}, below the highest layer ${highest}: the last stage must reach it.`;
  return null;
}

function parseTemplateFile(file: string, text: string): Template {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw invalid(file, `not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof json === "object" && json !== null && (!("structure" in json) || json.structure === "house") && !("sign" in json)) throw invalid(file, SIGN_REQUIRED);
  const parsed = templateFileSchema.safeParse(json);
  if (!parsed.success) throw invalid(file, z.prettifyError(parsed.error));
  const data = parsed.data;
  if (`${data.id}.json` !== file) throw invalid(file, `id "${data.id}" does not match the file name.`);
  const structure = data.structure ?? "house";
  // Before the blueprint: a wall with no door and no anchor would fail the blueprint's one-door rule first.
  if (structure === "wall" && data.anchor === undefined) throw invalid(file, WALL_NEEDS_ANCHOR);
  const blueprint = blueprintOfLayers(file, data);
  const entryIssue = ENTRY_RULES[structure](blueprint, data);
  if (entryIssue !== null) throw invalid(file, entryIssue);
  const problems = validateBlueprint(blueprint, data.palette, data.variants ?? {});
  if (problems.length > 0) throw invalid(file, problems.join(" "));
  const staging = stageProblem(blueprint, data);
  if (staging !== null) throw invalid(file, staging);
  return {
    id: data.id, structure, family: data.family, name: data.name, description: data.description, kind: data.name,
    blueprint, palette: data.palette, variants: data.variants ?? {},
    ...(data.stages !== undefined && { stages: data.stages }),
    ...(data.classic !== undefined && { classic: data.classic }),
  };
}

/** Where the template files live: one JSON file per template, named after its id. */
export const TEMPLATES_DIRECTORY = findDataDirectory("building-templates", new URL(import.meta.url));

/** Loads every template file of `directory`; the first bad file stops it with `[TEMPLATE_INVALID] <file>: <reason>`. */
export function loadTemplates(directory: URL = TEMPLATES_DIRECTORY): ReadonlyMap<string, Template> {
  const templates = new Map<string, Template>();
  const fileOfName = new Map<string, string>();
  for (const file of readdirSync(directory).filter((name) => extname(name) === ".json").sort()) {
    const template = parseTemplateFile(file, readFileSync(new URL(file, directory), "utf8"));
    const same = fileOfName.get(template.name);
    if (same !== undefined) throw invalid(file, `name "${template.name}" is also the name of ${same}: a name (the kind of notes and areas) is one house.`);
    fileOfName.set(template.name, file);
    templates.set(template.id, template);
  }
  return templates;
}

/** The templates shipped in `brain/building-templates/`, loaded once. */
export const TEMPLATES = loadTemplates();

export function templateFor(id: string, templates: ReadonlyMap<string, Template> = TEMPLATES): Template | undefined {
  return templates.get(id);
}

/** The template whose `name` is `kind` (the display name old notes and protected areas carry). */
export function templateOfKind(kind: string, templates: ReadonlyMap<string, Template> = TEMPLATES): Template | undefined {
  return [...templates.values()].find((template) => template.kind === kind);
}

/** A persona's classic house of `size`; an unknown or absent style falls back to the default style, as `styleOrDefault` does. */
export function classicTemplate(style: string | undefined, size: ClassicSize, templates: ReadonlyMap<string, Template> = TEMPLATES): Template | undefined {
  const known = (style === undefined ? undefined : STYLES.get(style)) ?? STYLES.get(DEFAULT_STYLE);
  return [...templates.values()].find((template) => template.classic !== undefined && template.classic.style === known?.id && template.classic.size === size);
}

/** The template an old or new record of a house stands for: by its `template`, else its `kind`, else its style and size. */
export function templateOfHouse(house: { readonly template?: string; readonly kind?: string; readonly style?: string; readonly size?: string }, templates: ReadonlyMap<string, Template> = TEMPLATES): Template | undefined {
  if (house.template !== undefined) return templateFor(house.template, templates);
  if (house.kind !== undefined) return templateOfKind(house.kind, templates);
  const size = CLASSIC_SIZES.find((candidate) => candidate === house.size);
  return size === undefined ? undefined : classicTemplate(house.style, size, templates);
}

/**
 * The step that goes on with an unfinished house: its template built again at its door (an old note names no template: the
 * template of its kind). With the door the step resumes the house from wherever it is sent (`build` walks to the site
 * itself); without it a build far from the house would start a new one there. A record with no template known (recall
 * drops those) can only be given up. `again`: the choices of a first step the house has no record of yet (`own` when
 * true, else `for` when given, `materials` when any), which the repeat would otherwise lose (live 2026-11-27: Bruno's own house, ordered by
 * Tester, was claimed for Tester on the repeat); a recorded house's step needs none, the record keeps them.
 */
export function resumeStep(house: { readonly kind: string; readonly template?: string; readonly site: { readonly door: { readonly x: number; readonly y: number; readonly z: number }; readonly facing?: Facing } }, templates: ReadonlyMap<string, Template> = TEMPLATES, again: FirstStepChoices = {}): string {
  const template = house.template === undefined ? templateOfKind(house.kind, templates) : (templateFor(house.template, templates) ?? { id: house.template, structure: "house" as const });
  const { x, y, z } = house.site.door;
  if (template === undefined) return '{"skill":"abandon_house"}';
  const id = template.id;
  // A wall's repeat says so: with no `structure` the step parses as a house and the template is refused (a record names no more than its template).
  const structure = template.structure === "house" ? "" : `,"structure":"${template.structure}"`;
  // One owner part: the schema refuses "own":true with "for".
  const owner = again.own === true ? ',"own":true' : again.for === undefined ? "" : `,"for":${JSON.stringify(again.for)}`;
  const materials = again.materials !== undefined && Object.keys(again.materials).length > 0 ? `,"materials":${JSON.stringify(again.materials)}` : "";
  // The side the structure faces: the step's own when it gave one, else a wall's site (no player side to fall back on); a house keeps choosing its own.
  const side = again.facing ?? (template.structure === "house" ? undefined : house.site.facing);
  const facing = side === undefined ? "" : `,"facing":"${side}"`;
  return `{"skill":"build"${structure},"template":"${id}","x":${x},"y":${y},"z":${z}${facing}${owner}${materials}}`;
}

/** What a first build step chose that the step to repeat it must carry while the house has no record. */
export interface FirstStepChoices {
  /** The side the step asked the structure to face, so a repeat with no record keeps it. */
  readonly facing?: Facing;
  readonly own?: boolean;
  /** The player an ordered house is for, so a repeat with no order running keeps them (plan sign-claims-a5 T21). */
  readonly for?: string;
  readonly materials?: Materials;
}

/** The house templates of `templates`, in map order: the houses a character lists, builds and reads; a wall is none of them. */
export function housesOf(templates: ReadonlyMap<string, Template>): Template[] {
  return [...templates.values()].filter((template) => template.structure === "house");
}

/** The families of `templates`' houses, sorted. */
export function familiesOf(templates: ReadonlyMap<string, Template>): string[] {
  return [...new Set(housesOf(templates).map((template) => template.family))].sort();
}

/** Whether a call is the closing pass: the air clearing or the door's. */
const isFinishBatch = (batch: readonly WorldCell[]) => batch.every((cell) => cell.role === DIG_ROLE) || batch.some((cell) => cell.role === "door");

/** The first batch of the trailing run of closing calls. */
function finishStart(batches: readonly (readonly WorldCell[])[]): number {
  let start = batches.length;
  while (start > 0 && isFinishBatch(batches[start - 1]!)) start -= 1;
  return start;
}

const indexFrom = (batches: readonly (readonly WorldCell[])[], from: number, end: number, test: (batch: readonly WorldCell[]) => boolean): number => {
  for (let index = from; index < end; index += 1) if (test(batches[index]!)) return index;
  return end;
};

const onlyFoundationOrFloor = (batch: readonly WorldCell[]) => batch.every((cell) => cell.role === DIG_ROLE || cell.role === "foundation" || cell.role === "floor");

function isMostlyRoof(batch: readonly WorldCell[]): boolean {
  const placed = batch.filter((cell) => cell.role !== DIG_ROLE);
  return placed.filter((cell) => cell.role === "roof").length * 2 > placed.length;
}

/** "floor": the leading calls of foundation and floor only; "roof" from the first call of mostly roof; "walls" between; empty stages dropped. */
function derivedStages(batches: readonly (readonly WorldCell[])[], end: number): Stage[] {
  const floorEnd = indexFrom(batches, 0, end, (batch) => !onlyFoundationOrFloor(batch));
  const roofStart = indexFrom(batches, floorEnd, end, isMostlyRoof);
  return [
    { name: "floor", first: 0, last: floorEnd - 1 },
    { name: "walls", first: floorEnd, last: roofStart - 1 },
    { name: "roof", first: roofStart, last: end - 1 },
  ].filter((stage) => stage.first <= stage.last);
}

/**
 * Declared stages: each call goes to the first stage whose `top` reaches its layer; calls of one stage are contiguous.
 * The layer base is the anchor's world y (`anchorY`, the site's cell) less the anchor's blueprint y; without it, the door's.
 */
function declaredStages(template: Template, batches: readonly (readonly WorldCell[])[], groups: ReadonlyMap<string, SupportGroup>, end: number, anchorY?: number): Stage[] {
  const declared = template.stages ?? [];
  const anchor = anchorOf(template.blueprint);
  const door = batches.flat().find((cell) => cell.role === "door");
  const base = anchorY !== undefined && anchor !== undefined ? anchorY - anchor.y : door === undefined || anchor === undefined ? 0 : door.y - anchor.y;
  const stages: Stage[] = [];
  for (let index = 0; index < end; index += 1) {
    const sample = batches[index]![0]!;
    const layer = (groupEntryOf(sample, groups)?.group ?? sample.y) - base;
    const found = declared.findIndex((stage) => layer <= stage.top);
    const name = declared[found === -1 ? declared.length - 1 : found]!.name;
    const previous = stages.at(-1);
    if (previous?.name === name) stages[stages.length - 1] = { ...previous, last: index };
    else stages.push({ name, first: index, last: index });
  }
  return stages;
}

/** Item counts of the cells of one call, added to `into`. */
function addCounts(into: ReadonlyMap<string, number>, cells: readonly WorldCell[]): Map<string, number> {
  const counts = new Map(into);
  for (const { item, count } of billOfMaterials(cells)) counts.set(item, (counts.get(item) ?? 0) + count);
  return counts;
}

/** Inventory stacks the counted items fill (stack sizes from the registry, 64 when it does not say). */
const stacksOf = (counts: ReadonlyMap<string, number>) => [...counts].reduce((sum, [item, count]) => sum + Math.ceil(count / (stackSizeOf(item) ?? 64)), 0);

/** A stage needing more than `STAGE_STACKS` stacks is cut at call boundaries into "<name> k/n"; a single call stays whole. */
function cutByStacks(stages: readonly Stage[], counted: readonly (readonly WorldCell[])[]): Stage[] {
  return stages.flatMap((stage) => {
    const parts: { first: number; last: number }[] = [];
    let first = stage.first;
    let counts = new Map<string, number>();
    for (let index = stage.first; index <= stage.last; index += 1) {
      const next = addCounts(counts, counted[index]!);
      if (index > first && stacksOf(next) > STAGE_STACKS) {
        parts.push({ first, last: index - 1 });
        first = index;
        counts = addCounts(new Map(), counted[index]!);
      } else counts = next;
    }
    parts.push({ first, last: stage.last });
    return parts.length === 1 ? [stage] : parts.map((part, index) => ({ name: `${stage.name} ${index + 1}/${parts.length}`, ...part }));
  });
}

/**
 * The stages of a plan's calls: the template's declared ones (the closing calls join the last), else floor, walls, roof
 * and finish derived from the calls; each over `STAGE_STACKS` stacks is cut at a call boundary. Contiguous, covering
 * every call.
 */
export function stagesOf(template: Template, batches: readonly (readonly WorldCell[])[], groups: ReadonlyMap<string, SupportGroup>, anchorY?: number): Stage[] {
  const closing = finishStart(batches);
  const lastBatch = batches.length - 1;
  const staged = template.stages === undefined
    ? [...derivedStages(batches, closing), ...(closing < batches.length ? [{ name: "finish", first: closing, last: lastBatch }] : [])]
    : declaredStages(template, batches, groups, closing, anchorY).map((stage, index, all) => (index === all.length - 1 ? { ...stage, last: lastBatch } : stage));
  return cutByStacks(staged, cellsCountedOnce(batches));
}
