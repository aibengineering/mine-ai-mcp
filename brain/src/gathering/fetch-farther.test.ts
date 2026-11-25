// Tests of the far gathering's keep-off: places inside others' sign claims are not offered unless the step asks for them.
import assert from "node:assert/strict";
import test from "node:test";
import { outcomes } from "../../../src/actions/collect-block/contract.ts";
import { viewProtectedRegionsInputSchema } from "../../../src/actions/view-protected-regions/contract.ts";
import { peerRegionsInput } from "../runtime-regions.ts";
import { stepSchema } from "../actions.ts";
import type { SignClaimFact } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { knownPlaces } from "./fetch-farther.ts";

const NONE_NEAR = "[NO_TARGET_IN_RANGE] No oak_log block left within 64 blocks of where the run started; none is loaded farther either.";
const HERE = { x: 0, y: 64, z: 0 };

/** Tom's house, a 9 by 9 box around `x z`, its sign by the door on its west side. */
function claimAround(x: number, z: number, dimension = "overworld"): SignClaimFact {
  return { owner: "Tom", kind: "structure", pending: false, dimension, min: { x: x - 4, y: 60, z: z - 4 }, max: { x: x + 4, y: 70, z: z + 4 }, sign: { x: x - 5, y: 65, z }, lines: ["Tom", "keep out", "", ""] };
}

/** Oak seen at each `x` (z 8), nearest first. */
function oakAt(runtime: FakeRuntime, ...xs: readonly number[]): void {
  const [first, ...rest] = xs.map((x) => ({ dimension: "overworld", x, z: 8 }));
  if (first !== undefined) runtime.seen = { oak_log: first };
  runtime.alsoSeen = { oak_log: rest };
}

const placesX = async (runtime: FakeRuntime, claims: readonly SignClaimFact[], ignoreClaims?: boolean) =>
  (await knownPlaces(runtime, "oak_log", HERE, claims, ignoreClaims)).map((place) => place.x);

test("a far place inside an others' claim is not offered: within 8 blocks of its box kept off, 9 blocks off offered", async () => {
  const runtime = new FakeRuntime();
  // The box spans x 296-304: 312 is 8 blocks past its edge, 313 nine.
  oakAt(runtime, 300, 312, 313, 400);
  assert.deepEqual(await placesX(runtime, [claimAround(300, 8)]), [313, 400]);
  assert.deepEqual(await placesX(runtime, [claimAround(300, 8, "the_nether")]), [300, 312, 313, 400], "a claim of another dimension keeps nothing off here");
});

test("with ignore_claims a far place inside an others' claim is offered; protected areas still keep it off", async () => {
  const runtime = new FakeRuntime();
  oakAt(runtime, 300, 400);
  assert.deepEqual(await placesX(runtime, [claimAround(300, 8)], true), [300, 400]);
  runtime.areas = [{ regionId: 1, label: "Mira's farm", owner: "Mira", min: { x: 396, y: 60, z: 4 }, max: { x: 404, y: 70, z: 12 } }];
  assert.deepEqual(await placesX(runtime, [claimAround(300, 8)], true), [300]);
});

// Own claims never block: they never reach `context.claims` (runtime-client.test.ts "signClaims: own computed in SQL").

const navigateX = (runtime: FakeRuntime): unknown[] => runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input.x);
const collectInputs = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "collect_block").map((call) => call.input);

async function fetchOak(runtime: FakeRuntime, claims: readonly SignClaimFact[], ignoreClaims?: true) {
  runtime.failNext.collect_block = { error: NONE_NEAR };
  return await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }], ...(ignoreClaims && { ignore_claims: ignoreClaims }) }, contextFor(runtime, { claims }));
}

