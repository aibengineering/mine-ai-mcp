import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { Body } from "../body.ts";
import type { KnownFarm } from "../memory.ts";
import type { SignClaimFact } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { overlapsOf } from "../skills/protected-areas.ts";
import { farmBox, farmPlot } from "./plot.ts";
import { TillFacts } from "./site.ts";
import { FakeRuntime } from "../testing.ts";

function contextFor(runtime: FakeRuntime, extra: Partial<SkillContext> = {}): SkillContext {
  return { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "Ayla", ...extra };
}

/** A runtime standing on flat ground (dirt up to y 63, feet at 64) carrying what a farm needs. */
function farmRuntime(inventory: { name: string; count: number }[]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  // What view_block_drops answers for the crops used here: the planted block and the item it is planted from.
  runtime.dropSources = {
    wheat_seeds: [{ block: "short_grass", chance: 0.125, planted: false }, { block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }],
    wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }],
    carrot: [{ block: "carrots", chance: 1, planted: true, seed: "carrot" }],
  };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory };
  return runtime;
}

/** Foreground actions only (protecting an area is not one). */
const calls = (runtime: FakeRuntime) => runtime.submitted.filter((call) => !["send_message", "protect_region", "unprotect_region"].includes(call.tool)).map((call) => call.tool === "use_bucket" ? `use_bucket ${String(call.input.action)}` : call.tool);

test("a farm step plants the item asked for, nine by nine unless told; coordinates come all together", () => {
  assert.deepEqual(stepSchema.parse({ skill: "farm", crop: "wheat_seeds" }), { skill: "farm", crop: "wheat_seeds", size: 9 });
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", size: 4 }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", x: 3 }).success, false);
});

test("a new farm needs a hoe, the crop and a bucket: what is missing is named as the get_items step to take", async () => {
  const runtime = farmRuntime([{ name: "wheat_seeds", count: 5 }]);
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 9 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /needs 1 wooden_hoe, 1 bucket .*get_items/u);
  assert.deepEqual(calls(runtime), []);
});

test("a new farm is protected, leveled, watered from a filled bucket, tilled and planted, then remembered", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }]);
  const remembered: KnownFarm[] = [];
  const facts: string[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, {
    rememberFarm: (farm) => remembered.push(farm),
    progress: (fact) => facts.push(fact),
  }));
  assert.equal(result.status, "done", JSON.stringify(result));
  // Behind her (nobody asked: south), soil at y 63, the middle cell at 0 63 4.
  assert.deepEqual(runtime.areas.map((area) => [area.label, area.min, area.max]), [["farm wheat_seeds", { x: -3, y: 62, z: 1 }, { x: 3, y: 65, z: 7 }]]);
  // The ground is already flat (leveling sets its zone aside and finds nothing to do), then the water hole.
  assert.ok(runtime.submitted.some((call) => call.tool === "protect_region" && String(call.input.label).startsWith("leveling ")));
  assert.deepEqual(calls(runtime), ["build_structure", "use_bucket fill", "use_bucket pour", "tend_crops"]);
  // The hole is dug as an air cell of build_structure, which works inside her own farm region (live 2026-10-03:
  // collect_block refused it there).
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "build_structure")!.input.blocks, [{ x: 0, y: 63, z: 4, block_name: "air" }]);
  const tend = runtime.submitted.find((call) => call.tool === "tend_crops")!.input;
  assert.deepEqual(tend, { x1: -2, z1: 2, x2: 2, z2: 6, y: 63, plant: "wheat_seeds" });
  const pour = runtime.submitted.find((call) => call.tool === "use_bucket" && call.input.action === "pour")!.input;
  assert.deepEqual([pour.x, pour.y, pour.z], [0, 63, 4]);
  assert.equal(remembered.length, 1);
  assert.deepEqual([remembered[0]!.crop, remembered[0]!.size, remembered[0]!.centre], ["wheat_seeds", 5, { x: 0, y: 63, z: 4 }]);
  assert.match(result.status === "done" ? result.detail : "", /made a 5x5 wheat_seeds farm around 0 63 4/u);
  assert.ok(facts.some((fact) => /fetching water/u.test(fact)), facts.join(" | "));
});

test("with a water bucket already carried, or water already in the middle, there is no trip to fill a bucket", async () => {
  const carrying = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  assert.equal((await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(carrying))).status, "done");
  assert.deepEqual(calls(carrying), ["build_structure", "use_bucket pour", "tend_crops"]);

  const watered = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }]);
  watered.world.set("0,63,4", "water");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(watered));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(watered), ["tend_crops"]);
});

