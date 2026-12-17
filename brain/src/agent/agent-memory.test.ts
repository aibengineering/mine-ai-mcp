// Tests of what the agent remembers: places, farms, notes of earlier runs, and the activity time the goal tier sees.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { memoryNote, recall, type KnownFarm } from "../memory.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { KnownContainer, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, testPersona, until } from "../testing.ts";
import { AgentMemory } from "./agent-memory.ts";
import { say, agentFor, journaledAgent, clockedAgentFor, clockUntil } from "./agent-fixtures.test.ts";

/** Moves the installed clock on to `ms` of monotonic time (the clock only goes forward: a case that starts again makes its own clock). */
async function clockTo(clock: FakeClock, ms: number): Promise<void> {
  await clock.advance(ms - clock.now(), 1_000);
}

// T9 (plan 2026-11-29-build-engine-stages-order-registry-a1): an unfinished wall is named by its start, not a door.
test("an unfinished wall is named in the places by its start, and its step resumes it", () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  memory.building.unfinished = { kind: "stone wall", template: "stone-wall", structure: "wall", site: { door: { x: 10, y: 64, z: 3 }, facing: "east" }, part: 1, prepared: true, materials: {} };
  const place = memory.knownPlaces().find((known) => known.name === "your unfinished stone wall");
  assert.equal(place?.detail, 'start 10 64 3; {"skill":"build","structure":"wall","template":"stone-wall","x":10,"y":64,"z":3,"facing":"east"} walks there and goes on with it');
});

test("a second shelter replaces the first: one hole is kept, and no place line names it", async () => {
  const runtime = new FakeRuntime();
  const log = () => undefined;
  const memory = new AgentMemory({ runtime, log, persona: testPersona() }, new Body(runtime, log, INSTANT_TYPING));
  memory.rememberShelter({ x: 0, y: 64, z: 0, depth: 3, roofed: true });
  memory.rememberShelter({ x: 9, y: 70, z: -4, depth: 2, roofed: false });
  const { at, ...kept } = memory.shelter!;
  assert.deepEqual(kept, { x: 9, y: 70, z: -4, depth: 2, roofed: false });
  assert.ok(Number.isFinite(Date.parse(at)), "stamped with a wall-clock time");
  await until(() => runtime.notes.length === 2);
  assert.ok(runtime.notes.every((note) => note.context.startsWith("brain memory: shelter ")), "saved as shelter notes");
  assert.deepEqual(memory.knownPlaces(), []);
  // One shelter note per bot: the older note is deleted once the newer one is saved, never the newer one.
  const deletes = () => runtime.submitted.filter((call) => call.tool === "note_delete").map((call) => call.input.note_ids);
  await until(() => deletes().length > 0);
  assert.ok(deletes().every((ids) => JSON.stringify(ids) === "[1]"), `deleted ${JSON.stringify(deletes())}`);
});

const BUILDER = { loves: "building", likes: "farming", dislikes: "mob_combat", hates: "mining" } as const;

test("farm near time counts sampled intervals and leaves gaps and dimensions far or unknown", async () => {
  const farm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: -1, y: 63, z: -1 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", state: { planted: 8, ripe: 0, empty: 0 } };
  const cases = [
    { name: "two near readings within the gap count near", samples: [[0, 10], [1.5, 30]], near: 1.5, unknown: 0 },
    { name: "a 6-min step near the farm counts near", samples: Array.from({ length: 13 }, (_, i) => [i / 2, 40]), near: 6, unknown: 0 },
    { name: "a 6-min step 300 blocks away counts far", samples: Array.from({ length: 13 }, (_, i) => [i / 2, i === 0 || i === 12 ? 10 : 300]), near: 0, unknown: 0 },
    { name: "a gap with no sample is not near", samples: [[0, 10], [20, 10]], near: 0, unknown: 20 },
    { name: "a reading far from the farm counts nothing near", samples: [[0, 10], [1, 300]], near: 0, unknown: 0 },
    { name: "a reading in another dimension is far", samples: [[0, 10], [1, 10]], dimension: "the_nether", near: 0, unknown: 0 },
    { name: "reach is horizontal and relative to the negative chunk centre", samples: [[0, 120], [1, 120]], near: 1, unknown: 0 },
    { name: "a gap at the limit counts near", samples: [[0, 10], [2, 30]], near: 2, unknown: 0 },
  ];
  for (const row of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = new FakeRuntime();
    const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
    memory.learnFarm(farm);
    for (const [minutes, distance] of row.samples) {
      await clockTo(clock, minutes! * 60_000);
      memory.notePosition({ x: -8 + distance!, y: 200, z: -8 }, row.dimension ?? "overworld", minutes! * 60_000);
    }
    assert.deepEqual(memory.nearMinutes(farm), { near: row.near, unknown: row.unknown, since: row.samples.at(-1)![0] }, row.name);
  }
});

