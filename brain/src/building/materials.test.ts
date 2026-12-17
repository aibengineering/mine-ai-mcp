import assert from "node:assert/strict";
import test from "node:test";
import type { BlockKind } from "../runtime-client.ts";
import { STRUCTURAL_ROLES } from "./blueprint.ts";
import { carriedDoor, checkMaterials, cheapHouseBlocks, improvement, roleCells, rolesFromBlocks, shapesForMaterials, temporaryRoles } from "./materials.ts";
import { templateFor } from "./templates.ts";

const medieval = templateFor("medieval-small")!;
const full: BlockKind = { tool: "shovel", solid: true, fullCube: true, harvest: null };
const kinds: Record<string, BlockKind> = {
  dirt: full,
  cobblestone: { ...full, tool: "pickaxe" },
  oak_stairs: { ...full, fullCube: false },
  glass_pane: { ...full, fullCube: false },
  glass: { ...full, fullCube: true },
  spruce_door: { tool: "axe", solid: false, fullCube: false, harvest: null, tags: ["doors", "wooden_doors"] },
  oak_slab: { ...full, fullCube: false, tags: ["slabs"] },
  // The game's tags (src/world/data/block-tags/1.21.4.json): a hand opens the doors of `mob_interactable_doors`, the iron door is not among them.
  oak_door: { tool: "axe", solid: false, fullCube: false, harvest: null, tags: ["doors", "wooden_doors", "mob_interactable_doors"] },
  copper_door: { tool: "pickaxe", solid: false, fullCube: false, harvest: null, tags: ["doors", "mob_interactable_doors"] },
  iron_door: { tool: "pickaxe", solid: false, fullCube: false, harvest: null, tags: ["doors"] },
};

test("valid materials are accepted, none are accepted", () => {
  assert.equal(checkMaterials({}, medieval, kinds), null);
  assert.equal(checkMaterials({ wall: "dirt", roof: "cobblestone", window: "air", door: "spruce_door" }, medieval, kinds), null);
  assert.equal(checkMaterials({ window: "glass_pane" }, medieval, kinds), null);
});

test("an unknown block id is refused, naming the role and the house's block", () => {
  assert.equal(checkMaterials({ wall: "stone_blok" }, medieval, kinds), "wall: stone_blok is no block id (this house uses oak_planks).");
});

test("a structural role needs a full block", () => {
  assert.equal(checkMaterials({ roof: "oak_stairs" }, medieval, kinds), "roof: oak_stairs is not a full block (this house uses spruce_planks).");
  assert.match(checkMaterials({ foundation: "oak_slab" }, medieval, kinds)!, /^foundation: oak_slab is not a full block \(this house uses cobblestone\)\.$/u);
});

test("a door needs the game's doors tag", () => {
  assert.equal(checkMaterials({ door: "dirt" }, medieval, kinds), "door: dirt is not a door (this house uses oak_door).");
});

test("accent and railing may be air or any block, like the window, and name no block the house lacks", () => {
  assert.equal(checkMaterials({ accent: "air", railing: "air" }, medieval, kinds), null);
  assert.equal(checkMaterials({ accent: "dirt", railing: "glass_pane" }, medieval, kinds), null);
  assert.equal(checkMaterials({ accent: "stone_blok" }, medieval, kinds), "accent: stone_blok is no block id.");
});

test("a carried door is one a hand can open: an iron door is passed over, a copper door is taken (review 2026-12-12 homes S1)", () => {
  const carry = (...names: string[]) => names.map((name) => ({ name, count: 1 }));
  const kindOf = (name: string) => kinds[name];
  assert.equal(carriedDoor(carry("iron_door", "oak_door"), kindOf), "oak_door");
  assert.equal(carriedDoor(carry("iron_door"), kindOf), undefined);
  assert.equal(carriedDoor(carry("dirt", "copper_door"), kindOf), "copper_door");
  assert.equal(carriedDoor(carry("dirt"), kindOf), undefined);
  // A door the model names itself is still checked by the `doors` tag only.
  assert.equal(checkMaterials({ door: "iron_door" }, medieval, kinds), null);
});