test("a farm's ground is filled with dirt, never cobblestone: soil must be tillable", async () => {
  // Live 2026-10-03: carrying more cobblestone than dirt, the leveling filled 10 hollows of the plot with it and
  // tend_crops skipped them "not tillable (cobblestone)".
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "cobblestone", count: 64 }, { name: "dirt", count: 30 }]);
  runtime.groundTop = 62;
  runtime.world.set("0,63,4", "dirt");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  const fills = runtime.submitted
    .filter((call) => call.tool === "build_structure")
    .flatMap((call) => (call.input.blocks as { block_name: string }[]).map((cell) => cell.block_name))
    .filter((block) => block !== "air");
  assert.ok(fills.length > 0, "the hollow plot was filled");
  assert.deepEqual([...new Set(fills)], ["dirt"]);
});

test("a new farm that cannot be finished releases its protection, so trying again elsewhere is not refused", async () => {
  // Live 2026-10-03: a worn-out shovel stopped the leveling; the plot stayed protected, and every new try from a
  // step aside overlapped it ("overlaps protected area #20 'farm wheat_seeds'").
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  runtime.failures.use_bucket = "[BUCKET_FAILED] The water did not land.";
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.ok(!runtime.areas.some((area) => area.label === "farm wheat_seeds"), JSON.stringify(runtime.areas));
});

test("farming near a farm she knows tends it: ripe crops harvested and replanted, nothing leveled or poured", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }]);
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 9, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 80, ripe: 0, empty: 0 } }];
  const remembered: KnownFarm[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 9 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["tend_crops"]);
  // No seeds carried: the harvested cells are replanted with their own seed, nothing else is planted.
  assert.deepEqual(runtime.submitted[0]!.input, { x1: 0, z1: 2, x2: 8, z2: 10, y: 63 });
  assert.deepEqual([remembered[0]!.centre, remembered[0]!.madeAt], [{ x: 4, y: 63, z: 6 }, "t0"]);
  assert.match(result.status === "done" ? result.detail : "", /tended your wheat_seeds farm around 4 63 6/u);
});

/** A known 3x3 wheat farm and the runtime's answer to its tend, for the growth tests. */
function grownFarm(after: Record<string, unknown> | null): { runtime: FakeRuntime; farms: KnownFarm[]; remembered: KnownFarm[] } {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }]);
  runtime.tendAfter = after;
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 3, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 9, ripe: 0, empty: 0 } }];
  return { runtime, farms, remembered: [] };
}

test("a harvest tend measures pace from before, not the replanted after stage", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 0": 8 }, emptyFarmland: 0, ripeAge: { wheat: 7 } });
  runtime.tendBefore = { "wheat age 4": 4, "wheat age 7 ripe": 2 };
  farms[0] = { ...farms[0]!, state: { planted: 6, ripe: 0, empty: 2, stage: 1, ripeAge: 7 } };
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm), nearMinutes: () => ({ near: 40, unknown: 0, since: 40 }) }));
  assert.equal(result.status, "done");
  assert.equal(remembered[0]?.pace, 0.1);
  assert.equal(remembered[0]?.state.stage, 0);
  assert.equal(remembered[0]?.paceFresh, true);
});

test("a stopped tend makes the pace reading stale; the next quiet tend keeps its pace and refreshes it", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 2": 8 }, emptyFarmland: 0, ripeAge: { wheat: 7 } });
  farms[0] = { ...farms[0]!, pace: 0.12, state: { ...farms[0]!.state, stage: 1, ripeAge: 7 } };
  const controller = new AbortController();
  runtime.succeedEffects.tend_crops = () => controller.abort();
  const context = contextFor(runtime, { farms, signal: controller.signal, rememberFarm: (farm) => remembered.push(farm), nearMinutes: () => ({ near: 40, unknown: 0, since: 40 }) });
  assert.deepEqual(await runStep({ skill: "farm", size: 3 }, context), { status: "stopped" });
  assert.deepEqual(remembered[0], { ...farms[0]!, paceFresh: false });
  runtime.succeedEffects.tend_crops = undefined;
  runtime.tendBefore = { "wheat age 5": 8 };
  const next = await runStep({ skill: "farm", size: 3 }, { ...context, farms: [remembered[0]!], signal: new AbortController().signal });
  assert.equal(next.status, "done");
  assert.equal(remembered[1]?.pace, 0.12);
  assert.equal(remembered[1]?.paceFresh, true);
});