test("a tend restarts the tally, a restart and missing dimension give unknown, and trimmed tallies are dropped", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const farm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", pace: 0.1, state: { planted: 8, ripe: 0, empty: 0 } };
  memory.learnFarm(farm);
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", 0);
  await clockTo(clock, 60_000);
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", 60_000);
  assert.equal(memory.nearMinutes(farm)?.near, 1);
  const tended = { ...farm, pace: undefined, tendedAt: "t1" };
  memory.learnFarm(tended);
  assert.deepEqual(memory.nearMinutes(memory.farms[0]!), { near: 0, unknown: 0, since: 0 });
  assert.equal(memory.farms[0]?.pace, 0.1, "replacement keeps the measured pace");
  await clockTo(clock, 210_000);
  assert.deepEqual(memory.nearMinutes(memory.farms[0]!), { near: 0, unknown: 2.5, since: 2.5 }, "a long unsampled tail is unknown");
  const old = memory.farms[0]!;
  runtime.notes = [memoryNote({ kind: "farm", farm })];
  const restarted = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  await restarted.recallMemory();
  restarted.notePosition({ x: 8, y: 64, z: 8 }, "overworld", 210_000);
  assert.equal(restarted.nearMinutes(restarted.farms[0]!), null, "restart after the tend gives unknown");
  memory.learnFarm({ ...farm, dimension: undefined });
  assert.equal(memory.nearMinutes(memory.farms[0]!), null, "a farm with no dimension gives unknown");
  for (let i = 1; i <= 4; i++) memory.learnFarm({ ...farm, centre: { ...farm.centre, x: i * 20 } });
  assert.equal(memory.farms.length, 4);
  assert.equal(memory.nearMinutes(old), null, "a trimmed farm's tally is dropped");
});

test("a cancelled tend keeps all 25 near-minutes and the next reading continues that tally", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const farm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", pace: 0.1, paceFresh: true, state: { planted: 8, ripe: 0, empty: 0, stage: 3, ripeAge: 7 } };
  memory.learnFarm(farm);
  for (let minute = 0; minute <= 25; minute += 1) {
    await clockTo(clock, minute * 60_000);
    memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", clock.now());
  }
  memory.learnFarm({ ...farm, paceFresh: false });
  const cancelled = memory.farms[0]!;
  assert.deepEqual(memory.nearMinutes(cancelled), { near: 25, unknown: 0, since: 25 });
  assert.equal(cancelled.paceFresh, false);
  await clock.advance(60_000, 1_000);
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", clock.now());
  assert.deepEqual(memory.nearMinutes(cancelled), { near: 26, unknown: 0, since: 26 });
  assert.equal(memory.nearMinutes(farm), null, "only the current farm object owns the tally");
});

test("a tend cannot reuse a position read before a long gap as a fresh near baseline", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", 0);
  await clockTo(clock, 119_000);
  const farm: KnownFarm = { crop: "wheat_seeds", size: 3, centre: { x: 0, y: 63, z: 0 }, madeAt: "t0", tendedAt: "t0", dimension: "overworld", state: { planted: 8, ripe: 0, empty: 0 } };
  memory.learnFarm(farm);
  await clock.advance(60_000, 1_000);
  memory.notePosition({ x: 8, y: 64, z: 8 }, "overworld", clock.now());
  assert.deepEqual(memory.nearMinutes(farm), { near: 0, unknown: 1, since: 1 });
});

test("a house the agent built becomes a known place, with its roof, for what comes next", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.blockTags = { ...runtime.blockTags, air: ["air"] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL_HOUSE, players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }] };
  const { agent, chat, action, mind, stop } = clockedAgentFor(clock, runtime);
  try {
    // Claim visits also request sign text before narration (D7, 2026-11-16); keep its replies separate.
    mind.signLines = async () => [];
    chat.reply({ say: "Sure.", route: "act", request: "build Steve a small house" }, { say: "Done!" });
    action.reply({ step: { skill: "build" } }, { done: "built the house" });
    await clock.settle(agent.handle(say("Steve", "build me a house")), 10_000);
    await clockUntil(clock, () => runtime.said.length === 2);
    assert.match(action.requests[0]?.[1]?.content ?? "", /- Places you know: none\./u);

    chat.reply({ say: "Up I go.", route: "act", request: "go to the roof of the house" }, { say: "Nice view." });
    action.reply({ step: { skill: "go_to", x: -4, y: 70, z: 0 } }, { done: "on the roof" });
    await clock.settle(agent.handle(say("Steve", "go to the roof")), 10_000);
    await clockUntil(clock, () => runtime.said.length === 4);
    const places = "- Places you know: the small medieval house you built for Steve (door -2 64 0 facing east; stand on its roof at -4 70 0).";
    assert.ok(chat.requests.some((turns) => (turns[1]?.content ?? "").includes(places)), "the chat tier knows it");
    assert.ok((action.requests[2]?.[1]?.content ?? "").includes(places), "the work tier knows it");
    assert.deepEqual(runtime.submitted.filter((call) => call.tool === "navigate").at(-1)?.input, { x: -4, y: 70, z: 0, range: 1 });
    assert.ok(runtime.notes.some((note) => note.context.startsWith("brain memory: place ")), "saved as a memory note");
  } finally { await stop(); }
});

