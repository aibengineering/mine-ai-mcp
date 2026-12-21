// Tests of the one-action skills: the collect_block step (what it asks of the tool, and the next step after the tool passed
// claimed blocks over), what the go_to, go_to_player walks say of the protected areas they dug out of (plan
// 2026-11-29-destructive-orders-rest-a1 T6), walkKeeping's `observe` of every walk it sends, and the walk's tool losses.
import assert from "node:assert/strict";
import test from "node:test";
import { navigateOutcomes } from "#src/actions/navigate/contract.js";
import { stepKey, stepSchema, type Step } from "../actions.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, TEMPLATES_WITH_HIGH_ROOF } from "../testing.ts";
import { walkKeeping } from "../walks.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { wearGained } from "./single-action.ts";

/** The runtime's failure when every oak_log in reach lay inside another's claim (src/actions/collect-block/contract.ts `claimsPassedOver`). */
const CLAIMS_PASSED_OVER = "[NO_REACHABLE_MATCHING_TARGETS] Every loaded oak_log block was found but none could be reached. Last routing stop: inside a place claimed by a sign (\"Tom\"); set ignore_claims: true to take them anyway, or look elsewhere";

const collectInputs = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "collect_block").map((call) => call.input);

test("after the tool passed claimed blocks over, the collect_block step with ignore_claims reaches the tool with ignore_claims: true", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.collect_block = { error: CLAIMS_PASSED_OVER };
  const refused = await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log", count: 2 }), contextFor(runtime));
  assert.equal(refused.status, "failed");
  assert.deepEqual(collectInputs(runtime)[0], { block_name: "oak_log", count: 2, max_distance: 64 }, "absent unless asked");
  assert.match(refused.status === "failed" ? refused.detail : "", /set ignore_claims: true to take them anyway/u);
  const taken = await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log", count: 2, ignore_claims: true }), contextFor(runtime));
  assert.equal(taken.status, "done");
  assert.deepEqual(collectInputs(runtime).at(-1), { block_name: "oak_log", count: 2, max_distance: 64, ignore_claims: true });
});

// The areas a walk dug out of (plan 2026-11-29-destructive-orders-rest-a1 T6): a peer's area names its holder only, a stored one its id.
const peerArea = { heldBy: "Tom", regionId: null, owner: "Someone", peer: true };
const ownStored = { heldBy: "Ayla", regionId: 4, owner: "Someone", peer: false };
const at = { x: 0, y: 64, z: 0 };
const navigation = (...regionsOpened: readonly unknown[]) => ({ navigation: { regionsOpened } });
const NO_PATH = "[NAVIGATION_STOPPED] Pathfinder stopped: no path.";
const navigates = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "navigate");

/** An unfinished small medieval house: its keep holds the blocks its cells out of reach stand on, so a no-path walk relaxes it. */
const UNFINISHED_HOUSE = { unfinished: { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 2, prepared: true, materials: { roof: "oak_planks" } } };

interface WalkAnswer {
  readonly status: "succeeded" | "failed";
  readonly error: string | null;
  readonly result?: Record<string, unknown>;
}

/** Each navigate settles with the next of `answers`, then as succeeded with no evidence (`failNext` gives only one failure). */
function answerWalksInOrder(runtime: FakeRuntime, answers: readonly WalkAnswer[]): void {
  const submit = runtime.submit.bind(runtime);
  const queue = [...answers];
  runtime.submit = async (tool, input) => {
    if (tool !== "navigate") return submit(tool, input);
    runtime.submitted.push({ tool, input });
    const next: WalkAnswer = queue.shift() ?? { status: "succeeded", error: null };
    return { state: "settled", actionId: "walk", ...next };
  };
}

const withTom = (runtime: FakeRuntime) => {
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 5, y: 64, z: 5 } }] };
  return runtime;
};

