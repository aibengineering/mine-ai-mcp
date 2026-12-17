// Tests of the build and improve_house skills: bills, batches, unfinished houses, refused cells and sites.
import assert from "node:assert/strict";
import test from "node:test";
import { describeStep, stepSchema } from "../actions.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { buildStepIn } from "../carried-now-note.ts";
import { runStep, type SkillContext, type UnfinishedHouse } from "../skills.ts";
import { STRUCTURAL_ROLES } from "../building/blueprint.ts";
import { houseBox } from "../building/house-site.ts";
import { planTemplate } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { KnownContainer, ProtectedArea } from "../runtime-client.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE as SMALL_MEDIEVAL, testPersona } from "../testing.ts";
import { contextFor, GLASS_RECIPES, MEDIEVAL_SMALL_RECORD, SIGNED_TEMPLATES, STEVE_IN_OVERWORLD, builds, refusedBuild } from "./skill-fixtures.test.ts";

/** A small medieval house at door 0 64 2 facing north, temporary in wall and roof, as `build` remembers it. */
const TEMPORARY_HOUSE: KnownPlace = {
  name: "the small medieval house you built",
  detail: "door 0 64 2 facing north; stand on its roof at 0 70 0",
  own: true,
  house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt", roof: "dirt" } },
};

const OAK_ROOF = { roof: { stairs: "oak_stairs", slab: "oak_slab" } };
const OAK_BILL = [...SMALL_MEDIEVAL.filter((stack) => !["spruce_stairs", "spruce_slab"].includes(stack.name)), { name: "oak_stairs", count: 42 }, { name: "oak_slab", count: 7 }];

test("a roof of another wood is built with its stairs and can then be improved", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: OAK_BILL };
  const places: KnownPlace[] = [];
  const context = contextFor(runtime, { style: "medieval", ownHouse: () => places.at(-1) ?? null, remember: (next) => places.push(next) });
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials: { roof: "oak_planks" }, own: true }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  const blocks = builds(runtime).flatMap((call) => call.blocks);
  assert.ok(blocks.some((cell) => cell.block_name === "oak_stairs" && cell.facing !== undefined));
  assert.ok(blocks.some((cell) => cell.block_name === "oak_slab"));
  assert.ok(blocks.every((cell) => !cell.block_name.startsWith("spruce_")));
  assert.deepEqual(places.at(-1)?.house?.materials, { roof: "oak_planks" });
  assert.deepEqual(places.at(-1)?.house?.shapes, OAK_ROOF);
  runtime.submitted.length = 0;
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const improved = await runStep({ skill: "improve_house", roles: ["roof"] }, context);
  assert.equal(improved.status, "done", JSON.stringify(improved));
  assert.ok(builds(runtime).some((call) => call.blocks.some((cell) => cell.block_name === "spruce_stairs")));
  assert.deepEqual(places.at(-1)?.house?.materials, {});
});

test("an interrupted house goes on from the first part of its stage and keeps its saved materials and shapes despite a conflicting resume choice", async () => {
  for (const row of [
    { materials: {}, inventory: SMALL_MEDIEVAL, shapes: undefined, next: undefined, block: "spruce_stairs" },
    { materials: { roof: "oak_planks" }, inventory: OAK_BILL, shapes: OAK_ROOF, next: { roof: "dirt" }, block: "oak_stairs" },
    { materials: { roof: "dirt" }, inventory: [...SMALL_MEDIEVAL, { name: "dirt", count: 300 }], shapes: undefined, next: { roof: "cobblestone" }, block: "dirt" },
  ]) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: row.inventory };
    const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
    const submit = runtime.submit.bind(runtime);
    runtime.submit = async (tool, input, ...rest) => {
      if (tool === "build_structure" && builds(runtime).length === 2) runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
      return submit(tool, input, ...rest);
    };
    const context = contextFor(runtime, { style: "medieval", building });
    const first = await runStep({ skill: "build", structure: "house", size: "small", materials: row.materials }, context);
    assert.match(first.status === "failed" ? first.detail : "", /stopped at part 3\/\d+/u);
    assert.deepEqual(building.unfinished?.materials, row.materials);
    assert.deepEqual(building.unfinished?.shapes, row.shapes);
    const sentBefore = builds(runtime).map((call) => call.blocks);
    runtime.submitted.length = 0;
    runtime.submit = submit;
    const second = await runStep({ skill: "build", structure: "house", size: "small", materials: row.next }, context);
    assert.equal(second.status, "done", JSON.stringify(second));
    assert.ok(sentBefore.some((part) => JSON.stringify(part) === JSON.stringify(builds(runtime)[0]!.blocks)), "the resume goes on from the first part of its stage, a part sent before");
    const blocks = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
    assert.ok(blocks.includes(row.block));
    if (row.next !== undefined) assert.ok(!blocks.includes("spruce_stairs"));
    assert.equal(building.unfinished, null);
  }
});

test("a pre-a3 unfinished house resumes with full blocks", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_planks", count: 49 }] };
  const building = { unfinished: { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 2, prepared: true, materials: { roof: "oak_planks" } } };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const blocks = builds(runtime).flatMap((call) => call.blocks);
  assert.ok(blocks.some((cell) => cell.block_name === "oak_planks" && cell.y > 67));
  assert.ok(blocks.every((cell) => !["oak_stairs", "oak_slab", "spruce_stairs", "spruce_slab"].includes(cell.block_name)));
});

test("a build names the substitute items a stage still misses, as the fetch step, before touching its blocks", async () => {
  // The roof of another wood asks its own stairs and slabs (the shipped template's are spruce): named at the stage that holds them.
  const inventory = [...SMALL_MEDIEVAL.filter((stack) => !["spruce_stairs", "spruce_slab"].includes(stack.name)), { name: "oak_planks", count: 49 }];
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory };
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials: { roof: "oak_planks" } }, contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /the walls \(stage 2\) needs 14 oak_stairs: fetch exactly the missing items with get_items, then \{"skill":"build"/u);
  assert.ok(builds(runtime).length > 0 && builds(runtime).length < 4, "only the first stage's parts were sent");
});

test("a house is built behind the bot in batches facing the requester, the door hung last", async () => {
  const places: KnownPlace[] = [];
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: SMALL_MEDIEVAL,
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { requester: "steve", style: "unknown-style", templates: SIGNED_TEMPLATES, remember: (place) => places.push(place) }));
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /^built a small medieval house, door at -2 64 0 facing east; no claim sign yet:/u);
  // The gable ridge runs across the door's axis, two blocks behind it; its centre is straight behind the door.
  assert.deepEqual(places, [{ name: "the small medieval house you built for steve", detail: "door -2 64 0 facing east; stand on its roof at -4 70 0", house: { size: "small", style: "medieval", door: { x: -2, y: 64, z: 0 }, facing: "east", materials: {}, owner: "steve", dimension: "minecraft:overworld" } }]);
  const calls = builds(runtime);
  assert.ok(calls.length > 2);
  assert.ok(calls.every((call) => call.remove_wrong_blocks && call.blocks.length <= 256));
  // Hung from the doorstep, facing into the house, so it swings along the doorway.
  assert.deepEqual(calls.at(-1)!.blocks.at(-1), { x: -2, y: 64, z: 0, block_name: "oak_door", facing: "west" });
  assert.deepEqual(calls.at(-1)!.blocks.at(0), { x: -2, y: 63, z: 0, block_name: "cobblestone" }, "with the block it stands on");
  assert.ok(calls.slice(0, -1).flatMap((call) => call.blocks).every((cell) => cell.x <= -1), "the house stands behind the bot, away from Steve");
});

test("a batch that does not finish stops the build and says where", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  runtime.failures.build_structure = "3 cells left: nothing_to_place_against";
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /^a small medieval house stopped at part 1\/\d+: 3 cells left: nothing_to_place_against$/);
  assert.equal(builds(runtime).length, 1);
});

test("building again resumes an unfinished house at the same site and part, without asking for the whole bill", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const context = contextFor(runtime, { style: "medieval", building });
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(first.status === "failed" ? first.detail : "", /stopped at part 1\/\d+: .*; \{"skill":"build","template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+,"own":true\} resumes it$/u);
  // Back near the site (get_items walks back to where it started), it resumes there.
  // The stage it stopped in is billed again (nothing of it stands in the fake world): the blocks are carried.
  runtime.snapshot = { ...runtime.snapshot, position: { x: 3.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(second.status, "done");
  const calls = builds(runtime);
  assert.deepEqual(calls[1]!.blocks, calls[0]!.blocks, "the refused part is built again where it was");
  assert.equal(building.unfinished, null);
});

test("one refused cell keeps the unfinished house and records the cell (run 13 review R1: a transient refusal forgot the house)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "route timed out" }]);
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }));
  const detail = first.status === "failed" ? first.detail : "";
  assert.match(detail, /"template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+,"own":true\} resumes it$/u);
  assert.doesNotMatch(detail, /build somewhere else/u);
  assert.ok(building.unfinished !== null, "the house is kept");
  assert.deepEqual(building.unfinished.refused, [{ x: 1, y: 64, z: 1 }], "with the cell that was refused");
  // Resumed, the cell is built this time: the house is done (the stage it stopped in is billed again: its blocks are carried).
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }))).status, "done");
  assert.equal(building.unfinished, null);
});

