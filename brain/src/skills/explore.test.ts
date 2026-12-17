// Tests of the explore skill: legs, water, boats, places already searched and what it names.
import assert from "node:assert/strict";
import test from "node:test";
import { skillUsage, stepSchema } from "../actions.ts";
import { biomePlaceText, fetchablePlace } from "./explore.ts";
import { runStep } from "../skills.ts";
import type { MobWhereabouts, NameFacts } from "../gathering/mob-source.ts";
import type { BotSnapshot, ProtectedArea, SeenBlock } from "../runtime-client.ts";
import { cut } from "../prompt-budget.ts";
import { FAILURE_DETAIL_CHARS, STEP_DETAIL_CHARS } from "../prompt-parts.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, TEMPLATES_WITH_HIGH_ROOF } from "../testing.ts";
import { peerRegionsInput } from "../runtime-regions.ts";
import { viewProtectedRegionsInputSchema } from "../../../src/actions/view-protected-regions/contract.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** An explore result without its closing list of how far unseen land is each way. */
const withoutWays = (detail: string) => detail.split("; unseen land from here: ")[0]!;

/** What a refusal says explore can look for. */
const LOOKS_FOR = "explore looks for a block, a creature, what a creature drops, or a biome by its Minecraft name";

/**
 * A word's facts as the runtime answers them on 1.21.4: copied from the answers measured by
 * `src/actions/view-block-drops/view-block-drops.test.ts` ("names classifies a word by every registry" and "names gives
 * the closest names measured on 1.21.4"). The words that test does not ask (apple, blaze_rod, white_wool, unicorn,
 * arrow) copy the same read of the 1.21.4 registry, run once on 2026-12-07; alpine_grove is its test's added biome.
 */
const facts = (name: string, kinds: Partial<NameFacts> = {}): NameFacts =>
  ({ name, block: false, item: false, mob: false, creature: false, biome: false, biomeDimension: null, biomeCategory: null, closest: [], ...kinds });

/** A walking fake at the origin that knows these words. */
function knowing(words: readonly NameFacts[], runtime = new FakeRuntime()): FakeRuntime {
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  runtime.names = Object.fromEntries(words.map((word) => [word.name, word]));
  return runtime;
}

const exploreFor = (runtime: FakeRuntime, word: string) =>
  runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: word }), contextFor(runtime));

const detailOf = (result: Awaited<ReturnType<typeof runStep>>) => "detail" in result ? result.detail : "";

for (const secondLoss of [false, true]) test(secondLoss ? "two legs, two losses" : "a leg that lost the tier goes on and the report says so", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = {
    result: { status: "succeeded", navigation: { toolsLost: [{ item: "iron_pickaxe", class: "pickaxe", remaining: "wooden_pickaxe" }] } },
    effect: () => {
      runtime.snapshot = { ...runtime.snapshot, position: { x: 96, y: 60, z: 0 } };
      runtime.succeedNext.navigate = {
        result: { status: "succeeded", navigation: { ...(secondLoss && { toolsLost: [{ item: "wooden_pickaxe", class: "pickaxe", remaining: null }] }) } },
        effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 128, y: 58, z: 0 } }; },
      };
    },
  };
  const result = await runStep({ skill: "explore", toward: "east", chunks: 8 }, contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.snapshot.position, { x: 128, y: 58, z: 0 });
  const detail = "detail" in result ? result.detail : "";
  assert.match(detail, /iron_pickaxe broke on the way; wooden_pickaxe remains;/u);
  if (secondLoss) assert.match(detail, /wooden_pickaxe broke on the way; no pickaxe remains; unseen land/u);
  else assert.match(detail, /wooden_pickaxe remains; unseen land/u);
});

test("explore names a drowned or roofed nearest log and offers only the open one as the trip", async () => {
  for (const situation of ["under_water", "roofed"] as const) for (const open of [true, false]) {
    const runtime = new FakeRuntime();
    runtime.walkOnNavigate = true;
    runtime.world.set("80,60,0", "oak_log");
    runtime.situations = { "80,60,0": situation };
    if (open) runtime.world.set("120,64,0", "oak_log");
    const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: "oak_log" }), contextFor(runtime));
    const detail = "detail" in result ? result.detail : "";
    assert.match(detail, new RegExp(`the nearest oak_log you know of lies ${situation === "under_water" ? "under water" : "roofed over"} at 80 60 0`, "u"));
    if (open) assert.match(detail, /the nearest in the open is .*around 120 0: get_items oak_log goes there/u);
    else assert.doesNotMatch(detail, /get_items oak_log.*(?:goes there|fetches it)/u);
    assert.equal(runtime.snapshot.position.x, open ? 96 : 128, "only an open hit ends the walk early");
  }
});

test("a refused explore names drowned logs without offering them as a get_items trip", async () => {
  const runtime = new FakeRuntime();
  runtime.world.set("10,60,0", "oak_log");
  runtime.situations = { "10,60,0": "under_water" };
  runtime.unseenAlong = async () => null;
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "oak_log" }), contextFor(runtime));
  assert.match("detail" in result ? result.detail : "", /lies under water at 10 60 0/u);
  assert.doesNotMatch("detail" in result ? result.detail : "", /get_items oak_log.*fetches it/u);
});

test("explore states a nearest log seen only under ground or a roof, and offers the one in the open", async () => {
  const detailOf = async (places: readonly SeenBlock[], deaths: BotSnapshot["recentDeaths"] = []) => {
    const runtime = new FakeRuntime();
    runtime.alsoSeen = { oak_log: places };
    runtime.snapshot = { ...runtime.snapshot, recentDeaths: deaths };
    runtime.unseenAlong = async () => null;
    const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "oak_log" }), contextFor(runtime));
    return "detail" in result ? result.detail : "";
  };
  const roofed: SeenBlock = { dimension: "overworld", x: 300, z: 8, sky: "roofed" };
  assert.match(await detailOf([roofed]), /the nearest oak_log you know of, around 300 8, was seen there only under ground or under a roof, or gone since; get_items oak_log goes there only after any place in the open/u);
  assert.match(await detailOf([roofed], [{ dimension: "overworld", position: { x: 300, y: 64, z: 8 }, observedAt: "2026-12-11T00:00:00Z", minutesAgo: 3, worldTicksAgo: 100, carried: null, cause: "fell" }]), /gone since; you died 1 time within 0 blocks of it lately; get_items oak_log goes there only after/u);
  assert.match(await detailOf([roofed, { dimension: "overworld", x: 460, z: 8, sky: "open" }]), /the nearest oak_log you know of, around 300 8, was seen there only under ground or under a roof, or gone since; the nearest in the open is \d+ blocks \S+, around 460 8: get_items oak_log (?:fetches it|goes there and gathers it)/u);
  const wetRoofed: SeenBlock = { ...roofed, waterShare: 0.9 };
  assert.match(await detailOf([wetRoofed, { dimension: "overworld", x: 460, z: 8, sky: "open" }]), /the nearest oak_log you know of, around 300 8, was seen there only under ground or under a roof, or gone since; the nearest in the open is \d+ blocks \S+, around 460 8/u, "a wet not-open nearest");
});

test("explore names a wet frontier place without offering a go_to or a fetch", async () => {
  const runtime = new FakeRuntime();
  runtime.seen = { oak_log: { dimension: "overworld", x: 700, z: 8 } };
  runtime.water = { "43,0": 0.9 };
  runtime.unseenAlong = async () => null;
  const explored = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "oak_log" }), contextFor(runtime));
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate"), []);
  const detail = "detail" in explored ? explored.detail : "";
  assert.doesNotMatch(detail, /get_items oak_log.*(?:fetches it|goes there)/u);
  assert.match(detail, /mostly water \(1 place, nearest around 700 8\)/u);
  assert.match(detail, /it may lie under water, and get_items does not go there/u);
  assert.match(detail, /explore toward land you have not seen, use another material, or say so/u);
  assert.doesNotMatch(detail, /go_to there yourself/u);
  assert.doesNotMatch(detail, /go_to -?\d+ -?\d+ yourself/u);
});

/** A fake whose snapshot lists these mobs once the bot stands at or past `fromX` (what loads as she walks on). */
class MobsLoadAt extends FakeRuntime {
  constructor(private readonly fromX: number, private readonly mobs: BotSnapshot["mobs"]) { super(); }

