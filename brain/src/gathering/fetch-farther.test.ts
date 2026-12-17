// Tests of the far gathering: the keep-off (places inside others' sign claims are not offered unless the step asks for them) and source exhaustion.
import assert from "node:assert/strict";
import test from "node:test";
import { botDataQueryResultSchema } from "#src/actions/query-bot-data/contract.ts";
import { outcomes } from "../../../src/actions/collect-block/contract.ts";
import { viewProtectedRegionsInputSchema } from "../../../src/actions/view-protected-regions/contract.ts";
import { peerRegionsInput } from "../runtime-regions.ts";
import { stepSchema } from "../actions.ts";
import { McpBotRuntime, type BotSnapshot, type SeenBlock, type SignClaimFact } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { COLLECT_REFUSAL_SHAPES, collectRefusal, contextFor, describeCall, HOUSE_RECIPES, type CollectRefusalShape } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { collectAll, describeWay, isSourceMiss, knownPlaces, markToolOutOfReach, noneUsableNear, notNear, skyWords } from "./fetch-farther.ts";
import type { FailedGather as Failed, GatherContext, GatherResult } from "./gather-materials.ts";
import { newKnowledge, type Knowledge } from "./how-to-get.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";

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

// Source exhaustion needs complete current-search evidence, never a safety stop or opaque history.
const MISS = "[NO_TARGET_IN_RANGE] none near";
const place = (x: number): SeenBlock => ({ dimension: "overworld", x, z: 8 });

/** Use the existing runtime/body fixtures with only gathering's required interruption history. */
function gathering(runtime: FakeRuntime, signal = new AbortController().signal): GatherContext {
  return { ...contextFor(runtime), signal, hostileInterruptions: new HostileInterruptions(() => 0) };
}

/** Collect through the actual near/far dispatch, retaining its structured failed result. */
async function fetch(runtime: FakeRuntime, block = "oak_log", signal?: AbortSignal) {
  return collectAll(gathering(runtime, signal), [[block, 1]], "a recipe", newKnowledge());
}

/** Explicit finite query fixtures; transport metadata is tested through McpBotRuntime below. */
function missingRuntime(count = 0): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.failures.collect_block = MISS;
  runtime.alsoSeen = { oak_log: Array.from({ length: count }, (_, index) => place(300 + index * 160)) };
  return runtime;
}

test("complete source misses require every candidate", async () => {
  for (const count of [0, 1, 5, 6, 100]) {
    for (const code of ["NO_TARGET_IN_RANGE", "NO_LOADED_MATCHING_TARGETS", "NO_REACHABLE_MATCHING_TARGETS"]) {
      const runtime = missingRuntime(count);
      runtime.failures.collect_block = `[${code}] none usable`;
      const result = await fetch(runtime);
      assert.equal(result.status, "failed");
      if (result.status !== "failed") continue;
      assert.equal(result.sourceExhausted, count <= 5 ? "oak_log" : undefined, `${code}: ${count} candidates`);
      assert.equal(runtime.submitted.filter(({ tool }) => tool === "navigate").length, Math.min(count, 5));
    }
  }
});

test("unsafe near misses cannot grant exhaustion even with empty complete reads", async () => {
  for (const detail of ["[TARGETS_UNDER_WATER] never mines under water", "[TOOL_TIER_LOST] tool broke", "[HOSTILE_CONTACT] evade", "[BOT_DIED] died", "[OTHER] failed"]) {
    const runtime = missingRuntime();
    runtime.failures.collect_block = detail;
    const result = await fetch(runtime);
    assert.equal(result.status, "failed");
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, detail);
  }
});

const toolShapes = (Object.keys(COLLECT_REFUSAL_SHAPES) as CollectRefusalShape[]).filter((shape) => COLLECT_REFUSAL_SHAPES[shape].tool);
const noToolShapes = (Object.keys(COLLECT_REFUSAL_SHAPES) as CollectRefusalShape[]).filter((shape) => !COLLECT_REFUSAL_SHAPES[shape].tool);

/** A failed step as `act` returns it: the refusal text, and the flag only when the receipt says so. */
const stepOf = (detail: string, toolRefused = false): Extract<GatherResult, { status: "failed" }> => ({ status: "failed", detail, ...(toolRefused && { toolRefused: true as const }) });