const AREA_ROWS: readonly { readonly name: string; readonly step: Record<string, unknown>; readonly walk: WalkAnswer; readonly status: "done" | "failed"; readonly detail: string }[] = [
  { name: "go_to succeeded", step: { skill: "go_to", ...at }, walk: { status: "succeeded", error: null, result: navigation(ownStored) }, status: "done", detail: "reached 0 64 0; opened Ayla's protected area #4 (owner Someone) to leave it" },
  { name: "go_to failed", step: { skill: "go_to", ...at }, walk: { status: "failed", error: "[NAVIGATION_FAILED] x", result: navigation(peerArea) }, status: "failed", detail: "[NAVIGATION_FAILED] x; opened Tom's protected area (owner Someone) to leave it" },
  { name: "go_to_player succeeded", step: { skill: "go_to_player", player: "Tom" }, walk: { status: "succeeded", error: null, result: navigation(peerArea) }, status: "done", detail: "reached Tom; opened Tom's protected area (owner Someone) to leave it" },
  { name: "go_to_player failed", step: { skill: "go_to_player", player: "Tom" }, walk: { status: "failed", error: "[NAVIGATION_FAILED] x", result: navigation(peerArea) }, status: "failed", detail: "[NAVIGATION_FAILED] x; opened Tom's protected area (owner Someone) to leave it" },
  { name: "two areas in one result, in the result's order", step: { skill: "go_to", ...at }, walk: { status: "succeeded", error: null, result: navigation(ownStored, peerArea) }, status: "done", detail: "reached 0 64 0; opened Ayla's protected area #4 (owner Someone) to leave it; opened Tom's protected area (owner Someone) to leave it" },
  { name: "go_to with no opened area keeps its plain words", step: { skill: "go_to", ...at }, walk: { status: "succeeded", error: null, result: {} }, status: "done", detail: "reached 0 64 0" },
  { name: "go_to_player with no opened area keeps its plain words", step: { skill: "go_to_player", player: "Tom" }, walk: { status: "succeeded", error: null, result: {} }, status: "done", detail: "reached Tom" },
];

for (const row of AREA_ROWS) {
  test(`${row.name}: the step says the areas its walk opened to leave`, async () => {
    const runtime = withTom(new FakeRuntime());
    answerWalksInOrder(runtime, [row.walk]);
    assert.deepEqual(await runStep(stepSchema.parse(row.step), contextFor(runtime)), { status: row.status, detail: row.detail });
  });
}

test("go_to whose relaxed second walk opened nothing still says the area its first walk opened to leave", async () => {
  const runtime = new FakeRuntime();
  // The house's stand blocks (dirt, carried) are scaffold: the keep's scaffold is what the relaxed walk gives up.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_planks", count: 49 }, { name: "dirt", count: 5 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  answerWalksInOrder(runtime, [{ status: "failed", error: NO_PATH, result: navigation(ownStored) }, { status: "succeeded", error: null }]);
  const outcome = await runStep(stepSchema.parse({ skill: "go_to", ...at }), contextFor(runtime, { style: "medieval", building: UNFINISHED_HOUSE, templates: TEMPLATES_WITH_HIGH_ROOF }));
  assert.equal(navigates(runtime).length, 2, "the relaxed walk ran");
  assert.deepEqual(outcome, { status: "done", detail: "reached 0 64 0; opened Ayla's protected area #4 (owner Someone) to leave it" });
});

test("go_to names each area once when its two walks opened overlapping sets", async () => {
  const runtime = new FakeRuntime();
  // The house's stand blocks (dirt, carried) are scaffold: the keep's scaffold is what the relaxed walk gives up.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_planks", count: 49 }, { name: "dirt", count: 5 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  answerWalksInOrder(runtime, [{ status: "failed", error: NO_PATH, result: navigation(ownStored) }, { status: "succeeded", error: null, result: navigation(ownStored, peerArea) }]);
  const outcome = await runStep(stepSchema.parse({ skill: "go_to", ...at }), contextFor(runtime, { style: "medieval", building: UNFINISHED_HOUSE, templates: TEMPLATES_WITH_HIGH_ROOF }));
  assert.equal(navigates(runtime).length, 2, "the relaxed walk ran");
  assert.deepEqual(outcome, {
    status: "done",
    detail: "reached 0 64 0; opened Ayla's protected area #4 (owner Someone) to leave it; opened Tom's protected area (owner Someone) to leave it",
  });
});

test("walkKeeping's observe gets the outcome of each navigate it sends, the failed first and the relaxed one after", async () => {
  const runtime = new FakeRuntime();
  // A bot carrying 5 cobblestone, kept by name: the first walk finds no path, the relaxed keep frees the stone for the second.
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 5 }] };
  runtime.failNext.navigate = { error: NO_PATH, result: navigation(ownStored) };
  const observed: { status: string; error: string | null }[] = [];
  const outcome = await walkKeeping(contextFor(runtime), at, "Walk to the site.", { items: ["cobblestone"], reserve: [], scaffold: [] }, [], 1, (seen) => observed.push(seen));
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(observed.map((seen) => [seen.status, seen.error]), [["failed", NO_PATH], ["succeeded", null]]);
  assert.equal(navigates(runtime).length, 2);
});

