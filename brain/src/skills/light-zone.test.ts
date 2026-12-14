// Tests of the light_zone skill (plan 2026-12-11-l6-light-at-home Task 4, spec D4): the refusals, the zones' calls, the re-read, a resume.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import type { HouseSize } from "../building/house.ts";
import { planHouse, styleOrDefault } from "../building/plan.ts";
import type { HomeRecord } from "../mind.ts";
import type { BlockKind, CarriedStack, Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { houseBox } from "./build-house.ts";
import { lightSpacing, roomBox, roomCells } from "./light-plan.ts";
import { readZone } from "./light-zone.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position) => `${x},${y},${z}`;
const DOOR = at(0, 64, 0);

/** A medieval house facing north, door at (0, 64, 0): the small one's room is x -1..1, z 1..3 (floor y 63), the medium one's 5 x 3. */
function homeOf(size: HouseSize, dimension = "overworld"): HomeRecord {
  const style = styleOrDefault("medieval");
  const { min, max } = houseBox(planHouse(style, size, { door: DOOR, facing: "north" }).batches.flat());
  return { name: "your home", door: DOOR, facing: "north", dimension, min, max, house: { size, style: style.id, door: DOOR, facing: "north", materials: {} } };
}
const SMALL = homeOf("small");
const MEDIUM = homeOf("medium");

const own = (regionId: number, min: Position, max: Position, label = "farm plot", owner = "Xena"): ProtectedArea => ({ regionId, label, owner, min, max });
const carry = (name: string, count: number): CarriedStack => ({ name, count });

interface Rig {
  readonly runtime: FakeRuntime;
  readonly stale: { count: number };
  run(step: Record<string, unknown>, extra?: { signal?: AbortSignal }): Promise<SkillResult>;
}

/** A bot at `position` carrying `inventory`, with `home` as its home; a build places each block into the fake world and takes it from the inventory, as the game does. */
function rig(inventory: CarriedStack[], options: { position?: Position; home?: HomeRecord | null; lightBlock?: string; kinds?: Record<string, Partial<BlockKind>> } = {}): Rig {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: options.position ?? at(0, 64, -5), inventory };
  runtime.succeedEffects.build_structure = (input) => {
    for (const block of input.blocks as { x: number; y: number; z: number; block_name: string }[]) {
      runtime.world.set(keyOf(block), block.block_name);
      runtime.addItem(block.block_name, -1);
    }
  };
  // Invented blocks the fake has no data for (a boundary of the light given): the box read and the lookup both answer them.
  if (options.kinds !== undefined) runtime.blockKindOverrides = options.kinds;
  const stale = { count: 0 };
  const home = options.home === undefined ? SMALL : options.home;
  return {
    runtime, stale,
    run: (step, extra = {}) => runStep(stepSchema.parse({ skill: "light_zone", ...step }), contextFor(runtime, {
      self: "Xena", home: () => home, lightBlock: options.lightBlock ?? "torch", homeLightStale: () => { stale.count += 1; }, ...(extra.signal !== undefined && { signal: extra.signal }),
    })),
  };
}

const detailOf = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
const builds = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => call.input as { blocks: { x: number; y: number; z: number; block_name: string }[]; remove_wrong_blocks: boolean });
const cellsOf = (runtime: FakeRuntime) => builds(runtime).flatMap((call) => call.blocks.map(({ x, y, z }) => at(x, y, z)));
const lightOf = (result: SkillResult) => (result as { light?: { zone: string; block: string; placed: Position[]; left: number } }).light;