test("a tend saves its own crop's stage over loaded cells, plus dry farmland and dimension", async () => {
  const cases = [
    { crops: { "wheat age 3": 6, "wheat age 7 ripe": 2 }, empty: 1, dry: 2, want: { planted: 8, ripe: 2, empty: 1, stage: 4, ripeAge: 7, dry: 2 } },
    { crops: { "wheat age 7 ripe": 2, "wheat age 1": 3 }, empty: 0, dry: 0, want: { planted: 5, ripe: 2, empty: 0, stage: 3.4, ripeAge: 7, dry: 0 } },
    { crops: { "wheat age 2": 4, "carrots age 7 ripe": 4 }, empty: 0, dry: 0, want: { planted: 8, ripe: 4, empty: 0, stage: 2, ripeAge: 7, dry: 0 } },
  ];
  for (const row of cases) {
    const { runtime, farms, remembered } = grownFarm({ crops: row.crops, emptyFarmland: row.empty, dryFarmland: row.dry, ripeAge: { wheat: 7, carrots: 7 }, water: 1 });
    const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.deepEqual(remembered[0]!.state, row.want);
    assert.equal(remembered[0]!.dimension, runtime.snapshot.dimension);
    if (row.dry > 0) assert.match(result.status === "done" ? result.detail : "", /8 planted, 2 ripe, 1 farmland empty.*, at stage 4\.0 of 7, 2 dry farmland \(grows slower; water within 4 blocks hydrates it\)/u);
  }
});

test("a failed crop lookup still tends and remembers", async () => {
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 3": 9 }, emptyFarmland: 0, dryFarmland: 0, ripeAge: { wheat: 7 }, water: 1 });
  runtime.blockSources = async () => { throw new Error("view_block_drops is down"); };
  const result = await runStep({ skill: "farm", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["tend_crops"]);
  assert.deepEqual(remembered[0]!.state, { planted: 9, ripe: 0, empty: 0, dry: 0 });
});

test("a result without ripeAge still tends", async () => {
  // An older runtime: no ripeAge, no dryFarmland reported.
  const { runtime, farms, remembered } = grownFarm({ crops: { "wheat age 3": 9 }, emptyFarmland: 0, water: 1 });
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 3 }, contextFor(runtime, { farms, rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(remembered[0]!.state, { planted: 9, ripe: 0, empty: 0 });
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /stage|dry/u);
});

test("farmland left empty for want of seeds says so, naming the get_items step", async () => {
  // Live 2026-10-03: 4 of 24 cells stayed empty (20 seeds), the result only said "4 farmland empty", and the model
  // tended the farm three more times until the repeat guard failed the order.
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }]);
  runtime.tendAfter = { crops: { "wheat age 0": 20 }, emptyFarmland: 4, dryFarmland: 0, water: 1 };
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 5, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 4 } }];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms }));
  assert.equal(result.status, "done");
  assert.match(result.status === "done" ? result.detail : "", /4 farmland empty because you carry no wheat_seeds: get_items wheat_seeds 4, then farm again to plant them/u);
  assert.equal(result.status === "done" ? result.goesOn : undefined, "empty 4");
});

test("only farmland left empty for want of seeds makes a farm go on, a partly tended one too", async () => {
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 5, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 4 } }];
  const tendWith = async (seeds: number, emptyFarmland: number, skipped: boolean) => {
    const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, ...(seeds > 0 ? [{ name: "wheat_seeds", count: seeds }] : [])]);
    runtime.tendAfter = { crops: { "wheat age 0": 20 }, emptyFarmland, dryFarmland: 0, water: 1 };
    if (skipped) runtime.tendSkipped = { "unreachable: no path": [{ x: 3, z: 3 }] };
    const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms }));
    assert.equal(result.status, "done", JSON.stringify(result));
    return result.status === "done" ? { goesOn: result.goesOn, partly: result.detail.includes(", partly: ") } : null;
  };
  assert.deepEqual(await tendWith(0, 4, true), { goesOn: "empty 4", partly: true });
  // The tend plants from what is carried: 30 seeds leave some over a 5x5 plot's 24 cells.
  assert.deepEqual(await tendWith(30, 4, false), { goesOn: undefined, partly: false }, "seeds left");
  assert.deepEqual(await tendWith(0, 0, false), { goesOn: undefined, partly: false }, "nothing empty");
});

test("cells a tend left as they were are counted by reason, not left as a list she never sees", async () => {
  // Live 2026-10-03: told "11 cells could not be farmed; see skipped", she guessed she needed a hoe, fetched one,
  // dropped the two she carried and fetched them again.
  const runtime = farmRuntime([{ name: "stone_hoe", count: 2 }, { name: "wheat_seeds", count: 20 }]);
  runtime.tendSkipped = { "not tillable (cobblestone)": [{ x: 1, z: 1 }, { x: 2, z: 1 }], "unreachable: no path": [{ x: 3, z: 3 }] };
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 5, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 0 } }];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms }));
  assert.equal(result.status, "done");
  const detail = result.status === "done" ? result.detail : "";
  assert.match(detail, /partly: .*; 3 cells left as they were: 2 not tillable \(cobblestone\), 1 unreachable: no path$/u);
  assert.doesNotMatch(detail, /see skipped/u);
  // Live 2026-10-03, minutes later: the same tend settled failed (no cell changed) and said "see skipped" again.
  runtime.tendSkippedStatus = "failed";
  const failed = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms }));
  assert.match(failed.status === "failed" ? failed.detail : "", /stopped: .*; 3 cells left as they were: 2 not tillable \(cobblestone\), 1 unreachable: no path$/u);
});