  override async status(): Promise<BotSnapshot> {
    return { ...this.snapshot, mobs: this.snapshot.position.x >= this.fromX ? this.mobs : [] };
  }
}

test("a refused explore offers get_items only for a known far place outside others' claims", async () => {
  const runtime = new FakeRuntime();
  runtime.unseenAlong = async () => null;
  runtime.seen = { oak_log: { dimension: "overworld", x: 300, z: 8 } };
  runtime.alsoSeen = { oak_log: [{ dimension: "overworld", x: 400, z: 8 }] };
  const claim = { owner: "Tom", kind: "structure", pending: false, dimension: "overworld", min: { x: 296, y: 60, z: 4 }, max: { x: 304, y: 70, z: 12 }, sign: { x: 295, y: 65, z: 8 }, lines: ["Tom", "", "", ""] } as const;
  const explore = stepSchema.parse({ skill: "explore", toward: "east", for: "oak_log" });
  const both = await runStep(explore, contextFor(runtime, { claims: [claim] }));
  assert.match("detail" in both ? both.detail : "", /you already know of oak_log 400 blocks east, around 400 8: get_items oak_log fetches it/u);
  runtime.alsoSeen = {};
  const claimedOnly = await runStep(explore, contextFor(runtime, { claims: [claim] }));
  assert.doesNotMatch("detail" in claimedOnly ? claimedOnly.detail : "", /get_items oak_log fetches it/u);
});

test("explore walks on through land she has seen to where unseen land comes into sight, and says how far it is each way", async () => {
  // Owner 2026-10-04: exploring already known areas has no point; live, Vex circled 60 blocks around the same spot.
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 } };
  // Seen: 20 chunks east of her (to x 320), and everything north as far as it is looked for.
  runtime.explored = new Set([...Array.from({ length: 20 }, (_, i) => `${i},0`), ...Array.from({ length: 40 }, (_, i) => `0,${-i}`)]);
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 2 }), contextFor(runtime));
  // Unseen from x 328, 320 blocks east of her: it comes into sight 128 short of it, then 2 chunks on, 224 blocks in all,
  // in legs of 96 blocks (owner, live 2026-10-07: 32-block legs were a stream of hops she could see past).
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 3);
  assert.match(result.status === "done" ? result.detail : "", /^explored east: now 224 blocks east from where you started, at 232 64 8; unseen land from here: /u);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 } };
  const north = await runStep(stepSchema.parse({ skill: "explore", toward: "north" }), contextFor(runtime));
  assert.match(north.status === "failed" ? north.detail : "", /^north is land you have seen as far as 512 blocks\. Unseen land lies .*east \d+ blocks.*: explore one of those ways; the walk crosses the land you know to get there \(up to 384 blocks a step\)$/u);
  // What it was for, she already knows of: the refusal says so, with the step that fetches it.
  runtime.world.set("20,64,8", "oak_log");
  const known = await runStep(stepSchema.parse({ skill: "explore", toward: "north", for: "oak_log" }), contextFor(runtime));
  assert.match(known.status === "failed" ? known.detail : "", /; you already know of oak_log 12 blocks east, around 20 8: get_items oak_log fetches it$/u);
  // The send-back of the mind reads the place from the producer's own text (`fetchablePlace`, set 55 F3), not from a copy of it.
  assert.equal(fetchablePlace(known.status === "failed" ? known.detail : "", "oak_log"), "12 blocks east, around 20 8");
});

test("a way sailed without finding land is not sailed again from near there", async () => {
  // Live 2026-10-04: Vex rode 450 blocks of sea out and back nine times from the same base.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 } };
  const endsAtSea = (blocks: number) => ({ error: `[NAVIGATION_BOAT_FAILED] Crossing deep water by boat failed: rode ${blocks} blocks by boat and stays at sea in its boat at 0 -${blocks} (no land within ${blocks} blocks that way).`, effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 63, z: 8 - blocks } }; } });
  runtime.failNext.navigate = endsAtSea(200);
  const first = await runStep(stepSchema.parse({ skill: "explore", toward: "north" }), contextFor(runtime));
  assert.equal(first.status, "failed");
  // Back at the base, where the ride went past her.
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 } };
  const again = await runStep(stepSchema.parse({ skill: "explore", toward: "north" }), contextFor(runtime));
  assert.match(again.status === "failed" ? again.detail : "", /^north from here is open sea: you sailed it and found no land within 200 blocks: explore another way/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 1);
  // Another way is still open.
  const east = await runStep(stepSchema.parse({ skill: "explore", toward: "east" }), contextFor(runtime));
  assert.doesNotMatch(east.status === "failed" ? east.detail : "", /open sea/u);
});

test("from the boat where a ride ended at sea, going on the same way is not refused: no one has sailed past it (run 14 review SF5)", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 } };
  runtime.failNext.navigate = { error: "[NAVIGATION_BOAT_FAILED] Crossing deep water by boat failed: rode 158 blocks by boat and stays at sea in its boat at 8 -150 (no land within 158 blocks that way).", effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 63, z: -150 } }; } };
  await runStep(stepSchema.parse({ skill: "explore", toward: "north" }), contextFor(runtime));
  const before = runtime.submitted.filter((call) => call.tool === "navigate").length;
  const onward = await runStep(stepSchema.parse({ skill: "explore", toward: "north" }), contextFor(runtime));
  assert.doesNotMatch(onward.status === "failed" ? onward.detail : "", /open sea/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, before + 1, "the ride goes on from the boat");
});

test("explore walks one compass way from where she stands, in legs, and says where it ended and where a known block is", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "dark_oak_log" }), contextFor(runtime));
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input.x, call.input.z, call.input.y]), [["navigate", 64, 0, undefined]]);
  assert.equal(withoutWays(result.status === "done" ? result.detail : ""), "explored east: now 64 blocks east from where you started, at 64 64 0; no dark_oak_log seen on the way");
  // No evidence, no opened words: the whole detail, its tail included, names no area.
  assert.doesNotMatch(result.status === "done" ? result.detail : "", /; opened /u);

  // An ore is dug for, not walked to (live 2026-10-07: Vex explored for iron_ore, which the map leaves out).
  const before = runtime.submitted.length;
  const ore = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "iron_ore" }), contextFor(runtime));
  assert.equal(ore.status, "failed");
  assert.match("detail" in ore ? ore.detail : "", /^iron_ore lies underground nearly everywhere, and walking the surface does not find it: get_items raw_iron digs for it/u);
  assert.equal(runtime.submitted.length, before);

  // Only blocks are seen on the way (live 2026-10-07: Ayla explored for "water_source").
  runtime.notBlocks = new Set(["water_source"]);
  const notBlock = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "water_source" }), contextFor(runtime));
  assert.deepEqual(notBlock, { status: "failed", detail: `water_source is not a block: ${LOOKS_FOR}; get_items gets an item; leave "for" out to just explore` });
  assert.equal(runtime.submitted.length, before);

  // What is made is not found (live 2026-10-07: Ayla explored for a crafting_table).
  runtime.recipes = { ...runtime.recipes, crafting_table: { makes: 1, needs: [{ item: "oak_planks", count: 4 }] } };
  const table = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "crafting_table" }), contextFor(runtime));
  assert.deepEqual(table, { status: "failed", detail: "crafting_table is crafted, not found: get_items crafting_table makes it" });
  assert.equal(runtime.submitted.length, before);

  // Live 2026-10-07: Ayla explored "for spruce_log" some forty times while she knew of spruce 169 blocks away; the
  // result names the known one and the step that fetches it.
  const near = new FakeRuntime();
  near.walkOnNavigate = true;
  near.snapshot = { ...near.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  near.world.set("80,64,2", "oak_log");
  const found = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: "oak_log" }), contextFor(near));
  assert.equal(withoutWays(found.status === "done" ? found.detail : ""), "explored east: now 96 blocks east from where you started, at 96 64 0; the nearest oak_log you know of is 16 blocks west, around 80 2: get_items oak_log goes there and gathers it");
  assert.equal(fetchablePlace(found.status === "done" ? found.detail : "", "oak_log"), "16 blocks west, around 80 2");
  // Seen before, out of sight now: the bot data's record counts too.
  const seen = new FakeRuntime();
  seen.seen = { spruce_log: { dimension: "overworld", x: -366, z: -18 } };
  const recorded = await runStep(stepSchema.parse({ skill: "explore", toward: "north", for: "spruce_log" }), contextFor(seen));
  assert.match("detail" in recorded ? recorded.detail : "", /the nearest spruce_log you know of is \d+ blocks west, around -366 -18: get_items spruce_log goes there/u);
});