test("refusals before any read: no home, a home in another dimension, a door 49 blocks away (48 is accepted), a block not carried or too weak", async () => {
  const none = rig([carry("torch", 5)], { home: null });
  assert.deepEqual(await none.run({ zone: "interior" }), { status: "failed", detail: "you have no home: build one or set_home first" });
  const nether = rig([carry("torch", 5)], { home: homeOf("small", "the_nether") });
  assert.deepEqual(await nether.run({ zone: "interior" }), { status: "failed", detail: "your home is in another dimension (door 0 64 0): go there first" });
  const far = rig([carry("torch", 5)], { position: at(0, 64, -49) });
  assert.deepEqual(await far.run({ zone: "interior" }), { status: "failed", detail: "your home is 49 blocks away (door 0 64 0): go there first" });
  assert.deepEqual(builds(far.runtime), []);
  const edge = rig([carry("torch", 5)], { position: at(0, 64, -48) });
  assert.equal((await edge.run({ zone: "interior" })).status, "done", "48 blocks away is in range");
  assert.deepEqual(await rig([carry("cobblestone", 5)]).run({ zone: "interior" }), { status: "failed", detail: "you carry no torch" });
  assert.deepEqual(await rig([carry("torch", 5)]).run({ zone: "interior", block: "redstone_torch" }), { status: "failed", detail: "you carry no redstone_torch" });
  const solid = rig([carry("glowstone", 5)]);
  assert.deepEqual(await solid.run({ zone: "interior", block: "glowstone" }), { status: "failed", detail: "glowstone is a solid block: it would block the way" });
  assert.deepEqual(await rig([carry("cobblestone", 5)]).run({ zone: "interior", block: "cobblestone" }), { status: "failed", detail: "cobblestone gives light 0: too little to light a zone" });
  for (const refused of [solid, none, far]) assert.equal(refused.stale.count, 0, "nothing was placed: the home's light read stays");
});

test("a named block gives light 3 or more: light 2 is refused, light 3 accepted with a spacing of 1; the persona block is judged the same", async () => {
  const kinds = { dim_lamp: { emitLight: 2, solid: false, fullCube: false }, bright_lamp: { emitLight: 3, solid: false, fullCube: false } };
  assert.deepEqual(await rig([carry("dim_lamp", 5)], { kinds }).run({ zone: "interior", block: "dim_lamp" }), { status: "failed", detail: "dim_lamp gives light 2: too little to light a zone" });
  assert.deepEqual(await rig([carry("dim_lamp", 5)], { kinds, lightBlock: "dim_lamp" }).run({ zone: "interior" }), { status: "failed", detail: "dim_lamp gives light 2: too little to light a zone" });
  const bright = rig([carry("bright_lamp", 20)], { kinds });
  assert.equal((await bright.run({ zone: "interior", block: "bright_lamp" })).status, "done");
  // Spacing 1: a point at every cell, a light of 3 covers itself and the cells beside it; the room of 3 x 3 needs more than one lamp.
  assert.ok(cellsOf(bright.runtime).length > 1);
});

test("with no name the persona's block is placed, never another light block carried: a solid light block beside the torches stays in the inventory", async () => {
  const kinds = { stove: { emitLight: 15, solid: true, fullCube: true } };
  const run = rig([carry("stove", 3), carry("torch", 5)], { kinds });
  const result = await run.run({ zone: "interior" });
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(builds(run.runtime)[0]!.blocks.map((block) => block.block_name), ["torch"]);
});

test("interior of a small house: one build_structure call with one torch in the room, remove_wrong_blocks false, the re-read shows it", async () => {
  const run = rig([carry("torch", 5)]);
  const result = await run.run({ zone: "interior" });
  assert.deepEqual(result, { status: "done", detail: "lit your home's inside: placed 1 torch", light: { zone: "interior", block: "torch", placed: [at(-1, 64, 1)], left: 0 } });
  assert.deepEqual(builds(run.runtime), [{ blocks: [{ x: -1, y: 64, z: 1, block_name: "torch" }], remove_wrong_blocks: false }]);
  assert.ok(roomCells(SMALL).some((cell) => keyOf(cell) === "-1,64,1"));
  assert.equal(run.stale.count, 1, "the home's light read is marked stale");
});