test("a plot whose ground is air says it is in a cave or over a pit, and to farm under the open sky", async () => {
  // Live 2026-10-09: Ayla, in a cave at y 10, farmed there 20 times, each "25 not tillable (air)".
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  runtime.groundTop = 9;
  runtime.tendSkipped = { "not tillable (air)": Array.from({ length: 25 }, (_, index) => ({ x: index % 5, z: Math.floor(index / 5) })) };
  runtime.tendSkippedStatus = "failed";
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5, x: 4, y: 10, z: 6 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /25 not tillable \(air\); there is no ground at y \d+ here \(a cave or a pit\): farm on grass or dirt under the open sky/u);
});

test("a farm she knows, asked for another crop: the crop asked is planted on empty farmland when carried", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "carrot", count: 6 }]);
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 9, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 70, ripe: 0, empty: 10 } }];
  await runStep({ skill: "farm", crop: "carrot", size: 9 }, contextFor(runtime, { farms }));
  assert.equal(runtime.submitted[0]!.input.plant, "carrot");
});

test("a farm next to her house is placed beside it: the site search moves the plot off the protected area (live 2026-10-10: her own house undone)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  const house = { regionId: 4, owner: "self", label: "small medieval house", min: { x: -3, y: 60, z: -3 }, max: { x: 3, y: 75, z: 3 } };
  runtime.areas = [house];
  const remembered: KnownFarm[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 9 }, contextFor(runtime, { self: "self", rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  const farmArea = runtime.areas.find((area) => area.label === "farm wheat_seeds")!;
  assert.deepEqual(overlapsOf([house], farmArea), []);
  assert.equal(remembered.length, 1);
});

/** Lists no protected area at the first read (the site search), the house at the next (after the walk to the site). */
class AreaAppearsLaterRuntime extends FakeRuntime {
  reads = 0;
  override async protectedRegions() {
    this.reads += 1;
    return this.reads === 1 ? [] : super.protectedRegions();
  }
}

test("an area that appears between the site search and the making of the farm is still refused by makeFarm, nothing protected", async () => {
  const runtime = new AreaAppearsLaterRuntime();
  runtime.simulateInventory = true;
  runtime.dropSources = { wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }] };
  runtime.areas = [{ regionId: 4, owner: "Tom", label: "tom's hut", min: { x: -3, y: 60, z: 0 }, max: { x: 3, y: 75, z: 8 } }];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /overlaps protected area #4 'tom's hut' \(owned by Tom\); the nearest plot clear of them/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "protect_region").length, 0);
  assert.deepEqual(calls(runtime), []);
});

// T18 (plan 2026-11-29-build-engine-stages-order-registry-a3): a plot asked 30 blocks from the bot names its nearest clear
// plot's way from the plot's middle, not from the bot.
test("a plot asked 30 blocks off that overlaps an area measures its nearest clear plot from the asked middle", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  // Wide enough that no plot within the site search (16) of the asked middle is clear, so the refusal names the nearest spot.
  runtime.areas = [{ regionId: 4, owner: "Tom", label: "tom's hut", min: { x: 5, y: 60, z: -25 }, max: { x: 55, y: 75, z: 25 } }];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 9, x: 30, y: 64, z: 0 }, contextFor(runtime, { self: "Ayla" }));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  // The clear middle -1 0 is 31 blocks west of the asked middle 30 0 (by hand); from the bot (0.5 0.5) it would read "2 blocks west".
  assert.ok(detail.includes("has its middle 31 blocks west of this plot's middle, at -1 64 0"), detail);
});

test("no clear plot near gives the nearest clear spot's coordinates and protects nothing (live 2026-10-10: her own house undone)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }]);
  // Wider than the site search (16) around the plot: only a spot beyond it, within the 32 of the nearest-spot search, is clear.
  runtime.areas = [{ regionId: 4, owner: "self", label: "small medieval house", min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 } }];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 9 }, contextFor(runtime, { self: "self" }));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /overlaps protected area #4 'small medieval house' \(yours.*the nearest plot clear of them has its middle \d+ blocks .*, at -?\d+ 64 -?\d+ \(clear of protected areas; its ground is checked when you farm there\): farm there/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "protect_region").length, 0);
  assert.deepEqual(calls(runtime), []);
});