test("a walk that stopped is not \"done\" because the block is in sight farther off: it says why it stopped", async () => {
  // Live 2026-10-07: "explored north: now 0 blocks ... the nearest spruce_log is 169 blocks" returned done, forty times.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  runtime.failures.navigate = "[NAVIGATION_STOPPED] Pathfinder stopped: planning_stalled.";
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "dark_oak_log" }), contextFor(runtime));
  assert.match(result.status === "failed" ? result.detail : "", /^exploring east stopped \(\[NAVIGATION_STOPPED\] Pathfinder stopped: planning_stalled\.\): now 0 blocks/u);
});

test("explore for an animal walks leg by leg and stops on the leg where one comes into sight, saying which way and how far", async () => {
  // Live 2026-10-09, 10 bots: five needed sheep (wool for a bed) and asked explore for sheep, pig, zombie.
  const sheep = { name: "sheep", hostile: false, count: 3, distance: 23, position: { x: 112, y: 64, z: -16 } };
  const runtime = new MobsLoadAt(96, [sheep]);
  runtime.walkOnNavigate = true;
  runtime.notBlocks = new Set(["sheep"]);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: "sheep" }), contextFor(runtime));
  // The first leg of 96 blocks brought the sheep into the list: the second leg is not walked.
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input.x, call.input.z]), [["navigate", 96, 0]]);
  assert.equal(withoutWays(result.status === "done" ? result.detail : ""), "explored east: now 96 blocks east from where you started, at 96 64 0; found sheep 23 blocks north-east, around 112 -16: get_items what you want from it hunts it there");
});

test("explore for an animal that never comes into sight ends as today, saying none was seen; one already in sight is not walked to", async () => {
  const none = new FakeRuntime();
  none.walkOnNavigate = true;
  none.notBlocks = new Set(["pig"]);
  none.snapshot = { ...none.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, mobs: [{ name: "sheep", hostile: false, count: 2, distance: 9 }] };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: "pig" }), contextFor(none));
  assert.deepEqual(none.submitted.map((call) => [call.tool, call.input.x, call.input.z]), [["navigate", 96, 0], ["navigate", 128, 0]]);
  assert.equal(withoutWays(result.status === "done" ? result.detail : ""), "explored east: now 128 blocks east from where you started, at 128 64 0; no pig seen on the way");

  // Already loaded: say so, no walk (get_items hunts it where it is).
  const near = new FakeRuntime();
  near.notBlocks = new Set(["zombie"]);
  near.snapshot = { ...near.snapshot, mobs: [{ name: "zombie", hostile: true, count: 1, distance: 40 }] };
  const here = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "zombie" }), contextFor(near));
  assert.equal(near.submitted.length, 0);
  assert.match(here.status === "done" ? here.detail : "", /^zombie already in sight, 40 blocks away: hunt zombie with a hunt step if it drops what you want \(get_items does not hunt a hostile mob; a hunt step needs a carried shield\)$/u);
});

test("explore for a name that is neither a block nor a creature keeps the refusal; a block is unchanged", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.notBlocks = new Set(["water_source", "unicorn"]);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  for (const name of ["water_source", "unicorn"]) {
    const refused = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: name }), contextFor(runtime));
    assert.equal(refused.status, "failed");
    assert.match("detail" in refused ? refused.detail : "", new RegExp(`^${name} is not a block: explore looks for a block, a creature, what a creature drops, or a biome`, "u"));
  }
  assert.equal(runtime.submitted.length, 0);
  // A block is looked for as ever.
  const block = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "dark_oak_log" }), contextFor(runtime));
  assert.equal(withoutWays(block.status === "done" ? block.detail : ""), "explored east: now 64 blocks east from where you started, at 64 64 0; no dark_oak_log seen on the way");
});

test("a recorded place found empty is not offered again: explore no longer sends her back to it", async () => {
  // Live 2026-10-07: spruce "seen" 6 blocks from Ayla, none loaded; explore kept sending her back for 15 minutes.
  const runtime = new FakeRuntime();
  runtime.failures.collect_block = "[NO_TARGET_IN_RANGE] No spruce_log block left within 64 blocks of where the run started; none is loaded farther either.";
  runtime.seen = { spruce_log: { dimension: "overworld", x: 6, z: -6 } };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  const near = await runStep({ skill: "collect_block", block: "spruce_log", count: 3 }, contextFor(runtime));
  assert.match(near.status === "failed" ? near.detail : "", /^no spruce_log within 64 blocks, and you know of none farther away/u);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 200.5, y: 64, z: 0.5 } };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "spruce_log" }), contextFor(runtime));
  assert.match("detail" in result ? result.detail : "", /no spruce_log seen on the way/u);
});

test("explore names only blocks she may take: a log in a wall of her protected house is not \"the nearest\"", async () => {
  // Live 2026-10-04: all 48 oak logs near Ayla were walls of her houses, and explore kept naming them.
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  runtime.world.set("40,64,0", "oak_log");
  runtime.world.set("150,64,0", "oak_log");
  const house = { regionId: 4, label: "small medieval house", owner: "Ayla", reason: "", min: { x: 36, y: 60, z: -4 }, max: { x: 44, y: 70, z: 4 } } as unknown as ProtectedArea;
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "oak_log" }), contextFor(runtime, { areas: [house] }));
  assert.equal(withoutWays(result.status === "done" ? result.detail : ""), "explored east: now 64 blocks east from where you started, at 64 64 0; the nearest oak_log you know of is 86 blocks east, around 150 0: get_items oak_log goes there and gathers it");
  assert.equal(fetchablePlace(result.status === "done" ? result.detail : "", "oak_log"), "86 blocks east, around 150 0");
  assert.equal(fetchablePlace(result.status === "done" ? result.detail : "", "oak_log_x"), null);
});

test("explore does not set off toward ground she knows to be mostly water, and says how much water she crossed", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 } };
  // Chunks north of her: the ocean she saw before.
  runtime.walkOnNavigate = true;
  runtime.water = { "0,-1": 0.9, "0,-2": 0.95, "1,0": 0.25, "2,0": 0, "3,0": 0, "4,0": 0 };
  const refused = await runStep(stepSchema.parse({ skill: "explore", toward: "north" }), contextFor(runtime));
  assert.deepEqual(refused, { status: "failed", detail: "north is water as far as you have seen (93% of the next 2 chunks): explore another way, carry a boat to cross it, or say so" });
  assert.deepEqual(runtime.submitted, []);
  const east = await runStep(stepSchema.parse({ skill: "explore", toward: "east" }), contextFor(runtime));
  assert.match(withoutWays(east.status === "done" ? east.detail : ""), /; 6% of the ground crossed was water$/u);
});

test("with a boat, explore sets off over the water: one leg to the whole distance, for navigate to cross by boat", async () => {
  // Live 2026-10-04: Vex made a boat to explore south-east, then was refused "water as far as you have seen" again.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 }, inventory: [{ name: "oak_boat", count: 1 }] };
  runtime.walkOnNavigate = true;
  runtime.water = { "0,-1": 0.9, "0,-2": 0.95, "0,-3": 0.95, "0,-4": 0.9 };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "north" }), contextFor(runtime));
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input), [{ x: 8, z: -56, near_y: 64, open_floor: true, range: 4 }]);
});

test("the boat is a carried item of the boat family (B6: a bamboo_raft is one), and a name ending in _boat with no family is none", async () => {
  const sail = async (inventory: { name: string; count: number; families: string[] }[]) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 }, inventory };
    runtime.walkOnNavigate = true;
    runtime.water = { "0,-1": 0.9, "0,-2": 0.95, "0,-3": 0.95, "0,-4": 0.9 };
    return runStep(stepSchema.parse({ skill: "explore", toward: "north" }), contextFor(runtime));
  };
  assert.equal((await sail([{ name: "bamboo_raft", count: 1, families: ["boat"] }])).status, "done");
  const none = await sail([{ name: "paper_boat", count: 1, families: [] }]);
  assert.match(none.status === "failed" ? none.detail : "", /^north is water as far as you have seen/u);
});