test("a cell refused again on the resume gives the house up (live 2026-10-14: Oskar, four times)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const refusal = refusedBuild([{ x: 1, y: 64, z: 1, detail: "crafting_table there could not be cleared: movement policy prohibits breaking this block" }]);
  runtime.failNext.build_structure = refusal;
  const context = contextFor(runtime, { style: "medieval", building });
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.ok(building.unfinished !== null);
  runtime.failNext.build_structure = refusal;
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  const detail = second.status === "failed" ? second.detail : "";
  assert.doesNotMatch(detail, /\} resumes it$/u);
  assert.match(detail, /would be refused at the same cell: build somewhere else/u);
  assert.equal(building.unfinished, null, "the site is given up, so the next build picks another");
});

test("a different cell refused on the resume keeps the house, and remembers only the latest refusals", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "no route" }]);
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  runtime.failNext.build_structure = refusedBuild([{ x: 2, y: 64, z: 1, detail: "no route" }]);
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.deepEqual(building.unfinished?.refused, [{ x: 2, y: 64, z: 1 }]);
});

test("an entity standing in the cell does not give the house up", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  runtime.failNext.build_structure = {
    error: "[BUILD_INCOMPLETE] 1 cell still wrong: 1 were refused (1,64,1: cow stands in the cell).",
    result: refusedBuild([{ x: 1, y: 64, z: 1, detail: "cow stands in the cell", cause: "entity" }]).result,
  };
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(first.status === "failed" ? first.detail : "", /"template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+,"own":true\} resumes it$/u);
  assert.ok(building.unfinished !== null);
  // The bot itself in the cell is not a refusal at all.
  runtime.failNext.build_structure = {
    error: "[BUILD_INCOMPLETE] 1 cell still wrong: 1 are where the bot stands (1,64,1).",
    result: { status: "failed", error: "x", structure: { placed: 0, dug: 0, wrong: 1, left: [{ reason: "bot_stands_in_it", count: 1, named: [{ x: 1, y: 64, z: 1 }] }], missing: [] } },
  };
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.ok(building.unfinished !== null);
});

test("the same entity in the cell twice keeps the house; the same policy refusal twice gives it up (run 14 review SF1)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  const cow = refusedBuild([{ x: 1, y: 64, z: 1, detail: "cow stands in the cell", cause: "entity" }]);
  // The first step's own house is named in its step (no record yet when it started); the resumed one reads its record.
  for (const step of [/"template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+,"own":true\} resumes it$/u, /"template":"medieval-small","x":-?\d+,"y":64,"z":-?\d+\} resumes it$/u]) {
    runtime.failNext.build_structure = cow;
    const detail = await runStep({ skill: "build", structure: "house", size: "small" }, context).then((result) => (result.status === "failed" ? result.detail : ""));
    assert.match(detail, step);
    assert.ok(building.unfinished !== null, "kept after the entity refusal");
  }
  for (const cause of ["route", "placement"]) {
    runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "x", cause }]);
    await runStep({ skill: "build", structure: "house", size: "small" }, context);
    runtime.failNext.build_structure = refusedBuild([{ x: 1, y: 64, z: 1, detail: "x", cause }]);
    await runStep({ skill: "build", structure: "house", size: "small" }, context);
    assert.ok(building.unfinished !== null, `${cause} twice keeps the house`);
  }
  const policy = refusedBuild([{ x: 1, y: 64, z: 1, detail: "movement policy prohibits breaking this block", cause: "policy" }]);
  runtime.failNext.build_structure = policy;
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  runtime.failNext.build_structure = policy;
  const last = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(last.status === "failed" ? last.detail : "", /build somewhere else/u);
  assert.equal(building.unfinished, null);
});

test("a stop that is not a refusal keeps the earlier refused cells: refusal A, a tool failure, refusal A again is a repeat (run 14 review SF6)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  const policy = refusedBuild([{ x: 1, y: 64, z: 1, detail: "movement policy prohibits breaking this block", cause: "policy" }]);
  runtime.failNext.build_structure = policy;
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.deepEqual(building.unfinished?.refused, [{ x: 1, y: 64, z: 1 }], "the tool failure did not forget the refusal");
  runtime.failNext.build_structure = policy;
  const third = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(third.status === "failed" ? third.detail : "", /build somewhere else/u);
  assert.equal(building.unfinished, null);
});

test("asked to build far from an unfinished house, she starts a new one where she stands", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const context = contextFor(runtime, { style: "medieval", building });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "failed");
  runtime.snapshot = { ...runtime.snapshot, position: { x: 20.5, y: 64, z: 0.5 } };
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(second.status === "done" ? second.detail : "", /door at 2[0-9] 64/u);
});

test("a build the runtime stopped reports the audit it returned: what was left and why", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  runtime.failures.build_structure = "[BUILD_STOPPED] The build stopped: no progress in two passes.";
  runtime.failureResults.build_structure = {
    status: "failed",
    error: "[BUILD_STOPPED] The build stopped: no progress in two passes.",
    structure: {
      placed: 7, dug: 2, wrong: 5, missing: [{ block: "cobblestone", count: 1 }],
      left: [{ reason: "not_reached", count: 4, named: [] }, { reason: "refused", count: 1, named: [] }],
    },
  };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "failed");
  assert.match(
    result.detail ?? "",
    /stopped at part 1\/\d+: \[BUILD_STOPPED\] The build stopped: no progress in two passes\. \(placed 7, dug 2; left 4 not_reached, 1 refused; short of 1 cobblestone\)$/u,
  );
});

test("a house protects its box before the first block, one ring wider and one layer deeper, and only once when built again", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const areas: ProtectedArea[] = [];
  const context = contextFor(runtime, { style: "medieval", areas });
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, context)).status, "done");
  assert.equal(runtime.submitted[0]?.tool, "protect_region", "protected before any block is touched");
  const cellsBuilt = builds(runtime).flatMap((call) => call.blocks);
  const box = runtime.areas[0]!;
  assert.deepEqual(box.min, {
    x: Math.min(...cellsBuilt.map((cell) => cell.x)) - 1,
    y: Math.min(...cellsBuilt.map((cell) => cell.y)) - 1,
    z: Math.min(...cellsBuilt.map((cell) => cell.z)) - 1,
  });
  assert.deepEqual(box.max, {
    x: Math.max(...cellsBuilt.map((cell) => cell.x)) + 1,
    y: Math.max(...cellsBuilt.map((cell) => cell.y)),
    z: Math.max(...cellsBuilt.map((cell) => cell.z)) + 1,
  });
  assert.equal(box.label, "small medieval house");
  assert.deepEqual(areas, [box]);

  // The same site again (a resume, or a rebuild after a restart): the same box, nothing new stored.
  await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(runtime.areas.length, 1);
  assert.equal(areas.length, 1);
});

test("houseBox spans the cells plus a ring around them and the layer below, not above", () => {
  assert.deepEqual(houseBox([{ x: 0, y: 64, z: 0 }, { x: 4, y: 70, z: 2 }]), { min: { x: -1, y: 63, z: -1 }, max: { x: 5, y: 70, z: 3 } });
});

test("a house levels its site first, keeps what earlier parts built, and checks every part again at the end", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: [...SMALL_MEDIEVAL, { name: "wooden_shovel", count: 1 }, { name: "dirt", count: 8 }],
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  // A bump of grass on the site, and a hole where the house lays its own floor.
  runtime.world.set("-4,64,0", "grass_block");
  runtime.world.set("-5,63,1", "air");
  const facts: string[] = [];
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { requester: "steve", style: "medieval", templates: SIGNED_TEMPLATES, progress: (fact) => facts.push(fact) }));
  assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
  // What it starts doing and why, at each phase change, for the character to say.
  assert.equal(facts[0], "leveling the site of a small medieval house: digging what stands above it");
  assert.match(facts[1] ?? "", /^building a small medieval house, part 1\/\d+$/u);
  assert.ok(facts.includes("checking every block of a small medieval house is right"));
  const calls = builds(runtime) as { blocks: { x: number; y: number; z: number; block_name: string }[]; keep?: { x: number; y: number; z: number }[]; keep_region?: number }[];
  // The bump is dug before any block of the house; the hole is left to the floor that goes there.
  assert.deepEqual(calls[0]!.blocks, [{ x: -4, y: 64, z: 0, block_name: "air" }]);
  assert.ok(!calls.flatMap((call) => call.blocks).some((cell) => cell.block_name === "dirt"));
  const house = calls.slice(1);
  const half = house.length / 2;
  assert.equal(house.length % 2, 0);
  const claimCells = [{ x: -1, y: 64, z: 1 }, { x: -1, y: 63, z: 1 }];
  // Every house call names the house's protected region: the runtime keeps the earlier parts by its bounds, so no call lists them.
  const houseRegion = runtime.areas.find((area) => area.owner === "self")!.regionId;
  assert.ok(house.every((call) => call.keep_region === houseRegion), "every house call names the house's region");
  assert.deepEqual(house[0]!.keep, claimCells, "the first part keeps the claim cells");
  assert.deepEqual(house[1]!.keep, claimCells, "the second part keeps the claim cells: the region keeps the first part");
  assert.ok(house.slice(half).every((call) => JSON.stringify(call.keep) === JSON.stringify(claimCells)), "the final check keeps the claim cells");
  assert.deepEqual(house.slice(half).map((call) => call.blocks), house.slice(0, half).map((call) => call.blocks));
});