test("area of a plain home: every cell of the call lies in the ring of 8, none in the home's footprint columns, and the torches are 6 apart", async () => {
  const run = rig([carry("torch", 40)]);
  const result = await run.run({ zone: "area" });
  assert.equal(result.status, "done", detailOf(result));
  const cells = cellsOf(run.runtime);
  assert.ok(cells.length > 1);
  for (const cell of cells) {
    assert.ok(cell.x >= SMALL.min.x - 8 && cell.x <= SMALL.max.x + 8 && cell.z >= SMALL.min.z - 8 && cell.z <= SMALL.max.z + 8, `${keyOf(cell)} in the ring`);
    assert.ok(!(cell.x >= SMALL.min.x && cell.x <= SMALL.max.x && cell.z >= SMALL.min.z && cell.z <= SMALL.max.z), `${keyOf(cell)} outside the footprint`);
    assert.equal(cell.y, 64);
  }
  const corner = cells.find((cell) => cell.x === SMALL.min.x - 8 && cell.z === SMALL.min.z - 8);
  assert.ok(corner !== undefined, "the grid starts at the zone's min corner");
  assert.ok(cells.some((cell) => cell.x === corner.x && cell.z === corner.z + 12), "the next uncovered point is 12 along: a torch covers its neighbours 6 away");
  assert.equal(lightOf(result)!.left, 0);
});

test("one spacing for both zones, from the light of the block placed: the medium room (5 x 3) takes one torch of either block, the area a grid of 6 for a torch and of 3 for a redstone torch; the persona's block gives the same grid as a named one", async () => {
  const room = roomBox(MEDIUM);
  // A redstone torch (7) covers a point 3 away (3 + 3 <= 6), so the room's second grid point (3 along) needs none.
  for (const block of ["redstone_torch", "torch"]) {
    const run = rig([carry(block, 6)], { home: MEDIUM });
    assert.equal((await run.run({ zone: "interior", block })).status, "done");
    assert.deepEqual(cellsOf(run.runtime), [at(room.min.x, 64, room.min.z)], block);
  }
  const grid = async (step: Record<string, unknown>, lightBlock?: string) => {
    const area = rig([carry("redstone_torch", 90)], { ...(lightBlock !== undefined && { lightBlock }) });
    await area.run({ zone: "area", ...step });
    return cellsOf(area.runtime);
  };
  const named = await grid({ block: "redstone_torch" });
  const first = named.find((cell) => cell.x === SMALL.min.x - 8 && cell.z === SMALL.min.z - 8)!;
  assert.ok(named.some((cell) => cell.x === first.x && cell.z === first.z + 6), "the point 3 along is covered by the first torch, the one 6 along is not");
  assert.ok(!named.some((cell) => cell.x === first.x && cell.z === first.z + 3));
  assert.deepEqual(await grid({}, "redstone_torch"), named, "the persona's block");
});

test("already covered: done with no call; a room all furnished says how many spots have no place to stand a torch, no spacing", async () => {
  const lit = rig([carry("torch", 5)]);
  lit.runtime.world.set("0,64,2", "torch");
  assert.deepEqual(await lit.run({ zone: "interior" }), { status: "done", detail: "your home's inside already has light", light: { zone: "interior", block: "torch", placed: [], left: 0 } });
  assert.deepEqual(builds(lit.runtime), []);
  assert.equal(lit.stale.count, 0, "nothing was placed");
  const furnished = rig([carry("torch", 5)]);
  for (const cell of roomCells(SMALL)) furnished.runtime.world.set(keyOf(cell), "chest");
  const result = await furnished.run({ zone: "interior" });
  assert.equal(detailOf(result), "your home's inside already has light; 1 spots with no place to stand a torch");
  assert.deepEqual(builds(furnished.runtime), []);
});