test("out on the water, explore names the nearest land instead of another way", async () => {
  // Live 2026-10-04: Vex, 104 blocks out over water, was refused all eight ways, fifteen steps in a row.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 62, z: 8 } };
  runtime.water = { "0,0": 1, "-1,0": 1, "1,0": 1, "2,0": 1, "0,-1": 1, "0,-2": 1, "-3,0": 0.1 };
  runtime.world.set("8,61,8", "water");
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east" }), contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "you are out on the water, and east is water as far as you have seen (100% of the next 2 chunks); the nearest land you have seen is 48 blocks west, around -40 8: go_to -40 8 first" });
  // On dry ground by the sea (live 2026-10-07: Ayla on a hill), the chunk's water is no reason to say so.
  runtime.world.set("8,61,8", "stone");
  const ashore = await runStep(stepSchema.parse({ skill: "explore", toward: "east" }), contextFor(runtime));
  assert.match(ashore.status === "failed" ? ashore.detail : "", /^east is water as far as you have seen .*: explore another way, carry a boat to cross it, or say so$/u);
});

test("a leg over caves or under trees goes to the ground nearest her own height, in one call", async () => {
  // Live 2026-10-04: navigate without y refused columns with caves under them ([NAVIGATION_HEIGHT_REQUIRED]); live
  // 2026-10-07: the refused first call and its retry showed as errors. near_y lets the runtime take that floor.
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 2 }), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => [call.input.x, call.input.y, call.input.near_y, call.input.z]), [[32, undefined, 64, 0]]);
});

test("explore from underground still asks for the open floor of its target column (plan 2026-12-11-l5-death-trips-a2 Task 1)", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 30, z: 0.5 } };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 2 }), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(runtime.submitted.map((call) => [call.input.x, call.input.near_y, call.input.open_floor, call.input.z]), [[32, 30, true, 0]]);
  // Next action from where the walk ended (on the open floor): the next step starts and ends.
  runtime.snapshot = { ...runtime.snapshot, position: { x: 32.5, y: 71, z: 0.5 } };
  const next = await runStep(stepSchema.parse({ skill: "go_to", x: 40, z: 0 }), contextFor(runtime));
  assert.equal(next.status, "done", JSON.stringify(next));
  assert.deepEqual(runtime.submitted.at(-1)?.input, { x: 40, z: 0, near_y: 71, open_floor: true, range: 1 });
});

test("explore stopped on the way says why and where it got to; known water ahead ends the walk where it is", async () => {
  const runtime = new FakeRuntime();
  runtime.failures.navigate = "[NAVIGATION_TARGET_WATER] The ground at 0, 32 is water, and no dry ground the bot can stand on lies within 8 blocks of it.";
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "south" }), contextFor(runtime));
  assert.match(result.status === "failed" ? result.detail : "", /^exploring south stopped \(\[NAVIGATION_TARGET_WATER\] .*\): now 0 blocks /u);

  const shore = new FakeRuntime();
  shore.walkOnNavigate = true;
  shore.snapshot = { ...shore.snapshot, position: { x: 8, y: 64, z: 8 } };
  shore.water = { "3,0": 1, "4,0": 1 };
  const stopped = await runStep(stepSchema.parse({ skill: "explore", toward: "east" }), contextFor(shore));
  assert.match(stopped.status === "failed" ? stopped.detail : "", /^exploring east stopped \(east is water as far as you have seen \(100% of the next 2 chunks\)\): now 32 blocks east/u);
});

test("explore for an item that only drops from blocks names those blocks and says the drop is rare", async () => {
  // Run 12: Sana and Mira explored "for apple" and were only told it is not a block, then spent 15-23 minutes on leaves.
  const runtime = new FakeRuntime();
  runtime.names = { apple: facts("apple", { item: true }) };
  runtime.dropSources = { ...runtime.dropSources, apple: [{ block: "oak_leaves", chance: 0.005, planted: false }, { block: "dark_oak_leaves", chance: 0.005, planted: false }] };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "apple" }), contextFor(runtime));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.match(detail, /^apple is not a block \(apple drops from oak_leaves, dark_oak_leaves/u);
  assert.match(detail, /rare \(0\.5% of breaks\)/u);
  assert.ok(detail.endsWith(`: get_items apple breaks them): ${LOOKS_FOR}; get_items gets an item`), detail);
  assert.deepEqual(runtime.submitted, []);
});

test("the explore template marks for as optional, and the refusal of a word like none says to leave it out", async () => {
  // Run 15: 86 explore steps with "for": "none", 6 with "unknown".
  assert.match(skillUsage("explore", "europe"), /"for":"<id>"\}  \("for", optional: the game id of a block, creature, creature drop or biome; leave it out to just explore\) walk that way /u);
  assert.match(skillUsage("explore", "europe"), /for a biome such as plains, it stops once one is in reach/u);
  // A hostile mob is hunted with a hunt step: get_items does not hunt it (spec D5).
  assert.match(skillUsage("explore", "europe"), /get_items hunts their drops \(zombie: a hunt step\)/u);
  const runtime = new FakeRuntime();
  runtime.notBlocks = new Set(["none"]);
  const refused = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "none" }), contextFor(runtime));
  assert.equal(refused.status, "failed");
  assert.match("detail" in refused ? refused.detail : "", /leave "for" out to just explore/u);
});

/** A refusal that set off on no walk. */
async function assertRefused(runtime: FakeRuntime, word: string, detail: string): Promise<void> {
  assert.deepEqual(await exploreFor(runtime, word), { status: "failed", detail });
  assert.deepEqual(runtime.submitted, []);
}

/** The refusal of a word that is no Minecraft name, with the closest real names when there are some. */
const unknownWord = (word: string, closest: readonly string[]) =>
  `${word} is not a Minecraft name${closest.length === 0 ? "" : ` (closest: ${closest.join(", ")})`}: ${LOOKS_FOR}; it cannot detect structures such as villages or temples; leave "for" out to just explore, and the new land you reach shows what is there`;

/** The near-miss names measured on 1.21.4 for a mistyped block and for a structure word. */
const NEAR_GRASS = ["tall_grass", "grass_block", "short_grass", "glass", "ghast"];
const NEAR_VILLAGE = ["villager", "pillager"];
const OTHER_DIMENSION = "nether_wastes is a biome of the_nether: explore walks only the dimension you are in";
const netherWastes = (biomeDimension: string) => facts("nether_wastes", { biome: true, biomeDimension, biomeCategory: "nether" });

test("a word explore cannot walk for is refused by what it is, with no walk", async () => {
  // A near-miss block name, a structure word, a word near nothing, an entity, two biomes of elsewhere, a cave biome.
  for (const [word, detail] of [
    [facts("grass", { closest: NEAR_GRASS }), unknownWord("grass", NEAR_GRASS)],
    [facts("village", { closest: NEAR_VILLAGE }), unknownWord("village", NEAR_VILLAGE)],
    [facts("unicorn"), unknownWord("unicorn", [])],
    [facts("experience_orb", { mob: true }), `experience_orb is a game entity explore does not look for: ${LOOKS_FOR}`],
    [netherWastes("the_nether"), OTHER_DIMENSION],
    [netherWastes("minecraft:the_nether"), OTHER_DIMENSION],
    [facts("lush_caves", { biome: true, biomeDimension: "overworld", biomeCategory: "underground" }), `lush_caves lies underground, and walking the surface does not find it: ${LOOKS_FOR}`],
  ] as const) await assertRefused(knowing([word]), word.name, detail);
});

test("a biome of the dimension she is in, or of no known dimension, is not refused as another one's", async () => {
  const there = knowing([netherWastes("the_nether")]);
  there.snapshot = { ...there.snapshot, dimension: "minecraft:the_nether" };
  assert.doesNotMatch(detailOf(await exploreFor(there, "nether_wastes")), /is a biome of|lies underground/u);
  // A biome above ground in the overworld is refused for neither reason.
  const surface = knowing([facts("plains", { biome: true, biomeDimension: "overworld", biomeCategory: "plains" })]);
  assert.doesNotMatch(detailOf(await exploreFor(surface, "plains")), /is a biome of|lies underground|is not a/u);
  // A biome minecraft-data does not know has no dimension: that is not another one (name-facts.ts).
  const unlisted = knowing([facts("alpine_grove", { biome: true })]);
  assert.doesNotMatch(detailOf(await exploreFor(unlisted, "alpine_grove")), /is a biome of|lies underground|is not a/u);
});