test("leveling a site gets the best tool it can make for what it digs: stone when it carries cobblestone", async () => {
  const runtime = new FakeRuntime();
  runtime.recipes = { ...GLASS_RECIPES, stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] } };
  runtime.simulateInventory = true;
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    // Three cobblestone to spare beyond the house's own 16.
    inventory: [...SMALL_MEDIEVAL, { name: "cobblestone", count: 3 }, { name: "crafting_table", count: 1 }, { name: "oak_log", count: 4 }],
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  runtime.world.set("-4,64,0", "stone");
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { requester: "steve", style: "medieval" }));
  assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
  const crafted = runtime.submitted.filter((call) => call.tool === "craft_item").flatMap((call) => (call.input.items as { item_name: string }[]).map((item) => item.item_name));
  assert.ok(crafted.includes("stone_pickaxe"), crafted.join(", "));
  const firstBuild = runtime.submitted.findIndex((call) => call.tool === "build_structure");
  const pickaxe = runtime.submitted.findIndex((call) => call.tool === "craft_item" && JSON.stringify(call.input).includes("stone_pickaxe"));
  assert.ok(pickaxe >= 0 && pickaxe < firstBuild, "the tool comes before the first dig");
});

test("a site that could not be leveled is leveled again by the next build, before its first part", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: [...SMALL_MEDIEVAL, { name: "wooden_shovel", count: 1 }],
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  runtime.world.set("-4,64,0", "grass_block");
  const building = { unfinished: null };
  const context = contextFor(runtime, { requester: "steve", style: "medieval", building });
  runtime.failNext.build_structure = { error: "[BUILD_STOPPED] A fight interrupted the build." };
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(first.status, "failed");
  assert.match(first.status === "failed" ? first.detail : "", /^could not prepare the site of a small medieval house: leveling stopped at 1\/1: \[BUILD_STOPPED\]/u);
  assert.deepEqual(building.unfinished, { ...MEDIEVAL_SMALL_RECORD, site: { door: { x: -2, y: 64, z: 0 }, facing: "east" }, part: 0, prepared: false, materials: {}, ...STEVE_IN_OVERWORLD });
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(second.status, "done");
  assert.deepEqual(builds(runtime)[1]!.blocks, [{ x: -4, y: 64, z: 0, block_name: "air" }], "the site is leveled again first");
});

test("a house at given coordinates has its door there and is built from in front of it, wherever she stood", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30.5, y: 64, z: 30.5 }, inventory: SMALL_MEDIEVAL, players: [{ username: "Steve", position: { x: 20, y: 64, z: 10 } }] };
  const building = { unfinished: null };
  const result = await runStep(stepSchema.parse({ skill: "build", x: 20, y: 64, z: 4 }), contextFor(runtime, { requester: "steve", style: "medieval", building }));
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /^built a small medieval house, door at 20 64 4 facing south/u);
  // In front of the door (south of it, toward Steve), clear of the house.
  const { keep_items: kept, ...walk } = runtime.submitted.find((call) => call.tool === "navigate")!.input;
  assert.deepEqual(walk, { x: 20, y: 64, z: 6, range: 1 });
  assert.deepEqual([...(kept as string[])].sort(), SMALL_MEDIEVAL.map((stack) => stack.name).sort(), "the walk keeps the house's bill");
});

// T7 (plan 2026-11-29-build-engine-stages-order-registry-a1): the step chooses its facing.
test("a house with a facing is built facing it", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 30.5, y: 64, z: 30.5 }, inventory: SMALL_MEDIEVAL, players: [{ username: "Steve", position: { x: 40, y: 64, z: 4 } }] };
  const building = { unfinished: null };
  const result = await runStep(stepSchema.parse({ skill: "build", x: 20, y: 64, z: 4, facing: "west" }), contextFor(runtime, { requester: "steve", style: "medieval", building }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /^built a small medieval house, door at 20 64 4 facing west/u, "Steve stands east, the step says west: the step wins");
  // The door faces the opposite way of the site (the door looks out of the house), as the house with the site facing east has it.
  const door = builds(runtime).flatMap((call) => call.blocks).find((cell) => cell.block_name === "oak_door" && cell.y === 64);
  assert.equal(door?.facing, "east", "the door cell faces east");
  const { keep_items: _kept, ...walk } = runtime.submitted.find((call) => call.tool === "navigate")!.input;
  assert.deepEqual(walk, { x: 18, y: 64, z: 4, range: 1 }, "the builder starts west of the door, in front of it");
});

test("the repeat of a house refused for blocks keeps its facing", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [] };
  const result = await runStep(stepSchema.parse({ skill: "build", facing: "west" }), contextFor(runtime, { style: "medieval", building: { unfinished: null } }));
  assert.equal(result.status, "failed");
  const step = stepSchema.parse(JSON.parse(buildStepIn(result.status === "failed" ? result.detail : "") ?? "null"));
  assert.equal(step.skill === "build" ? step.facing : undefined, "west");
});

test("sent to a remote known site that the walk cannot reach, build fails with the site's coordinates, leaves nothing behind, and the next build there is not stuck", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  // The home hint's list step names a known site 250 blocks away (the survey's radius is 256).
  const step = stepSchema.parse({ skill: "build", structure: "house", size: "small", own: true, x: 258, y: 64, z: 5 });
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8.5, y: 64, z: 8.5 }, inventory: SMALL_MEDIEVAL };
  const context = contextFor(runtime, { style: "medieval", building: { unfinished: null } });
  runtime.failNext.navigate = { error: "[NAVIGATION_NO_PATH] no path to 258 64 7" };
  const stranded = await clock.settle(runStep(step, context), 10_000);
  assert.equal(stranded.status, "failed");
  assert.match(stranded.status === "failed" ? stranded.detail : "", /^could not reach the site of a small medieval house at 258 64 5: \[NAVIGATION_NO_PATH\] no path to 258 64 7; \{.*\} tries again$/u);
  assert.deepEqual(runtime.submitted.map((call) => call.tool).filter((tool) => tool === "protect_region" || tool === "build_structure"), [], "no area protected and no block placed before the walk");
  // The next build at the same coordinates starts from the same state: the walk is asked again and the house is built.
  runtime.walkOnNavigate = true;
  const again = await clock.settle(runStep(step, context), 10_000);
  assert.equal(again.status, "done", JSON.stringify(again));
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 2);
  assert.ok(builds(runtime).length > 0);
});

test("a house's blocks carry their states to build_structure: stairs facing and half, beams along their wall", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval" }))).status, "done");
  const blocks = builds(runtime).flatMap((call) => call.blocks) as { block_name: string; facing?: string; half?: string; axis?: string }[];
  assert.ok(blocks.some((cell) => cell.block_name === "spruce_stairs" && cell.facing !== undefined && cell.half === "bottom"));
  assert.ok(blocks.some((cell) => cell.block_name === "spruce_slab" && cell.half === "bottom"));
  assert.ok(blocks.some((cell) => cell.block_name === "oak_log" && (cell.axis === "x" || cell.axis === "z")));
  assert.ok(blocks.some((cell) => cell.block_name === "oak_log" && cell.axis === "y"));
});

test("a new house over a protected area is refused before anything is protected, naming the nearest clear site", async () => {
  // Live 2026-10-03: told only "choose another zone clear of it", she stepped one block at a time, and each refused
  // start left its site protected for good (16 house boxes, most never built).
  const first = new FakeRuntime();
  first.snapshot = { ...first.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(first, { style: "medieval" }));
  const old = { ...first.areas[0]!, regionId: 12, owner: "Ayla" };

  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.areas = [old];
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla" }));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /^the site of a small medieval house \(door at -?\d+ 64 -?\d+\) overlaps protected area #12 'small medieval house' \(yours: leveling would dig it up\); the nearest site clear of them has its door \d+ blocks [a-z-]+ of this one's door, at (-?\d+) 64 (-?\d+): build there with those coordinates/u);
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
  assert.deepEqual(runtime.areas, [old]);

  // Built where it said: clear of the old house.
  runtime.walkOnNavigate = true;
  const [, x, z] = /at (-?\d+) 64 (-?\d+): build there/u.exec(detail)!;
  const there = await runStep({ skill: "build", structure: "house", size: "small", x: Number(x), y: 64, z: Number(z) }, contextFor(runtime, { style: "medieval", self: "Ayla" }));
  assert.equal(there.status, "done", JSON.stringify(there));
});

test("a new house whose site cannot be prepared does not keep its site protected", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  // A protected area beside the site (not over it) that the leveling's own check does not see: Tom's, added once the
  // house is protected, so preparing the site fails the way a worn-out tool would.
  const building = { unfinished: null as UnfinishedHouse | null };
  const context = contextFor(runtime, { style: "medieval", building });
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (outcome.status === "succeeded" && !request.label.startsWith("leveling")) runtime.areas.push({ ...outcome.area, regionId: 99, label: "Tom's garden", owner: "Tom" });
    return outcome;
  };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^could not prepare the site of a small medieval house.*that unfinished house is given up/u);
  assert.deepEqual(runtime.areas.map((area) => area.label), ["Tom's garden"], "the house's own box released");
  // Live 2026-10-07: an unfinished house over another protected area was offered again and again.
  assert.equal(building.unfinished, null);
});