test("every bad role gets its own sentence", () => {
  const refusal = checkMaterials({ wall: "stone_blok", door: "dirt" }, medieval, kinds)!;
  assert.match(refusal, /wall: stone_blok is no block id/u);
  assert.match(refusal, /door: dirt is not a door/u);
});

test("the temporary roles are those whose block differs from the house's", () => {
  assert.deepEqual(temporaryRoles({}, medieval), []);
  assert.deepEqual(temporaryRoles({ wall: "oak_planks", roof: "dirt", window: "air" }, medieval), ["roof", "window"]);
});

test("a role the house has no block for cannot make it temporary", () => {
  // medieval-small has no accent or railing: a block named for them changes nothing, and improving has nothing to swap back
  assert.equal(medieval.palette.accent, undefined);
  assert.deepEqual(temporaryRoles({ accent: "dirt", railing: "air", wall: "dirt" }, medieval), ["wall"]);
  assert.deepEqual(temporaryRoles({ accent: "air" }, medieval), []);
});

test("improving walls charges only the wall cells and keeps the roof's saved shapes, or legacy full blocks", () => {
  const stairs = medieval.blueprint.cells.filter((cell) => cell.role === "roof" && cell.shape === "stairs").length;
  const slabs = medieval.blueprint.cells.filter((cell) => cell.role === "roof" && cell.shape === "slab").length;
  for (const row of [
    { block: "dirt", shapes: undefined },
    { block: "oak_planks", shapes: undefined },
    { block: "oak_planks", shapes: { roof: { stairs: "oak_stairs", slab: "oak_slab" } } },
  ]) {
    const house = { door: { x: 0, y: 64, z: 0 }, facing: "north" as const, materials: { wall: "dirt", roof: row.block }, shapes: row.shapes };
    const walls = improvement(medieval, house, ["wall"]);
    const wallCount = walls.after.cells.filter((cell) => cell.role === "wall").length;
    assert.deepEqual(walls.bill, [{ item: "oak_planks", count: wallCount }]);
    assert.deepEqual(walls.rest, { roof: row.block });
    const roof = walls.after.cells.filter((cell) => cell.role === "roof");
    assert.equal(roof.length, stairs + slabs);
    if (row.shapes === undefined) assert.ok(roof.every((cell) => cell.block === row.block && cell.half === undefined && cell.facing === undefined));
    else {
      assert.equal(roof.filter((cell) => cell.block === "oak_stairs" && cell.half === "bottom" && cell.facing !== undefined).length, stairs);
      assert.equal(roof.filter((cell) => cell.block === "oak_slab" && cell.half === "bottom").length, slabs);
    }
  }
});

test("restoring temporary roles clears them and charges the template's changed cells", () => {
  const stairs = medieval.blueprint.cells.filter((cell) => cell.role === "roof" && cell.shape === "stairs").length;
  const slabs = medieval.blueprint.cells.filter((cell) => cell.role === "roof" && cell.shape === "slab").length;
  const house = { door: { x: 0, y: 64, z: 0 }, facing: "north" as const };
  const all = improvement(medieval, { ...house, materials: { wall: "dirt", roof: "dirt" } }, ["wall", "roof"]);
  assert.deepEqual(all.rest, {});
  assert.ok(all.bill.some((entry) => entry.item === "spruce_stairs") && all.bill.every((entry) => entry.item !== "dirt"));
  const roof = improvement(medieval, { ...house, materials: { roof: "oak_planks" }, shapes: { roof: { stairs: "oak_stairs", slab: "oak_slab" } } }, ["roof"]);
  assert.deepEqual(roof.bill, [{ item: "spruce_stairs", count: stairs }, { item: "spruce_slab", count: slabs }]);
  assert.deepEqual(roof.rest, {});
});

test("a new house's substitute shapes come from the template's own shapes", () => {
  assert.deepEqual(shapesForMaterials(medieval, { roof: "oak_planks" }), { roof: { stairs: "oak_stairs", slab: "oak_slab" } });
  assert.deepEqual(shapesForMaterials(medieval, { roof: "spruce_planks" }), {}, "the template's own block is no substitute");
  assert.deepEqual(shapesForMaterials(medieval, { wall: "dirt" }), {}, "a role the template has no variants for keeps full blocks");
});

const rustic = templateFor("rustic-small")!;