test("a farm asked for the harvest plants its seed: wheat is fetched as wheat_seeds and says so", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "bucket", count: 1 }]);
  const missing = await runStep({ skill: "farm", crop: "wheat", size: 5 }, contextFor(runtime));
  assert.match(missing.status === "failed" ? missing.detail : "", /a 5x5 wheat_seeds farm needs 16 wheat_seeds .*get_items/u);
  assert.deepEqual(calls(runtime), []);

  const ready = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  const remembered: KnownFarm[] = [];
  const result = await runStep({ skill: "farm", crop: "wheat", size: 5 }, contextFor(ready, { rememberFarm: (farm) => remembered.push(farm) }));
  assert.equal(ready.submitted.find((call) => call.tool === "tend_crops")!.input.plant, "wheat_seeds");
  assert.equal(remembered[0]!.crop, "wheat_seeds");
  assert.match(result.status === "done" ? result.detail : "", /wheat is the harvest: planted wheat_seeds/u);
});

test("a crop that is its own seed is planted as it is, with no note", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "carrot", count: 20 }, { name: "water_bucket", count: 1 }]);
  const result = await runStep({ skill: "farm", crop: "carrot", size: 5 }, contextFor(runtime));
  assert.equal(runtime.submitted.find((call) => call.tool === "tend_crops")!.input.plant, "carrot");
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /harvest/u);
});

test("an item no crop grows from is no farm: the failure says so and nothing is protected", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "oak_log", count: 20 }, { name: "bucket", count: 1 }]);
  const result = await runStep({ skill: "farm", crop: "oak_log", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /oak_log grows on no crop: a farm is planted with what a crop drops whatever its age \(its seed\)/u);
  assert.deepEqual(runtime.submitted, []);
});

test("tending a known wheat farm asked for wheat plants wheat_seeds", async () => {
  const runtime = farmRuntime([{ name: "wheat_seeds", count: 6 }]);
  const farms: KnownFarm[] = [{ crop: "wheat_seeds", size: 5, centre: { x: 4, y: 63, z: 6 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 4 } }];
  const result = await runStep({ skill: "farm", crop: "wheat", size: 5 }, contextFor(runtime, { farms }));
  assert.equal(runtime.submitted[0]!.input.plant, "wheat_seeds");
  assert.match(result.status === "done" ? result.detail : "", /wheat is the harvest: planted wheat_seeds/u);
});

test("a new farm is not made on stone: the plot behind her is stone, so the nearest grass patch is used instead", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  // Soil level 63 is stone everywhere in reach, except a grass patch 6 blocks east of the plot behind her.
  for (let x = -20; x <= 20; x += 1) for (let z = -12; z <= 20; z += 1) runtime.world.set(`${x},63,${z}`, x >= 4 && x <= 14 && z >= -1 && z <= 9 ? "grass_block" : "stone");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  const tend = runtime.submitted.find((call) => call.tool === "tend_crops")!.input;
  assert.ok(Number(tend.x1) >= 4 && Number(tend.x2) <= 14, JSON.stringify(tend));
});

test("a new farm on stone with no tillable ground near is refused with the reason, nothing protected or tended", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  for (let x = -20; x <= 20; x += 1) for (let z = -12; z <= 20; z += 1) runtime.world.set(`${x},63,${z}`, "stone");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /no ground to farm within .*25 stone.*open sky/u);
  assert.deepEqual(calls(runtime), []);
  assert.deepEqual(runtime.areas, []);
});

test("a new farm under a roof is refused: a cave floor of dirt is not open to the sky", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  for (let x = -20; x <= 20; x += 1) for (let z = -12; z <= 20; z += 1) runtime.world.set(`${x},66,${z}`, "stone");
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /roofed/u);
});

test("a remembered farm standing on stone is not tended again", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  for (let x = -20; x <= 20; x += 1) for (let z = -12; z <= 20; z += 1) runtime.world.set(`${x},63,${z}`, "stone");
  const known: KnownFarm = { crop: "wheat_seeds", size: 5, centre: { x: 0, y: 63, z: 4 }, madeAt: "2026-10-14T00:00:00Z", tendedAt: "2026-10-14T00:00:00Z", state: { planted: 0, ripe: 0, empty: 0 } };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms: [known] }));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /no ground to farm/u);
  assert.deepEqual(calls(runtime), []);
});