test("get_items passes ignore_claims to each collect_block it sends, and walks to a claimed place only with it", async () => {
  const kept = new FakeRuntime();
  kept.simulateInventory = true;
  oakAt(kept, 300, 400);
  assert.equal((await fetchOak(kept, [claimAround(300, 8)])).status, "done");
  assert.deepEqual(navigateX(kept), [400], "the claimed place is passed over");
  assert.ok(collectInputs(kept).every((input) => !("ignore_claims" in input)), "absent unless asked");
  const taken = new FakeRuntime();
  taken.simulateInventory = true;
  oakAt(taken, 300, 400);
  assert.equal((await fetchOak(taken, [claimAround(300, 8)], true)).status, "done");
  assert.deepEqual(navigateX(taken), [300]);
  assert.deepEqual(collectInputs(taken).map((input) => input.ignore_claims), [true, true], "the near collect and the far one");
});

test("a far fetch whose only known places are others' claims says so and names ignore_claims; the step with it walks there", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  oakAt(runtime, 300);
  const kept = await fetchOak(runtime, [claimAround(300, 8)]);
  assert.equal(kept.status, "failed");
  assert.match(kept.status === "failed" ? kept.detail : "", /the oak_log you know of farther away lies in places others claimed with a sign: add "ignore_claims":true to take it anyway/u);
  assert.deepEqual(navigateX(runtime), []);
  assert.equal((await fetchOak(runtime, [claimAround(300, 8)], true)).status, "done");
  assert.deepEqual(navigateX(runtime), [300]);
});

test("a collect_block whose only known place is claimed names that place; the steps it names walk there and collect", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  oakAt(runtime, 300);
  const context = contextFor(runtime, { claims: [claimAround(300, 8)] });
  runtime.failNext.collect_block = { error: NONE_NEAR };
  const refused = await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log" }), context);
  assert.match(refused.status === "failed" ? refused.detail : "", /you saw some 300 blocks east, around 300 8, in a place others claimed with a sign: go_to there, then collect_block with "ignore_claims":true/u);
  assert.equal((await runStep(stepSchema.parse({ skill: "go_to", x: 300, y: 64, z: 8 }), context)).status, "done");
  assert.equal((await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log", ignore_claims: true }), context)).status, "done");
  assert.deepEqual(navigateX(runtime), [300]);
  assert.equal(collectInputs(runtime).at(-1)?.ignore_claims, true);
});

// A near collect that passed others' claimed blocks over offers ignore_claims in the runtime's words; a far fetch that
// fails after it keeps them (plan 2026-11-25-sign-claims-a2 T10b: its own failure used to replace them).
const NEAR_CLAIMED = `${outcomes.targetsUnreachable("oak_log", outcomes.insideClaim("Tom"))}${outcomes.claimsPassedOver}`;
const SLOW = "[NAVIGATION_SLOW] Got 3 blocks nearer in 120 s (1.5 blocks a minute); 297 blocks left. On the way: no navigation dig attempts recorded. Feet at 3,64,0. The leg needed 12 blocks nearer in 120 s. Try a different route or improve the tools you carry.";
// The routing stop of a block no carried tool harvests (src/navigation/mineflayer/movement-policy.ts).
const NO_TOOL = outcomes.targetsUnreachable("oak_log", "no carried tool can harvest this block");
/** The kept words name where the claimed blocks were passed over: the fetch's start (the fake stands at 0 0) or a far place. */
const keptAt = (x: number, z: number) => new RegExp(String.raw`where you searched around ${x} ${z}: \[NO_REACHABLE_MATCHING_TARGETS\].*set ignore_claims: true`, "u");

/** A get_items of oak whose near collect fails `near`, with one unclaimed far place known at x 300: the failed detail. */
async function fetchAfterNear(runtime: FakeRuntime, near: string): Promise<string> {
  oakAt(runtime, 300);
  runtime.failNext.collect_block = { error: near };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime));
  assert.equal(result.status, "failed");
  return result.status === "failed" ? result.detail : "";
}