// Plan 2026-11-29-build-engine-stages-order-registry-a3 T19: the wall texts of the build step (build-house.ts :78 and :309).
const WALL_STEP = stepSchema.parse({ skill: "build", structure: "wall", template: "stone-wall", x: 10, y: 64, z: 3, facing: "east" });

test("a wall short of its blocks, with an unfinished house elsewhere, says this would be a new wall here", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  const house: UnfinishedHouse = { kind: "small medieval house", template: "medieval-small", structure: "house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" }, part: 1, prepared: true, materials: {}, owner: "Ayla", dimension: "minecraft:overworld" };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: house };
  const result = await runStep(WALL_STEP, contextFor(runtime, { building, requester: "Steve" }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /; this would be a new wall here: your unfinished small medieval house for Ayla is /u, detail);
  assert.match(detail, /a new wall here leaves it untracked/u, detail);
});

test("a new wall whose site cannot be prepared is given up in a wall's words, and its record is forgotten", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 41 }] };
  // Tom's garden is protected over the wall's site once the wall's own area is: preparing the site then fails as an overlap.
  const protect = runtime.protectRegion.bind(runtime);
  runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    if (outcome.status === "succeeded" && !request.label.startsWith("leveling")) runtime.areas.push({ ...outcome.area, regionId: 99, label: "Tom's garden", owner: "Tom" });
    return outcome;
  };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const result = await runStep(WALL_STEP, contextFor(runtime, { building }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.status === "failed" ? result.detail : "", /^could not prepare the site of a stone wall.*that unfinished wall is given up/u);
  assert.equal(building.unfinished, null);
});

test("a house built with other blocks sends them, checks the shortfall of that bill and remembers the materials", async () => {
  const places: KnownPlace[] = [];
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: [...SMALL_MEDIEVAL.filter((stack) => !["oak_planks", "spruce_stairs", "spruce_slab"].includes(stack.name)), { name: "oak_planks", count: 36 }, { name: "dirt", count: 200 }],
  };
  const materials = { roof: "dirt", window: "air" } as const;
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials }, contextFor(runtime, { style: "medieval", remember: (place) => places.push(place) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const blocks = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
  assert.ok(blocks.includes("dirt") && !blocks.includes("spruce_stairs") && !blocks.includes("spruce_slab") && !blocks.includes("glass_pane"));
  assert.deepEqual(places[0]!.house, { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials, dimension: "minecraft:overworld" });
});

test("a house ordered for yourself is your own house: remembered as own, with no asker to face or name", async () => {
  const places: KnownPlace[] = [];
  const runtime = new FakeRuntime();
  runtime.snapshot = {
    ...runtime.snapshot,
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: SMALL_MEDIEVAL,
    players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }],
  };
  const result = await runStep({ skill: "build", structure: "house", size: "small", own: true }, contextFor(runtime, { requester: "steve", style: "medieval", remember: (place) => places.push(place) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(places[0]!.name, "the small medieval house you built");
  assert.equal(places[0]!.own, true);
  // Nobody to face: the site is chosen as for a goal of her own (door facing north), not toward Steve (east).
  assert.equal(places[0]!.house?.facing, "north");
});

test('{"skill":"build","own":true} parses and is described as for yourself', () => {
  const step = stepSchema.parse({ skill: "build", own: true });
  assert.deepEqual(step, { skill: "build", structure: "house", own: true });
  assert.match(describeStep(step), /^build a small house for yourself$/u);
  assert.doesNotMatch(describeStep(stepSchema.parse({ skill: "build" })), /yourself/u);
});

// Its usage line: actions.test.ts "the build line lists the own family's house ids...".
test("build accepts ignore_claims, a boolean, absent by default", () => {
  assert.equal("ignore_claims" in stepSchema.parse({ skill: "build" }), false);
  assert.equal((stepSchema.parse({ skill: "build", ignore_claims: true }) as { ignore_claims?: boolean }).ignore_claims, true);
  assert.equal(stepSchema.safeParse({ skill: "build", ignore_claims: "yes" }).success, false);
});

test("materials the game refuses are named before anything is protected or sent", async () => {
  const runtime = new FakeRuntime();
  runtime.notBlocks = new Set(["stone_blok"]);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 300 }] };
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials: { wall: "stone_blok", roof: "oak_stairs", door: "dirt" } }, contextFor(runtime, { style: "medieval" }));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /wall: stone_blok is no block id \(this house uses oak_planks\)/u);
  assert.match(detail, /roof: oak_stairs is not a full block \(this house uses spruce_planks\)/u);
  assert.match(detail, /door: dirt is not a door \(this house uses oak_door\)/u);
  assert.equal(runtime.submitted.length, 0);
});

test("improving without a temporary house, or a role that is not temporary, is refused before anything is sent", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const none = await runStep({ skill: "improve_house" }, contextFor(runtime, { style: "medieval", ownHouse: () => null }));
  assert.deepEqual(none, { status: "failed", detail: "you have no temporary house of your own to improve" });
  const trim = await runStep({ skill: "improve_house", roles: ["trim", "wall"] }, contextFor(runtime, { style: "medieval", ownHouse: () => TEMPORARY_HOUSE }));
  assert.deepEqual(trim, { status: "failed", detail: "your house is not temporary in trim: its temporary parts are wall, roof" });
  assert.equal(runtime.submitted.length, 0);
});

test("improving a house not carried the blocks for names only what is missing", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_planks", count: 10 }] };
  const result = await runStep({ skill: "improve_house", roles: ["wall"] }, contextFor(runtime, { style: "medieval", ownHouse: () => TEMPORARY_HOUSE }));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /^missing \d+ oak_planks to improve your small medieval house \(the rest is carried\): fetch exactly the missing items with get_items, then improve again$/u);
  assert.equal(runtime.submitted.length, 0);
});

test("a house whose region the runtime refuses is kept, and its next build names the region protected again (plan 2026-11-29-build-scale T3 next action)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building = { unfinished: null as UnfinishedHouse | null };
  runtime.failNext.build_structure = { error: "[BUILD_KEEP_REGION] There is no protected region #1 of this bot in this dimension; protect the site first or leave keep_region out." };
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }));
  assert.equal(first.status, "failed");
  assert.match(first.status === "failed" ? first.detail : "", /\[BUILD_KEEP_REGION\]/u);
  assert.ok(building.unfinished !== null, "the house is kept to be resumed");
  runtime.submitted.length = 0;
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building }));
  assert.equal(second.status, "done", second.status === "failed" ? second.detail : "");
  const region = runtime.areas.find((area) => area.owner === "self")!.regionId;
  const calls = builds(runtime) as { keep_region?: number }[];
  assert.ok(calls.length > 0 && calls.every((call) => call.keep_region === region), "every call of the next build names the region protected again");
  assert.equal(building.unfinished, null);
});

test("improving the walls sends the style's blocks for them, remembers the roof as still temporary, then the roof finishes it", async () => {
  const places: KnownPlace[] = [];
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  let house: KnownPlace = TEMPORARY_HOUSE;
  const context = contextFor(runtime, { style: "medieval", ownHouse: () => house, remember: (place) => { places.push(place); house = place; } });
  const walls = await runStep({ skill: "improve_house", roles: ["wall"] }, context);
  assert.deepEqual(walls, { status: "done", detail: "improved your small medieval house: wall now oak_planks; still temporary: roof dirt" });
  const sent = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
  assert.ok(sent.includes("oak_planks") && sent.includes("dirt") && !sent.includes("spruce_stairs"), "the roof is still dirt");
  const wallsRegion = runtime.areas.find((area) => area.owner === "self")!.regionId;
  assert.ok((builds(runtime) as { keep_region?: number }[]).every((call) => call.keep_region === wallsRegion), "every improve call names the region improve_house protected");
  assert.deepEqual(places.at(-1)!.house?.materials, { roof: "dirt" });
  assert.equal(places.at(-1)!.name, TEMPORARY_HOUSE.name);
  runtime.submitted.length = 0;
  const roof = await runStep({ skill: "improve_house" }, context);
  assert.equal(roof.status, "done", JSON.stringify(roof));
  const roofBlocks = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
  assert.ok(roofBlocks.includes("spruce_stairs") && roofBlocks.includes("spruce_slab"), "the style's variants come back");
  assert.deepEqual(places.at(-1)!.house?.materials, {});
  assert.deepEqual(roof, { status: "done", detail: "improved your small medieval house: roof now spruce_planks" });
});

test("resuming a house after a restart is not refused over her own earlier box: the runtime's regions are read, not what this session learnt", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep({ skill: "build", structure: "house", size: "small" }, { ...contextFor(runtime, { style: "medieval", building }), self: "self" });
  const house = building.unfinished!;
  // After the restart: the site is still to be leveled, and an older box of hers (a slightly different one) is in the runtime.
  runtime.areas.push({ regionId: 99, owner: "self", label: house.kind, min: { x: house.site.door.x - 4, y: 60, z: house.site.door.z - 4 }, max: { x: house.site.door.x + 4, y: 80, z: house.site.door.z + 4 } });
  const restarted = { unfinished: { ...house, part: 0, prepared: false } };
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, { ...contextFor(runtime, { style: "medieval", building: restarted }), self: "self" });
  assert.equal(result.status, "done", result.status === "failed" ? result.detail : "");
});