/** Pig drops porkchop here; hoglin drops it too, in another dimension unless `hoglinHere`. */
const porkchopSources = (hoglinHere = false) => ({ porkchop: [
  { mob: "hoglin", chance: 1, hostile: true, spawnsInDimension: hoglinHere, biomes: ["crimson_forest"] },
  { mob: "pig", chance: 1, hostile: false, spawnsInDimension: true, biomes: ["plains"] },
] });

const pig = { name: "pig", hostile: false, count: 1, distance: 23, position: { x: 112, y: 64, z: -16 } };
const hoglin = { name: "hoglin", hostile: true, count: 1, distance: 23, position: { x: 112, y: 64, z: -16 } };

test("explore for a drop walks for the mobs that drop it here, and ends on whichever comes into sight", async () => {
  // `mobs` load once she is 96 blocks east, the end of the first leg.
  for (const { hoglinHere, mobs, legs, said } of [
    { hoglinHere: false, mobs: [pig], legs: 1, said: /; found pig 23 blocks north-east, around 112 -16: get_items porkchop hunts it there;/u },
    // A hoglin that does not spawn in this dimension is not what she walks for.
    { hoglinHere: false, mobs: [hoglin], legs: 2, said: /; no pig seen on the way;/u },
    // get_items hunts no hostile mob: for this one the hunt step is named.
    { hoglinHere: true, mobs: [hoglin], legs: 1, said: /; found hoglin .*: a hunt step takes porkchop from it: hunt hoglin for porkchop;/u },
    { hoglinHere: true, mobs: [], legs: 2, said: /; no hoglin or pig seen on the way;/u },
  ]) {
    const runtime = knowing([facts("porkchop", { item: true })], new MobsLoadAt(96, mobs));
    runtime.mobDrops = porkchopSources(hoglinHere);
    const result = await exploreFor(runtime, "porkchop");
    assert.equal(result.status, "done");
    assert.match(detailOf(result), said);
    assert.equal(runtime.submitted.length, legs);
  }
});

test("explore for a drop with its mob in sight does not walk", async () => {
  const runtime = knowing([facts("porkchop", { item: true })]);
  runtime.mobDrops = porkchopSources();
  runtime.snapshot = { ...runtime.snapshot, mobs: [{ name: "pig", hostile: false, count: 1, distance: 40 }] };
  assert.deepEqual(await exploreFor(runtime, "porkchop"), { status: "done", detail: "pig already in sight, 40 blocks away: get_items porkchop hunts it there" });
  assert.deepEqual(runtime.submitted, []);
});

test("a drop get_items would not take from the mob in sight names the hunt step instead", async () => {
  for (const { item, ...source } of [
    { item: "rotten_flesh", mob: "zombie", chance: 1, hostile: true },
    { item: "rabbit_foot", mob: "rabbit", chance: 0.1, hostile: false },
  ]) {
    const runtime = knowing([facts(item, { item: true })]);
    runtime.mobDrops = { [item]: [{ ...source, spawnsInDimension: true, biomes: ["plains"] }] };
    runtime.snapshot = { ...runtime.snapshot, mobs: [{ name: source.mob, hostile: source.hostile, count: 1, distance: 12 }] };
    assert.equal(detailOf(await exploreFor(runtime, item)), `${source.mob} already in sight, 12 blocks away: a hunt step takes ${item} from it: hunt ${source.mob} for ${item}`);
  }
  // How get_items would get it cannot be read: the hunt step is true whatever the answer.
  const unread = knowing([facts("porkchop", { item: true })]);
  unread.mobDrops = porkchopSources();
  unread.craftingNeeds = async () => { throw new Error("no crafting needs"); };
  unread.snapshot = { ...unread.snapshot, mobs: [{ name: "pig", hostile: false, count: 1, distance: 12 }] };
  assert.equal(detailOf(await exploreFor(unread, "porkchop")), "pig already in sight, 12 blocks away: a hunt step takes porkchop from it: hunt pig for porkchop");
});

test("an item that is also an entity is taken as the item: its mobs are walked for", async () => {
  // arrow is an item and a "Projectiles" entity on 1.21.4; skeletons drop it.
  const runtime = knowing([facts("arrow", { item: true, mob: true })]);
  runtime.mobDrops = { arrow: [{ mob: "skeleton", chance: 0.67, hostile: true, spawnsInDimension: true, biomes: ["plains"] }] };
  runtime.snapshot = { ...runtime.snapshot, mobs: [{ name: "skeleton", hostile: true, count: 1, distance: 12 }] };
  const result = await exploreFor(runtime, "arrow");
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /^skeleton already in sight, .*hunt skeleton for arrow$/u);
});

test("a drop of a mob that spawns in another dimension names that dimension", async () => {
  // Measured on 1.21.4: ghast lists the nether as its spawn dimension, and no biome of the overworld.
  const runtime = knowing([facts("ghast_tear", { item: true })]);
  runtime.mobDrops = { ghast_tear: [{ mob: "ghast", chance: 1, hostile: true, spawnsInDimension: false, spawnData: true, biomes: [], elsewhere: ["the_nether"] }] };
  await assertRefused(runtime, "ghast_tear", "ghast_tear: ghast drops it; ghast: none loaded, spawns only in the_nether; explore walks only the dimension you are in");
});

test("a drop of a mob with no biome spawner names no dimension: it may spawn only in structures", async () => {
  // Measured on 1.21.4: blaze lists no biome spawner in any dimension, so its `elsewhere` is empty.
  const runtime = knowing([facts("blaze_rod", { item: true })]);
  runtime.mobDrops = { blaze_rod: [{ mob: "blaze", chance: 0.5, hostile: true, spawnsInDimension: false, spawnData: true, biomes: [], elsewhere: [] }] };
  runtime.notDropped = new Set(["blaze_rod"]);
  await assertRefused(runtime, "blaze_rod", "blaze_rod: blaze drops it; blaze: none loaded, no biome spawner lists it: it may spawn only in structures; explore cannot detect structures; leave \"for\" out to just explore, and the new land you reach shows what is there");
});

test("an item with block sources keeps the block refusal, though the mob that drops it spawns in no walked dimension", async () => {
  // Measured: coal drops from coal_ore, and wither_skeleton lists no biome spawner.
  const runtime = knowing([facts("coal", { item: true })]);
  runtime.dropSources = { ...runtime.dropSources, coal: [{ block: "coal_ore", chance: 1, planted: false }] };
  runtime.mobDrops = { coal: [{ mob: "wither_skeleton", chance: 1, hostile: true, spawnsInDimension: false, spawnData: true, biomes: [], elsewhere: [] }] };
  await assertRefused(runtime, "coal", `coal is not a block (coal drops from coal_ore: get_items coal breaks them): ${LOOKS_FOR}; get_items gets an item`);
});

test("a block name keeps the block walk, though it is an item some mob drops too", async () => {
  const runtime = knowing([facts("white_wool", { block: true, item: true })]);
  runtime.mobDrops = { white_wool: [{ mob: "sheep", chance: 1, hostile: false, spawnsInDimension: true }] };
  const result = await exploreFor(runtime, "white_wool");
  assert.equal(withoutWays(detailOf(result)), "explored east: now 128 blocks east from where you started, at 128 64 0; no white_wool seen on the way");
});

test("a creature the registries know is walked for, with no entity-type guess of the brain's own", async () => {
  // villager is a creature to the runtime (category "Passive mobs"): its facts alone decide.
  const villager = { name: "villager", hostile: false, count: 1, distance: 23, position: { x: 112, y: 64, z: -16 } };
  const runtime = knowing([facts("villager", { mob: true, creature: true })], new MobsLoadAt(96, [villager]));
  const result = await exploreFor(runtime, "villager");
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /; found villager .*: get_items what you want from it hunts it there;/u);
});

const PLAINS = facts("plains", { biome: true, biomeDimension: "overworld", biomeCategory: "plains" });

test("biomePlaceText floors the place and names the same x z twice", () => {
  assert.equal(biomePlaceText("plains", "5 blocks north", { x: -3.5, z: 7.9 }, false), "you have seen plains 5 blocks north, around -4 7: go_to -4 7");
});