test("a refusal for want of a tool is read from the receipt flag, never from the words (R5b)", () => {
  const WORDS = "walled in by stone, which no carried tool can harvest (needs a pickaxe)";
  // [code, flag, text, noneUsableNear, isSourceMiss, the tool out of reach]
  const table: readonly (readonly [string, boolean, string, boolean, boolean, true?])[] = [
    ["NO_REACHABLE_MATCHING_TARGETS", true, "every block is walled in", true, false, true],
    ["OTHER_CODE", true, "walled in", false, false, true],
    ["NO_REACHABLE_MATCHING_TARGETS", true, "every block is walled in", false, false],
    ["NO_REACHABLE_MATCHING_TARGETS", false, WORDS, true, true],
    ["NO_TARGET_IN_RANGE", false, "none near", true, true],
    ["NO_TARGET_IN_RANGE", true, "none near", true, false],
    ["NO_LOADED_MATCHING_TARGETS", false, "none loaded", true, true],
    ["NO_LOADED_MATCHING_TARGETS", true, "none loaded", true, false],
    ["TARGETS_UNDER_WATER", false, "never mines under water", true, false],
    ["TARGETS_UNDER_WATER", true, "never mines under water", false, false],
    ["TOOL_TIER_LOST", false, "tool broke", false, false],
  ];
  for (const [code, flag, text, near, miss, outOfReach] of table) {
    const step: Failed = { ...stepOf(`[${code}] ${text}`, flag), ...(outOfReach && { toolOutOfReach: outOfReach }) };
    assert.equal(noneUsableNear(step), near, `noneUsableNear ${code} flag=${flag} ${text}`);
    assert.equal(isSourceMiss(step), miss, `isSourceMiss ${code} flag=${flag} ${text}`);
  }
});

test("a failed step with no code in its text is no near miss and no source miss", () => {
  const step = stepOf("collect_block failed");
  assert.equal(noneUsableNear(step), false);
  assert.equal(isSourceMiss(step), false);
});

test("notNear passes on unchanged every failure that is not a near miss, and with the tool out of reach one with no code or a code the gathering acts on", async () => {
  const plain = [collectRefusal("all sealed, tool").error, "[NO_REACHABLE_MATCHING_TARGETS] walled in", "[TARGETS_UNDER_WATER] never mines under water", "[OTHER] failed", "collect_block failed"];
  const kept = ["no oak_log within 64 blocks that you may take, explore for it", "[HOSTILE_CONTACT] fight response for zombie#1 at 1,64,1 (3.0 blocks)", "[TOOL_TIER_LOST] wooden_axe was lost", "[NAVIGATION_SLOW] slow"];
  for (const [outOfReach, details] of [[false, plain], [true, kept]] as const) {
    for (const detail of details) assert.equal(await notNear(gathering(new FakeRuntime()), "oak_log", detail, outOfReach), detail);
  }
});

test("notNear words a failure as a near miss when its tool is out of reach", async () => {
  const refusal = collectRefusal("routing refusal", "oak_log").error;
  assert.equal(await notNear(gathering(new FakeRuntime()), "oak_log", refusal, true),
    `no oak_log within 64 blocks, and you know of none farther away: explore for it (toward land you have not seen), use another material, or say so (${refusal})`);
});

const CHEAPEST_TOOLS = ["wooden_pickaxe", "stone_pickaxe"];
const CIRCULAR = collectRefusal("routing refusal", "oak_log");

/** Every wooden thing, the pickaxe included, comes from oak logs, and the world loaded around holds none. */
function oakOnlyRuntime(carried: FakeRuntime["snapshot"]["inventory"] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const { crafting_table, wooden_pickaxe, oak_planks, stick } = HOUSE_RECIPES;
  runtime.recipes = { crafting_table, wooden_pickaxe, oak_planks, stick };
  runtime.snapshot = { ...runtime.snapshot, inventory: carried };
  return runtime;
}

/** The failed step `act` returns for a collect of oak logs refused for want of a pickaxe. */
const refusedForPickaxe = (): Failed => ({ status: "failed", detail: CIRCULAR.error, toolRefused: true, sealTools: CHEAPEST_TOOLS });

/** Records the items of each question put to the crafting planner. */
function askedItems(runtime: FakeRuntime): string[][] {
  const asked: string[][] = [];
  const ordinary = runtime.craftingNeeds.bind(runtime);
  // Every argument goes on, the avoided names included.
  runtime.craftingNeeds = (...args) => {
    asked.push(args[0].map(({ item, count }) => `${item}:${count}`));
    return ordinary(...args);
  };
  return asked;
}

/**
 * A planner that names the first preferred wood it was not told to avoid as what is lacking, as the real one does with
 * no wood carried and equal seen counts (the seen count ranks above preference there).
 */
function lacksFirstPreferred(runtime: FakeRuntime): void {
  Object.assign(runtime, { craftingNeeds: async (_items: unknown, prefer: readonly string[] = [], avoid: readonly string[] = []) => {
    runtime.preferences.push(prefer);
    return { status: "missing_materials", missing: [{ item: prefer.find((wood) => !avoid.includes(wood))!, count: 1 }] };
  } });
}

/** One question to `markToolOutOfReach` and what it must answer; `flagged` unset: the row asserts the question alone. */
interface ReachRow {
  readonly row: string;
  readonly flagged?: boolean;
  readonly carried?: FakeRuntime["snapshot"]["inventory"];
  readonly arrange?: (runtime: FakeRuntime, knowledge: Knowledge) => void;
  readonly step?: Partial<Failed>;
  /** The collect's block and drop; oak logs for themselves unless set. */
  readonly source?: readonly [string, string | null];
  readonly asked?: readonly (readonly string[])[];
  readonly prefer?: readonly string[];
}