test("a remembered farm on stone does not shadow the farm made since: the one on soil is tended (run 13 review)", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }]);
  for (let x = -6; x <= 2; x += 1) for (let z = -2; z <= 10; z += 1) runtime.world.set(`${x},63,${z}`, "stone");
  const made = { crop: "wheat_seeds", size: 5, madeAt: "2026-10-14T00:00:00Z", tendedAt: "2026-10-14T00:00:00Z", state: { planted: 0, ripe: 0, empty: 0 } };
  const stale: KnownFarm = { ...made, centre: { x: 0, y: 63, z: 4 } };
  const good: KnownFarm = { ...made, centre: { x: 5, y: 63, z: -3 } };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms: [stale, good] }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["tend_crops"]);
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "tend_crops")!.input, { x1: 3, z1: -5, x2: 7, z2: -1, y: 63, plant: "wheat_seeds" });
});

test("a remembered farm in chunks that are not loaded is kept, not replaced by a new farm", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }]);
  for (let x = -6; x <= 6; x += 1) for (let z = -2; z <= 10; z += 1) runtime.world.set(`${x},63,${z}`, "unloaded");
  const known: KnownFarm = { crop: "wheat_seeds", size: 5, centre: { x: 0, y: 63, z: 4 }, madeAt: "t0", tendedAt: "t0", state: { planted: 20, ripe: 0, empty: 0 } };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { farms: [known] }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(calls(runtime), ["tend_crops"]);
});

/** A runtime standing `east` blocks east of the origin: its new farm is a plot in the chunk there (the game's chunk is 16 wide). */
function farmRuntimeAt(east: number, inventory: { name: string; count: number }[]): FakeRuntime {
  const runtime = farmRuntime(inventory);
  runtime.snapshot = { ...runtime.snapshot, position: { x: east + 0.5, y: 64, z: 0.5 } };
  return runtime;
}

const haveForFarm = [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }];
const farmWith = async (runtime: FakeRuntime, soil: TillFacts) => runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { soil }));

test("a till that failed on a block name at two places is remembered, and a later success forgets it (SF2, SKL-02)", async () => {
  const soil = new TillFacts();
  // One failed cell on dirt (a block on top, lag) and one on podzol, on the plot in chunk 0: nothing is refused.
  const once = farmRuntime(haveForFarm);
  once.tendUntillable = { dirt: [{ x: 1, z: 1 }], podzol: [{ x: 1, z: 2 }] };
  once.tendSkipped = { "not tillable (dirt)": [{ x: 1, z: 1 }], "not tillable (podzol)": [{ x: 1, z: 2 }], "unreachable: no path": [{ x: 3, z: 3 }] };
  await farmWith(once, soil);
  assert.deepEqual([soil.refuses("dirt"), soil.refuses("podzol"), soil.refuses("unreachable: no path")], [false, false, false]);
  // Podzol failing on a plot in another chunk is a second place: refused; dirt stays soil.
  const elsewhere = farmRuntimeAt(40, haveForFarm);
  elsewhere.tendUntillable = { podzol: [{ x: 42, z: 2 }] };
  await farmWith(elsewhere, soil);
  assert.deepEqual([soil.refuses("podzol"), soil.refuses("dirt")], [true, false]);
  // A till that worked on podzol later forgets the failures.
  const worked = farmRuntime(haveForFarm);
  worked.tendTilledSoil = { podzol: 3 };
  await farmWith(worked, soil);
  assert.equal(soil.refuses("podzol"), false);
});

test("many untillable cells of one plot in one call, and two bots tending one plot, are one place: the name stays soil (SKL-02)", async () => {
  const soil = new TillFacts();
  const many = farmRuntime(haveForFarm);
  many.tendUntillable = { grass_block: [{ x: -1, z: 2 }, { x: 0, z: 2 }, { x: 1, z: 2 }, { x: 2, z: 2 }, { x: 1, z: 3 }] };
  await farmWith(many, soil);
  assert.equal(soil.refuses("grass_block"), false);
  // A second bot tending the same plot (the facts are shared by every bot of the process) adds no new place.
  const second = farmRuntime(haveForFarm);
  second.tendUntillable = { grass_block: [{ x: 0, z: 3 }, { x: 1, z: 4 }] };
  await farmWith(second, soil);
  assert.equal(soil.refuses("grass_block"), false);
  // Next action from that state: the farm is still made on grass.
  const next = farmRuntime(haveForFarm);
  const result = await farmWith(next, soil);
  assert.equal(result.status, "done", JSON.stringify(result));
});