test("a biome within reach needs no walk: 30 blocks off and 64 (exactly, from 0.5 0.5) are in reach, 65 is walked for", async () => {
  // Boundary (FETCH_RANGE 64): the chunk at 64.5 0.5 is exactly 64 blocks from the start, the one at 65.5 0.5 is 65.
  for (const { x, z, said } of [
    { x: 30, z: 0, said: /^plains is within reach, 30 blocks east, around 30 0: go_to 30 0 stands in it, then do there what you need plains for; exploring for plains again finds the same place$/u },
    { x: 64.5, z: 0.5, said: /^plains is within reach, 64 blocks east, around 64 0: go_to 64 0 stands in it, then do there what you need plains for; exploring for plains again finds the same place$/u },
  ]) {
    const runtime = knowing([PLAINS]);
    runtime.biomes = { plains: [{ x, z }] };
    assert.match(detailOf(await exploreFor(runtime, "plains")), said);
    assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 0);
  }
  const beyond = knowing([PLAINS]);
  beyond.biomes = { plains: [{ x: 65.5, z: 0.5 }] };
  assert.doesNotMatch(detailOf(await exploreFor(beyond, "plains")), /^plains is within reach/u);
  assert.equal(beyond.submitted.filter((call) => call.tool === "navigate").length, 1);
});

test("a biome walk that stops is done when a chunk of it is within reach where it stopped, and failed when none is", async () => {
  // The walk stops after its first leg, at 96 blocks east; the end re-read finds the plains 34 blocks from there, then 204.
  for (const { at, status } of [{ at: 130, status: "done" }, { at: 300, status: "failed" }] as const) {
    const runtime = knowing([PLAINS]);
    runtime.onBiomeRead = (from) => { if (from.x > 90) runtime.biomes = { plains: [{ x: at, z: 0 }] }; };
    runtime.failNext.navigate = {
      error: "[NAVIGATION_TARGET_WATER] The ground at 96, 0 is water, and no dry ground the bot can stand on lies within 8 blocks of it.",
      effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 96, y: 64, z: 0 } }; },
    };
    const result = await exploreFor(runtime, "plains");
    assert.equal(result.status, status, JSON.stringify(result));
    if (status === "done") assert.match(detailOf(result), /; found plains: plains is within reach, 34 blocks east, around 130 0: go_to 130 0 stands in it, then do there what you need plains for; exploring for plains again finds the same place; /u);
    else assert.match(detailOf(result), /^exploring east stopped \(\[NAVIGATION_TARGET_WATER\] .*\): now 96 blocks east from where you started, at 96 64 0; no plains within reach; you have seen plains 204 blocks east, around 300 0: go_to 300 0; /u);
  }
});

test("explore for a biome walks until a chunk of it is within reach", async () => {
  const runtime = knowing([PLAINS]);
  // Plains come into the map 40 blocks ahead once she stands at the end of the first leg.
  runtime.onBiomeRead = (from) => { if (from.x > 90) runtime.biomes = { plains: [{ x: Math.round(from.x) + 40, z: 0 }] }; };
  const result = await exploreFor(runtime, "plains");
  assert.equal(result.status, "done");
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 1);
  assert.match(detailOf(result), /; found plains: plains is within reach, \d+ blocks east, around \d+ 0: go_to \d+ 0 stands in it, then do there what you need plains for; exploring for plains again finds the same place; unseen land from here: /u);
});

test("a biome known far away is named in a refusal before any leg", async () => {
  const runtime = knowing([PLAINS]);
  runtime.biomes = { plains: [{ x: 0, z: -300 }] };
  // Water east of the start: the walk is refused before its first leg.
  runtime.water = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`${i + 1},0`, 1]));
  const result = await exploreFor(runtime, "plains");
  assert.equal(result.status, "failed");
  // The bot stands at 0.5 0.5, so the chunk at 0 -300 is 301 blocks north of it (rounded).
  assert.match(detailOf(result), /^east is water as far as you have seen \(100% of the next \d+ chunks?\): explore another way, carry a boat to cross it, or say so; you have seen plains 301 blocks north, around 0 -300: go_to 0 -300$/u);
  assert.equal(runtime.submitted.length, 0);
});

test("a refusal made before any leg names a far biome also out on the water and on sailed open sea (spec D6)", async () => {
  // Out on the water (the start of the walk in the water test above), with plains 300 blocks north.
  const water = new FakeRuntime();
  water.snapshot = { ...water.snapshot, position: { x: 8, y: 62, z: 8 } };
  water.water = { "0,0": 1, "-1,0": 1, "1,0": 1, "2,0": 1, "0,-1": 1, "0,-2": 1, "-3,0": 0.1 };
  water.world.set("8,61,8", "water");
  water.names = { plains: PLAINS };
  water.biomes = { plains: [{ x: 8, z: -292 }] };
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "plains" }), contextFor(water)), {
    status: "failed",
    detail: "you are out on the water, and east is water as far as you have seen (100% of the next 2 chunks); the nearest land you have seen is 48 blocks west, around -40 8: go_to -40 8 first; you have seen plains 300 blocks north, around 8 -292: go_to 8 -292",
  });
  // Sailed open sea to the north (as in the sailed-way test above), with the same plains.
  const sea = new FakeRuntime();
  sea.snapshot = { ...sea.snapshot, position: { x: 8, y: 64, z: 8 } };
  const endsAtSea = { error: "[NAVIGATION_BOAT_FAILED] Crossing deep water by boat failed: rode 200 blocks by boat and stays at sea in its boat at 0 -200 (no land within 200 blocks that way).", effect: () => { sea.snapshot = { ...sea.snapshot, position: { x: 0, y: 63, z: -192 } }; } };
  sea.failNext.navigate = endsAtSea;
  await runStep(stepSchema.parse({ skill: "explore", toward: "north" }), contextFor(sea));
  sea.snapshot = { ...sea.snapshot, position: { x: 8, y: 64, z: 8 } };
  sea.names = { plains: PLAINS };
  sea.biomes = { plains: [{ x: 8, z: -292 }] };
  const again = await runStep(stepSchema.parse({ skill: "explore", toward: "north", for: "plains" }), contextFor(sea));
  assert.match(detailOf(again), /^north from here is open sea: you sailed it and found no land within 200 blocks: explore another way \(.*\); you have seen plains 300 blocks north, around 8 -292: go_to 8 -292$/u);
});

test("the end re-read names a biome scanned late: within reach, farther, or never", async () => {
  // Reads: the start is the first, the read after the one leg the second, the report's re-read the third.
  for (const { ahead, said } of [
    { ahead: 30, said: /; found plains: plains is within reach, 30 blocks east, around \d+ 0: go_to \d+ 0 stands in it, then do there what you need plains for; exploring for plains again finds the same place; unseen land from here: /u },
    { ahead: 100, said: /; no plains within reach; you have seen plains 100 blocks east, around \d+ 0: go_to \d+ 0; unseen land from here: /u },
    { ahead: undefined, said: /; no plains seen on the way; unseen land from here: /u },
  ]) {
    const runtime = knowing([PLAINS]);
    runtime.unseenAlong = async () => 0;
    let reads = 0;
    runtime.onBiomeRead = (from) => {
      reads += 1;
      if (reads === 3 && ahead !== undefined) runtime.biomes = { plains: [{ x: Math.round(from.x) + ahead, z: 0 }] };
    };
    const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 1, for: "plains" }), contextFor(runtime));
    assert.equal(result.status, "done", JSON.stringify(result));
    assert.match(detailOf(result), said);
  }
});

test("a biome read that throws mid-walk lets the walk go its whole way, and the report says no plains was seen", async () => {
  const runtime = knowing([PLAINS]);
  runtime.onBiomeRead = (from) => { if (from.x > 90) runtime.failReads = true; };
  const result = await exploreFor(runtime, "plains");
  assert.equal(result.status, "done");
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 2);
  assert.match(detailOf(result), /; no plains seen on the way; unseen land from here: /u);
});