test("roleCells counts the cells of each role of the template's house, air out", () => {
  const cells = roleCells(medieval);
  assert.deepEqual(cells.filter((entry) => STRUCTURAL_ROLES.includes(entry.role)).map(({ role, count }) => [role, count]),
    [["foundation", 16], ["floor", 9], ["wall", 27], ["pillar", 12], ["trim", 12], ["roof", 49]]);
  assert.ok(cells.every((entry) => entry.count > 0));
});

test("rolesFromBlocks fills the biggest roles first", () => {
  const cells = roleCells(medieval);
  const { materials, short } = rolesFromBlocks(["cobblestone", "dirt"], cells, new Map([["cobblestone", 107], ["dirt", 37]]), undefined);
  assert.equal(materials.door, undefined);
  assert.deepEqual(materials, { roof: "cobblestone", wall: "cobblestone", foundation: "cobblestone", pillar: "cobblestone", trim: "dirt", floor: "dirt", window: "air" });
  assert.deepEqual(short, []);
});

test("rolesFromBlocks takes a block that covers a role, else the one with the most left, and reports what the list lacks", () => {
  const cells = roleCells(medieval);
  const lacking = rolesFromBlocks(["cobblestone"], cells, new Map([["cobblestone", 40]]), undefined);
  for (const role of STRUCTURAL_ROLES) assert.equal(lacking.materials[role], "cobblestone");
  assert.deepEqual(lacking.short, [{ item: "cobblestone", count: 85 }]);
  // No block covers the roof's 49: the first listed of equals takes it, and the wall then finds the other with more left.
  const two = rolesFromBlocks(["dirt", "cobblestone"], cells, new Map([["dirt", 48], ["cobblestone", 48]]), undefined);
  assert.equal(two.materials.roof, "dirt");
  assert.equal(two.materials.wall, "cobblestone", "dirt has -1 left after the roof, cobblestone 48");
  assert.ok(two.short.length > 0);
  // The list covers exactly at 125 cells and lacks one at 124.
  assert.deepEqual(rolesFromBlocks(["dirt"], cells, new Map([["dirt", 125]]), undefined).short, []);
  assert.deepEqual(rolesFromBlocks(["dirt"], cells, new Map([["dirt", 124]]), undefined).short, [{ item: "dirt", count: 1 }]);
});

test("rolesFromBlocks names the part no block covers once the bigger parts took theirs", () => {
  const cells = roleCells(medieval);
  // Cobblestone takes roof, wall and foundation (8 left), dirt pillar and trim (6 left): the floor's 9 fits neither.
  const split = rolesFromBlocks(["cobblestone", "dirt"], cells, new Map([["cobblestone", 100], ["dirt", 30]]), undefined);
  assert.deepEqual(split.lacking, [{ role: "floor", count: 9, most: { name: "cobblestone", left: 8 } }]);
  assert.deepEqual(split.short, [{ item: "cobblestone", count: 1 }]);
  assert.deepEqual(rolesFromBlocks(["cobblestone", "dirt"], cells, new Map([["cobblestone", 107], ["dirt", 37]]), undefined).lacking, []);
  // No block listed: the biggest part lacks and nothing is left to name.
  assert.deepEqual(rolesFromBlocks([], cells, new Map(), undefined).lacking[0], { role: "roof", count: 49, most: null });
});

/** `roleCells(medieval)` has 125 structural cells in all (the test above counts them). */
test("cheapHouseBlocks lists the shortest most-carried-first prefix of full blocks that covers the small house", () => {
  const stacks = (...rows: [string, number][]) => rows.map(([name, count]) => ({ name, count }));
  const kindOf = (name: string) => ({ ...kinds, sand: { ...full, falls: true } })[name];
  // 200 of one block cover the 125 cells alone: the 60 of another are left out.
  assert.deepEqual(cheapHouseBlocks(medieval, stacks(["dirt", 60], ["cobblestone", 200]), kindOf, 6), { blocks: ["cobblestone"], door: false, styleDoor: "oak_door" });
  // 120 of one block fall 5 short: the second most carried joins it (the boundary is 125, as in the rolesFromBlocks test).
  assert.deepEqual(cheapHouseBlocks(medieval, stacks(["dirt", 60], ["cobblestone", 120]), kindOf, 6), { blocks: ["cobblestone", "dirt"], door: false, styleDoor: "oak_door" });
  assert.deepEqual(cheapHouseBlocks(medieval, stacks(["cobblestone", 125]), kindOf, 6), { blocks: ["cobblestone"], door: false, styleDoor: "oak_door" });
  // Two stacks of one block count together.
  assert.deepEqual(cheapHouseBlocks(medieval, stacks(["cobblestone", 64], ["cobblestone", 64]), kindOf, 6), { blocks: ["cobblestone"], door: false, styleDoor: "oak_door" });
});