// One-action skills keep the walk's tool losses in both successful and failed model details.
test("equip best sends best to the runtime", async () => {
  const runtime = new FakeRuntime();
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "equip")?.input, { best: true });
  assert.deepEqual(result, { status: "done", detail: "wore the best carried gear" });
});

// The equip evidence as the runtime answers `equip best` (`src/actions/equip/contract.ts:82-97`, `equip.ts:246-259`).
const incomplete = "[EQUIP_INCOMPLETE] 1 of 2 items could not be equipped.";
const sourceMismatch = "[EQUIP_SOURCE_MISMATCH] Slot 9 contains nothing, not iron_boots.";
const helmet = { item: "iron_helmet", destination: "head", equipped: true };
const boots = { item: "iron_boots", destination: "feet", equipped: false, error: sourceMismatch };
const bestAnswer = (status: "succeeded" | "partial" | "failed", equipped: readonly unknown[], head: string | null = null, hand: string | null = null) => ({
  status,
  ...(status !== "succeeded" && { error: incomplete }),
  equip: { equipped, equipment: { hand, offHand: null, head, torso: null, legs: null, feet: null } },
});

const bestCases: readonly { readonly name: string; readonly answer: unknown; readonly failed: boolean; readonly detail: string }[] = [
  { name: "nothing better says so", answer: bestAnswer("succeeded", []), failed: false, detail: "nothing better is carried" },
  { name: "names every item it wore", answer: bestAnswer("succeeded", [helmet, { item: "iron_sword", destination: "hand", equipped: true }], "iron_helmet", "iron_sword"), failed: false, detail: "wore iron_helmet, iron_sword" },
  { name: "partial keeps failed and names both halves", answer: bestAnswer("partial", [helmet, boots], "iron_helmet"), failed: true, detail: `${incomplete}; wore iron_helmet; could not wear iron_boots: ${sourceMismatch}` },
  { name: "failed with every item refused names each", answer: bestAnswer("failed", [boots]), failed: true, detail: `${incomplete}; could not wear iron_boots: ${sourceMismatch}` },
  { name: "a result it cannot read keeps the old text", answer: { status: "succeeded", nonsense: true }, failed: false, detail: "wore the best carried gear" },
];

for (const { name, answer, failed, detail } of bestCases) test(`equip best ${name}`, async () => {
  const runtime = new FakeRuntime();
  const status = (answer as { status: string }).status;
  if (failed) runtime.failNext.equip = { error: incomplete, status: status as "failed" | "partial", result: answer as Record<string, unknown> };
  else runtime.succeedNext.equip = { result: answer as Record<string, unknown> };
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(result, { status: failed ? "failed" : "done", detail });
});

test("equip best failed without evidence keeps the runtime error", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.equip = { error: "[EQUIP_NOT_CARRIED] No iron_sword is carried." };
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "[EQUIP_NOT_CARRIED] No iron_sword is carried." });
});

test("equip best aborted during the call is stopped", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.succeedNext.equip = { result: bestAnswer("succeeded", []), effect: () => controller.abort() };
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime, { signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
});

for (const failed of [false, true]) test(`go_to ${failed ? "failed" : "done"} detail ends with every loss on the way`, async () => {
  const runtime = new FakeRuntime();
  const result = { status: failed ? "failed" : "succeeded", navigation: { toolsLost: [
    { item: "iron_pickaxe", class: "pickaxe", remaining: "wooden_pickaxe" },
    { item: "wooden_shovel", class: "shovel", remaining: null },
  ] } };
  if (failed) runtime.failNext.navigate = { error: "[NAVIGATION_NO_PATH] blocked", result };
  else runtime.succeedNext.navigate = { result, effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 12, y: 60, z: 2 } }; } };
  const outcome = await runStep({ skill: "go_to", x: 12, y: 60, z: 2 }, contextFor(runtime));
  assert.equal(outcome.status, failed ? "failed" : "done");
  assert.match("detail" in outcome ? outcome.detail : "", /; iron_pickaxe broke on the way; wooden_pickaxe remains; wooden_shovel broke on the way; no shovel remains$/u);
  if (failed) assert.match("detail" in outcome ? outcome.detail : "", /^\[NAVIGATION_NO_PATH\]/u);
});