/** The nearest explored plains is measured from where the bot stands at each read, as the runtime does. */
class ExploredFromHere extends FakeRuntime {
  override async mobWhereabouts(mobs: readonly string[]): Promise<Readonly<Record<string, MobWhereabouts>>> {
    const read = await super.mobWhereabouts(mobs);
    const here = this.snapshot.position;
    const explored = { biome: "plains", x: 12, z: -40, distance: Math.round(Math.hypot(12 - here.x, -40 - here.z)) };
    return Object.fromEntries(Object.entries(read).map(([mob, source]) => [mob, { ...source, explored }]));
  }
}

const SHEEP_SPAWNS: MobWhereabouts = { mob: "sheep", hostile: false, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null };

test("a missed creature walk names where the species lives, from where it ended", async () => {
  const result = await exploreFor(sheepWalk(), "sheep");
  // From where the walk ended, 128 blocks east, the nearest explored plains are 123 blocks off.
  assert.equal(withoutWays(detailOf(result)), "explored east: no sheep seen on the way; sheep: nearest explored plains at 12 -40, 123 blocks away; none loaded, spawns in plains; now 128 blocks east from where you started, at 128 64 0");
  assert.match(cut(detailOf(result), STEP_DETAIL_CHARS), /nearest explored plains at 12 -40/u);
});

/** A sheep walk from the origin that knows of plains 42 blocks off, where the walk starts: the sheep's whereabouts, as the miss and refusals say them. */
function sheepWalk(): FakeRuntime {
  const runtime = knowing([], new ExploredFromHere());
  runtime.notBlocks = new Set(["sheep"]);
  runtime.whereabouts = { sheep: SHEEP_SPAWNS };
  return runtime;
}

test("a refusal of a sheep walk leads with the start note, and the place stays inside the cut it is read through", async () => {
  // Water ahead is cut at 300 characters, land seen at 160 (spec D10).
  for (const { ahead, pattern, limit } of [
    {
      ahead: "water",
      pattern: /^sheep: nearest explored plains at 12 -40, 42 blocks away; none loaded, spawns in plains; east is water as far as you have seen \(100% of the next \d+ chunks?\): explore another way, carry a boat to cross it, or say so$/u,
      limit: FAILURE_DETAIL_CHARS[1],
    },
    {
      ahead: "seen",
      pattern: /^sheep: nearest explored plains at 12 -40, 42 blocks away; none loaded, spawns in plains; (?:east is land you have seen|every way from here is land you have seen)/u,
      limit: FAILURE_DETAIL_CHARS[2],
    },
  ] as const) {
    const runtime = sheepWalk();
    if (ahead === "water") runtime.water = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`${i + 1},0`, 1]));
    else runtime.unseenAlong = async () => null;
    const detail = detailOf(await exploreFor(runtime, "sheep"));
    assert.match(detail, pattern);
    assert.ok(cut(detail, limit).includes("nearest explored plains at 12 -40"));
  }
});

test("explore for villager walks, and its miss says no spawn biome is known", async () => {
  const runtime = knowing([facts("villager", { mob: true, creature: true })]);
  runtime.whereabouts = { villager: { mob: "villager", hostile: false, loaded: 0, spawnData: true, biomes: [], elsewhere: [], explored: null } };
  const result = await exploreFor(runtime, "villager");
  assert.equal(runtime.submitted.filter((call) => call.tool === "navigate").length, 2);
  assert.match(detailOf(result), /no villager seen on the way; villager: none loaded, no biome spawner lists it: it may spawn only in structures; now 128 blocks east/u);
});

test("a found creature carries no whereabouts note", async () => {
  const sheep = { name: "sheep", hostile: false, count: 1, distance: 9 };
  const runtime = knowing([], new MobsLoadAt(96, [sheep]));
  runtime.notBlocks = new Set(["sheep"]);
  runtime.whereabouts = { sheep: SHEEP_SPAWNS };
  assert.equal(withoutWays(detailOf(await exploreFor(runtime, "sheep"))), "explored east: now 96 blocks east from where you started, at 96 64 0; found sheep 9 blocks away: get_items what you want from it hunts it there");
});

test("read failure falls back: a creature is walked for as before, any other word gets the fallback refusal", async () => {
  const sheep = knowing([]);
  sheep.failReads = true;
  sheep.notBlocks = new Set(["sheep"]);
  assert.match(detailOf(await exploreFor(sheep, "sheep")), /; no sheep seen on the way;/u);
  assert.equal(sheep.submitted.length, 2);

  const words = knowing([]);
  words.failReads = true;
  words.notBlocks = new Set(["apple"]);
  words.dropSources = { ...words.dropSources, apple: [{ block: "oak_leaves", chance: 0.005, planted: false }] };
  await assertRefused(words, "apple", `apple is not a block (apple drops from oak_leaves, and the drop is rare (0.5% of breaks): get_items apple breaks them): ${LOOKS_FOR}; get_items gets an item; leave "for" out to just explore`);
});

test("an item whose mob sources cannot be read is not told it comes from nowhere: the fallback refusal", async () => {
  const runtime = knowing([facts("porkchop", { item: true })]);
  runtime.notBlocks = new Set(["porkchop"]);
  runtime.notDropped = new Set(["porkchop"]);
  runtime.mobSources = async () => { throw new Error("no mob sources"); };
  await assertRefused(runtime, "porkchop", `porkchop is not a block: ${LOOKS_FOR}; get_items gets an item; leave "for" out to just explore`);
});

test("the get_items line says it walks to the nearest known places, how many, and that it takes minutes", () => {
  // The line promised a go_to step the bot never had: it says what the gathering does (fetch-farther.ts).
  const usage = skillUsage("get_items", "europe");
  assert.ok(usage.includes("it fetches within 64 blocks, else walks to the nearest places where you saw some (up to 5) and gathers there; when it knows of none, it says so (explore for it); takes minutes"), usage);
  assert.ok(!usage.includes("going there is a go_to step of its own"), usage);
});

/** Bruno's house of the test below, as another bot's area: read through view_protected_regions (no id of hers). */
const BRUNO_HOUSE: ProtectedArea = { regionId: -1, holder: "Bruno", label: "small medieval house", owner: "Bruno", min: { x: 36, y: 60, z: -4 }, max: { x: 44, y: 70, z: 4 } };

test("explore names only blocks in no other bot's area: a log in Bruno's house is not the nearest", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  runtime.world.set("40,64,0", "oak_log");
  runtime.world.set("150,64,0", "oak_log");
  runtime.peers = [BRUNO_HOUSE];
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "oak_log" }), contextFor(runtime, { areas: [] }));
  assert.equal(withoutWays(result.status === "done" ? result.detail : ""), "explored east: now 64 blocks east from where you started, at 64 64 0; the nearest oak_log you know of is 86 blocks east, around 150 0: get_items oak_log goes there and gathers it");
});

test("a failed peer read leaves explore to her own areas: the log in Bruno's house is still named", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  runtime.world.set("40,64,0", "oak_log");
  runtime.world.set("150,64,0", "oak_log");
  runtime.peers = [BRUNO_HOUSE];
  runtime.peerRegions = async () => { throw new Error("[MCP_CALL_FAILED] view_protected_regions: unknown tool"); };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "oak_log" }), contextFor(runtime, { areas: [] }));
  assert.match(withoutWays(result.status === "done" ? result.detail : ""), /the nearest oak_log you know of is .* around 40 0:/u);
});

test("explore with no block of the name in the world reads no peer area", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "oak_log" }), contextFor(runtime, { areas: [] }));
  assert.deepEqual(runtime.peerReads, []);
});