for (const row of [
  { name: "a near collect that passed claimed blocks over keeps its ignore_claims words when the far place yields none", near: NEAR_CLAIMED, tool: "collect_block", far: NONE_NEAR, kept: true },
  { name: "a near collect that passed claimed blocks over keeps its ignore_claims words when the walk to the far place is slow", near: NEAR_CLAIMED, tool: "navigate", far: SLOW, kept: true },
  { name: "a near collect that passed claimed blocks over keeps its ignore_claims words when the far collect fails otherwise", near: NEAR_CLAIMED, tool: "collect_block", far: NO_TOOL, kept: true },
  { name: "a far failure after a near failure with no claim words adds nothing", near: NONE_NEAR, tool: "collect_block", far: NONE_NEAR, kept: false },
  { name: "a far failure that offers ignore_claims itself gets no second offer", near: NEAR_CLAIMED, tool: "collect_block", far: NEAR_CLAIMED, kept: false },
] as const) {
  test(row.name, async () => {
    const runtime = new FakeRuntime();
    runtime.failures[row.tool] = row.far;
    const detail = await fetchAfterNear(runtime, row.near);
    assert.deepEqual(navigateX(runtime), [300], "the far place was walked to");
    // A far "none in range" is told inside notNear's words; any other far failure is told first.
    assert.ok(row.far === NONE_NEAR ? detail.includes(row.far) : detail.startsWith(row.far), "the far failure is still told");
    if (row.kept) assert.match(detail, keptAt(0, 0));
    else assert.doesNotMatch(detail, /where you searched around/u);
    assert.equal(detail.split("ignore_claims").length - 1, row.near === NEAR_CLAIMED ? 1 : 0, "one offer at most");
  });
}

test("a far collect that passed claimed blocks over keeps its words, with its place, when a later far place fails", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  oakAt(runtime, 300, 400);
  runtime.failures.collect_block = NONE_NEAR;
  // Near: none; at x 300: claimed blocks passed over; at x 400: none.
  runtime.failNext.collect_block = { error: NONE_NEAR, effect: () => { runtime.failNext.collect_block = { error: NEAR_CLAIMED }; } };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime));
  assert.deepEqual(navigateX(runtime), [300, 400]);
  assert.match(result.status === "failed" ? result.detail : "", keptAt(300, 8));
});

// A place passed over for a claim is not empty: it is not recorded as tried, so a later get_items with ignore_claims
// goes back there (plan 2026-11-25-sign-claims-a3 T15, T10b review N5).
const standAt = (runtime: FakeRuntime, x: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z: 0 } }; };

test("a get_items with ignore_claims goes back to a place a near search passed over for a claim, never to an empty one beside it", async () => {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  // Both within the near range (never far places from here); x 10 lies more than 8 blocks off the claim's box (x 26-34).
  oakAt(runtime, 10, 30);
  const claims = [claimAround(30, 8)];
  runtime.failNext.collect_block = { error: NEAR_CLAIMED };
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime, { claims }))).status, "failed");
  // From 200 blocks away both are far places, x 10 the nearer.
  standAt(runtime, -170);
  assert.equal((await fetchOak(runtime, claims, true)).status, "done");
  assert.deepEqual(navigateX(runtime), [30], "the claimed place is walked to with the flag; the empty one is not offered again");
});

test("a get_items with ignore_claims goes back to a far place whose collect passed claimed blocks over", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.simulateInventory = true;
  oakAt(runtime, 300);
  // Near: none; at x 300: claimed blocks passed over, a claim the brain's list does not hold (learnt on the way).
  runtime.failNext.collect_block = { error: NONE_NEAR, effect: () => { runtime.failNext.collect_block = { error: NEAR_CLAIMED }; } };
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime))).status, "failed");
  assert.deepEqual(navigateX(runtime), [300]);
  standAt(runtime, 100);
  assert.equal((await fetchOak(runtime, [], true)).status, "done");
  assert.deepEqual(navigateX(runtime), [300, 300, 100], "200 blocks away, the place is walked to again with the flag, then back to where the fetch started");
});