test("recalled farms keep old wording or show their stage, dry farmland and unknown near time", async (t) => {
  for (const growth of [{}, { stage: 3, ripeAge: 7, dry: 2 }]) {
    const runtime = new FakeRuntime();
    runtime.notes = [memoryNote({ kind: "farm", farm: { crop: "wheat_seeds", size: 9, centre: { x: 4, y: 63, z: 6 }, madeAt: "2026-10-02T20:00:00.000Z", tendedAt: "2026-10-02T20:00:00.000Z", state: { planted: 80, ripe: 0, empty: 0, ...growth } } })];
    const { planner } = agentFor(t, runtime, { goal: "live well" });
    planner.reply({ objective: "rest a while" });
    await until(() => planner.requests.length === 1);
    const prompt = planner.requests[0]?.[1]?.content ?? "";
    if (growth.stage === undefined) {
      assert.match(prompt, /your wheat_seeds farm \(9x9 around 4 63 6; 80 planted, 0 ripe, 0 empty when you last tended it, [^)]* ago; farming it again harvests what is ripe and replants it\)/u);
    } else {
      assert.match(prompt, /your wheat_seeds farm \(9x9 around 4 63 6; 80 planted\/0 ripe\/0 empty; stage 3\.0\/7; tend \d+ min ago; near time unknown/u);
      assert.match(prompt, /2 dry farmland \(grows slower; water within 4 blocks hydrates it\)/u);
    }
  }
});