test("cheapHouseBlocks names the part no block covered when the carried blocks fall short, and never lists a falling block", () => {
  const stacks = (...rows: [string, number][]) => rows.map(([name, count]) => ({ name, count }));
  const kindOf = (name: string) => ({ ...kinds, sand: { ...full, falls: true } })[name];
  assert.deepEqual(cheapHouseBlocks(medieval, stacks(["cobblestone", 5]), kindOf, 6), { role: "roof", need: 49, most: { name: "cobblestone", count: 5 } });
  assert.deepEqual(cheapHouseBlocks(medieval, stacks(["sand", 200]), kindOf, 6), { role: "roof", need: 49, most: null }, "sand falls: no full block is carried");
  assert.deepEqual(cheapHouseBlocks(medieval, stacks(["oak_stairs", 200]), kindOf, 6), { role: "roof", need: 49, most: null }, "stairs are no full block");
  // The list stops at `maxListed`: with three stacks of 50 and a cap of 2, 100 cells of 125 are covered at most.
  assert.deepEqual(cheapHouseBlocks(medieval, stacks(["cobblestone", 50], ["dirt", 50], ["glass", 50]), kindOf, 2), { role: "pillar", need: 12, most: { name: "dirt", count: 7 } });
  assert.deepEqual(cheapHouseBlocks(medieval, stacks(["cobblestone", 50], ["dirt", 50], ["glass", 50]), kindOf, 3), { blocks: ["cobblestone", "dirt", "glass"], door: false, styleDoor: "oak_door" });
});

test("cheapHouseBlocks says whether a door the hand opens is carried", () => {
  const kindOf = (name: string) => kinds[name];
  const bill = [{ name: "cobblestone", count: 200 }];
  const withDoor = (door: string) => cheapHouseBlocks(medieval, [...bill, { name: door, count: 1 }], kindOf, 6);
  assert.deepEqual(withDoor("oak_door"), { blocks: ["cobblestone"], door: true, styleDoor: "oak_door" });
  assert.deepEqual(withDoor("copper_door"), { blocks: ["cobblestone"], door: true, styleDoor: "oak_door" }, "any door a hand opens counts, not only the style's");
  assert.deepEqual(withDoor("iron_door"), { blocks: ["cobblestone"], door: false, styleDoor: "oak_door" }, "no hand opens an iron door");
});

test("a plain role the template shapes stays temporary until it is improved", () => {
  assert.deepEqual(temporaryRoles({ window: "air" }, rustic, ["roof", "wall"]), ["roof", "window"], "roof has stairs; wall has no shape");
  assert.deepEqual(temporaryRoles({ window: "air" }, rustic, ["pillar", "trim"]), ["pillar", "trim", "window"], "logs lie along an axis");
  assert.deepEqual(temporaryRoles({}, rustic, ["foundation", "floor", "wall"]), []);
  const house = { door: { x: 0, y: 64, z: 0 }, facing: "north" as const, materials: { window: "air" }, plainRoles: ["roof", "wall"] as const };
  const roof = improvement(rustic, house, ["roof"]);
  assert.deepEqual(roof.plainRoles, [], "the improved roof is out, the wall has no shape to be temporary in");
  assert.deepEqual(roof.bill, [{ item: "oak_stairs", count: 42 }, { item: "oak_slab", count: 7 }]);
  assert.deepEqual(roof.rest, { window: "air" });
  const frame = improvement(rustic, { ...house, plainRoles: ["roof", "pillar"] }, ["roof"]);
  assert.deepEqual(frame.plainRoles, ["pillar"], "a role left plain that the template shapes stays");
});