/** The gathering's note that `block` is walled in by what takes a pickaxe. */
const sealByPickaxe = (knowledge: Knowledge, block: string): void => {
  knowledge.sealedBy.set(block, { toolClass: "pickaxe", tools: CHEAPEST_TOOLS, retried: false });
};

/** Birch is the nearest loaded wood, then oak. */
const birchThenOak = (runtime: FakeRuntime, knowledge: Knowledge): void => {
  knowledge.woods = ["birch_log", "oak_log"];
  lacksFirstPreferred(runtime);
};
const TABLE_AND_PICKAXE = ["crafting_table:1", "wooden_pickaxe:1"];

const REACH_ROWS: readonly ReachRow[] = [
  { row: "1: nothing carried", flagged: true, asked: [TABLE_AND_PICKAXE], prefer: ["oak_log"] },
  { row: "2: planks for the pickaxe, no table", carried: [{ name: "oak_planks", count: 5 }], asked: [TABLE_AND_PICKAXE] },
  { row: "3: planks and a table carried", carried: [{ name: "oak_planks", count: 5 }, { name: "crafting_table", count: 1 }], asked: [["wooden_pickaxe:1"]] },
  { row: "4: open birch near", flagged: false, arrange: birchThenOak, prefer: ["birch_log", "oak_log"] },
  { row: "5: the birch near sealed too", flagged: true, prefer: ["birch_log", "oak_log"], arrange: (runtime, knowledge) => {
    birchThenOak(runtime, knowledge);
    sealByPickaxe(knowledge, "birch_log");
  } },
  { row: "5b: the birch near exhausted earlier", flagged: true, prefer: ["birch_log", "oak_log"], arrange: (runtime, knowledge) => {
    birchThenOak(runtime, knowledge);
    knowledge.avoid.add("birch_log");
  } },
  { row: "5c: a drop collect lacking its drop", flagged: true, source: ["stone", "oak_log"] },
  { row: "5d: the pickaxe broke and stock makes another", flagged: false, carried: [{ name: "cobblestone", count: 3 }, { name: "crafting_table", count: 1 }], arrange: (runtime, knowledge) => {
    // Cobblestone only: the fake planner counts no carried sticks.
    runtime.recipes = { ...runtime.recipes, stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }] } };
    sealByPickaxe(knowledge, "oak_log");
    knowledge.lost.add("pickaxe");
  } },
  { row: "5e: the pickaxe broke and stock makes none", flagged: true, arrange: (_runtime, knowledge) => {
    sealByPickaxe(knowledge, "oak_log");
    knowledge.lost.add("pickaxe");
  } },
  { row: "6: a tool with no recipe", flagged: false, step: { sealTools: ["iron_pickaxe"] } },
  { row: "7: the planner fails on the tool", flagged: false, arrange: (runtime) => { runtime.unplannable = ["wooden_pickaxe"]; } },
  { row: "8: the planner read throws", flagged: false, arrange: (runtime) => { runtime.craftingNeeds = async () => { throw new Error("planner down"); }; } },
  { row: "9: no tool refusal", flagged: false, step: { toolRefused: undefined }, asked: [] },
  { row: "10: another code", flagged: false, step: { detail: "[OTHER_CODE] walled in" } },
];

for (const { row, flagged, carried = [], arrange, step: change, source = ["oak_log", null], asked, prefer } of REACH_ROWS) {
  test(`markToolOutOfReach flags a tool refusal only when the next round could not make the tool without the refused block (row ${row})`, async () => {
    const runtime = oakOnlyRuntime(carried);
    const knowledge = newKnowledge();
    arrange?.(runtime, knowledge);
    const questions = askedItems(runtime);
    const step = { ...refusedForPickaxe(), ...change } as Failed;
    const marked = await markToolOutOfReach(runtime, knowledge, source[0]!, source[1] ?? null, step);
    if (flagged === true) assert.deepEqual(marked, { ...step, toolOutOfReach: true });
    if (flagged === false) assert.equal(marked, step);
    if (asked !== undefined) assert.deepEqual(questions, asked);
    if (prefer !== undefined) assert.deepEqual(runtime.preferences, [prefer]);
  });
}

/** The circular fixture with oak logs seen `count` places away, nearest first, and the first collect refused. */
function circularRuntime(count: number): FakeRuntime {
  const runtime = oakOnlyRuntime();
  runtime.alsoSeen = { oak_log: Array.from({ length: count }, (_, index) => place(300 + index * 160)) };
  runtime.failNext.collect_block = CIRCULAR;
  return runtime;
}

/** Refuses every collect, not only the next one. */
function refuseEveryCollect(runtime: FakeRuntime): void {
  runtime.failNext.collect_block = { ...CIRCULAR, effect: () => refuseEveryCollect(runtime) };
}