test("fewer torches than uncovered spots: the nearest to the bot are sent, the text counts the rest and says none is left", async () => {
  const position = at(-14, 64, -12);
  const probe = rig([carry("torch", 40)], { position });
  const plan = await readZone(probe.runtime, SMALL, "area", "Xena", { name: "torch", emitLight: 14 }, lightSpacing(14));
  const distance = (cell: Position) => (cell.x - position.x) ** 2 + (cell.z - position.z) ** 2;
  const nearest = [...plan.uncovered].sort((a, b) => distance(a) - distance(b) || a.x - b.x || a.z - b.z);
  assert.ok(nearest.length >= 5, "the plain area needs 5 or more torches");
  assert.ok(distance(nearest[1]!) < distance(nearest[2]!), "no tie at the 2nd and 3rd: the choice is the nearest, not an order of the list");
  const run = rig([carry("torch", 2)], { position });
  const result = await run.run({ zone: "area" });
  assert.deepEqual(cellsOf(run.runtime).map(keyOf).sort(), nearest.slice(0, 2).map(keyOf).sort());
  assert.equal(detailOf(result), `lit your home's area: placed 2 torch; ${nearest.length - 2} spots still without light (no torch left)`);
  assert.equal(lightOf(result)!.left, nearest.length - 2);
});

test("the cell the bot stands on is left out of the call and counted left; a second call with the bot moved places it, then nothing is left (a resume from the world)", async () => {
  const spot = at(SMALL.min.x - 8, 64, SMALL.min.z - 8);
  const run = rig([carry("torch", 40)], { position: spot });
  const first = await run.run({ zone: "area" });
  assert.equal(first.status, "done");
  assert.ok(!cellsOf(run.runtime).some((cell) => keyOf(cell) === keyOf(spot)), "the feet cell is not sent");
  assert.ok(lightOf(first)!.left >= 1, "and it is counted left");
  assert.match(detailOf(first), /spots still without light/u);
  run.runtime.snapshot = { ...run.runtime.snapshot, position: at(0, 64, -5) };
  const second = await run.run({ zone: "area" });
  assert.equal(second.status, "done");
  assert.ok(lightOf(second)!.placed.some((cell) => keyOf(cell) === keyOf(spot)), "the second call places it");
  assert.equal(detailOf(await run.run({ zone: "area" })), "your home's area already has light");
  // The head cell too: standing one block down puts the head where the spot is.
  const head = rig([carry("torch", 40)], { position: at(spot.x, 63, spot.z) });
  await head.run({ zone: "area" });
  assert.ok(!cellsOf(head.runtime).some((cell) => keyOf(cell) === keyOf(spot)), "the head cell is not sent");
});

test("only feet-cell spots left: failed with the way out, nothing sent", async () => {
  const run = rig([carry("torch", 5)], { position: at(-1, 64, 1) });
  const result = await run.run({ zone: "interior" });
  assert.deepEqual(result, { status: "failed", detail: "the only spot left to light is where you stand: step aside and send light_zone again", light: { zone: "interior", block: "torch", placed: [], left: 1 } });
  assert.deepEqual(builds(run.runtime), []);
  // Next action from this end state: step aside and send it again.
  run.runtime.snapshot = { ...run.runtime.snapshot, position: at(0, 64, -5) };
  assert.deepEqual(await run.run({ zone: "interior" }), { status: "done", detail: "lit your home's inside: placed 1 torch", light: { zone: "interior", block: "torch", placed: [at(-1, 64, 1)], left: 0 } });
});