test("explore's peer read is centred on the bot's position, its radius reaches the farthest block (at least 1), and a block in a peer's area is not named", async () => {
  // Rows: the bot's position, the log, Bruno's box, the radius of the one read, and whether the log is named (outside his box).
  // 40 40 is 56.6 blocks from 0.9 0.9, so the read reaches 57; 0 0 and 1 1 sit at the bot's own block (radius 1) and one out (radius 2).
  for (const row of [
    { at: { x: 0.9, y: 64, z: 0.9 }, block: "40,64,40", box: { min: { x: 40, y: 60, z: 40 }, max: { x: 44, y: 70, z: 44 } }, radius: 57, named: false },
    { at: { x: 0.5, y: 64, z: 0.5 }, block: "0,63,0", box: { min: { x: 0, y: 60, z: 0 }, max: { x: 0, y: 70, z: 0 } }, radius: 1, named: false },
    { at: { x: 0.5, y: 64, z: 0.5 }, block: "1,63,1", box: { min: { x: 0, y: 60, z: 0 }, max: { x: 0, y: 70, z: 0 } }, radius: 2, named: true },
  ]) {
    const runtime = new FakeRuntime();
    runtime.walkOnNavigate = true;
    runtime.snapshot = { ...runtime.snapshot, position: row.at };
    runtime.world.set(row.block, "oak_log");
    runtime.peers = [{ regionId: -1, holder: "Bruno", label: "house", owner: "Bruno", ...row.box }];
    const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "oak_log" }), contextFor(runtime, { areas: [] }));
    assert.equal(result.status, "done", JSON.stringify(result));
    const [x, , z] = row.block.split(",");
    const named = new RegExp(`oak_log you know of is .* around ${x} ${z}:`, "u");
    if (row.named) assert.match(withoutWays(result.detail ?? ""), named);
    else assert.doesNotMatch(withoutWays(result.detail ?? ""), named);
    assert.ok(runtime.peerReads.length >= 1, "the walk reads the peer areas");
    assert.equal(runtime.peerReads[0]?.radius, row.radius);
    assert.deepEqual(runtime.peerReads[0]?.center, row.at);
    for (const { center, radius } of runtime.peerReads) assert.ok(viewProtectedRegionsInputSchema.safeParse(peerRegionsInput(center, radius)).success, `the tool takes radius ${radius}`);
  }
});

// What a walk dug out of (plan 2026-11-29-destructive-orders-rest-a2 T3): a peer's area names its holder only, a stored one its id.
const peerArea = { heldBy: "Tom", regionId: null, owner: "Someone", peer: true };
const ownStored = { heldBy: "Ayla", regionId: 4, owner: "Someone", peer: false };
const navigation = (...regionsOpened: readonly unknown[]) => ({ navigation: { regionsOpened } });
const NO_PATH = "[NAVIGATION_STOPPED] Pathfinder stopped: no path.";
const navigates = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "navigate");
/** An unfinished small medieval house: its keep holds the blocks its cells out of reach stand on, so a no-path walk relaxes it. */
const UNFINISHED_HOUSE = { unfinished: { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 2, prepared: true, materials: { roof: "oak_planks" } } };

/**
 * Each navigate settles with the next of `answers` (then as succeeded with no evidence); a succeeded one moves her to the
 * walk's x, z, as `walkOnNavigate` does. Stopgap (test-writing T14): the `regionsOpened` shape in `navigation(...)` is
 * the navigate schema's (`src/actions/navigate/contract.ts`), not yet a contract check on the real server; it waits for
 * one (owner to say whether to write it), and the fact says so as (unverified).
 */
function walkWithEvidence(runtime: FakeRuntime, answers: readonly { status: "succeeded" | "failed"; error: string | null; result?: Record<string, unknown> }[]): void {
  const submit = runtime.submit.bind(runtime);
  const queue = [...answers];
  runtime.submit = async (tool, input) => {
    if (tool !== "navigate") return submit(tool, input);
    runtime.submitted.push({ tool, input });
    const next = queue.shift() ?? { status: "succeeded" as const, error: null };
    if (next.status === "succeeded") runtime.snapshot = { ...runtime.snapshot, position: { x: Number(input.x), y: runtime.snapshot.position.y, z: Number(input.z) } };
    return { state: "settled", actionId: "walk", ...next };
  };
}

test("explore names the area its one leg opened to leave, after the unseen-land list or with the stop, whichever it ends on", async () => {
  // Plan T3 tests 1 and 2: a leg that succeeded, and a leg that failed with its stop named.
  const cases: { answer: Parameters<typeof walkWithEvidence>[1][number]; status: "done" | "failed"; detail: RegExp }[] = [
    { answer: { status: "succeeded", error: null, result: navigation(ownStored) }, status: "done", detail: /; unseen land from here: .*; opened Ayla's protected area #4 \(owner Someone\) to leave it$/u },
    { answer: { status: "failed", error: "[NAVIGATION_FAILED] x", result: navigation(peerArea) }, status: "failed", detail: /^exploring east stopped \(\[NAVIGATION_FAILED\] x\): now .*; opened Tom's protected area \(owner Someone\) to leave it$/u },
  ];
  for (const { answer, status, detail } of cases) {
    const runtime = new FakeRuntime();
    walkWithEvidence(runtime, [answer]);
    const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "dark_oak_log" }), contextFor(runtime));
    assert.equal(result.status, status, JSON.stringify(result));
    assert.match("detail" in result ? result.detail : "", detail);
  }
});

test("explore that a leg opened an area names it when a later leg meets water and stops", async () => {
  // The shore test's setup: the first leg runs to 32 blocks east, then water ahead stops the walk on the second.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8, y: 64, z: 8 } };
  runtime.water = { "3,0": 1, "4,0": 1 };
  walkWithEvidence(runtime, [{ status: "succeeded", error: null, result: navigation(ownStored) }]);
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east" }), contextFor(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match("detail" in result ? result.detail : "", /^exploring east stopped \(east is water as far as you have seen \(100% of the next 2 chunks\)\): now 32 blocks east.*; opened Ayla's protected area #4 \(owner Someone\) to leave it$/u);
});

test("explore that a leg opened an area names it when a creature comes into sight at the leg's end", async () => {
  const sheep = { name: "sheep", hostile: false, count: 3, distance: 23, position: { x: 112, y: 64, z: -16 } };
  const runtime = new MobsLoadAt(96, [sheep]);
  runtime.notBlocks = new Set(["sheep"]);
  walkWithEvidence(runtime, [{ status: "succeeded", error: null, result: navigation(ownStored) }]);
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: "sheep" }), contextFor(runtime));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match("detail" in result ? result.detail : "", /; found sheep 23 blocks north-east, around 112 -16: get_items what you want from it hunts it there; unseen land from here: .*; opened Ayla's protected area #4 \(owner Someone\) to leave it$/u);
});

test("explore names the areas of its legs in leg order, and an area opened by two legs once", async () => {
  const runtime = new FakeRuntime();
  walkWithEvidence(runtime, [{ status: "succeeded", error: null, result: navigation(ownStored) }, { status: "succeeded", error: null, result: navigation(peerArea) }]);
  const both = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: "pig" }), contextFor(runtime));
  assert.deepEqual(navigates(runtime).map((call) => call.input.x), [96, 128], "two legs were walked");
  assert.equal(both.status, "done", JSON.stringify(both));
  assert.match("detail" in both ? both.detail : "", /; opened Ayla's protected area #4 \(owner Someone\) to leave it; opened Tom's protected area \(owner Someone\) to leave it$/u);

  const same = new FakeRuntime();
  walkWithEvidence(same, [{ status: "succeeded", error: null, result: navigation(ownStored) }, { status: "succeeded", error: null, result: navigation(ownStored) }]);
  const once = await runStep(stepSchema.parse({ skill: "explore", toward: "east", chunks: 8, for: "pig" }), contextFor(same));
  const onceDetail = "detail" in once ? once.detail : "";
  assert.equal(onceDetail.split("opened Ayla's protected area #4").length - 1, 1, "named once");
});

test("explore keeps the area its first walk opened when the relaxed second walk opens nothing", async () => {
  const runtime = new FakeRuntime();
  // The house's stand blocks (dirt, carried) are scaffold: the keep's scaffold is what the relaxed walk gives up.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_planks", count: 49 }, { name: "dirt", count: 5 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  walkWithEvidence(runtime, [{ status: "failed", error: NO_PATH, result: navigation(ownStored) }, { status: "succeeded", error: null }]);
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "dark_oak_log" }), contextFor(runtime, { style: "medieval", building: UNFINISHED_HOUSE, templates: TEMPLATES_WITH_HIGH_ROOF }));
  assert.equal(navigates(runtime).length, 2, "the relaxed walk ran");
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match("detail" in result ? result.detail : "", /; opened Ayla's protected area #4 \(owner Someone\) to leave it$/u);
});

test("explore stopped by its signal during a leg is stopped, as before", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    if (tool !== "navigate") return submit(tool, input);
    controller.abort();
    return { state: "settled", actionId: "walk", status: "succeeded", error: null, result: navigation(ownStored) };
  };
  const result = await runStep(stepSchema.parse({ skill: "explore", toward: "east", for: "dark_oak_log" }), contextFor(runtime, { signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
});
