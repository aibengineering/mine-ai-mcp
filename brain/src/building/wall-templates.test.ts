import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { listHouses } from "../skills/list-houses.ts";
import { planTemplate, siteAt } from "./plan.ts";
import { stepSchema } from "../actions.ts";
import { buildAgain } from "./stage-progress.ts";
import { familiesOf, housesOf, loadTemplates, resumeStep, TEMPLATES, templateFor } from "./templates.ts";

const SITE = siteAt({ x: 0, y: 64, z: 0 }, null);
const HOUSE_IDS = ["adobe-pueblo", "hanok", "japanese-medium", "japanese-small", "log-cabin", "medieval-medium", "medieval-small", "minka", "ndebele-house", "pagoda-house", "rondavel", "rustic-medium", "rustic-small", "sahel-mud-house", "saltbox"];
const FAMILIES = ["africa", "east-asia", "europe", "north-america"];

const WALL_PALETTE = { foundation: "cobblestone", wall: "cobblestone" };
const WALL_KEY = { F: { role: "foundation" }, W: { role: "wall" }, D: { role: "door" }, _: { role: "air" } };
/** A two-layer wall on a footing: cells (0..2,0,0) foundation, (0..2,1,0) wall; the anchor (0,1,0) is its first block at walking level. */
const WALL_LAYERS = [["FFF"], ["WWW"]];