// A go_to with x z alone walks to the open floor there (spec D1, Task 1 of plan 2026-12-11-l5-death-trips-a2): the status read gives the height `near_y` picks by.
const endAt = (x: number, y: number, z: number) => ({ navigation: { end: { x, y, z }, toolsLost: [] } });

// Rows: the feet height, the near_y sent (its floor, truncation would give -40 for -40.3), the floor walked to, the detail.
test("go_to x z sends the feet height's floor as near_y, above ground and underground", async () => {
  const rows = [[71.9, 71, 66, "reached 40 66 12"], [-40.3, -41, -41, "reached 40 -41 12"]] as const;
  for (const [feetY, nearY, endY, detail] of rows) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 3.7, y: feetY, z: -2.2 } };
    runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, endY, 12.5) } };
    const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime));
    // `open_floor` (plan 2026-12-11-l5-death-trips-a2 Task 1): the walk ends on the open floor of the column, never a cave floor of it.
    assert.deepEqual(runtime.submitted.find((call) => call.tool === "navigate")?.input, { x: 40, z: 12, near_y: nearY, open_floor: true, range: 1 });
    assert.deepEqual(result, { status: "done", detail });
  }
});

test("go_to with y sends the block it names and no open_floor", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, -41, 12.5) } };
  await runStep({ skill: "go_to", x: 40, y: -41, z: 12 }, contextFor(runtime));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "navigate")?.input, { x: 40, y: -41, z: 12, range: 1 });
});

test("go_to x z whose walk answers no end says the ground it reached", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = { result: { status: "succeeded" } };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "reached the ground at 40 12" });
});

test("go_to x z whose status read throws fails and sends no walk", async () => {
  const runtime = new FakeRuntime();
  runtime.status = async () => { throw new Error("transport closed"); };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "could not read where you stand: transport closed" });
  assert.equal(runtime.submitted.some((call) => call.tool === "navigate"), false);
});

test("go_to x z stopped during the status read is stopped and sends no walk", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  const held = runtime.holdNextStatus();
  const pending = runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime, { signal: controller.signal }));
  // The status read must start before any walk: a run that ends first (the old code walks with no read) fails this named assert, not a hang.
  const first = await Promise.race([held.started.then(() => "status read began"), pending.then(() => "run ended first")]);
  assert.equal(first, "status read began");
  controller.abort();
  held.release();
  assert.deepEqual(await pending, { status: "stopped" });
  assert.equal(runtime.submitted.some((call) => call.tool === "navigate"), false);
});

test("go_to x z whose status read throws after a stop is stopped and sends no walk", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.status = async () => { controller.abort(); throw new Error("transport closed"); };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime, { signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
  assert.equal(runtime.submitted.some((call) => call.tool === "navigate"), false);
});

test("go_to x z that ends underground is followed by a go_to with y from there", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 3.7, y: -40.3, z: -2.2 } };
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, -41, 12.5) } };
  assert.deepEqual(await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime)), { status: "done", detail: "reached 40 -41 12" });
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, 66, 12.5) } };
  assert.deepEqual(await runStep({ skill: "go_to", x: 40, y: 66, z: 12 }, contextFor(runtime)), { status: "done", detail: "reached 40 66 12" });
});

test("go_to x z stopped during the walk is stopped", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, 66, 12.5) }, effect: () => controller.abort() };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime, { signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
});

test("go_to x z refused for water keeps the refusal code", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.navigate = { error: "[NAVIGATION_TARGET_WATER] (40, 12) is water with no shore within reach" };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match("detail" in result ? result.detail : "", /^\[NAVIGATION_TARGET_WATER\]/u);
});

test("go_to with y refused for no footing offers the same x z without y", async () => {
  const runtime = new FakeRuntime();
  const error = navigateOutcomes.unsupportedTarget({ x: -584, y: 70, z: 168 }, 1, 64);
  runtime.failNext.navigate = { error };
  const step: Step = { skill: "go_to", x: -584, y: 70, z: 168 };
  const result = await runStep(step, contextFor(runtime));
  const offer = `{"skill":"go_to","x":-584,"z":168} (no "y") walks to the open floor there`;
  assert.deepEqual(result, { status: "failed", detail: `${error}; ${offer}` });
  // The next action taken from that detail parses, has no y, and is a different step from the refused one.
  const offered = stepSchema.parse(JSON.parse(offer.slice(0, offer.indexOf("}") + 1)));
  assert.equal("y" in offered, false);
  assert.notEqual(stepKey(offered), stepKey(step));
});