test("an unfinished house whose site another bot's area now overlaps is given up at leveling (plan 2026-11-25-sign-claims-a3 T14)", async () => {
  // Live 2026-11-26 (Ayla 127-139, Bruno 380-392): the runtime's leveling refusal kept the house, and it was resumed again and again.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building, self: "Bruno" }));
  const house = building.unfinished!;
  runtime.areas = [];
  runtime.peers = [{ regionId: -1, holder: "Ayla", owner: "Ayla", label: "small rustic house", min: { x: house.site.door.x - 2, y: 60, z: house.site.door.z - 2 }, max: { x: house.site.door.x + 2, y: 80, z: house.site.door.z + 2 } }];
  const restarted = { unfinished: { ...house, part: 0, prepared: false } };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building: restarted, self: "Bruno" }));
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /overlaps protected area "small rustic house" of another bot \(held by "Ayla", owner "Ayla"\)/u);
  assert.match(detail, /that unfinished house is given up/u);
  assert.equal(restarted.unfinished, null, "the next build picks a new site (new-site.test.ts: a site inside another bot's area names the nearest clear one)");
});

test("the house's materials are not scaffolding while it is built, and the list is put back after, also when the build stops", async () => {
  const scaffold = ["dirt", "cobblestone", "oak_planks"];
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: scaffold } };
  const done = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", building: { unfinished: null } }));
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.deepEqual(runtime.scaffoldSettings, [["dirt"], scaffold]);

  const broken = new FakeRuntime();
  broken.snapshot = { ...broken.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: scaffold } };
  broken.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const failed = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(broken, { style: "medieval", building: { unfinished: null } }));
  assert.equal(failed.status, "failed");
  assert.deepEqual(broken.scaffoldSettings, [["dirt"], scaffold]);
});

test("the nearest clear site is named at the walking level of its column, not at the refused site's height", async () => {
  // Live 2026-10-11: a door suggested at y=70 over ground at y=66; the `go to` there failed NAVIGATION_TARGET_UNSUPPORTED.
  const first = new FakeRuntime();
  first.snapshot = { ...first.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(first, { style: "medieval" }));
  const old = { ...first.areas[0]!, regionId: 12, owner: "Ayla" };

  const ask = async (lower: { x: number; z: number } | null) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
    runtime.areas = [old];
    if (lower !== null) for (let y = 61; y <= 63; y += 1) runtime.world.set(`${lower.x},${y},${lower.z}`, "air");
    const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla" }));
    return result.status === "failed" ? result.detail : "";
  };
  const flat = /at (-?\d+) (-?\d+) (-?\d+): build there/u.exec(await ask(null))!;
  assert.equal(flat[2], "64");
  const lowered = /at (-?\d+) (-?\d+) (-?\d+): build there/u.exec(await ask({ x: Number(flat[1]), z: Number(flat[3]) }))!;
  assert.deepEqual([lowered[1], lowered[2], lowered[3]], [flat[1], "61", flat[3]], "the column's ground is 4 lower: the door stands on it");
});

/** A runtime carrying `inventory` and a sign. */
function listRuntime(inventory: readonly { name: string; count: number }[]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...inventory, { name: "oak_sign", count: 1 }] };
  return runtime;
}

const BUILT_FROM_LIST = { floor: "cobblestone", wall: "cobblestone", pillar: "cobblestone", trim: "cobblestone", roof: "cobblestone", window: "air" };

test("a list of blocks builds a temporary house of full blocks", async () => {
  const runtime = listRuntime([{ name: "cobblestone", count: 140 }, { name: "oak_door", count: 1 }]);
  const places: KnownPlace[] = [];
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", ownHouse: () => places.at(-1) ?? null, remember: (next) => places.push(next) });
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials: ["cobblestone"], own: true }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  const blocks = builds(runtime).flatMap((call) => call.blocks);
  assert.deepEqual([...new Set(blocks.map((cell) => cell.block_name))].sort(), ["air", "cobblestone", "oak_door"], "every part is a full block, the carried door hung, the windows open");
  assert.ok(blocks.filter((cell) => cell.block_name !== "oak_door").every((cell) => !("facing" in cell) && !("axis" in cell)), "no stairs, no log axis");
  const house = places.at(-1)?.house;
  assert.deepEqual(house?.plainRoles, STRUCTURAL_ROLES);
  assert.deepEqual(house?.materials, BUILT_FROM_LIST, "the foundation is the style's own block: no substitute");
  // The next action from that end state: improve_house with the style's blocks and panes carried.
  runtime.submitted.length = 0;
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  const improved = await runStep({ skill: "improve_house" }, context);
  assert.equal(improved.status, "done", JSON.stringify(improved));
  const swapped = builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name));
  assert.ok(swapped.includes("spruce_stairs") && swapped.includes("oak_log") && swapped.includes("glass_pane"), swapped.join(","));
  assert.deepEqual(places.at(-1)?.house?.materials, {});
  assert.deepEqual(places.at(-1)?.house?.plainRoles ?? [], []);
});

test("a listed door is not needed: the style's door goes in the bill, a carried one is hung", async () => {
  const missing = await runStep({ skill: "build", structure: "house", size: "small", materials: ["cobblestone"] }, contextFor(listRuntime([{ name: "cobblestone", count: 140 }]), { style: "medieval" }));
  // The door is a cell of the last stage: the stages before it are built, and the finish asks for the style's door (staged build).
  assert.equal(missing.status, "done", JSON.stringify(missing));
  assert.match(missing.status === "done" ? missing.detail : "", /^stages 1-3 of 4 of the small medieval house are built \(door at 0 64 2\): the finish \(stage 4\) needs 1 oak_door: fetch exactly the missing items with get_items, then /u);
  assert.equal(missing.status === "done" ? missing.goesOn : undefined, "stage 3");
  const spruce = listRuntime([{ name: "cobblestone", count: 140 }, { name: "spruce_door", count: 1 }]);
  const places: KnownPlace[] = [];
  const done = await runStep({ skill: "build", structure: "house", size: "small", materials: ["cobblestone"], own: true }, contextFor(spruce, { style: "medieval", remember: (next) => places.push(next) }));
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.equal(places.at(-1)?.house?.materials.door, "spruce_door");
  assert.ok(builds(spruce).flatMap((call) => call.blocks).some((cell) => cell.block_name === "spruce_door"));
});

test("a carried iron door is no door of the house: the style's door is asked for as if none were carried (review 2026-12-12 homes S1)", async () => {
  const runtime = listRuntime([{ name: "cobblestone", count: 140 }, { name: "iron_door", count: 1 }]);
  // The game tags the iron door `doors` but not `mob_interactable_doors`: nothing but redstone opens it.
  runtime.blockTags = { ...runtime.blockTags, iron_door: ["doors"] };
  const result = await runStep({ skill: "build", structure: "house", size: "small", materials: ["cobblestone"] }, contextFor(runtime, { style: "medieval" }));
  // The door is a cell of the last stage: the finish asks for the style's oak door, and the iron door is never placed.
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(result.status === "done" ? result.detail : "", /the finish \(stage 4\) needs 1 oak_door: fetch exactly the missing items with get_items, then /u);
  assert.ok(!builds(runtime).flatMap((call) => call.blocks).some((cell) => cell.block_name === "iron_door"), "the iron door is not hung");
});

test("a listed falling or non-full block is refused", async () => {
  // The listed block need not be the one a part is assigned: every listed name is checked (spec D1).
  for (const [list, refusal] of [[["sand"], "sand falls"], [["oak_slab"], "oak_slab is not a full block"], [["cobblestone", "oak_slab"], "oak_slab is not a full block"], [["cobblestone", "gravel"], "gravel falls"]] as const) {
    const runtime = listRuntime([{ name: "cobblestone", count: 140 }, { name: "oak_door", count: 1 }, { name: "sand", count: 140 }, { name: "gravel", count: 140 }, { name: "oak_slab", count: 140 }]);
    const result = await runStep({ skill: "build", structure: "house", size: "small", materials: [...list] }, contextFor(runtime, { style: "medieval" }));
    assert.equal(result.status, "failed");
    assert.ok((result.status === "failed" ? result.detail : "").startsWith("cannot build a small medieval house with those materials: ") && (result.status === "failed" ? result.detail : "").includes(refusal), JSON.stringify(result));
    assert.equal(runtime.submitted.length, 0, "nothing is placed");
  }
  const noBlock = listRuntime([{ name: "cobblestone", count: 140 }]);
  noBlock.notBlocks = new Set(["flint"]);
  const unknown = await runStep({ skill: "build", structure: "house", size: "small", materials: ["flint"] }, contextFor(noBlock, { style: "medieval" }));
  assert.match(unknown.status === "failed" ? unknown.detail : "", /flint is no block id/u);
});