/** The places walked to, by x. */
const walkedTo = (runtime: FakeRuntime): unknown[] => runtime.submitted.filter(({ tool }) => tool === "navigate").map(({ input }) => input.x);

test("a circular tool refusal walks to the known place and collects there", async () => {
  const runtime = circularRuntime(1);
  const result = await fetch(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map(describeCall), ["collect oak_log", "navigate", "collect oak_log"]);
  assert.deepEqual(walkedTo(runtime), [300]);
});

test("every known place refused circularly: the walk stops at FAR_TRIES and the words offer the next place", async () => {
  const runtime = circularRuntime(6);
  refuseEveryCollect(runtime);
  const knowledge = newKnowledge();
  // Wear is the gathering's knowledge, as `gatherMaterials` sets it: a far collect learns the seal through it.
  const result = await collectAll({ ...gathering(runtime), wear: knowledge }, [["oak_log", 1]], "a recipe", knowledge);
  assert.equal(result.status, "failed", JSON.stringify(result));
  if (result.status !== "failed") return;
  assert.deepEqual(walkedTo(runtime), [300, 460, 620, 780, 940]);
  assert.match(result.detail, /^no oak_log within 64 blocks; you saw some /u);
  assert.match(result.detail, /go_to 1100 8 /u);
  assert.equal(result.detail.split(CIRCULAR.error).length, 2, "the refusal is said once");
  assert.equal(result.sourceExhausted, undefined);
  assert.equal(result.sealedBlock, "oak_log");
});

test("a circular walk that ends on a failed navigation is worded with the places", async () => {
  const runtime = circularRuntime(1);
  runtime.failNext.navigate = { error: "[NO_PATH] no path" };
  const result = await fetch(runtime);
  assert.equal(result.status, "failed", JSON.stringify(result));
  if (result.status !== "failed") return;
  assert.match(result.detail, /^no oak_log within 64 blocks.*\(\[NO_PATH\] no path\)$/u);
});

test("a far collect that fails for another reason after a circular refusal is passed on as it is", async () => {
  const runtime = circularRuntime(2);
  const full = "[INVENTORY_FULL] All 36 inventory slots are occupied";
  runtime.failNext.collect_block = { ...CIRCULAR, effect: () => { runtime.failNext.collect_block = { error: full }; } };
  const result = await fetch(runtime);
  assert.equal(result.status === "failed" ? result.detail : undefined, full);
});

test("a plain far miss after a circular refusal is still worded", async () => {
  const runtime = circularRuntime(1);
  runtime.failNext.collect_block = { ...CIRCULAR, effect: () => { runtime.failNext.collect_block = { error: "[TARGETS_UNDER_WATER] never mines under water" }; } };
  const result = await fetch(runtime);
  assert.match(result.status === "failed" ? result.detail : "", /^no oak_log within 64 blocks.*\(\[TARGETS_UNDER_WATER\] never mines under water\)$/u);
});

test("a flagged walk's words forget no place she never searched", async () => {
  const runtime = circularRuntime(6);
  const home = runtime.snapshot.position;
  // The runtime's record answers nearest first (bot-data-sql's distance order).
  const ordinary = runtime.seenPlaces.bind(runtime);
  runtime.seenPlaces = async (block, from, beyond, limit) => [...await ordinary(block, from, beyond, limit)]
    .sort((a, b) => Math.hypot(a.x - from.x, a.z - from.z) - Math.hypot(b.x - from.x, b.z - from.z));
  // Every walk fails on the way, ending beside the sixth place, which is never tried.
  const stopShort = (): void => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: 1090, y: 64, z: 8 } };
    runtime.failNext.navigate = { error: "[NO_PATH] no path", effect: stopShort };
  };
  runtime.failNext.navigate = { error: "[NO_PATH] no path", effect: stopShort };
  await fetch(runtime);
  assert.deepEqual((await knownPlaces(runtime, "oak_log", home)).map(({ x }) => x), [1100]);
});

test("an abort during the circular check stops the gathering, no walk", async () => {
  // [known places, which of the tool questions aborts (the second is the far collect's), walks]
  for (const [places, abortAt, walks] of [[1, 1, 0], [0, 1, 0], [2, 2, 1]] as const) {
    const runtime = circularRuntime(places);
    refuseEveryCollect(runtime);
    const controller = new AbortController();
    const ordinary = runtime.craftingNeeds.bind(runtime);
    let questions = 0;
    runtime.craftingNeeds = (items, prefer) => {
      if (items.slice(0, 2).some(({ item }) => item === "wooden_pickaxe") && ++questions === abortAt) controller.abort();
      return ordinary(items, prefer);
    };
    const result = await fetch(runtime, "oak_log", controller.signal);
    assert.deepEqual(result, { status: "stopped" }, `${places} places, abort at question ${abortAt}`);
    assert.equal(walkedTo(runtime).length, walks, `${places} places, abort at question ${abortAt}`);
  }
});