test("a hoe that broke mid-plot teaches nothing: dirt stays soil and the next farm on dirt is made (V1)", async () => {
  const have = [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }];
  const soil = new TillFacts();
  const broke = farmRuntime(have);
  broke.tendSkipped = { "no hoe left": [{ x: 1, z: 1 }, { x: 2, z: 1 }, { x: 3, z: 1 }] };
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(broke, { soil }));
  assert.equal(soil.refuses("dirt"), false);
  // A use that timed out on three dirt cells, and the old reason text, teach nothing either.
  const timedOut = farmRuntime(have);
  timedOut.tendSkipped = { "till failed: not confirmed": [{ x: 1, z: 1 }, { x: 2, z: 1 }, { x: 3, z: 1 }], "not tillable (dirt)": [{ x: 1, z: 2 }, { x: 2, z: 2 }] };
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(timedOut, { soil }));
  assert.equal(soil.refuses("dirt"), false);
  const next = farmRuntime(have);
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(next, { soil }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(calls(next).includes("tend_crops"));
  // Cells a hoe really was used on without a change, at two places, still refuse the name (T5 behaviour kept).
  const real = farmRuntime(have);
  real.tendUntillable = { dirt: [{ x: 1, z: 1 }, { x: 2, z: 1 }] };
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(real, { soil }));
  assert.equal(soil.refuses("dirt"), false);
  const realElsewhere = farmRuntimeAt(40, have);
  realElsewhere.tendUntillable = { dirt: [{ x: 41, z: 1 }] };
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(realElsewhere, { soil }));
  assert.equal(soil.refuses("dirt"), true);
});

test("farm carrot with 3 carried plants 3 cells: one carried carrot plants one cell (N1)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "carrot", count: 3 }, { name: "water_bucket", count: 1 }]);
  const result = await runStep({ skill: "farm", crop: "carrot", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(runtime.submitted.find((call) => call.tool === "tend_crops")!.input.plant, "carrot");
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "carrot"), undefined);
});

test("farm carrot with none carried names where a first one comes from, not get_items (N1)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "water_bucket", count: 1 }]);
  runtime.mobDrops = { carrot: [{ mob: "zombie", chance: 0.025, hostile: true }] };
  const result = await runStep({ skill: "farm", crop: "carrot", size: 5 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /zombie/u);
  assert.doesNotMatch(detail, /fetch exactly those with get_items/u);
  assert.deepEqual(calls(runtime), []);
  // A crop with a wild source (seeds from grass) still says to fetch it with get_items: that works.
  runtime.dropSources = { ...runtime.dropSources, wheat_seeds: [{ block: "short_grass", chance: 0.125, planted: false }, { block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }] };
  const seeds = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime));
  assert.match(seeds.status === "failed" ? seeds.detail : "", /get_items/u);
});

test("the farm's walk keeps an unfinished house's blocks: its bill by count, so the walk lays none of what the walls still take (plan 2026-11-14 Task 7b)", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  const unfinished = { kind: "small medieval house", template: "medieval-small", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 0, prepared: true, materials: {} };
  runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path." };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5, x: 40, y: 64, z: 4 }, contextFor(runtime, { building: { unfinished } }));
  const walks = runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input);
  assert.equal(result.status, "failed", "the could-not-reach-the-site failure stays");
  assert.ok(walks.length >= 1, "the farm is walked to");
  const reserved = walks[0]!.reserve_items as { item: string; count: number }[];
  assert.ok(reserved.some((entry) => entry.item === "cobblestone" && entry.count > 0), `the walk reserves the house's cobblestone: ${JSON.stringify(walks[0])}`);
  assert.equal(walks[0]!.keep_items, undefined, "counts, not names: a spare may bridge");
});

test("a farm's walk with no unfinished house keeps nothing", async () => {
  const runtime = farmRuntime([{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path." };
  await runStep({ skill: "farm", crop: "wheat_seeds", size: 5, x: 40, y: 64, z: 4 }, contextFor(runtime));
  const walk = runtime.submitted.find((call) => call.tool === "navigate")!.input;
  assert.equal(walk.reserve_items, undefined);
  assert.equal(walk.keep_items, undefined);
});

// T5a (plan 2026-12-10-order-completion): the asker is named when an order is on; with none, the refusal asks nobody.
test("a farm with no clear plot anywhere names the asker only when an order is on (plan 2026-12-10-order-completion T5a)", async () => {
  const everywhere = { owner: "Tom", kind: "area", pending: false, dimension: "minecraft:overworld", min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 120, z: 60 }, sign: { x: -61, y: 65, z: -60 }, lines: ["Tom", "", "", ""] } as const;
  const inventory = [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }];
  const asked = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(farmRuntime(inventory), { claims: [everywhere], requester: "Mira" }));
  assert.match(asked.status === "failed" ? asked.detail : "", /no plot clear of protected areas and claimed places within \d+ blocks: give the order up saying why: Mira hears your reason, or farm somewhere else/u);
  const alone = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(farmRuntime(inventory), { claims: [everywhere] }));
  const detail = alone.status === "failed" ? alone.detail : "";
  assert.match(detail, /no plot clear of protected areas and claimed places within \d+ blocks: farm somewhere else/u);
  assert.doesNotMatch(detail, /whoever asked you|ask whoever/u);
});