test("memories an earlier run saved as notes come back: places, its own last objectives, an unfinished house", async (t) => {
  const runtime = new FakeRuntime();
  const house = { kind: "small medieval house", site: { door: { x: 5, y: 64, z: 5 }, facing: "north" as const }, part: 2 };
  runtime.notes = [
    memoryNote({ kind: "place", place: { name: "the old hut", detail: "door 1 64 1 facing south" } }),
    memoryNote({ kind: "place", place: { name: "the small medieval house you built for Steve", detail: "door -2 64 0 facing east" } }),
    memoryNote({ kind: "own_objective", outcome: "collect 16 oak_log: done (collected 16 oak_log)" }),
    memoryNote({ kind: "unfinished_house", house }),
    memoryNote({ kind: "unfinished_house", house: null }),
    memoryNote({ kind: "unfinished_house", house }),
  ];
  const { planner } = agentFor(t, runtime, { goal: "build yourself a base" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const prompt = planner.requests[0]?.[1]?.content ?? "";
  assert.match(prompt, /the old hut \(door 1 64 1 facing south\); the small medieval house you built for Steve/u);
  assert.match(prompt, /collect 16 oak_log: done/u);
  // The memories, then its activity notes, to forget those older than its last hour of play.
  assert.equal(runtime.queries.length, 2);
  assert.deepEqual(recall(runtime.notes.map((note) => note.context).reverse(), { places: 1, lately: 5, farms: 4, times: 10 }).unfinished, house);
  assert.deepEqual(recall(runtime.notes.map((note) => note.context).reverse(), { places: 1, lately: 5, farms: 4, times: 10 }).places.map((place) => place.name), ["the small medieval house you built for Steve"]);
});

test("the goal tier sees what could use doing and how the last hour went, time recalled from an earlier run", async (t) => {
  const runtime = new FakeRuntime();
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  runtime.notes = [
    memoryNote({ kind: "activity_time", time: { activity: "mining", ended: minutesAgo(90), minutes: 30 } }),
    memoryNote({ kind: "activity_time", time: { activity: "farming", ended: minutesAgo(20), minutes: 12 } }),
    memoryNote({ kind: "activity_time", time: { activity: "building", ended: minutesAgo(5), minutes: 4 } }),
  ];
  runtime.snapshot = { ...runtime.snapshot, food: 15, inventory: [{ name: "oak_log", count: 4 }, { name: "stone_pickaxe", count: 1, durability: { remaining: 5, maximum: 131 } }, { name: "wooden_sword", count: 1 }, { name: "wooden_axe", count: 1 }, { name: "red_bed", count: 1 }] };
  runtime.recipes = { spruce_stairs: { makes: 4, needs: [{ item: "spruce_planks", count: 6 }] } };
  const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval", preferences: { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const [system, request] = [planner.requests[0]?.[0]?.content ?? "", planner.requests[0]?.[1]?.content ?? ""];
  assert.match(system, /You love farming and like building; you dislike fighting monsters and hate mining\./u);
  // The last hour of play, not of the clock: mining that ended 90 min ago is still in it (spec 2026-10-04).
  assert.match(request, /How you spent the last hour: mining 30 min, farming 12 min, building 4 min\./u);
  // The ones for the activities drawn come first (a random draw here), so the order is not asserted.
  assert.match(request, /Things that could use doing, by what they are for: \n- \(/u);
  assert.match(request, /- \(caring\) your stone_pickaxe has 5 uses left/u);
  // A house's materials are for building; each says the work get_items would do for it: logs are cut, stairs crafted.
  assert.match(request, /- \(building\) a house of your own needs [^\n]*20 more oak_log \(cutting wood\)/u);
  assert.match(request, /- \(building\) a house of your own needs [^\n]*spruce_stairs[^\n]*\(crafting\)/u);
  assert.match(request, /- \(farming\) you have no farm yet/u);
});

test("each finished step counts towards its activity, for the next goal call", async (t) => {
  const runtime = new FakeRuntime();
  const { planner, action } = agentFor(t, runtime, { goal: "live well" });
  planner.reply({ objective: "get some stone" }, { objective: "rest a while" });
  action.reply({ step: { skill: "collect_block", block: "stone", count: 2 } }, { done: "got stone" });
  await until(() => planner.requests.length === 2);
  assert.match(planner.requests[1]?.[1]?.content ?? "", /How you spent the last hour: mining under a minute\./u);
  assert.match(planner.requests[0]?.[1]?.content ?? "", /How you spent the last hour: nothing yet\./u);
});

test("an own objective carries the purpose the goal tier gave; every step under it counts for it, its gathering included", async (t) => {
  const runtime = new FakeRuntime();
  const { events, planner, action } = journaledAgent(t, runtime, { goal: "live well" });
  planner.reply({ objective: "get logs for my house", for: "building" }, { objective: "rest", for: "none" });
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 2 } }, { done: "got logs" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished"));
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.equal(own?.kind === "objective" ? own.purpose : "missing", "building");
  const step = events.find((event) => event.kind === "step");
  assert.ok(step?.kind === "step" && step.purpose === "building" && step.activity === "woodcutting", "cut for building");
});

test("an objective that runs a house or farm step is for that work from then on, whatever the goal tier labelled it (run 11)", async (t) => {
  const runtime = new FakeRuntime();
  const { events, planner, action } = journaledAgent(t, runtime, { goal: "live well" });
  planner.reply({ objective: "get stone for my house", for: "mining" }, { objective: "rest", for: "none" });
  action.reply(
    { step: { skill: "collect_block", block: "stone", count: 1 } },
    { step: { skill: "improve_house" } },
    { step: { skill: "collect_block", block: "stone", count: 2 } },
    { done: "got stone" },
  );
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished"));
  assert.deepEqual(events.flatMap((event) => event.kind === "step" ? [event.purpose] : []), ["mining", "building", "building"]);
});

test("a goal reply with no usable \"for\" has no purpose", async (t) => {
  const runtime = new FakeRuntime();
  const { events, planner, action } = journaledAgent(t, runtime, { goal: "live well" });
  planner.reply({ objective: "get stone", for: "knitting" }, { objective: "rest" });
  action.reply({ step: { skill: "collect_block", block: "stone", count: 1 } }, { done: "got stone" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "finished"));
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.equal(own?.kind === "objective" ? own.purpose : "missing", null);
  const step = events.find((event) => event.kind === "step");
  assert.ok(step?.kind === "step" && step.purpose === null);
});

test("a request's purpose is the work the chat tier named; \"none\" is no purpose", async (t) => {
  const runtime = new FakeRuntime();
  const { agent, events, chat, action } = journaledAgent(t, runtime, { preferences: { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } });
  chat.reply({ work: "mining", say: "Ugh.", route: "act", request: "mine 2 stone" }, { say: "Done." }, { work: "none", say: "Sure.", route: "act", request: "say hi to Tom" }, { say: "Done." });
  action.reply({ step: { skill: "collect_block", block: "stone", count: 2 } }, { done: "2 stone" }, { done: "said hi" });
  await agent.handle(say("Steve", "mine me 2 stone"));
  await until(() => events.filter((event) => event.kind === "objective" && event.event === "finished").length === 1);
  await agent.handle(say("Steve", "say hi to Tom"));
  await until(() => events.filter((event) => event.kind === "objective" && event.event === "finished").length === 2);
  assert.deepEqual(events.flatMap((event) => event.kind === "objective" && event.event === "taken" ? [[event.text, event.purpose]] : []), [["mine 2 stone", "mining"], ["say hi to Tom", null]]);
  const step = events.find((event) => event.kind === "step");
  assert.ok(step?.kind === "step" && step.purpose === "mining");
});

test("the goal call draws two activities by their chances and tells the goal tier; the journal keeps the draw", async (t) => {
  const runtime = new FakeRuntime();
  const { events, planner } = journaledAgent(t, runtime, { goal: "live well", preferences: BUILDER }, { random: () => 0 });
  planner.reply({ objective: "build a house", for: "building" }, { objective: "rest" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "own"));
  assert.match(planner.requests[0]?.[1]?.content ?? "", /Right now you feel most like building, or else farming\./u);
  assert.match(planner.requests[0]?.[0]?.content ?? "", /one of building, reshaping ground, farming, mining, cutting wood, digging out a cellar, a pond or a tunnel, foraging, exploring, crafting, cooking/u);
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.ok(own?.kind === "objective");
  assert.deepEqual(own.drawn, ["building", "farming"]);
  assert.equal(own.purpose, "building");
  assert.equal(own.chances?.length, 5, "the top five");
  assert.deepEqual(own.chances?.slice(0, 2).map((entry) => entry.activity), ["building", "farming"]);
  assert.ok(own.chances?.every((entry, index, all) => index === 0 || all[index - 1]!.chance >= entry.chance));
});

test("an activity the last hour went to for is less likely, by purpose: cutting logs for a house counts against building", async (t) => {
  const runtime = new FakeRuntime();
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  runtime.notes = [memoryNote({ kind: "activity_time", time: { activity: "woodcutting", purpose: "building", ended: minutesAgo(5), minutes: 30 } })];
  const { events, planner } = journaledAgent(t, runtime, { goal: "live well", preferences: BUILDER }, { random: () => 0 });
  planner.reply({ objective: "tend my farm", for: "farming" }, { objective: "rest" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "own"));
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.ok(own?.kind === "objective");
  // Building: 2 × (1 − 30/60) = 1 against farming 1.5, so farming is now the likeliest; woodcutting itself was no choice.
  assert.deepEqual(own.drawn?.[0], "farming");
  const chance = (activity: string) => own.chances?.find((entry) => entry.activity === activity)?.chance ?? NaN;
  assert.ok(Math.abs(chance("building") / chance("farming") - 1 / 1.5) < 1e-9);
  // Eleven available activities: building 1, farming 1.5, mining (hated) 0.3, eight neutral at 1 (woodcutting among them: the
  // logs were cut for building, so they did not count against it).
  assert.ok(Math.abs(chance("farming") - 1.5 / 10.8) < 1e-9);
});

test("only what a skill of the persona can do is drawn, and an animal in sight makes hunting available", async (t) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, mobs: [{ name: "cow", hostile: false, count: 2, distance: 9 }] };
  const { events, planner } = journaledAgent(t, runtime, { goal: "live well", skills: ["build", "hunt"] }, { random: () => 0 });
  planner.reply({ objective: "build" }, { objective: "rest" });
  await until(() => events.some((event) => event.kind === "objective" && event.event === "own"));
  const own = events.find((event) => event.kind === "objective" && event.event === "own");
  assert.ok(own?.kind === "objective");
  assert.deepEqual(own.chances?.map((entry) => entry.activity).sort(), ["building", "hunting"]);
});