test("a collect refused for want of a tool walks to no far place and proves no exhaustion; a refusal with no tool is an ordinary miss", async () => {
  for (const shape of toolShapes) {
    const runtime = missingRuntime(2);
    runtime.failNext.collect_block = collectRefusal(shape);
    const result = await fetch(runtime);
    assert.equal(result.status, "failed", shape);
    assert.equal(result.status === "failed" ? result.toolRefused : undefined, true, shape);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, shape);
    assert.equal(runtime.submitted.filter(({ tool }) => tool === "navigate").length, 0, shape);
  }
  for (const shape of noToolShapes) {
    const runtime = missingRuntime(2);
    runtime.failNext.collect_block = collectRefusal(shape);
    await fetch(runtime);
    assert.ok(runtime.submitted.filter(({ tool }) => tool === "navigate").length > 0, `${shape}: a miss with no tool refusal goes to the known places`);
  }
});

test("wet, across-water and failed far actions remain unresolved even before later misses", async () => {
  for (const kind of ["wet", "water", "underwater", "tool", "other", "navigate", "slow", "deep", "death", "dimension", "abort"] as const) {
    const runtime = missingRuntime(2);
    const controller = new AbortController();
    if (kind === "wet") runtime.alsoSeen = { oak_log: [{ ...place(300), waterShare: 0.9 }, place(460)] };
    if (kind === "water") runtime.waterAlong = async (_from, to) => to.x === 300 ? { chunks: 1, share: 1 } : null;
    if (["underwater", "tool", "other"].includes(kind)) {
      const next = kind === "underwater" ? { error: "[TARGETS_UNDER_WATER] never mines under water" } : kind === "tool" ? collectRefusal("all sealed, tool") : { error: "[OTHER] failed" };
      runtime.failNext.collect_block = { error: MISS, effect: () => { runtime.failNext.collect_block = next; } };
    }
    if (["navigate", "slow", "deep"].includes(kind)) runtime.failNext.navigate = { error: kind === "slow" ? "[NAVIGATION_SLOW] slow" : kind === "deep" ? "[NAVIGATION_DEEP_WATER] deep" : "[NO_PATH] blocked" };
    if (["death", "dimension", "abort"].includes(kind)) runtime.failNext.collect_block = { error: MISS, effect: () => {
      runtime.failNext.collect_block = { error: MISS, effect: () => {
        if (kind === "abort") controller.abort();
        else runtime.snapshot = { ...runtime.snapshot, ...(kind === "death" ? { health: 0 } : { dimension: "the_nether" }) };
      } };
    } };
    const result = await fetch(runtime, "oak_log", controller.signal);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, kind);
    assert.notEqual(result.status, "done", kind);
  }
});

test("source and protected read errors or missing completeness never prove absence", async () => {
  for (const kind of ["source", "protected"] as const) for (const failure of ["throw", "incomplete", "missing"] as const) {
    const runtime = missingRuntime();
    const read = async () => {
      if (failure === "throw") throw new Error("read unavailable");
      return failure === "missing" ? { values: [] } : { values: [], complete: false };
    };
    // Missing metadata deliberately models an older adapter; never count it as true.
    if (kind === "source") runtime.readSeenPlaces = read as typeof runtime.readSeenPlaces;
    else runtime.readProtectedRegions = read as typeof runtime.readProtectedRegions;
    const result = await fetch(runtime);
    assert.equal(result.status, "failed");
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, `${kind}: ${failure}`);
  }
});

/** Feed actual action-shaped pages through the adapter, keeping the shared foreground fixture. */
function queryPages(runtime: FakeRuntime, count: number, truncated: boolean, source: boolean): void {
  const adapter = McpBotRuntime.over({ close: async () => {}, callTool: async ({ arguments: input }) => {
    const protectedRead = String(input?.sql).includes("protected_regions");
    const columns = protectedRead ? ["id", "label", "owner", "min_x", "min_y", "min_z", "max_x", "max_y", "max_z"] : ["x", "z", "water"];
    const rows = protectedRead
      ? (source ? runtime.areas.map((area) => [area.regionId, area.label, area.owner, area.min.x, area.min.y, area.min.z, area.max.x, area.max.y, area.max.z]) : Array.from({ length: count }, (_, index) => [index, "home", "Alex", -100, 0, -100, -90, 80, -90]))
      : (source ? Array.from({ length: count }, (_, index) => [300 + index * 160, 8, 0]) : [[300, 8, 0]]);
    const query = botDataQueryResultSchema.parse({ columns, rows, returnedRows: rows.length, truncated: protectedRead !== source && truncated });
    return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query } } } } };
  } }, "Ayla");
  runtime.readSeenPlaces = (block, from, beyond, limit, dimension) => adapter.readSeenPlaces(block, from, beyond, limit, dimension ?? "overworld");
  runtime.readProtectedRegions = () => adapter.readProtectedRegions();
}

