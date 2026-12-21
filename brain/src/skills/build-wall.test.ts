// Tests of the build skill on a wall: its start and run in the result, its place note and its unfinished record.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import { planTemplate, wallRun } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import { buildStepIn } from "../carried-now-note.ts";
import { homeOf } from "../condition.ts";
import { memoryNote, recall } from "../memory.ts";
import type { KnownPlace } from "../mind.ts";
import { LEVELING_LABEL } from "../protected-areas.ts";
import { runStep, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { builds, contextFor } from "./skill-fixtures.test.ts";

const STEP: Step = { skill: "build", structure: "wall", template: "stone-wall", x: 10, y: 64, z: 3, facing: "east" };
const SITE = { door: { x: 10, y: 64, z: 3 }, facing: "east" as const };
const DONE = "finished a stone wall, start at 10 64 3 facing east, running south for 9 blocks; the build is complete: nothing of it is left to build";
const LIMITS = { places: 12, lately: 3, farms: 4, times: 60 };

/** A runtime whose bot carries the stone wall's whole bill. */
function withWallBlocks(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 41 }] };
  return runtime;
}

/** Whether the run protected a leveling margin: the site was prepared. */
const leveled = (runtime: FakeRuntime) => runtime.submitted.some((call) => call.tool === "protect_region" && String(call.input.label).startsWith(LEVELING_LABEL));

const detailOf = (result: Awaited<ReturnType<typeof runStep>>) => (result.status === "stopped" ? "stopped" : result.detail);

test("a wall with its blocks is built from its start, facing east", async () => {
  const runtime = withWallBlocks();
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const result = await runStep(STEP, contextFor(runtime, { building, requester: "Steve" }));
  assert.deepEqual(result, { status: "done", detail: DONE, site: "10,64,3" });
  const first = builds(runtime)[0]!.blocks;
  assert.deepEqual(first.filter((cell) => cell.y === 63).map((cell) => `${cell.x},${cell.y},${cell.z}`).sort(), Array.from({ length: 9 }, (_, index) => `10,63,${3 + index}`).sort());
  assert.ok(builds(runtime).flatMap((call) => call.blocks).every((cell) => cell.x === 10 && !cell.block_name.endsWith("_sign")), "one row, no sign block");
  assert.deepEqual(runtime.submitted.filter((call) => ["craft_item", "place_block", "place_sign"].includes(call.tool)), [], "no sign crafted or placed");
  assert.ok(leveled(runtime), "a new wall's site is prepared");
  assert.equal(building.unfinished, null);
});

test("a finished wall is remembered as a place, not a house, and one of her own is no home of hers", async () => {
  for (const { extra, name } of [{ extra: { requester: "Steve" }, name: "the stone wall you built for Steve" }, { extra: { self: "Ayla" }, name: "the stone wall you built" }]) {
    const places: KnownPlace[] = [];
    const runtime = withWallBlocks();
    await runStep(STEP, contextFor(runtime, { ...extra, remember: (place) => places.push(place) }));
    assert.deepEqual(places, [{ name, detail: "start 10 64 3 facing east, running south for 9 blocks" }]);
    assert.equal(homeOf(places, runtime.snapshot), "no home", name);
  }
});

test("a wall short of its blocks says what to fetch and the step to repeat", async () => {
  const runtime = new FakeRuntime();
  const result = await runStep(STEP, contextFor(runtime, { requester: "Steve" }));
  assert.equal(result.status, "failed");
  assert.equal(detailOf(result), 'missing 9 cobblestone for stage 1 of 2 (floor) of a stone wall (the rest is carried): fetch exactly the missing items with get_items, then {"skill":"build","structure":"wall","template":"stone-wall","x":10,"y":64,"z":3,"facing":"east","for":"Steve"} again; or build that stage from blocks you carry with "materials", or choose another wall');
  assert.deepEqual(stepSchema.parse(JSON.parse(buildStepIn(detailOf(result)) ?? "")), { ...STEP, for: "Steve" });
  assert.deepEqual(builds(runtime), []);
});

test("a wall stopped part-way is recorded as a wall, and the recalled record goes on at that part, with no leveling", async () => {
  const runtime = withWallBlocks();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && builds(runtime).length === 1) runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
    return submit(tool, input, ...rest);
  };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const first = await runStep(STEP, contextFor(runtime, { building }));
  assert.equal(first.status, "failed", detailOf(first));
  assert.deepEqual({ structure: building.unfinished?.structure, part: building.unfinished?.part }, { structure: "wall", part: 1 });
  // A restart: the record is read back from its note.
  const recalled = recall([memoryNote({ kind: "unfinished_house", house: building.unfinished }).context], LIMITS).unfinished;
  assert.deepEqual(recalled, building.unfinished);
  const refused = builds(runtime)[1]!.blocks;
  runtime.submit = submit;
  runtime.submitted.length = 0;
  const after = { unfinished: recalled };
  const second = await runStep(STEP, contextFor(runtime, { building: after }));
  assert.deepEqual(second, { status: "done", detail: DONE, site: "10,64,3" });
  assert.equal(leveled(runtime), false, "its site is not leveled again");
  assert.deepEqual(builds(runtime)[0]!.blocks, refused, "the first call sent is part 1's");
  assert.equal(after.unfinished, null);
});

test("a wall runs along its file's +x turned to the site, for the columns it fills", () => {
  const stone = templateFor("stone-wall")!;
  const runs = (["north", "south", "east", "west"] as const).map((facing) => wallRun(planTemplate(stone, { door: SITE.door, facing })));
  assert.deepEqual(runs, [{ toward: "east", length: 9 }, { toward: "west", length: 9 }, { toward: "south", length: 9 }, { toward: "north", length: 9 }]);
  // The palisade's footing layer lists no cell: its length comes from the columns that hold one.
  assert.deepEqual(wallRun(planTemplate(templateFor("log-palisade")!, SITE)), { toward: "south", length: 9 });
});
