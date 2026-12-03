// Tests of the one-action skills: the collect_block step (what it asks of the tool, and the next step after the tool passed
// claimed blocks over), and what the go_to, go_to_player walks say of the protected areas they dug out of (plan
// 2026-11-29-destructive-orders-rest-a1 T6), and walkKeeping's `observe` of every walk it sends.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, TEMPLATES_WITH_HIGH_ROOF } from "../testing.ts";
import { walkKeeping } from "../walks.ts";
import { contextFor } from "./skill-fixtures.test.ts";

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