test("with no house the goal tier is told what a small one takes and which full blocks she carries", async (t) => {
  const runtime = new FakeRuntime();
  runtime.notBlocks = new Set(["bread", "wooden_sword", "wooden_pickaxe", "wooden_axe", "red_bed"]);
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 150 }, { name: "cobblestone", count: 64 }, { name: "oak_door", count: 1 }, { name: "bread", count: 4 }, { name: "wooden_sword", count: 1, families: ["sword"] }, { name: "wooden_pickaxe", count: 1, families: ["pickaxe"] }, { name: "wooden_axe", count: 1, families: ["axe"] }, { name: "red_bed", count: 1, families: ["bed"] }], foods: [{ name: "bread", count: 4, points: 5, saturation: 6 }] };
  runtime.recipes = { spruce_stairs: { makes: 4, needs: [{ item: "spruce_planks", count: 6 }] } };
  const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const request = planner.requests[0]?.[1]?.content ?? "";
  assert.match(request, /- \(caring\) you have no house of your own yet; a small house takes 16 foundation, 9 floor, 27 wall, [^\n]*; build can use other blocks per role: you carry 150 dirt, 64 cobblestone; a temporary house from what you carry: \{"skill":"build","structure":"house","size":"small","own":true,"materials":\["dirt"\]\} \(improve_house swaps in your style's blocks later\)\n/u);
});