test("transport truncation denies exhaustion before protected filtering or trying candidates", async () => {
  for (const source of [true, false]) for (const count of [0, 1, 100]) for (const truncated of [true, false]) for (const protectedFilter of (source ? [true, false] : [false])) {
    const runtime = missingRuntime();
    // Source filtering can make a full/truncated page empty; it cannot change the page's evidence.
    if (protectedFilter) runtime.areas = [{ regionId: 1, label: "home", owner: "Alex", min: { x: 290, y: 0, z: 0 }, max: { x: 20_000, y: 80, z: 16 } }];
    queryPages(runtime, count, truncated, source);
    const result = await fetch(runtime);
    const exhausted = !truncated && (!source || protectedFilter || count <= 5);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, exhausted ? "oak_log" : undefined, `${source ? "source" : "protected"}: ${count}, truncated=${truncated}, protected=${protectedFilter}`);
  }
});

test("SQL-capped fake pages remain incomplete even when filtering leaves fewer than five", async () => {
  for (const count of [255, 256]) for (const remaining of [0, 1]) {
    const runtime = missingRuntime(count);
    runtime.areas = [{ regionId: 1, label: "home", owner: "Alex", min: { x: remaining === 0 ? 0 : 320, y: 0, z: 0 }, max: { x: 100_000, y: 80, z: 16 } }];
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, count === 255 ? "oak_log" : undefined);
  }
});

test("opaque tried history never becomes current source-miss evidence", async () => {
  for (const history of ["other block", "navigation", "underwater", "other dimension", "same block"] as const) {
    const runtime = missingRuntime(1);
    const block = history === "other block" ? "spruce_log" : "oak_log";
    runtime.alsoSeen = { ...runtime.alsoSeen, [block]: [place(300)] };
    if (history === "other dimension") {
      runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" };
      runtime.alsoSeen = { oak_log: [{ ...place(300), dimension: "the_nether" }] };
    }
    if (history === "navigation") runtime.failures.navigate = "[NO_PATH] blocked";
    if (history === "underwater") runtime.failures.collect_block = "[TARGETS_UNDER_WATER] never mines under water";
    await fetch(runtime, block);
    delete runtime.failures.navigate;
    runtime.failures.collect_block = MISS;
    runtime.snapshot = { ...runtime.snapshot, dimension: "overworld" };
    runtime.alsoSeen = { oak_log: [place(300)] };
    assert.deepEqual(await knownPlaces(runtime, "oak_log", runtime.snapshot.position), [], history);
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, history);
  }
});

test("tried exclusions are checked even when the candidate also lies in protected land", async () => {
  for (const count of [1, 256]) {
    const runtime = missingRuntime(1);
    await fetch(runtime);
    runtime.alsoSeen = { oak_log: Array.from({ length: count }, (_, index) => place(300 + index * 160)) };
    runtime.areas = [{ regionId: 1, label: "home", owner: "Alex", min: { x: 0, y: 0, z: 0 }, max: { x: 100_000, y: 80, z: 16 } }];
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, `${count} raw candidates`);
  }
});

test("transport truncation stays incomplete when tried history leaves fewer than five", async () => {
  for (const count of [1, 100]) {
    const runtime = missingRuntime(1);
    await fetch(runtime);
    // Hide every other candidate with complete protected knowledge; the tried first candidate remains opaque.
    runtime.areas = [{ regionId: 1, label: "home", owner: "Alex", min: { x: 320, y: 0, z: 0 }, max: { x: 100_000, y: 80, z: 16 } }];
    queryPages(runtime, count, true, true);
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined);
  }
});

test("abort or dimension change during empty evidence reads denies exhaustion", async () => {
  for (const kind of ["abort", "dimension", "death"]) {
    const runtime = missingRuntime();
    const controller = new AbortController();
    runtime.readProtectedRegions = async () => {
      if (kind === "abort") controller.abort();
      else runtime.snapshot = { ...runtime.snapshot, ...(kind === "death" ? { health: 0 } : { dimension: "the_nether" }) };
      return { values: [], complete: true };
    };
    const result = await fetch(runtime, "oak_log", controller.signal);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, kind);
  }
});

test("an observed death cannot become exhaustion after a later respawn", async () => {
  for (const stage of ["near", "far"] as const) {
    const runtime = missingRuntime(2);
    const revive = () => { runtime.snapshot = { ...runtime.snapshot, health: 20 }; };
    if (stage === "near") {
      runtime.snapshot = { ...runtime.snapshot, health: 0 };
      runtime.readProtectedRegions = async () => { revive(); return { values: [], complete: true }; };
    } else runtime.failNext.collect_block = { error: MISS, effect: () => {
      runtime.failNext.collect_block = { error: MISS, effect: () => {
        runtime.snapshot = { ...runtime.snapshot, health: 0 };
        runtime.failNext.collect_block = { error: MISS, effect: revive };
      } };
    } };
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, stage);
  }
});