test("a resumed list house keeps its plain roles", async () => {
  const runtime = listRuntime([{ name: "oak_planks", count: 200 }, { name: "oak_door", count: 1 }]);
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && builds(runtime).length === 2) runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
    return submit(tool, input, ...rest);
  };
  const context = contextFor(runtime, { style: "rustic", building });
  const first = await runStep({ skill: "build", structure: "house", size: "small", materials: ["oak_planks"] }, context);
  assert.match(first.status === "failed" ? first.detail : "", /stopped at part 3\/\d+/u);
  assert.deepEqual(building.unfinished?.plainRoles, STRUCTURAL_ROLES, "the style's own blocks are plain too");
  // The part the resume must start at: the first part of the stage the record names, read from the staged plan the record was made from.
  const stopped = building.unfinished!;
  const plan = planTemplate(templateFor(stopped.template!)!, stopped.site, stopped.materials, stopped.shapes, stopped.plainRoles);
  const stageFirst = plan.stages[stopped.stage!]!.first;
  assert.ok(stageFirst < stopped.part, "the first run stopped past the first part of its stage, so a restart at the stopped part or at part 1 would differ");
  const partsBefore = builds(runtime).map((call) => JSON.stringify(call.blocks));
  runtime.submitted.length = 0;
  runtime.submit = submit;
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(second.status, "done", JSON.stringify(second));
  assert.equal(JSON.stringify(builds(runtime)[0]!.blocks), partsBefore[stageFirst], "the resume goes on from the first part of its stage with the same full blocks");
  assert.notEqual(partsBefore[stageFirst], partsBefore[0], "that part is not part 1");
  const names = new Set(builds(runtime).flatMap((call) => call.blocks.map((cell) => cell.block_name)));
  assert.deepEqual([...names].sort(), ["air", "oak_door", "oak_planks"], "no stairs, slabs or logs on the way");
  assert.equal(building.unfinished, null);
});

/** The shipped wording of the ready step in a refusal (bench `.agent/bench/replay-l6fix.ts` arm `house ready`, 13 of 42 calls built from a list against 0 of 42). */
const READY_LEAD = "; or now, a temporary house from the full blocks you carry: ";
const READY_TRAIL = " (improve_house swaps in your style's blocks later)";
/**
 * The refusal of the first stage of a small own house of `style` (the build is staged: only what stage 1, the floor, takes is asked for)
 * with `missing` lacking, the step to repeat at `where` (its door, `x y z`); the ready step and `it also takes` come after it.
 */
const stageOneRefusal = (missing: string, style = "medieval", where = { x: 0, y: 64, z: 2 }) =>
  `missing ${missing} for stage 1 of 4 (floor) of a small ${style} house (the rest is carried): fetch exactly the missing items with get_items, then ${JSON.stringify({ skill: "build", template: `${style}-small`, ...where, own: true })} again; or build that stage from blocks you carry with "materials", or choose another house`;

/** The game's sign recipe, as `claim-sign.test.ts` and `claim-visit.test.ts` fake it: 6 planks and a stick make 3 signs. */
const SIGN_INPUTS = [{ name: "oak_planks", count: 6 }, { name: "stick", count: 1 }];
const SIGN = { name: "oak_sign", count: 1, families: ["sign"] };

/** A runtime carrying 200 cobblestone and `extra`; with no sign carried, one is craftable from `SIGN_INPUTS`. */
function readyRuntime(extra: readonly { name: string; count: number; families?: string[] }[] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "cobblestone", count: 200 }, ...extra] };
  runtime.itemFamilies = { sign: ["oak_sign"] };
  runtime.recipes = { oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }, { item: "stick", count: 1 }] } };
  // A stick is no block: the game gives it no block kind, as it gives none for flint (`notBlocks` above).
  runtime.notBlocks = new Set(["stick"]);
  return runtime;
}

const failedDetail = (result: Awaited<ReturnType<typeof runStep>>) => (result.status === "failed" ? result.detail : `not failed: ${JSON.stringify(result)}`);
const OWN_SMALL = { skill: "build", structure: "house", size: "small", own: true } as const;
const COBBLESTONE_STEP = JSON.stringify({ ...OWN_SMALL, materials: ["cobblestone"] });
const AYLA = { self: "Ayla" };

test("a refusal for a small own house names the temporary house the carried blocks build, and what it also takes", async () => {
  const runtime = readyRuntime(SIGN_INPUTS);
  const detail = failedDetail(await runStep(OWN_SMALL, contextFor(runtime, { style: "medieval", ...AYLA })));
  assert.equal(detail, `${stageOneRefusal("3 oak_planks, 1 oak_sign")}${READY_LEAD}${COBBLESTONE_STEP}${READY_TRAIL}; it also takes 1 oak_door, 1 oak_sign`);
  assert.equal(runtime.submitted.length, 0, "nothing is placed");
  // The step's coordinates go into the ready step.
  const at = failedDetail(await runStep({ ...OWN_SMALL, x: 5, y: 64, z: 7 }, contextFor(readyRuntime(SIGN_INPUTS), { style: "medieval", ...AYLA })));
  assert.ok(at.endsWith(`${READY_LEAD}${JSON.stringify({ ...OWN_SMALL, materials: ["cobblestone"], x: 5, y: 64, z: 7 })}${READY_TRAIL}; it also takes 1 oak_door, 1 oak_sign`), at);
});

test("the ready step names no door or sign the persona carries, and no door when a hand door is carried whatever the style", async () => {
  const oakDoor = { name: "oak_door", count: 1 };
  for (const row of [
    // A japanese persona carrying an oak door: its own spruce door is still in the bill, the clause names no door to fetch.
    // (The door is a cell of the last stage: the refusal names the first stage's planks, the clause alone names the door.)
    { style: "japanese", carry: [oakDoor, ...SIGN_INPUTS], takes: "; it also takes 1 oak_sign", billHas: "9 spruce_planks, 1 oak_sign for" },
    // The style's door and a sign carried: nothing else to fetch.
    { style: "medieval", carry: [oakDoor, SIGN], takes: "", billHas: "missing 9 oak_planks for" },
    // The sign alone is carried: only the door.
    { style: "medieval", carry: [SIGN], takes: "; it also takes 1 oak_door", billHas: "missing 9 oak_planks for" },
    // No sign carried and none craftable (the sign family is empty): the door only, no sign named.
    { style: "medieval", carry: [oakDoor], takes: "", billHas: "missing 9 oak_planks for", noSignFamily: true },
  ]) {
    const runtime = readyRuntime(row.carry);
    if (row.noSignFamily) runtime.itemFamilies = {};
    const detail = failedDetail(await runStep(OWN_SMALL, contextFor(runtime, { style: row.style, ...AYLA })));
    assert.ok(detail.includes(row.billHas), `${row.style}: the bill: ${detail}`);
    assert.ok(detail.endsWith(`${READY_LEAD}${COBBLESTONE_STEP}${READY_TRAIL}${row.takes}`), `${row.style} carrying ${row.carry.map((stack) => stack.name).join(",")}: ${detail}`);
  }
});

test("a failed read of the sign or of the block kinds never blocks the refusal: no sign is named, or today's text stands", async () => {
  const signless = readyRuntime();
  signless.itemFamily = async () => { throw new Error("the item registry is unreachable"); };
  const noSign = failedDetail(await runStep(OWN_SMALL, contextFor(signless, { style: "medieval", ...AYLA })));
  assert.equal(noSign, `${stageOneRefusal("9 oak_planks")}${READY_LEAD}${COBBLESTONE_STEP}${READY_TRAIL}; it also takes 1 oak_door`);
  const kindless = readyRuntime(SIGN_INPUTS);
  kindless.blockKinds = async () => { throw new Error("the block kinds are unreachable"); };
  const today = failedDetail(await runStep(OWN_SMALL, contextFor(kindless, { style: "medieval", ...AYLA })));
  assert.equal(today, stageOneRefusal("3 oak_planks, 1 oak_sign"));
});

test("a refusal short only of the door and the sign, of a medium house, of a requester's house, or with no covering blocks is today's text", async () => {
  // A list step short only of the door and the sign: no ready clause.
  const listed = failedDetail(await runStep({ ...OWN_SMALL, materials: ["cobblestone"] }, contextFor(readyRuntime(SIGN_INPUTS), { style: "medieval", ...AYLA })));
  assert.ok(listed.startsWith("missing 1 oak_sign for stage 1 of 4 (floor) of a small medieval house (the rest is carried)") && !listed.includes("temporary house") && !listed.includes("it also takes"), listed);
  // A medium house: the bench measured the small one only.
  const medium = failedDetail(await runStep({ ...OWN_SMALL, size: "medium" }, contextFor(readyRuntime(SIGN_INPUTS), { style: "medieval", ...AYLA })));
  assert.ok(medium.startsWith("missing ") && !medium.includes("temporary house") && !medium.includes("it also takes"), medium);
  // A house ordered by a player is theirs, not a temporary house of the bot's own.
  const ordered = failedDetail(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(readyRuntime(SIGN_INPUTS), { style: "medieval", ...AYLA, requester: "steve" })));
  assert.ok(ordered.startsWith("missing 3 oak_planks, 1 oak_sign for stage 1 of 4 (floor)") && !ordered.includes("temporary house"), ordered);
  // The boundary of the bill: 124 of the 125 cells still refuse, 125 covers (5 take the same branch, `materials.test.ts` asserts them).
  for (const [count, offered] of [[124, false], [125, true]] as const) {
    const runtime = readyRuntime([SIGN]);
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count }, SIGN] };
    const detail = failedDetail(await runStep(OWN_SMALL, contextFor(runtime, { style: "medieval", ...AYLA })));
    assert.equal(detail.includes("temporary house"), offered, `${count} cobblestone: ${detail}`);
    assert.ok(detail.startsWith("missing "), detail);
  }
});