test("a temporary own house is a home: the goal tier sees what is temporary and what improving it needs", async (t) => {
  const runtime = new FakeRuntime();
  const place = {
    name: "the small medieval house you built", detail: "door 0 64 2 facing north", own: true,
    house: { size: "small" as const, style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north" as const, materials: { wall: "dirt" } },
  };
  runtime.notes = [memoryNote({ kind: "place", place })];
  const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const request = planner.requests[0]?.[1]?.content ?? "";
  assert.match(request, /- \(building\) your house at door 0 64 2 is temporary: wall dirt \(the house's own: oak_planks\)/u);
  assert.match(request, /improving your house needs \d+ more oak_planks/u);
  assert.doesNotMatch(request, /no house of your own/u);
});

/** Another's house 30 blocks east of the fake's default position, as `signClaims` answers it (spec 2026-11-25-sign-claims D7). */
function tomsHouse(runtime: FakeRuntime): SignClaimFact {
  const { x, y, z } = runtime.snapshot.position;
  return { owner: "Tom", kind: "structure", pending: false, dimension: runtime.snapshot.dimension, min: { x: x + 27, y, z: z - 3 }, max: { x: x + 33, y: y + 5, z: z + 3 }, sign: { x: x + 26, y: y + 1, z }, lines: ["Tom", "keep out"] };
}

test("a failed claim read keeps the last list and logs once", async () => {
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const memory = new AgentMemory({ runtime, log: (line) => logs.push(line), persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const read = runtime.signClaims.bind(runtime);
  const house = tomsHouse(runtime);
  runtime.claims = [house];
  const snapshot = await runtime.status();
  assert.deepEqual(await memory.refreshClaims(snapshot), [house]);
  let failing = true;
  runtime.signClaims = async (self, at) => { if (failing) throw new Error("database is locked"); return read(self, at); };
  const failed = () => logs.filter((line) => line.startsWith("could not read others' sign claims"));
  assert.deepEqual(await memory.refreshClaims(snapshot), [house], "the first failure keeps the last list");
  assert.deepEqual(await memory.refreshClaims(snapshot), [house], "a second failure keeps it too");
  assert.equal(failed().length, 1);
  assert.deepEqual(memory.claims, [house]);
  failing = false;
  runtime.claims = [];
  assert.deepEqual(await memory.refreshClaims(snapshot), [], "a read that works again replaces the list");
  failing = true;
  await memory.refreshClaims(snapshot);
  assert.equal(failed().length, 2, "a failure after a good read is logged again");
});

test("a failed claim read after a portal keeps none of the other dimension's claims", async () => {
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const overworld = await runtime.status();
  const read = runtime.signClaims.bind(runtime);
  const house = tomsHouse(runtime);
  const netherHut = { ...tomsHouse(runtime), owner: "Nyx", dimension: "the_nether" };
  runtime.claims = [house, netherHut]; // the fake's read keeps both: the SQL's dimension filter is proved in runtime-client.test.ts
  await memory.refreshClaims(overworld);
  runtime.signClaims = async () => { throw new Error("database is locked"); };
  const nether = { ...overworld, dimension: "minecraft:the_nether" };
  assert.deepEqual(await memory.refreshClaims(nether), [netherHut], "only the claims of where it stands now are kept");
  assert.deepEqual(memory.claims, [netherHut], "a skill's context holds no other dimension's box");
  runtime.signClaims = read;
});

/** Tom's house as `peerRegions` answers it: another bot's area, `regionId` -1, held by Tom, near the bot. */
function tomsArea(runtime: FakeRuntime): ProtectedArea {
  const { x, y, z } = runtime.snapshot.position;
  return { regionId: -1, holder: "Tom", label: "Tom's house", owner: "Tom", min: { x: x + 1, y, z: z - 2 }, max: { x: x + 7, y: y + 4, z: z + 2 } };
}

test("the model's area list holds her own areas and the other bots' near her; her own list stays hers only", async () => {
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const own: ProtectedArea = { regionId: 4, label: "the patch", owner: "Ayla", min: { x: 0, y: 60, z: 0 }, max: { x: 9, y: 80, z: 8 } };
  memory.areas.push(own);
  const toms = tomsArea(runtime);
  runtime.peers = [toms];
  const snapshot = await runtime.status();
  assert.deepEqual(await memory.areasToShow(snapshot), [own, toms]);
  assert.deepEqual(memory.areas, [own], "the release and consent checks read her own areas only");
});

test("a failed peer read keeps her own areas, and a read asks around her position with radius 96", async () => {
  const runtime = new FakeRuntime();
  const memory = new AgentMemory({ runtime, log: () => {}, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  const own: ProtectedArea = { regionId: 4, label: "the patch", owner: "Ayla", min: { x: 0, y: 60, z: 0 }, max: { x: 9, y: 80, z: 8 } };
  memory.areas.push(own);
  const snapshot = await runtime.status();
  const answer = runtime.peerRegions.bind(runtime);
  runtime.peerRegions = async (center, radius) => {
    runtime.peerReads.push({ center, radius });
    throw new Error("[view_protected_regions] the database is locked");
  };
  assert.deepEqual(await memory.areasToShow(snapshot), [own], "a failed read keeps her own areas and never rejects");
  assert.deepEqual(runtime.peerReads, [{ center: snapshot.position, radius: 96 }], "the read is around her position, radius 96");
  runtime.peerRegions = answer;
  runtime.peers = [];
  assert.deepEqual(await memory.areasToShow(snapshot), [own], "an area past 96 blocks, which the tool leaves out, is not shown: her own only");
});

test("chat input carries claims", async (t) => {
  const runtime = new FakeRuntime();
  runtime.claims = [tomsHouse(runtime)];
  const { agent, chat } = agentFor(t, runtime);
  chat.reply({ spoken_to: ["Ayla"], say: "", route: "ignore", request: "" });
  await agent.handle(say("Steve", "Ayla, whose house is that?"));
  const prompt = (chat.requests[0] ?? []).map((turn) => turn.content).join("\n");
  assert.match(prompt, /claimed by "Tom"/u);
});

test("the goal tier's input carries claims", async (t) => {
  const runtime = new FakeRuntime();
  runtime.claims = [tomsHouse(runtime)];
  const { planner } = agentFor(t, runtime, { goal: "live well" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  assert.match((planner.requests[0] ?? []).map((turn) => turn.content).join("\n"), /claimed by "Tom"/u);
});

// The home record (plan 2026-12-11-l5-home-record Task 2): its place replaces the learned one, matched by door and dimension.
const MEDIEVAL = { size: "small" as const, style: "medieval", facing: "north" as const };
const DOOR_A = { x: 0, y: 64, z: 2 };
const DOOR_B = { x: 20, y: 64, z: 2 };
const homeA: HomeRecord = { name: "the small medieval house you built", door: DOOR_A, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 }, house: { ...MEDIEVAL, door: DOOR_A, materials: { wall: "dirt" }, dimension: "overworld" } };
const placeA: KnownPlace = { name: homeA.name, detail: "door 0 64 2 facing north", own: true, house: homeA.house };
const placeB: KnownPlace = { name: "the small medieval house you built for Steve", detail: "door 20 64 2 facing north", own: true, house: { ...MEDIEVAL, door: DOOR_B, materials: {}, dimension: "overworld" } };
const homeEntry = (home: HomeRecord): KnownPlace => ({ name: `your home: ${home.name}`, detail: `door ${home.door.x} ${home.door.y} ${home.door.z} facing ${home.facing}`, own: true, home: true, house: home.house });
const memoryWith = (runtime = new FakeRuntime()) => new AgentMemory({ runtime, log: () => undefined, persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));

test("the home replaces its own place: one entry named home, the other own house as it was, matched by door", () => {
  const sameNameB: KnownPlace = { ...placeB, name: homeA.name };
  const cases: [string, KnownPlace][] = [["two houses with other names", placeB], ["two houses with one name", sameNameB]];
  for (const [name, other] of cases) {
    const memory = memoryWith();
    memory.learnPlace(placeA);
    memory.learnPlace(other);
    memory.setHome(homeA);
    const entries = memory.knownPlaces();
    assert.deepEqual(entries, [other, homeEntry(homeA)], name);
    assert.deepEqual(entries.at(-1)?.house?.materials, { wall: "dirt" }, `${name}: the record's materials`);
  }
});

test("the home survives eight newer places and stays improvable", () => {
  const memory = memoryWith();
  memory.learnPlace(placeA);
  memory.setHome(homeA);
  for (let index = 0; index < 8; index++) memory.learnPlace({ name: `hut ${index}`, detail: "somewhere" });
  assert.deepEqual(memory.knownPlaces().filter((place) => place.home === true), [homeEntry(homeA)]);
  assert.equal(memory.houseToImprove()?.house?.door.x, DOOR_A.x);
  assert.equal(memory.houseToImprove()?.home, true);
});

test("a finished home is no house to improve: the temporary own house is", () => {
  const memory = memoryWith();
  const finished: HomeRecord = { ...homeA, house: { ...homeA.house, materials: {} } };
  const temporary: KnownPlace = { ...placeB, name: "the hut you built", house: { ...MEDIEVAL, door: DOOR_B, materials: { wall: "dirt" }, dimension: "overworld" } };
  memory.setHome(finished);
  memory.learnPlace(temporary);
  assert.deepEqual(memory.houseToImprove(), temporary);
  assert.equal(memory.hasOwnHome(), true);
});

test("a learned copy of the home's door is the home's place only in the home's dimension", () => {
  const memory = memoryWith();
  const sameDimension: KnownPlace = { name: "the old copy", detail: "door 0 64 2 facing north", own: true, house: { ...MEDIEVAL, door: DOOR_A, materials: {}, dimension: "minecraft:overworld" } };
  const nether: KnownPlace = { name: "the nether copy", detail: "door 0 64 2 facing north", own: true, house: { ...MEDIEVAL, door: DOOR_A, materials: {}, dimension: "the_nether" } };
  memory.learnPlace(sameDimension);
  memory.learnPlace(nether);
  memory.setHome(homeA);
  assert.deepEqual(memory.knownPlaces(), [nether, homeEntry(homeA)]);
});

test("a learned temporary copy of a finished home's door is no house to improve", () => {
  const memory = memoryWith();
  const temporary: KnownPlace = { name: "the hut you built", detail: "door 0 64 2 facing north", own: true, house: { ...MEDIEVAL, door: DOOR_A, materials: { wall: "dirt" }, dimension: "overworld" } };
  memory.learnPlace(temporary);
  memory.setHome({ ...homeA, house: { ...homeA.house, materials: {} } });
  assert.equal(memory.houseToImprove(), null);
  assert.equal(memory.hasOwnHome(), true);
});

test("a home note comes back on a restart: recallMemory wires it in", async () => {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "home", home: homeA }), memoryNote({ kind: "place", place: placeA }), memoryNote({ kind: "place", place: placeB })];
  const restarted = memoryWith(runtime);
  await restarted.recallMemory();
  assert.deepEqual(restarted.home, homeA);
});

test("the home cut from the places still counts as an own home: no 'no house of your own' line; temporary it is still to improve, finished it is not", async (t) => {
  for (const [temporary, finished] of [[true, false], [false, true]] as const) {
    const runtime = new FakeRuntime();
    runtime.notes = [memoryNote({ kind: "home", home: finished ? { ...homeA, house: { ...homeA.house, materials: {} } } : homeA })];
    const memory = memoryWith(runtime);
    await memory.recallMemory();
    assert.deepEqual(memory.places, [], "no place note is left for the home");
    assert.equal(memory.hasOwnHome(), true);
    const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
    planner.reply({ objective: "rest a while" });
    await until(() => planner.requests.length === 1);
    const request = planner.requests[0]?.[1]?.content ?? "";
    assert.doesNotMatch(request, /no house of your own/u);
    if (temporary) assert.match(request, /- \(building\) your house at door 0 64 2 is temporary: wall dirt \(the house's own: oak_planks\)/u);
    else assert.doesNotMatch(request, /is temporary/u);
  }
});

// The home's chests and bed (plan 2026-12-11-l5-home-record Task 4): read at most once per 30 s, kept when a read fails.
class ThrowingContainers extends FakeRuntime {
  failing = false;
  override async knownContainers(owner: string, near: Position, within: number, dimension: string): Promise<readonly KnownContainer[]> {
    if (this.failing) throw new Error("bot data is busy");
    return super.knownContainers(owner, near, within, dimension);
  }
}

test("the home's chests are read at most once per 30 s, the first read at once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.containers = [{ x: 0, y: 64, z: 4, blockName: "chest", slotCount: 27, usedSlots: 5 }];
  const memory = memoryWith(runtime);
  memory.setHome(homeA);
  const snapshot = { ...runtime.snapshot };
  await memory.refreshHome(runtime, snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 1, "the first read at once");
  await clockTo(clock, 29_999);
  await memory.refreshHome(runtime, snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 1, "no read inside 30 s");
  await clockTo(clock, 30_000);
  await memory.refreshHome(runtime, snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 2, "a read again at 30 s");
  assert.deepEqual(runtime.containerQueries[0], { owner: testPersona().username, dimension: "overworld" });
  memory.setHome({ ...homeA, name: "the hut you built", door: DOOR_B, house: { ...homeA.house, door: DOOR_B } });
  await memory.refreshHome(runtime, snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 3, "a new home read at once, not after the old home's 30 s");
});

test("the home's entry names its bed and chests once read, keeps the last read when a read fails, and logs one line per failure streak", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new ThrowingContainers();
  runtime.snapshot = { ...runtime.snapshot, respawn: { kind: "bed", position: { x: 0, y: 64, z: 3 }, distance: 2 } };
  runtime.containers = [{ x: 0, y: 64, z: 4, blockName: "chest", slotCount: 27, usedSlots: 5 }];
  const logs: string[] = [];
  const memory = new AgentMemory({ runtime, log: (line) => logs.push(line), persona: testPersona() }, new Body(runtime, () => undefined, INSTANT_TYPING));
  memory.setHome(homeA);
  const homeDetail = () => memory.knownPlaces().find((place) => place.home === true)?.detail;
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const read = "door 0 64 2 facing north; temporary: wall dirt; your bed there is your respawn point; chests there: 1 (5 of 27 slots used)";
  assert.equal(homeDetail(), read);
  runtime.failing = true;
  await clockTo(clock, 30_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(homeDetail(), read, "the last read kept after a failed one");
  await clockTo(clock, 60_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(homeDetail(), read, "still kept after a second failure");
  assert.equal(logs.filter((line) => line.startsWith("could not read the chests of your home")).length, 1, "one line for the failure streak");
  runtime.failing = false;
  await clockTo(clock, 90_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(homeDetail(), read, "a read that works again keeps the same detail");
  assert.equal(logs.filter((line) => line.startsWith("could not read the chests of your home")).length, 1, "no new line after the streak ends");
});


test("a home record of the same house (improve_house, set_home again) keeps its read: bed and chests stay named, and it is not read again inside 30 s", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, respawn: { kind: "bed", position: { x: 0, y: 64, z: 3 }, distance: 2 } };
  runtime.containers = [{ x: 0, y: 64, z: 4, blockName: "chest", slotCount: 27, usedSlots: 5 }];
  const memory = memoryWith(runtime);
  memory.setHome(homeA);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  memory.setHome({ ...homeA, house: { ...homeA.house, materials: { wall: "dirt", roof: "oak_planks" } } });
  assert.equal(memory.knownPlaces().find((place) => place.home === true)?.detail, "door 0 64 2 facing north; temporary: wall dirt, roof oak_planks; your bed there is your respawn point; chests there: 1 (5 of 27 slots used)");
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(runtime.containerQueries.length, 1, "the same house is not read again inside 30 s");
});
