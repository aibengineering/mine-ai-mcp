// Source exhaustion needs complete current-search evidence, never a safety stop or opaque history.
import assert from "node:assert/strict";
import test from "node:test";
import { botDataQueryResultSchema } from "#src/actions/query-bot-data/contract.ts";
import { McpBotRuntime, type BotSnapshot, type SeenBlock } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { COLLECT_REFUSAL_SHAPES, collectRefusal, contextFor, describeCall, HOUSE_RECIPES, type CollectRefusalShape } from "../skills/skill-fixtures.test.ts";
import { collectAll, describeWay, isSourceMiss, knownPlaces, markToolOutOfReach, noneUsableNear, notNear, skyWords } from "./fetch-farther.ts";
import type { FailedGather as Failed, GatherContext, GatherResult } from "./gather-materials.ts";
import { newKnowledge, type Knowledge } from "./how-to-get.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";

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
  } });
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