test("the ready step of a refusal, sent as the next build, builds the house", async () => {
  const runtime = readyRuntime([{ name: "oak_door", count: 1 }, SIGN]);
  const places: KnownPlace[] = [];
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", remember: (place) => places.push(place) });
  const refusal = failedDetail(await runStep({ skill: "build", structure: "house", size: "small", own: true }, context));
  const start = refusal.indexOf(READY_LEAD) + READY_LEAD.length;
  const json = refusal.slice(start, refusal.indexOf(READY_TRAIL));
  // The step as the model would send it: the JSON of the refusal, through the step schema.
  const next = stepSchema.parse(JSON.parse(json));
  const built = await runStep(next, context);
  assert.equal(built.status, "done", JSON.stringify(built));
  const blocks = builds(runtime).flatMap((call) => call.blocks);
  assert.ok(blocks.length > 0 && blocks.every((cell) => ["cobblestone", "air", "oak_door"].includes(cell.block_name)), [...new Set(blocks.map((cell) => cell.block_name))].join(","));
  assert.deepEqual(places.at(-1)?.house?.plainRoles, STRUCTURAL_ROLES);
  assert.deepEqual(places.at(-1)?.house?.materials, BUILT_FROM_LIST, "every part cobblestone, the foundation being the style's own block");
});

/** Her own finished small medieval house (a style house, or a temporary one from `materials`): the note `build` remembers and the area it keeps protected, as another call finds them. */
async function ownHouseAndArea(materials?: string[]): Promise<{ place: KnownPlace; area: ProtectedArea }> {
  const runtime = materials === undefined ? new FakeRuntime() : listRuntime([{ name: "cobblestone", count: 140 }, { name: "oak_door", count: 1 }]);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: materials === undefined ? SMALL_MEDIEVAL : runtime.snapshot.inventory };
  const places: KnownPlace[] = [];
  const built = await runStep({ skill: "build", structure: "house", size: "small", own: true, ...(materials !== undefined && { materials }) }, contextFor(runtime, { style: "medieval", self: "Ayla", remember: (next) => places.push(next) }));
  assert.equal(built.status, "done", JSON.stringify(built));
  return { place: places[0]!, area: { ...runtime.areas[0]!, regionId: 12, owner: "Ayla" } };
}

/** The same site asked again where the bot stands (so the new house overlaps `areas`), with `places` as the own houses it knows. */
async function askOverArea(areas: ProtectedArea[], places: KnownPlace[], step: Extract<Parameters<typeof runStep>[0], { skill: "build" }> = { skill: "build", structure: "house", size: "small", own: true }, extra: Partial<SkillContext> = {}) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.areas = [...areas];
  const result = await runStep(step, contextFor(runtime, { style: "medieval", self: "Ayla", ownHouses: () => places, ...extra }));
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
  assert.deepEqual(runtime.areas, areas, "the areas stay as they were");
  return failedDetail(result);
}

const siteOf = (door: { x: number; y: number; z: number }) => `the site of a small medieval house (door at ${door.x} ${door.y} ${door.z}) overlaps protected area #12 'small medieval house'`;

test("a new house over the area of her own finished house says it is her house, with no site to build at", async () => {
  const style = await ownHouseAndArea();
  const door = style.place.house!.door;
  assert.equal(await askOverArea([style.area], [style.place]), `${siteOf(door)} (yours: the house you built there)`);
  // Its temporary parts are named when improve_house is the step that works on this house.
  const temporary = await ownHouseAndArea(["cobblestone"]);
  const answer = `${siteOf(temporary.place.house!.door)} (yours: the house you built there)`;
  assert.equal(await askOverArea([temporary.area], [temporary.place], undefined, { ownHouse: () => temporary.place }), `${answer}; improve_house swaps its temporary parts`);
  // Another temporary house of hers is the one improve_house would work on: its parts are not this house's, and no ownHouse names none.
  const elsewhere = { ...temporary.place, house: { ...temporary.place.house!, door: { ...temporary.place.house!.door, x: temporary.place.house!.door.x + 80 } } };
  assert.equal(await askOverArea([temporary.area], [temporary.place, elsewhere], undefined, { ownHouse: () => elsewhere }), answer);
  assert.equal(await askOverArea([temporary.area], [temporary.place]), answer);
  // A house with no dimension in its note (an older one) still counts.
  const undated = { ...style.place, house: { ...style.place.house!, dimension: undefined } };
  assert.equal(await askOverArea([style.area], [undated]), `${siteOf(door)} (yours: the house you built there)`);
});

test("two areas of hers over the site, each holding a house of hers, are both named, and improve_house only for its house", async () => {
  const style = await ownHouseAndArea();
  const temporary = await ownHouseAndArea(["cobblestone"]);
  const door = style.place.house!.door;
  // The second area starts one block past the first door and holds the temporary house's door, two blocks from it.
  const second = { ...style.area, regionId: 13, label: "second house", min: { ...style.area.min, x: door.x + 1 } };
  const other = { ...temporary.place, house: { ...temporary.place.house!, door: { ...door, x: door.x + 2 } } };
  const named = `the site of a small medieval house (door at ${door.x} ${door.y} ${door.z}) overlaps protected areas #12 'small medieval house' (yours: the house you built there), #13 'second house' (yours: the house you built there)`;
  assert.equal(await askOverArea([style.area, second], [style.place, other], undefined, { ownHouse: () => other }), `${named}; improve_house swaps its temporary parts`);
  assert.equal(await askOverArea([style.area, second], [style.place, other], undefined, { ownHouse: () => null }), named);
});

test("the door counts as held on the edge of her area's box and not one block outside", async () => {
  const { place, area } = await ownHouseAndArea();
  const door = place.house!.door;
  const held = `${siteOf(door)} (yours: the house you built there)`;
  for (const [edge, inside] of [
    [{ min: { ...area.min, x: door.x } }, true], [{ min: { ...area.min, x: door.x + 1 } }, false],
    [{ max: { ...area.max, x: door.x } }, true], [{ max: { ...area.max, x: door.x - 1 } }, false],
    [{ min: { ...area.min, y: door.y } }, true], [{ min: { ...area.min, y: door.y + 1 } }, false],
    [{ min: { ...area.min, z: door.z } }, true], [{ max: { ...area.max, z: door.z - 1 } }, false],
  ] as const) {
    const detail = await askOverArea([{ ...area, ...edge }], [place]);
    assert.equal(detail === held, inside, `${JSON.stringify(edge)}: ${detail}`);
  }
});

test("the answer on her own house is today's text for every other overlap", async () => {
  const { place, area } = await ownHouseAndArea();
  const today = (detail: string, owned: string) => detail.startsWith(`${siteOf(place.house!.door)} (${owned}); the nearest site clear of them has its door `) && !detail.includes("the house you built there");
  // An own area with no house of hers known in it.
  assert.ok(today(await askOverArea([area], []), "yours: leveling would dig it up"));
  // The house's door outside the area, or in another dimension.
  const far = { ...place, house: { ...place.house!, door: { ...place.house!.door, x: place.house!.door.x + 40 } } };
  assert.ok(today(await askOverArea([area], [far]), "yours: leveling would dig it up"));
  const nether = { ...place, house: { ...place.house!, dimension: "minecraft:the_nether" } };
  assert.ok(today(await askOverArea([area], [nether]), "yours: leveling would dig it up"));
  // Another player's area over the same door.
  assert.ok(today(await askOverArea([{ ...area, owner: "Tom" }], [place]), "owned by Tom"));
  // Her house's area and another one over the same site.
  const both = await askOverArea([area, { ...area, regionId: 13, label: "Tom's garden", owner: "Tom" }], [place]);
  assert.ok(both.includes("#12 'small medieval house' (yours: leveling would dig it up); protected area #13 'Tom's garden' (owned by Tom)") && both.includes("; the nearest site clear of them"), both);
  // A house asked by a player is not her house to keep.
  assert.ok(today(await askOverArea([area], [place], { skill: "build", structure: "house", size: "small" }, { requester: "steve" }), "yours: leveling would dig it up"));
});

test("after the answer on her own house, a build clear of its area is not refused for overlap", async () => {
  const { place, area } = await ownHouseAndArea();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  runtime.areas = [area];
  runtime.walkOnNavigate = true;
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", ownHouses: () => [place] });
  const refused = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.match(refused.status === "failed" ? refused.detail : "", /the house you built there/u);
  const door = place.house!.door;
  const there = await runStep({ skill: "build", structure: "house", size: "small", own: true, x: door.x + 30, y: 64, z: door.z }, context);
  assert.equal(there.status, "done", JSON.stringify(there));
});