test("a farm with no plot clear of another's claim nearby names the claim, the nearest clear plot and ignore_claims; with ignore_claims it is made there (plan 2026-11-25-sign-claims T7b)", async () => {
  // Wider than the site search (16) around the plot: only a spot beyond it, within the 32 of the nearest-spot search, is clear.
  const claim = { owner: "Tom", kind: "area", pending: false, dimension: "minecraft:overworld", min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 }, sign: { x: 0, y: 65, z: 0 }, lines: ["Tom", "", "", ""] } as const;
  const inventory = [{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }];
  const kept = farmRuntime(inventory);
  const refused = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(kept, { claims: [claim] }));
  const detail = refused.status === "failed" ? refused.detail : "";
  assert.match(detail, /overlaps a place claimed by a sign \("Tom", sign at 0 65 0\)/u);
  assert.match(detail, /the nearest plot clear of them has its middle \d+ blocks .*, at -?\d+ 64 -?\d+ \(clear of protected areas and claimed places/u);
  assert.match(detail, /"ignore_claims":true/u);
  assert.deepEqual(kept.submitted, [], "nothing protected, nothing dug");

  const ignored = farmRuntime(inventory);
  const made = await runStep(stepSchema.parse({ skill: "farm", crop: "wheat_seeds", size: 5, ignore_claims: true }), contextFor(ignored, { claims: [claim] }));
  assert.equal(made.status, "done", JSON.stringify(made));
  assert.deepEqual(ignored.areas.map((area) => [area.label, area.min, area.max]), [["farm wheat_seeds", { x: -3, y: 62, z: 1 }, { x: 3, y: 65, z: 7 }]]);
});

test("a farm plot inside another bot's area is refused naming it, and the plot offered is clear of it (plan 2026-11-25-sign-claims-a3 T14)", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }]);
  // Wider than the site search (16) around the plot: only a spot beyond it, within the 32 of the nearest-spot search, is clear.
  const area = { regionId: -1, holder: "Ayla", owner: "Ayla", label: "ayla's field", min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 } };
  runtime.peers = [area];
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { self: "Bruno" }));
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /overlaps protected area "ayla's field" of another bot \(held by "Ayla", owner "Ayla"\)/u);
  assert.doesNotMatch(detail, /ignore_claims/u);
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
  const [, x, y, z] = /at (-?\d+) (-?\d+) (-?\d+) \(clear of protected areas/u.exec(detail)!;
  const offered = farmBox(farmPlot({ x: Number(x), y: Number(y) - 1, z: Number(z) }, 5));
  assert.deepEqual(overlapsOf([area], offered), [], `the plot offered keeps clear of the area: ${detail}`);
});

test("a farm site over a protected area and a claim names both and never offers ignore_claims, which would not lift the area", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "bucket", count: 1 }]);
  // Both wider than the site search (16) around the plot, so no plot near is clear of either.
  runtime.areas = [{ regionId: 4, owner: "Steve", label: "steve's field", min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 } }];
  const claim = { owner: "Tom", kind: "area", pending: false, dimension: "minecraft:overworld", min: { x: -25, y: 60, z: -25 }, max: { x: 25, y: 75, z: 25 }, sign: { x: 0, y: 65, z: 0 }, lines: ["Tom", "", "", ""] } as const;
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { claims: [claim] }));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /overlaps protected area #4 'steve's field' \(owned by Steve\) and .*claimed by a sign \("Tom", sign at 0 65 0\)/u);
  assert.doesNotMatch(detail, /ignore_claims/u);
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
});

test("a claim that appears between the site search and the making of the farm is still refused by makeFarm, nothing protected", async () => {
  const runtime = farmRuntime([{ name: "stone_hoe", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }]);
  const claims: SignClaimFact[] = [];
  const protectedRegions = runtime.protectedRegions.bind(runtime);
  let reads = 0;
  // The agent refreshes its list in place: Tom's claim is read after the site search (the first read), before the farm is made.
  runtime.protectedRegions = async () => {
    const areas = await protectedRegions();
    reads += 1;
    if (reads === 2) claims.push({ owner: "Tom", kind: "structure", pending: false, dimension: "minecraft:overworld", min: { x: -3, y: 60, z: 0 }, max: { x: 3, y: 75, z: 8 }, sign: { x: -4, y: 65, z: 0 }, lines: ["Tom", "", "", ""] });
    return areas;
  };
  const result = await runStep({ skill: "farm", crop: "wheat_seeds", size: 5 }, contextFor(runtime, { claims }));
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.detail : "", /overlaps a place claimed by a sign \("Tom", sign at -4 65 0\); the nearest plot clear of them/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "protect_region").length, 0);
});