/** A folder holding one template file (`name` -> content), removed after `run`. */
function withFolder<T>(files: Readonly<Record<string, unknown>>, run: (directory: URL) => T): T {
  const root = mkdtempSync(join(tmpdir(), "wall-templates-"));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), typeof content === "string" ? content : JSON.stringify(content));
    return run(pathToFileURL(`${root}/`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** A wall template file as a test writes it: `extra` replaces or adds keys (`undefined` removes one). */
function wallFile(extra: Record<string, unknown> = {}, layers: readonly (readonly string[])[] = WALL_LAYERS): Record<string, unknown> {
  const file: Record<string, unknown> = {
    id: "test-wall", structure: "wall", family: "test-land", name: "test wall", description: "A test wall on a footing.",
    palette: WALL_PALETTE, key: WALL_KEY, anchor: { x: 0, y: 1, z: 0 }, layers, ...extra,
  };
  for (const key of Object.keys(file)) if (file[key] === undefined) delete file[key];
  return file;
}

const loadWall = (extra: Record<string, unknown> = {}, layers?: readonly (readonly string[])[]) =>
  withFolder({ "test-wall.json": wallFile(extra, layers) }, (directory) => loadTemplates(directory));

const NO_ANCHOR = 'no "anchor": a wall declares the cell its step\'s x y z names, {"x","y","z"} in the layers\' frame: its first block at walking level (layer 1), in its front row.';

test("both shipped walls load as walls: a stone wall and a log palisade, with no sign and their bills", () => {
  const stone = templateFor("stone-wall")!;
  const palisade = templateFor("log-palisade")!;
  assert.equal(stone.structure, "wall");
  assert.equal(palisade.structure, "wall");
  assert.deepEqual(planTemplate(stone, SITE).bill, [{ item: "cobblestone", count: 41 }]);
  assert.deepEqual(planTemplate(palisade, SITE).bill, [{ item: "oak_log", count: 27 }]);
  assert.equal(planTemplate(stone, SITE).sign, null);
  assert.equal(planTemplate(palisade, SITE).sign, null);
});

test("a wall file with its anchor on walking level, its first column and its front row loads", () => {
  const wall = loadWall().get("test-wall")!;
  assert.equal(wall.structure, "wall");
  const cells = wall.blueprint.cells.length;
  assert.equal(cells, 6);
});

test("a wall with no anchor is refused, naming the anchor it needs", () => {
  assert.throws(() => loadWall({ anchor: undefined }), { message: `[TEMPLATE_INVALID] test-wall.json: ${NO_ANCHOR}` });
  assert.throws(() => loadWall({ anchor: undefined }, [["FFF"], ["WDW"]]), { message: `[TEMPLATE_INVALID] test-wall.json: ${NO_ANCHOR}` });
});

test("an anchor off walking level is refused at y 0 and at y 2 (walking level is layer 1)", () => {
  assert.throws(() => loadWall({ anchor: { x: 0, y: 0, z: 0 } }), { message: '[TEMPLATE_INVALID] test-wall.json: anchor (0,0,0) is not at walking level: it goes on layer 1 (layer 0 is the ground its lowest blocks replace).' });
  assert.throws(() => loadWall({ anchor: { x: 0, y: 2, z: 0 } }, [["FFF"], ["WWW"], ["WWW"]]), { message: '[TEMPLATE_INVALID] test-wall.json: anchor (0,2,0) is not at walking level: it goes on layer 1 (layer 0 is the ground its lowest blocks replace).' });
});

test("an anchor at one column off the wall's first column is refused on both sides", () => {
  assert.throws(() => loadWall({}, [[".FF"], [".WW"]]), { message: "[TEMPLATE_INVALID] test-wall.json: anchor (0,1,0) is not the wall's first column: it goes at column 1, where its first block stands." });
  assert.throws(() => loadWall({ anchor: { x: 1, y: 1, z: 0 } }), { message: "[TEMPLATE_INVALID] test-wall.json: anchor (1,1,0) is not the wall's first column: it goes at column 0, where its first block stands." });
});

test("a cell in front of the anchor's row is refused; every cell in that row or behind it is accepted", () => {
  assert.throws(() => loadWall({ anchor: { x: 0, y: 1, z: 1 } }, [["FFF", "FFF"], ["WWW", "WWW"]]), { message: "[TEMPLATE_INVALID] test-wall.json: cell (0,0,0) is in front of the anchor's row 1: every cell is in that row or behind it (the builder stands two rows in front)." });
  assert.equal(loadWall({ anchor: { x: 0, y: 1, z: 1 } }, [["...", "FFF"], ["...", "WWW"]]).get("test-wall")!.blueprint.cells.length, 6);
});

test("a door cell in a wall is refused: a wall has no door cell", () => {
  assert.throws(() => loadWall({}, [["FFF"], ["WDW"]]), { message: "[TEMPLATE_INVALID] test-wall.json: cell (1,1,0) is a door: a wall has no door cell." });
});

test("a claim sign on a wall is refused", () => {
  assert.throws(() => loadWall({ sign: { x: 1, y: 2, z: 0, facing: "north" } }, [["FFF"], ["WWW"], ["..."]]), { message: '[TEMPLATE_INVALID] test-wall.json: "sign": a wall has no claim sign.' });
});

test("a classic house is not a wall: a wall with classic is refused", () => {
  assert.throws(() => loadWall({ classic: { style: "rustic", size: "small" } }), { message: '[TEMPLATE_INVALID] test-wall.json: "classic": only a house is a classic house.' });
});

test("a house with an anchor is refused: a house is placed by its door", () => {
  const house = { id: "test-house", family: "test-land", name: "test house", description: "A hut with a door.", palette: { foundation: "cobblestone", wall: "oak_planks", door: "oak_door" }, key: { F: { role: "foundation" }, W: { role: "wall" }, D: { role: "door" }, _: { role: "air" } }, sign: { x: 0, y: 1, z: 0, facing: "north" }, anchor: { x: 0, y: 1, z: 1 }, layers: [["FFF", "FFF"], ["...", "WDW"]] };
  withFolder({ "test-house.json": house }, (directory) => {
    assert.throws(() => loadTemplates(directory), { message: '[TEMPLATE_INVALID] test-house.json: "anchor": a house is placed by its door; remove "anchor".' });
  });
});

test("a house file is read as a house: every shipped house is a house, and housesOf lists exactly the fifteen", () => {
  for (const template of housesOf(TEMPLATES)) assert.equal(template.structure, "house", template.id);
  assert.deepEqual(housesOf(TEMPLATES).map((template) => template.id).sort(), HOUSE_IDS);
});

// T6b: the repeat of a wall names its structure, or it parses as a house.
test("the resume step of a wall names its structure and parses with the step schema; a house's is unchanged", () => {
  const site = { door: { x: 1, y: 64, z: 2 }, facing: "north" as const };
  const wall = resumeStep({ kind: "stone wall", template: "stone-wall", site });
  // T7: a wall's repeat keeps the facing of its site, always: a wall has no player side to fall back on.
  assert.equal(wall, '{"skill":"build","structure":"wall","template":"stone-wall","x":1,"y":64,"z":2,"facing":"north"}');
  assert.deepEqual(stepSchema.parse(JSON.parse(wall)), { skill: "build", structure: "wall", template: "stone-wall", x: 1, y: 64, z: 2, facing: "north" });
  assert.equal(resumeStep({ kind: "small medieval house", template: "medieval-small", site }), '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2}', "a house's repeat names a facing only when the step gave one");
  const given = resumeStep({ kind: "small medieval house", template: "medieval-small", site }, TEMPLATES, { facing: "west" });
  assert.equal(given, '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2,"facing":"west"}');
  assert.deepEqual(stepSchema.parse(JSON.parse(given)), { skill: "build", structure: "house", template: "medieval-small", x: 1, y: 64, z: 2, facing: "west" });
  // Each recorded facing is read from the site, never a constant (task review item 1).
  for (const facing of ["north", "south", "east", "west"] as const) {
    assert.match(resumeStep({ kind: "stone wall", template: "stone-wall", site: { ...site, facing } }), new RegExp(`"z":2,"facing":"${facing}"\\}$`, "u"));
  }
  // The step's own facing wins over the site's for a wall too (a first step with no record).
  assert.match(resumeStep({ kind: "stone wall", template: "stone-wall", site }, TEMPLATES, { facing: "south" }), /"z":2,"facing":"south"\}$/u);
});

test("the step to repeat a wall of a registry outside TEMPLATES names its structure too", () => {
  const plan = planTemplate(loadWall().get("test-wall")!, SITE);
  const { x, y, z } = SITE.door;
  assert.equal(buildAgain(plan), `{"skill":"build","structure":"wall","template":"test-wall","x":${x},"y":${y},"z":${z},"facing":"${SITE.facing}"}`);
  const east = planTemplate(loadWall().get("test-wall")!, siteAt({ x, y, z }, null, "east"));
  assert.match(buildAgain(east), /"facing":"east"\}$/u, "the plan's site facing, not a constant");
});

test("house lists hold no wall: the families and the europe list name houses only", () => {
  assert.deepEqual(familiesOf(TEMPLATES), FAMILIES);
  const result = listHouses({ skill: "list_houses", family: "europe" });
  const listed = result.status === "stopped" ? "" : result.detail;
  assert.equal(listed.includes("stone-wall"), false, listed);
  assert.equal(listed.includes("log-palisade"), false, listed);
});