// Review 2026-12-13 N1: her area of radius 31 holds her house, but a site 30 blocks away does not overlap the house itself, so
// the answer names the clear site as for any other overlap (the probe: own area -40 to 40, own door 0 64 0, build at 30 64 0).
test("a site 30 blocks from her house, inside her wide area, gets the clear site, not the answer on her house", async () => {
  const { place, area } = await ownHouseAndArea();
  const door = place.house!.door;
  const wide = { ...area, min: { ...area.min, x: door.x - 40, z: door.z - 40 }, max: { ...area.max, x: door.x + 40, z: door.z + 40 } };
  const far = await askOverArea([wide], [place], { skill: "build", structure: "house", size: "small", own: true, x: door.x + 30, y: door.y, z: door.z });
  assert.match(far, /^the site of a small medieval house \(door at 30 64 -?\d+\) overlaps protected area #12 'small medieval house' \(yours: leveling would dig it up\); the nearest site clear of them has its door /u, far);
  assert.doesNotMatch(far, /the house you built there/u);
});

/** What a context wired like the agent's knows about the home: the record, the own houses learned, what was set. */
function homeContext(runtime: FakeRuntime, known: KnownPlace[] = [], extra: Partial<SkillContext> = {}) {
  const state: { home: HomeRecord | null; set: HomeRecord[] } = { home: null, set: [] };
  const context = contextFor(runtime, {
    style: "medieval", self: "Ayla",
    remember: (next) => known.push(next),
    ownHouses: () => known.filter((place) => place.own === true && place.house !== undefined),
    home: () => state.home,
    setHome: (home) => { state.home = home; state.set.push(home); },
    ...extra,
  });
  return { context, state };
}

/** `runtime` moved to a fresh site at `x`, carrying a full small medieval house and a sign. */
function moveToNewSite(runtime: FakeRuntime, x: number): void {
  runtime.submitted.length = 0;
  runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
}

test("a first own house becomes the home; a second does not; an ordered house never", async () => {
  const runtime = listRuntime(SMALL_MEDIEVAL);
  const known: KnownPlace[] = [];
  const { context, state } = homeContext(runtime, known);
  const first = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(first.status, "done", JSON.stringify(first));
  assert.equal(state.set.length, 1);
  const home = state.set[0]!;
  const area = runtime.areas.at(-1)!;
  assert.equal(home.name, known[0]!.name);
  assert.deepEqual([home.door, home.facing, home.dimension, home.min, home.max], [known[0]!.house!.door, known[0]!.house!.facing, known[0]!.house!.dimension, area.min, area.max], "the box is the protected box the build made");
  assert.deepEqual(home.house, known[0]!.house, "the record holds the house descriptor the place holds");
  moveToNewSite(runtime, 40.5);
  const second = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(second.status, "done", JSON.stringify(second));
  assert.equal(state.set.length, 1, "the home stays the first house");
  moveToNewSite(runtime, 80.5);
  const ordered = await runStep({ skill: "build", structure: "house", size: "small" }, { ...context, requester: "Steve" });
  assert.equal(ordered.status, "done", JSON.stringify(ordered));
  assert.equal(state.set.length, 1, "a house built for an asker is never the home");
});

test("an own house learned before any home record keeps being the home: a new one does not replace it", async () => {
  const runtime = listRuntime(SMALL_MEDIEVAL);
  const old: KnownPlace = { name: "the small medieval house you built", detail: "door 100 64 2 facing north", own: true, house: { size: "small", style: "medieval", door: { x: 100, y: 64, z: 2 }, facing: "north", materials: {}, dimension: "overworld" } };
  const { context, state } = homeContext(runtime, [old]);
  const result = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(state.set, []);
});

test("a build stopped before it is done sets no home; the resume that finishes it does", async () => {
  const runtime = listRuntime(SMALL_MEDIEVAL);
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && builds(runtime).length === 2) runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
    return submit(tool, input, ...rest);
  };
  const { context, state } = homeContext(runtime, [], { building });
  const first = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(first.status, "failed");
  assert.deepEqual(state.set, [], "an unfinished house is no home");
  runtime.submit = submit;
  const second = await runStep({ skill: "build", structure: "house", size: "small", own: true }, context);
  assert.equal(second.status, "done", JSON.stringify(second));
  assert.equal(state.set.length, 1);
});

test("improving the home writes it back: the improved house, not a later temporary one", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL, { name: "oak_sign", count: 1 }] };
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const homeA: KnownPlace = { ...TEMPORARY_HOUSE, house: { ...TEMPORARY_HOUSE.house!, dimension: "overworld" } };
  const later: KnownPlace = { name: "the hut you built", detail: "door 20 64 2 facing north", own: true, house: { size: "small", style: "medieval", door: { x: 20, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt" }, dimension: "overworld" } };
  memory.setHome({ name: homeA.name, door: homeA.house!.door, facing: "north", dimension: "overworld", min: { x: -4, y: 62, z: 0 }, max: { x: 4, y: 69, z: 8 }, house: homeA.house! });
  memory.learnPlace(later);
  const context = contextFor(runtime, { style: "medieval", ownHouse: () => memory.houseToImprove(), remember: (place) => memory.learnPlace(place), home: () => memory.home, setHome: (home) => memory.setHome(home) });
  const improved = await runStep({ skill: "improve_house" }, context);
  assert.equal(improved.status, "done", JSON.stringify(improved));
  assert.ok(builds(runtime).flatMap((call) => call.blocks).every((cell) => cell.x <= 4), "the cells are the home's, not the hut's at x 20");
  assert.deepEqual(memory.home?.house.materials, {}, "the record is improved");
  assert.deepEqual([memory.home?.min, memory.home?.max], [{ x: -4, y: 62, z: 0 }, { x: 4, y: 69, z: 8 }], "its box is as it was");
  assert.deepEqual(memory.places, [later], "no copy of the home was learned as a place");
  assert.equal(memory.houseToImprove()?.name, later.name, "the next house to improve is the hut");
});

/** The house of {@link TEMPORARY_HOUSE} with its dimension, as a build records it. */
const OWN_HOUSE: KnownPlace = { ...TEMPORARY_HOUSE, house: { ...TEMPORARY_HOUSE.house!, dimension: "minecraft:overworld" } };

/** A chest of hers, as `knownContainers` reports it (opened: 27 slots, none used). */
function chestAt(cell: { x: number; y: number; z: number }, dimension = "minecraft:overworld"): KnownContainer & { readonly dimension: string } {
  return { x: cell.x, y: cell.y, z: cell.z, blockName: "minecraft:chest", slotCount: 27, usedSlots: 0, dimension };
}

const sameAt = (left: { x: number; y: number; z: number }, right: { x: number; y: number; z: number }) => left.x === right.x && left.y === right.y && left.z === right.z;

/** The cells improve_house sends for the house, with the given chests of hers, and the chest questions asked of the runtime. */
async function improvedCells(containers: readonly (KnownContainer & { readonly dimension: string })[]): Promise<{ cells: { x: number; y: number; z: number; block_name: string }[]; queries: readonly { owner: string; dimension: string }[] }> {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  runtime.containers = [...containers];
  const result = await runStep({ skill: "improve_house", roles: ["roof"] }, contextFor(runtime, { self: "Ayla", ownHouse: () => OWN_HOUSE, remember: () => {} }));
  assert.equal(result.status, "done", JSON.stringify(result));
  return { cells: builds(runtime).flatMap((call) => call.blocks), queries: runtime.containerQueries };
}

test("improve_house leaves an own chest inside the house where it stands, asks for the chests of its own dimension, and a chest outside the box has no effect", async () => {
  const baseline = (await improvedCells([])).cells;
  const inside = baseline.find((cell) => cell.block_name === "air")!;
  assert.ok(inside !== undefined, "precondition: the house has an air cell to hold a chest");
  const withChest = await improvedCells([chestAt(inside)]);
  assert.deepEqual(withChest.cells, baseline.filter((cell) => !sameAt(cell, inside)));
  assert.deepEqual(withChest.queries.at(-1), { owner: "Ayla", dimension: "minecraft:overworld" });
  assert.deepEqual((await improvedCells([chestAt({ x: 50, y: 64, z: 50 })])).cells, baseline, "a chest outside the house is not spared");
});

test("a build keeps a chest of hers inside the house, a resumed build too", async () => {
  const position = { x: 0.5, y: 64, z: 0.5 };
  const baseline = new FakeRuntime();
  baseline.snapshot = { ...baseline.snapshot, position, inventory: SMALL_MEDIEVAL };
  await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(baseline, { style: "medieval", self: "Ayla" }));
  const inside = builds(baseline).flatMap((call) => call.blocks).find((cell) => cell.block_name === "air")!;
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position, inventory: SMALL_MEDIEVAL };
  runtime.containers = [chestAt(inside)];
  const building = { unfinished: null };
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", building });
  const first = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.match(first.status === "failed" ? first.detail : "", /stopped at part 1\/\d+/u);
  // Back near the site (get_items walks back to where it started), it resumes there.
  // The stage it stopped in is billed again (nothing of it stands in the fake world): the blocks are carried.
  runtime.snapshot = { ...runtime.snapshot, position: { x: 3.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  const second = await runStep({ skill: "build", structure: "house", size: "small" }, context);
  assert.equal(second.status, "done", JSON.stringify(second));
  assert.ok(builds(runtime).length > 2);
  assert.deepEqual(builds(runtime).flatMap((call) => call.blocks).filter((cell) => sameAt(cell, inside)), []);
});

test("a failed read of the chests of hers builds the house as it did before", async () => {
  const position = { x: 0.5, y: 64, z: 0.5 };
  const baseline = new FakeRuntime();
  baseline.snapshot = { ...baseline.snapshot, position, inventory: SMALL_MEDIEVAL };
  assert.equal((await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(baseline, { style: "medieval", self: "Ayla" }))).status, "done");
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position, inventory: SMALL_MEDIEVAL };
  runtime.knownContainers = async () => { throw new Error("the bot database is locked"); };
  const result = await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla" }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(builds(runtime), builds(baseline));
});