test("go_to with y gets the offer from the outcome's code, not from its text (review 2026-12-12 homes S2)", async () => {
  const offer = `{"skill":"go_to","x":-584,"z":168} (no "y") walks to the open floor there`;
  // A seam, not a runtime answer: on every real path a settled failure's `code` is its text's bracket prefix (`body.ts` `errorCode`) and
  // a runtime refusal never carries this code. The refused state is the one the fake can give with a code and no bracketed text, so
  // it pins the decision to `outcome.code` (red on the old text test). The real-shape proof is the settled test above.
  const refused = new FakeRuntime();
  refused.refuseNext = { state: "refused", code: "NAVIGATION_TARGET_UNSUPPORTED", error: "no footing at that height", activeActionId: null, unretrievedActionId: null };
  const byCode = await runStep({ skill: "go_to", x: -584, y: 70, z: 168 }, contextFor(refused));
  assert.deepEqual(byCode, { status: "failed", detail: `NAVIGATION_TARGET_UNSUPPORTED: no footing at that height; ${offer}` });
  // Guard, green before and after the change: a text that only quotes the code (its own code is another one, or none) gets no offer.
  for (const error of ["[NAVIGATION_TARGET_WATER] not [NAVIGATION_TARGET_UNSUPPORTED]", "the route said [NAVIGATION_TARGET_UNSUPPORTED] once"]) {
    const quoted = new FakeRuntime();
    quoted.failNext.navigate = { error };
    assert.deepEqual(await runStep({ skill: "go_to", x: -584, y: 70, z: 168 }, contextFor(quoted)), { status: "failed", detail: error });
  }
});

test("go_to with y refused for water keeps its text", async () => {
  const runtime = new FakeRuntime();
  const error = "[NAVIGATION_TARGET_WATER] x";
  runtime.failNext.navigate = { error };
  const result = await runStep({ skill: "go_to", x: 40, y: 64, z: 12 }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: error });
});

// A piece a step gained is worn after the step, failed or not (plan 2026-12-13-l6fix-armour T4); a stop sends no read and no equip.
const chestplateGained = { slot: "torso" as const, item: "iron_chestplate", sourceSlot: 12 };
const failedStep = { status: "failed" as const, detail: "[TOOL_TIER_LOST] stone_axe was lost; no axe remains." };

// The red test: a piece gained by a failed step is worn and the failed status kept. Its tail: on the snapshot the equip leaves, a second wear sends no second equip.
test("wearGained wears a piece gained by a failed step, keeps the failed status, and sends no second equip on the worn snapshot", async () => {
  const runtime = new FakeRuntime();
  const before = await runtime.status();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_chestplate", count: 1 }], gearBetter: [chestplateGained] };
  // The worn answer of `equip` (**unverified**: our unit test on the fake, src/actions/equip/equip.test.ts:158; no equip contract
  // check under tests/minecraft/contract yet): the piece leaves the carried slots and no gearBetter entry names it.
  runtime.succeedEffects.equip = () => { runtime.snapshot = { ...runtime.snapshot, inventory: [], gearBetter: [] }; };
  const context = contextFor(runtime);
  assert.deepEqual(await wearGained(context, before, failedStep), { status: "failed", detail: `${failedStep.detail}; wore iron_chestplate` });
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "equip").map((call) => call.input), [{ items: [{ item_name: "iron_chestplate", source_slot: 12 }] }]);
  // Guard, green before and after the change for this tail: a second wear on the worn snapshot sends no second equip.
  const worn = await runtime.status();
  assert.deepEqual(await wearGained(context, worn, failedStep), failedStep);
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 1);
});

// Guard, green before and after the change: a stopped step is returned at once, with no read and no equip.
test("wearGained after a stopped step sends no status read and no equip", async () => {
  const runtime = new FakeRuntime();
  const before = await runtime.status();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_chestplate", count: 1 }], gearBetter: [chestplateGained] };
  let reads = 0;
  runtime.status = async () => { reads++; return runtime.snapshot; };
  assert.deepEqual(await wearGained(contextFor(runtime), before, { status: "stopped" }), { status: "stopped" });
  assert.equal(reads, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 0);
});