test("new durable death evidence denies exhaustion after healthy respawn, old or omitted evidence does not", async () => {
  for (const stage of ["empty", "far"] as const) for (const death of ["new", "same", "null", "omitted"] as const) {
    const runtime = missingRuntime(stage === "empty" ? 0 : 2);
    runtime.snapshot = { ...runtime.snapshot, lastDeath: death === "omitted" ? undefined : null };
    if (death === "same") runtime.die(null, { cancelRunning: false });
    const reportDeath = () => {
      if (death !== "new") return;
      runtime.die(null, { cancelRunning: false });
      // A later legacy snapshot cannot undo a death already observed in this search.
      if (stage === "far") runtime.failNext.collect_block = { error: MISS, effect: () => { runtime.snapshot = { ...runtime.snapshot, lastDeath: undefined }; } };
    };
    if (stage === "empty") runtime.readProtectedRegions = async () => { reportDeath(); return { values: [], complete: true }; };
    else runtime.failNext.collect_block = { error: MISS, effect: () => {
      runtime.failNext.collect_block = { error: MISS, effect: reportDeath };
    } };
    const result = await fetch(runtime);
    assert.equal(runtime.snapshot.health, 20, "the death can be reported after respawn");
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, death === "new" ? undefined : "oak_log", `${stage}: ${death}`);
  }
});

/** A place as the bot data holds it: the middle of a chunk, with its `sky` mark when the record has one. */
const withSky = (x: number, sky?: "open" | "under_water" | "roofed"): SeenBlock => ({ ...place(x), ...(sky !== undefined && { sky }) });

/** The rationale of each navigate the runtime is asked for, in order (the fake keeps the calls, not their words). */
function walkReasons(runtime: FakeRuntime): string[] {
  const reasons: string[] = [];
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input, ...rest: unknown[]) => {
    if (tool === "navigate") reasons.push(String(rest[0]));
    return submit(tool, input);
  };
  return reasons;
}

test("open places are walked before a nearer roofed one", async () => {
  const runtime = missingRuntime();
  runtime.alsoSeen = { oak_log: [withSky(250, "under_water"), withSky(300, "roofed"), withSky(460, "open"), withSky(620)] };
  await fetch(runtime);
  assert.deepEqual(walkedTo(runtime), [460, 620, 250, 300]);
});

test("a not-open walk says so, and only roofed places are still walked", async () => {
  const runtime = missingRuntime();
  runtime.alsoSeen = { oak_log: [withSky(300, "roofed"), withSky(460, "roofed")] };
  const here = runtime.snapshot.position;
  const reasons = walkReasons(runtime);
  const result = await fetch(runtime);
  assert.deepEqual(walkedTo(runtime), [300, 460]);
  assert.equal(result.status, "failed");
  const said = (at: number) => `Go to the oak_log I saw ${describeWay(here, place(at))}, seen there only under ground or under a roof, or gone since, for a recipe.`;
  assert.deepEqual(reasons, [said(300), said(460)]);
});

test("wet and across-water rules unchanged", async () => {
  const wet = missingRuntime();
  wet.alsoSeen = { oak_log: [{ ...withSky(300, "roofed"), waterShare: 0.9 }, withSky(460, "roofed")] };
  await fetch(wet);
  assert.deepEqual(walkedTo(wet), [460]);
  const across = missingRuntime();
  across.alsoSeen = { oak_log: [withSky(460, "roofed")] };
  across.waterAlong = async (_from, to) => (to.x === 460 ? { chunks: 1, share: 0.9 } : null);
  const result = await fetch(across);
  assert.deepEqual(walkedTo(across), []);
  assert.match(result.status === "failed" ? result.detail : "", /the nearest oak_log you know of is across the water/u);
});

test("notNear names the open place after the not-open nearest", async () => {
  const runtime = new FakeRuntime();
  runtime.alsoSeen = { oak_log: [withSky(300, "roofed"), withSky(460, "open")] };
  const here = runtime.snapshot.position;
  assert.equal(await notNear(gathering(runtime), "oak_log", MISS),
    `no oak_log within 64 blocks; the nearest oak_log you know of farther away, ${describeWay(here, place(300))}, around 300 8, was seen there only under ground or under a roof, or gone since; the nearest seen in the open is ${describeWay(here, place(460))}, around 460 8: go_to 460 8 yourself if it is worth the trip, use another material, or say so (${MISS})`);
  const alone = new FakeRuntime();
  alone.alsoSeen = { oak_log: [withSky(300, "roofed")] };
  assert.equal(await notNear(gathering(alone), "oak_log", MISS),
    `no oak_log within 64 blocks; you saw some ${describeWay(here, place(300))}, around 300 8, seen there only under ground or under a roof, or gone since: go_to 300 8 yourself if it is worth the trip, use another material, or say so (${MISS})`);
});