test("a far place inside another bot's area is not offered; the areas are read around her, out to the farthest place", async () => {
  const runtime = new FakeRuntime();
  oakAt(runtime, 300, 400);
  runtime.peers = [{ regionId: -1, holder: "Ayla", label: "small rustic house", owner: "Ayla", min: { x: 296, y: 60, z: 4 }, max: { x: 304, y: 70, z: 12 } }];
  assert.deepEqual(await placesX(runtime, []), [400]);
  // The farthest place lies 400.08 blocks off (400 8): plus the keep-off, rounded up to the whole blocks the tool takes.
  assert.deepEqual(runtime.peerReads.map(({ center, radius }) => [center, radius]), [[HERE, 409]], "the farthest place plus the keep-off");
  // Past 1024 blocks the read stops at 1024 (A9).
  oakAt(runtime, 300, 2000);
  await placesX(runtime, []);
  assert.equal(runtime.peerReads.at(-1)?.radius, 1024);
  for (const { center, radius } of runtime.peerReads) assert.ok(viewProtectedRegionsInputSchema.safeParse(peerRegionsInput(center, radius)).success, `the tool takes radius ${radius}`);
});

// The words of a fetch that ends at a far place keep it from forgetting, around that place, what was passed over for a
// claim (task review F2: notNear's forget used to mark them tried).
test("a claimed near place stays offered with the flag after the fetch ends at a far place within 64 blocks of it", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.simulateInventory = true;
  oakAt(runtime, 30, 80);
  const claims = [claimAround(30, 8)];
  runtime.failures.collect_block = NONE_NEAR;
  runtime.failNext.collect_block = { error: NEAR_CLAIMED };
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime, { claims }))).status, "failed");
  assert.deepEqual(navigateX(runtime), [80]);
  delete runtime.failures.collect_block;
  standAt(runtime, -170);
  assert.equal((await fetchOak(runtime, claims, true)).status, "done");
  assert.equal(navigateX(runtime)[1], 30);
});

test("a far place whose collect passed claims over stays offered after the fetch ends at a far place within 64 blocks of it", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.simulateInventory = true;
  oakAt(runtime, 300, 340);
  runtime.failures.collect_block = NONE_NEAR;
  // Near: none; at x 300: claimed blocks passed over; at x 340: none.
  runtime.failNext.collect_block = { error: NONE_NEAR, effect: () => { runtime.failNext.collect_block = { error: NEAR_CLAIMED }; } };
  assert.equal((await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime))).status, "failed");
  assert.deepEqual(navigateX(runtime), [300, 340]);
  delete runtime.failures.collect_block;
  standAt(runtime, 100);
  assert.equal((await fetchOak(runtime, [], true)).status, "done");
  assert.equal(navigateX(runtime)[2], 300);
});

// Guard of the kept places (mutant: forgetEmptyNear skips a kept place whatever the failure says).
test("a near search with the flag that finds none forgets a place kept for a claim: it is empty", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  oakAt(runtime, 300);
  // Near: none; at x 300: claimed blocks passed over (kept). Then, standing there with the flag: none at all.
  runtime.failNext.collect_block = { error: NONE_NEAR, effect: () => { runtime.failNext.collect_block = { error: NEAR_CLAIMED }; } };
  await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime));
  runtime.failures.collect_block = NONE_NEAR;
  standAt(runtime, 290);
  await fetchOak(runtime, [], true);
  standAt(runtime, 100);
  await fetchOak(runtime, [], true);
  assert.deepEqual(navigateX(runtime), [300], "never walked to again");
});

test("a near collect that passed claimed blocks over, with no far place known, keeps its words", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.collect_block = { error: NEAR_CLAIMED };
  const result = await runStep({ skill: "get_items", items: [{ item: "oak_log", count: 1 }] }, contextFor(runtime));
  assert.match(result.status === "failed" ? result.detail : "", /set ignore_claims: true/u);
});