test("40 chosen cells are re-read as 32 and 8, all credited; a cell answering unloaded is neither placed nor left", async () => {
  const run = rig([carry("redstone_torch", 40)]);
  // More than 41 torches are needed: the plain area plus an own farm beside it, the redstone torch's grid of 3.
  run.runtime.areas = [own(1, at(13, 62, -10), at(23, 64, 14))];
  const uncovered = (await readZone(run.runtime, SMALL, "area", "Xena", { name: "redstone_torch", emitLight: 7 }, lightSpacing(7))).uncovered;
  assert.ok(uncovered.length > 41, `a zone of more than 41 torches (${uncovered.length})`);
  const position = run.runtime.snapshot.position;
  const nearest = [...uncovered].sort((a, b) => (a.x - position.x) ** 2 + (a.z - position.z) ** 2 - (b.x - position.x) ** 2 - (b.z - position.z) ** 2 || a.x - b.x || a.z - b.z);
  run.runtime.unloadedCells.add(keyOf(nearest[0]!));
  const result = await run.run({ zone: "area", block: "redstone_torch" });
  assert.deepEqual(run.runtime.cellsRead.map((read) => read.length), [32, 8], "two reads");
  assert.equal(lightOf(result)!.placed.length, 39, "31 + 8 credited, the unloaded cell not");
  assert.equal(lightOf(result)!.left, uncovered.length - 40, "and not counted left");
});

test("an aborted signal during the call: stopped, with the cells the re-read finds placed", async () => {
  const run = rig([carry("torch", 40)]);
  const controller = new AbortController();
  const place = run.runtime.succeedEffects.build_structure!;
  run.runtime.succeedEffects.build_structure = (input) => {
    // A new order arrives (or the death watch fires) when two cells are placed: the rest stays empty.
    place({ ...input, blocks: (input.blocks as unknown[]).slice(0, 2) });
    controller.abort();
  };
  const result = await run.run({ zone: "area" }, { signal: controller.signal });
  assert.equal(result.status, "stopped");
  assert.equal(lightOf(result)!.placed.length, 2);
  assert.ok(lightOf(result)!.left >= 1);
  assert.equal(run.stale.count, 1, "a stopped step that placed some marks the light read stale");
  // Next action from this end state: the same step again, with a fresh signal, places the rest from the world.
  run.runtime.succeedEffects.build_structure = place;
  assert.equal((await run.run({ zone: "area" })).status, "done");
  assert.equal(detailOf(await run.run({ zone: "area" })), "your home's area already has light");
});

test("a partial build that placed 1 of 2 carried torches does not say none is left; the bot still carries one (review F1)", async () => {
  const some = rig([carry("torch", 2)]);
  const place = some.runtime.succeedEffects.build_structure!;
  // The build places the first of the two cells it is sent (the skill reads the world, not the status).
  some.runtime.succeedEffects.build_structure = (input) => place({ ...input, blocks: (input.blocks as unknown[]).slice(0, 1) });
  const result = await some.run({ zone: "area" });
  assert.equal(result.status, "done");
  assert.doesNotMatch(detailOf(result), /no torch left/u);
  assert.match(detailOf(result), /spots still without light/u);
  // The boundary on the other side: every carried torch placed and spots remain.
  const all = rig([carry("torch", 2)]);
  assert.match(detailOf(await all.run({ zone: "area" })), /spots still without light \(no torch left\)$/u);
});

test("a build that stops early with some torches placed is done with the rest left; one that placed none is failed with the runtime's words", async () => {
  const some = rig([carry("torch", 40)]);
  const place = some.runtime.succeedEffects.build_structure!;
  some.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 2 cells could not be placed", effect: () => place({ blocks: [{ x: -12, y: 64, z: -10, block_name: "torch" }] }) };
  const partial = await some.run({ zone: "area" });
  assert.equal(partial.status, "done");
  assert.equal(lightOf(partial)!.placed.length, 1);
  const none = rig([carry("torch", 5)]);
  none.runtime.failNext.build_structure = { error: "[PLACE_REFUSED] no support" };
  const failed = await none.run({ zone: "interior" });
  assert.equal(failed.status, "failed");
  assert.match(detailOf(failed), /\[PLACE_REFUSED\] no support/u);
  assert.deepEqual(lightOf(failed), { zone: "interior", block: "torch", placed: [], left: 1 });
  assert.equal(none.stale.count, 0);
});