type Death = NonNullable<BotSnapshot["recentDeaths"]>[number];
const deathAt = (x: number, y: number, z: number): Death => ({ dimension: "overworld", position: { x, y, z }, observedAt: "2026-12-11T00:00:00Z", minutesAgo: 3, worldTicksAgo: 100, carried: null, cause: "fell" });

/** `notNear` naming the open place at 460 8, with these recent deaths. */
async function namedWithDeaths(deaths: readonly Death[]): Promise<string> {
  const runtime = new FakeRuntime();
  runtime.alsoSeen = { oak_log: [withSky(460)] };
  runtime.snapshot = { ...runtime.snapshot, recentDeaths: deaths };
  return notNear(gathering(runtime), "oak_log", MISS);
}

test("the death clause counts deaths within 64 horizontal blocks of the named place, bounded there", async () => {
  const three = (x: number, y: number, z: number) => Array.from({ length: 3 }, () => deathAt(x, y, z));
  assert.match(await namedWithDeaths(three(524, 64, 8)), /; you died 3 times within 64 blocks of it lately \(/u);
  assert.match(await namedWithDeaths(three(524, 24, 8)), /; you died 3 times within 64 blocks of it lately \(/u, "64 blocks across, 40 lower: counted");
  assert.doesNotMatch(await namedWithDeaths(three(525, 64, 8)), /you died/u, "65 blocks across: not counted");
  assert.match(await namedWithDeaths([deathAt(524, 64, 8)]), /; you died 1 time within 64 blocks of it lately \(/u);
});

test("the death clause names the nearest death place's count and distance, not the sum", async () => {
  const deaths = [deathAt(472, 64, 8), deathAt(500, 64, 8), deathAt(500, 64, 8), deathAt(500, 64, 8)];
  assert.match(await namedWithDeaths(deaths), /; you died 1 time within 12 blocks of it lately \(/u);
});

test("an offer across water still says she died there", async () => {
  const runtime = new FakeRuntime();
  runtime.alsoSeen = { oak_log: [withSky(460, "roofed")] };
  runtime.waterAlong = async () => ({ chunks: 1, share: 0.9 });
  runtime.snapshot = { ...runtime.snapshot, recentDeaths: [deathAt(460, 64, 8)] };
  assert.match(await notNear(gathering(runtime), "oak_log", MISS), /; you died 1 time within 0 blocks of it lately \(/u);
});

test("a wet not-open nearest does not hide the open dry place", async () => {
  const runtime = new FakeRuntime();
  runtime.alsoSeen = { oak_log: [{ ...withSky(300, "under_water"), waterShare: 0.9 }, withSky(460, "open")] };
  assert.match(await notNear(gathering(runtime), "oak_log", MISS), /was seen there only under water; the nearest seen in the open is \d+ blocks \S+, around 460 8: go_to 460 8/u);
});

test("a deep-water miss on a far open place still walks the nearer roofed one", async () => {
  const runtime = missingRuntime();
  runtime.alsoSeen = { oak_log: [withSky(300, "roofed"), withSky(460, "open")] };
  runtime.failNext.navigate = { error: "[NAVIGATION_DEEP_WATER] deep" };
  const result = await fetch(runtime);
  assert.deepEqual(walkedTo(runtime), [460, 300]);
  assert.match(result.status === "failed" ? result.detail : "", /the nearest oak_log you know of is across the water, [^,]*, around 460 8:/u);
});

test("the across-water hint names the nearest across place, whatever its walk order", async () => {
  const runtime = missingRuntime();
  runtime.alsoSeen = { oak_log: [withSky(300, "roofed"), withSky(460, "open")] };
  runtime.waterAlong = async () => ({ chunks: 1, share: 0.9 });
  const result = await fetch(runtime);
  assert.match(result.status === "failed" ? result.detail : "", /the nearest oak_log you know of is across the water, [^,]*, around 300 8:/u);
});

test("the wet hint names the nearest wet place, whatever its walk order", async () => {
  const runtime = missingRuntime();
  runtime.alsoSeen = { oak_log: [{ ...withSky(300, "roofed"), waterShare: 0.9 }, { ...withSky(460, "open"), waterShare: 0.9 }] };
  const result = await fetch(runtime);
  assert.match(result.status === "failed" ? result.detail : "", /2 places, nearest around 300 8\)/u);
});

test("an under-water place is worded as seen only under water", () => {
  assert.equal(skyWords("under_water"), "seen there only under water");
});

test("the walk's progress line says the place is seen there only under ground or a roof", async () => {
  const runtime = missingRuntime();
  runtime.alsoSeen = { oak_log: [withSky(300, "roofed")] };
  const progress: string[] = [];
  await collectAll({ ...gathering(runtime), progress: (line: string) => progress.push(line) }, [["oak_log", 1]], "a recipe", newKnowledge());
  assert.ok(progress.includes(`going ${describeWay(runtime.snapshot.position, place(300))} to the oak_log seen there (only under ground or under a roof, or gone since), for a recipe`), progress.join(" | "));
});
